// MAS (Singapore) — Singapore Overnight Rate Average (SORA), daily.
// Source: MAS eservices "Domestic Interest Rates" dataset (official page below).
// ⚠ Verified 2026-11-30: the legacy datastore JSON API is DECOMMISSIONED —
//   GET …/api/action/datastore/search.json?resource_id=… returns HTTP 200 but
//   serves a static maintenance failover page; /api/action/datastore/search and
//   /api/3/action/datastore_search return 404. No datastore resource_id works.
// Working no-key source (curl-verified 2026-11-30): the page's own WebForms CSV —
//   GET the page for hidden form state (__VIEWSTATE etc.) + session cookie,
//   then POST the form (year range, SORA + 3-month-compounded column checkboxes,
//   Download button) → text/csv "Domestic Interest Rates.csv".
//   Data profile: 5,374 daily rows 2005-07-01→…; SORA Value Date split into
//   year/month/day columns with blanks carried from the previous row; header
//   block repeats at year boundaries; footnote lines are quoted (comma-safe).
//   3-month compounded is '-' for the first ~65 rows while history accrues.
// APIMG portal lists replacement APIs but requires a registered API key.
// Publication: every Singapore business day ~9am (next business day for the prior day's rate).
// Note: SOR ceased 2023-06-30; SIBOR (1M/3M) ceased end-2024 — SORA is the sole surviving benchmark.
import type { Adapter, AdapterSeriesResult, SeriesPoint } from '../lib/types';

const PAGE_URL =
  'https://eservices.mas.gov.sg/statistics/dir/domesticinterestrates.aspx';
const SORA_INCEPTION_YEAR = 2005;

const MONTHS: Record<string, number> = {
  Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6,
  Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12,
};

const FIELD_PREFIX = 'ctl00$ContentPlaceHolder1$';

function extractHiddenInput(html: string, name: string): string {
  const patterns = [
    new RegExp(`name="${name}"[^>]*value="([^"]*)"`),
    new RegExp(`value="([^"]*)"[^>]*name="${name}"`),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return m[1];
  }
  throw new Error(
    `MAS page: hidden input ${name} not found — page layout changed?`,
  );
}

function parseDomesticRatesCsv(csv: string): {
  overnight: SeriesPoint[];
  compounded3m: SeriesPoint[];
} {
  const overnight: SeriesPoint[] = [];
  const compounded3m: SeriesPoint[] = [];
  // Date banding trap: year/month/day columns are blank until the value changes,
  // so the last seen components carry forward. Header repeats and quoted
  // footnotes are filtered by the strict 6-field + publication-date shape.
  let y = '';
  let mon = '';
  let d = '';
  for (const line of csv.split(/\r?\n/)) {
    const f = line.split(',');
    if (f.length !== 6) continue;
    const pub = f[3].trim();
    if (!/^\d{2} [A-Za-z]{3} \d{4}$/.test(pub)) continue;
    if (f[0].trim()) y = f[0].trim();
    if (f[1].trim()) mon = f[1].trim();
    if (f[2].trim()) d = f[2].trim();
    const month = MONTHS[mon];
    if (!y || !month || !d) continue;
    const period = `${y}-${String(month).padStart(2, '0')}-${d.padStart(2, '0')}`;
    const sora = f[4].trim();
    const comp = f[5].trim();
    if (sora && sora !== '-') {
      const v = Number(sora);
      if (Number.isFinite(v)) {
        overnight.push({ period, value: v, raw: { publication_date: pub } });
      }
    }
    if (comp && comp !== '-') {
      const v = Number(comp);
      if (Number.isFinite(v)) {
        compounded3m.push({ period, value: v, raw: { publication_date: pub } });
      }
    }
  }
  return { overnight, compounded3m };
}

export const masSgSora: Adapter = {
  id: 'mas-sg-sora',
  codePrefixes: ['mas_sg_sora'],
  seriesMeta: [
    {
      code: 'mas_sg_sora',
      nameEn: 'Singapore Overnight Rate Average (SORA)',
      nameZh: '新加坡隔夜利率平均（SORA）',
      unit: '%',
      frequency: 'daily',
      sourceUrl: 'https://www.mas.gov.sg/monetary-policy/sora',
    },
    {
      code: 'mas_sg_sora_3m_compounded',
      nameEn: '3-month compounded SORA',
      nameZh: '三個月複合新加坡隔夜利率平均',
      unit: '%',
      frequency: 'daily',
      sourceUrl: 'https://www.mas.gov.sg/monetary-policy/sora',
    },
  ],
  async run(): Promise<AdapterSeriesResult[]> {
    // 1) GET the page: hidden WebForms state + session cookie.
    const pageRes = await fetch(PAGE_URL, {
      headers: {
        'User-Agent': 'aidata-pipeline (+https://aidata-liart.vercel.app)',
      },
    });
    if (!pageRes.ok) {
      throw new Error(`MAS domestic-interest-rates page GET ${pageRes.status}`);
    }
    const html = await pageRes.text();
    const cookies = (
      pageRes.headers as unknown as { getSetCookie?: () => string[] }
    ).getSetCookie?.() ?? [];
    const cookieHeader = cookies
      .map((c) => c.split(';')[0])
      .filter(Boolean)
      .join('; ');

    // 2) POST the download form: full history to date, SORA + 3m-compounded.
    const now = new Date();
    const form = new URLSearchParams({
      __VIEWSTATE: extractHiddenInput(html, '__VIEWSTATE'),
      __VIEWSTATEGENERATOR: extractHiddenInput(html, '__VIEWSTATEGENERATOR'),
      __EVENTVALIDATION: extractHiddenInput(html, '__EVENTVALIDATION'),
      [`${FIELD_PREFIX}StartYearDropDownList`]: String(SORA_INCEPTION_YEAR),
      [`${FIELD_PREFIX}EndYearDropDownList`]: String(now.getFullYear()),
      [`${FIELD_PREFIX}StartMonthDropDownList`]: '1',
      [`${FIELD_PREFIX}EndMonthDropDownList`]: String(now.getMonth() + 1),
      // 13 = SORA, 16 = 3-month compounded (verified against the live form)
      [`${FIELD_PREFIX}ColumnsCheckBoxList$13`]: 'on',
      [`${FIELD_PREFIX}ColumnsCheckBoxList$16`]: 'on',
      [`${FIELD_PREFIX}Button2`]: 'Download',
    });
    const csvRes = await fetch(PAGE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
        'User-Agent': 'aidata-pipeline (+https://aidata-liart.vercel.app)',
      },
      body: form.toString(),
    });
    if (!csvRes.ok) {
      throw new Error(`MAS CSV download POST ${csvRes.status}`);
    }
    const disposition = csvRes.headers.get('content-disposition') ?? '';
    if (!disposition.toLowerCase().includes('.csv')) {
      throw new Error(
        `MAS POST did not return a CSV attachment (content-disposition: "${disposition}") — form flow changed?`,
      );
    }
    const { overnight, compounded3m } = parseDomesticRatesCsv(
      await csvRes.text(),
    );

    if (overnight.length === 0) {
      throw new Error('MAS CSV: no SORA observations parsed — format changed?');
    }
    return [
      { code: 'mas_sg_sora', points: overnight },
      { code: 'mas_sg_sora_3m_compounded', points: compounded3m },
    ];
  },
};
