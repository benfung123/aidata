// MAS (Singapore) — Singapore Overnight Rate Average (SORA), daily.
// Source: MAS eservices "Domestic Interest Rates" dataset (official page below).
// ⚠ Verified 2026-11-30 (Mon, weekday check per 2026-11-28 weekend-maintenance note):
//   the legacy datastore JSON API is DECOMMISSIONED —
//   GET https://eservices.mas.gov.sg/api/action/datastore/search.json?resource_id=…
//   returns HTTP 200 but serves a static maintenance failover page (/failover/eservices/);
//   /api/action/datastore/search and /api/3/action/datastore_search return 404.
//   No datastore resource_id exists to verify — old ids in blog posts (5f2b18a8-…,
//   95932927-…) hit the same dead path. Do NOT set MAS_SORA_RESOURCE_ID from those.
// Working no-key source, curl-verified 2026-11-30: the page's own WebForms CSV download —
//   fresh GET the page, then POST form fields (__VIEWSTATE, __EVENTVALIDATION,
//   StartYearDropDownList/EndYearDropDownList=2005..2026, ColumnsCheckBoxList$13=on [SORA],
//   $16 [3-month compounded], Button2=Download) → text/csv "Domestic Interest Rates.csv".
//   5,374 daily rows 2005-07-01→2026-11-27; columns: SORA Value Date (year/month/day),
//   SORA Publication Date, SORA, Compound SORA - 3 month.
// APIMG portal (eservices.mas.gov.sg/apimg-portal) lists replacement APIs but requires a
//   registered API key; gateway hosts (gateway.mas.gov.sg) do not resolve publicly.
//   Adapter rework to the CSV source pending Cloud approval — see reports/.
// Publication: every Singapore business day ~9am (next business day for the prior day's rate).
// Publication: every Singapore business day ~9am (next business day for the prior day's rate).
// Note: SOR ceased 2023-06-30; SIBOR (1M/3M) ceased end-2024 — SORA is the sole surviving benchmark.
import type { Adapter, AdapterSeriesResult, SeriesPoint } from '../lib/types';

const ENDPOINT = 'https://eservices.mas.gov.sg/api/action/datastore/search.json';
const PAGE = 1000; // datastore rows per request
const MAX_PAGES = 15; // ≈ 15k business days of history

const RESOURCE_ID = process.env.MAS_SORA_RESOURCE_ID;
const FIELDS = {
  overnight: process.env.MAS_SORA_FIELD ?? 'sora',
  compounded3m: process.env.MAS_SORA_3M_FIELD ?? 'comp_sora_3m',
} as const;

interface MasRecord {
  end_of_day?: string;
  [key: string]: unknown;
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
    if (!RESOURCE_ID) {
      throw new Error(
        'MAS_SORA_RESOURCE_ID not set — SORA datastore id pending weekday verification (MAS eservices is down for weekend maintenance)',
      );
    }

    const overnight: SeriesPoint[] = [];
    const compounded3m: SeriesPoint[] = [];

    for (let offset = 0; offset < PAGE * MAX_PAGES; offset += PAGE) {
      const params = new URLSearchParams({
        resource_id: RESOURCE_ID,
        limit: String(PAGE),
        offset: String(offset),
        sort: 'end_of_day asc',
      });
      const res = await fetch(`${ENDPOINT}?${params.toString()}`, {
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`MAS datastore ${res.status} at offset ${offset}`);
      const text = await res.text();
      if (text.trimStart().startsWith('<')) {
        throw new Error('MAS eservices returned HTML (weekend maintenance window) — retry on a weekday');
      }
      const json = (await JSON.parse(text)) as {
        success?: boolean;
        result?: { records?: MasRecord[] };
      };
      const records = json.result?.records ?? [];
      for (const rec of records) {
        if (!rec.end_of_day) continue;
        const v1 = Number(rec[FIELDS.overnight]);
        if (Number.isFinite(v1)) {
          overnight.push({ period: rec.end_of_day, value: v1, raw: { [FIELDS.overnight]: v1 } });
        }
        const v3 = Number(rec[FIELDS.compounded3m]);
        if (Number.isFinite(v3)) {
          compounded3m.push({ period: rec.end_of_day, value: v3, raw: { [FIELDS.compounded3m]: v3 } });
        }
      }
      if (records.length < PAGE) break;
    }

    if (overnight.length === 0) {
      throw new Error('MAS datastore: no SORA observations parsed (check MAS_SORA_FIELD name)');
    }
    return [
      { code: 'mas_sg_sora', points: overnight },
      { code: 'mas_sg_sora_3m_compounded', points: compounded3m },
    ];
  },
};
