/*
 * Dataset-detail line chart — iOS Stocks-app style UX.
 *
 * Built on lightweight-charts (TradingView, Apache-2.0): real time-based
 * x-axis (periods map to timestamps, so sparse/irregular series render
 * honestly), wheel/pinch zoom around the cursor, drag pan, crosshair, and
 * takeScreenshot() PNG export. Range selector pills cut the series from the
 * LATEST point's date so short/sparse series disable out-of-range pills.
 *
 * Keeps the brand palette, shared y-scale across overlaid series, bilingual
 * labels (lang prop), and a legend showing the latest visible value per
 * series (or the crosshair-hovered value while dragging).
 */
'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ColorType,
  CrosshairMode,
  LineSeries,
  createChart,
  type IChartApi,
  type IRange,
  type ISeriesApi,
  type LineData,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import type { Lang } from '@/lib/types';

export interface ChartSeriesInput {
  name: string;
  unit: string | null;
  points: { period: string; value: number }[];
}

/** UI labels for the range pills + PNG export, from the i18n dict. */
export interface ChartLabels {
  range6m: string;
  range1y: string;
  range2y: string;
  range5y: string;
  range10y: string;
  rangeAll: string;
  downloadPng: string;
}

type ChartPoint = LineData<UTCTimestamp>;

const COLORS = ['#003329', '#15909c', '#4aa8ab', '#807775', '#0b6e63', '#89c6cc', '#b9dde0'];

const CHART_HEIGHT = 340;
// Per-series display cap (HIBOR daily since 1996 ≈ 7.5k pts). Index-stride
// decimation keeps first/last points; the time scale keeps spacing honest.
const MAX_DISPLAY_POINTS = 3000;

type RangeKey = '6m' | '1y' | '2y' | '5y' | '10y' | 'all';

const RANGES: { key: RangeKey; months: number }[] = [
  { key: '6m', months: 6 },
  { key: '1y', months: 12 },
  { key: '2y', months: 24 },
  { key: '5y', months: 60 },
  { key: '10y', months: 120 },
  { key: 'all', months: 0 }, // 0 = sentinel for "no cutoff"
];

const RANGE_LABEL_KEYS: Record<RangeKey, keyof ChartLabels> = {
  '6m': 'range6m',
  '1y': 'range1y',
  '2y': 'range2y',
  '5y': 'range5y',
  '10y': 'range10y',
  all: 'rangeAll',
};

/** 'YYYY-MM-DD' | 'YYYY-MM' | 'YYYY-Qn' | 'YYYY' → UTCTimestamp (month/quarter/year → first day of period). */
function periodToTime(period: string): UTCTimestamp | null {
  const q = /^(\d{4})-Q([1-4])$/.exec(period);
  if (q) {
    const t = Date.UTC(Number(q[1]), (Number(q[2]) - 1) * 3, 1) / 1000;
    return Number.isFinite(t) ? (t as UTCTimestamp) : null;
  }
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(period);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), m[2] ? Number(m[2]) - 1 : 0, m[3] ? Number(m[3]) : 1) / 1000;
  return Number.isFinite(t) ? (t as UTCTimestamp) : null;
}

/** Subtract months with day clamping (2024-03-31 − 6mo → 2023-09-30). */
function minusMonths(t: UTCTimestamp, months: number): UTCTimestamp {
  const d = new Date(t * 1000);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const daysInMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, daysInMonth));
  return (d.getTime() / 1000) as UTCTimestamp;
}

/** First index whose time > t (data sorted ascending by time). */
function upperBoundByTime(data: ChartPoint[], t: UTCTimestamp): number {
  let lo = 0;
  let hi = data.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (data[mid].time <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Index-stride decimation keeping first + last points. */
function decimate(data: ChartPoint[], max: number): ChartPoint[] {
  if (data.length <= max) return data;
  const stride = Math.ceil(data.length / max);
  const out: ChartPoint[] = [];
  for (let i = 0; i < data.length - 1; i += stride) out.push(data[i]);
  out.push(data[data.length - 1]);
  return out;
}

function fmtValue(v: number, lang: Lang): string {
  return new Intl.NumberFormat(lang === 'zh' ? 'zh-HK' : 'en-GB', {
    notation: Math.abs(v) >= 10000 ? 'compact' : 'standard',
    maximumFractionDigits: Math.abs(v) >= 10000 ? 1 : 2,
  }).format(v);
}

interface PreparedSeries {
  name: string;
  unit: string | null;
  color: string;
  data: ChartPoint[];
}

interface LegendItem {
  name: string;
  color: string;
  value: number | null;
  unit: string | null;
}

export default function SeriesChart({
  series,
  lang,
  slug,
  labels,
}: {
  series: ChartSeriesInput[];
  lang: Lang;
  /** dataset slug — used in the exported PNG filename */
  slug: string;
  labels: ChartLabels;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRefs = useRef<ISeriesApi<'Line'>[]>([]);
  const hoverRef = useRef<Map<number, number> | null>(null);
  const rangeToRef = useRef<UTCTimestamp | null>(null);

  const [range, setRange] = useState<RangeKey>('all');
  const [legend, setLegend] = useState<LegendItem[]>([]);

  // Normalize raw input: time mapping, dedupe by time (keep last), sort,
  // decimate, drop series with < 2 points.
  const prepared: PreparedSeries[] = useMemo(
    () =>
      series
        .filter((s) => s.points.length >= 2)
        .map((s, i) => {
          const byTime = new Map<UTCTimestamp, number>();
          for (const p of s.points) {
            const t = periodToTime(p.period);
            if (t !== null && Number.isFinite(p.value)) byTime.set(t, p.value);
          }
          const data = decimate(
            [...byTime.entries()]
              .map(([time, value]) => ({ time, value }))
              .sort((a, b) => a.time - b.time),
            MAX_DISPLAY_POINTS,
          );
          return { name: s.name, unit: s.unit, color: COLORS[i % COLORS.length], data };
        })
        .filter((s) => s.data.length >= 2),
    [series],
  );

  const latest = useMemo(
    () =>
      prepared.length > 0
        ? (Math.max(...prepared.map((s) => s.data[s.data.length - 1].time)) as UTCTimestamp)
        : null,
    [prepared],
  );

  // Which range pills have enough history (>= 2 points in range for at
  // least one series)? Cutoff is computed from the LATEST point's date.
  const availability = useMemo(() => {
    const map = new Map<RangeKey, boolean>();
    for (const r of RANGES) {
      if (r.months === 0 || latest === null) {
        map.set(r.key, true);
        continue;
      }
      const cutoff = minusMonths(latest, r.months);
      const ok = prepared.some(
        (s) => s.data.length - upperBoundByTime(s.data, (cutoff - 1) as UTCTimestamp) >= 2,
      );
      map.set(r.key, ok);
    }
    return map;
  }, [prepared, latest]);

  // Effective range: clamp the selection if history shrank (levels ↔ YoY
  // toggle) below the chosen range. Derived during render — no setState.
  const effectiveRange: RangeKey = availability.get(range) ? range : 'all';

  // Create the chart + line series. Re-created when the series bundle or
  // locale changes; range filtering happens in the next effect.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || prepared.length === 0) return;

    const chart = createChart(el, {
      height: CHART_HEIGHT,
      width: el.clientWidth,
      autoSize: false,
      layout: {
        attributionLogo: false,
        background: { type: ColorType.Solid, color: '#ffffff' },
        textColor: '#807775',
        fontSize: 11,
        fontFamily:
          'var(--font-noto-sans-tc), ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif',
      },
      grid: {
        vertLines: { color: '#f1efed' },
        horzLines: { color: '#f1efed' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#d9d1ce', labelBackgroundColor: '#807775' },
        horzLine: { color: '#d9d1ce', labelBackgroundColor: '#807775' },
      },
      rightPriceScale: { borderColor: '#e5e2df' },
      timeScale: {
        borderColor: '#e5e2df',
        timeVisible: true,
        secondsVisible: false,
      },
      // Stocks-app feel: wheel/pinch zooms at the cursor, drag pans.
      handleScroll: { mouseWheel: false, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true },
      localization: {
        locale: lang === 'zh' ? 'zh-HK' : 'en-GB',
        priceFormatter: (p: number) => fmtValue(p, lang),
      },
    });
    chartRef.current = chart;

    seriesRefs.current = prepared.map((s) => {
      const ls = chart.addSeries(LineSeries, {
        color: s.color,
        lineWidth: 2,
        lastValueVisible: false,
        priceLineVisible: false,
        crosshairMarkerRadius: 3,
        crosshairMarkerBorderColor: s.color,
        crosshairMarkerBackgroundColor: '#ffffff',
      });
      return ls;
    });

    const ro = new ResizeObserver((entries) => {
      const { width } = entries[0].contentRect;
      if (width > 0) chart.applyOptions({ width: Math.floor(width) });
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      seriesRefs.current = [];
      chartRef.current = null;
      chart.remove();
    };
  }, [prepared, lang]);

  // Apply the selected range to every series and reset the viewport.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const cutoff =
      effectiveRange === 'all' || latest === null
        ? null
        : minusMonths(latest, RANGES.find((r) => r.key === effectiveRange)!.months);
    prepared.forEach((s, i) => {
      const ls = seriesRefs.current[i];
      if (!ls) return;
      ls.setData(cutoff === null ? s.data : s.data.filter((p) => p.time >= cutoff));
    });
    chart.timeScale().fitContent();
  }, [prepared, effectiveRange, latest]);

  // Legend: latest visible value per series (or crosshair-hovered value).
  const refreshLegend = useCallback(() => {
    setLegend(
      prepared.map((s, i) => {
        let value: number | null = null;
        const hovered = hoverRef.current;
        if (hovered && hovered.has(i)) {
          value = hovered.get(i) ?? null;
        } else {
          const to = rangeToRef.current;
          if (to === null) {
            value = s.data[s.data.length - 1].value;
          } else {
            const idx = upperBoundByTime(s.data, to) - 1;
            if (idx >= 0) value = s.data[idx].value;
          }
        }
        return { name: s.name, color: s.color, value, unit: s.unit };
      }),
    );
  }, [prepared]);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart || prepared.length === 0) return;

    const onRange = (r: IRange<Time> | null) => {
      rangeToRef.current = r ? (r.to as UTCTimestamp) : null;
      refreshLegend();
    };
    const onCrosshair = (param: MouseEventParams) => {
      if (param.time === null || param.time === undefined) {
        hoverRef.current = null;
      } else {
        const m = new Map<number, number>();
        seriesRefs.current.forEach((ls, i) => {
          const d = param.seriesData.get(ls) as { value?: number } | undefined;
          if (d && typeof d.value === 'number') m.set(i, d.value);
        });
        hoverRef.current = m.size > 0 ? m : null;
      }
      refreshLegend();
    };

    onRange(chart.timeScale().getVisibleRange());
    chart.timeScale().subscribeVisibleTimeRangeChange(onRange);
    chart.subscribeCrosshairMove(onCrosshair);
    // Initial legend sync, deferred one frame so setState doesn't run
    // synchronously inside the effect (react-hooks lint); also drops any
    // hover values left over from a previous chart instance (mode toggle).
    const raf = requestAnimationFrame(() => {
      hoverRef.current = null;
      onRange(chart.timeScale().getVisibleRange());
    });
    return () => {
      cancelAnimationFrame(raf);
      chart.timeScale().unsubscribeVisibleTimeRangeChange(onRange);
      chart.unsubscribeCrosshairMove(onCrosshair);
    };
  }, [prepared, refreshLegend]);

  const downloadPng = useCallback(() => {
    const chart = chartRef.current;
    if (!chart) return;
    // takeScreenshot() captures exactly what is currently visible.
    const dataUrl = chart.takeScreenshot().toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `aidata-${slug}-${effectiveRange}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }, [slug, effectiveRange]);

  if (prepared.length === 0) return null;

  const single = prepared.length === 1;

  return (
    <div className="mt-2">
      {/* legend (latest visible values) + PNG export, top-right like iOS */}
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {legend.map((l) => (
            <span key={l.name} className="flex items-center gap-1.5 text-xs text-slate-700">
              <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: l.color }} />
              {l.name}
              {l.value !== null && (
                <span className="font-semibold" style={{ color: l.color }}>
                  {fmtValue(l.value, lang)}
                </span>
              )}
              {single && l.unit ? <span className="text-slate-500">({l.unit})</span> : null}
            </span>
          ))}
        </div>
        <button
          type="button"
          onClick={downloadPng}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-600 shadow-sm transition-colors hover:border-blue-600 hover:text-blue-700"
          title={labels.downloadPng}
          aria-label={labels.downloadPng}
        >
          ⬇ <span className="hidden sm:inline">{labels.downloadPng}</span>
        </button>
      </div>

      <div
        ref={containerRef}
        className="w-full [touch-action:pan-y]"
        role="img"
        aria-label={prepared.map((s) => s.name).join(', ')}
      />

      {/* range selector pills */}
      <div className="mt-3 flex flex-wrap gap-2">
        {RANGES.map((r) => {
          const enabled = availability.get(r.key) ?? false;
          const active = effectiveRange === r.key;
          return (
            <button
              key={r.key}
              type="button"
              disabled={!enabled}
              onClick={() => setRange(r.key)}
              aria-pressed={active}
              className={`rounded-full px-3.5 py-1 text-xs font-semibold transition-colors ${
                active
                  ? 'bg-blue-700 text-white shadow-sm'
                  : 'border border-slate-300 bg-white text-slate-600 hover:border-blue-600 hover:text-blue-700'
              } ${!enabled ? 'cursor-not-allowed opacity-40 hover:border-slate-300 hover:text-slate-600' : ''}`}
            >
              {labels[RANGE_LABEL_KEYS[r.key]]}
            </button>
          );
        })}
      </div>
    </div>
  );
}
