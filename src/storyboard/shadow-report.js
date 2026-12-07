/**
 * shadow-report.js — turns `shadow-cuts.jsonl` into something a human can judge.
 *
 * ## Why it exists
 *
 * shadow appends one log line per material segment it runs. A single line only says
 * "how far off this segment was"; whether to switch cuts to model output is a
 * **cross-material** judgment — it requires looking at:
 *
 *   1. how many valid reads there are (`ok:false`, both sides at 0 cuts, and
 *      truncated ones do not count);
 *   2. the weighted divergence rate (weighted by cut counts, not an average of
 *      percentages — segments with more cuts are more trustworthy);
 *   3. the divergence distribution (<3% / 3~8% / 8~15% / >15%); a piece falling into
 *      >15% means that material type is not recognized.
 *
 * This layer only **reports**; it does not decide: the criteria (3%~8% normal,
 * >15% inapplicable) live in the handoff doc — the tool merely computes and flags
 * them, so nobody has to eyeball timestamps by hand every time.
 *
 * Pure functions: log text in, structure out. No disk reads, no printing — easy to unit-test.
 */

/** Threshold for clean reads: below this count, no judgment is possible yet. */
export const MIN_VALID_READS = 20;

/** Divergence-rate buckets (right-open). Same numbers as the handoff criteria. */
export const BUCKETS = Object.freeze([
  { name: '<3%', max: 0.03 },
  { name: '3~8%', max: 0.08 },
  { name: '8~15%', max: 0.15 },
  { name: '>15%', max: Infinity },
]);

/** One JSONL line → record. Bad lines (corrupted mid-write, hand-edited) are dropped outright so they cannot spoil the whole log. */
export function parseShadowLog(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try {
      const r = JSON.parse(s);
      if (r && typeof r === 'object') out.push(r);
    } catch { /* bad line skipped */ }
  }
  return out;
}

/** Current log schema version (`shadow.js` writes it into every line). Missing field = old schema; the time base may differ. */
export const LOG_VERSION = 1;

/**
 * Why a record "does not count as a valid read". Empty array = valid.
 *
 * **0/0 is the most deceptive case**: `divergenceRate` falls back to 0, which looks
 * like "perfect agreement", but in fact neither side produced cuts (screencast
 * material is exactly like this). Using it as evidence yields the reverse conclusion.
 */
export function flagsOf(r) {
  const f = [];
  if (r?.ok !== true) f.push(`failed: ${r?.error ?? 'unknown'}`);
  if (!(Number(r?.v) >= LOG_VERSION)) f.push('old log schema (time base may differ)');
  if (r?.truncated) f.push('truncated');
  if (Number(r?.stride) > 1) f.push(`downsampled ×${r.stride}`);
  if (Number(r?.cutsHsv) === 0 && Number(r?.cutsLiquid) === 0) f.push('both sides at 0 cuts');
  else if (Number(r?.cutsHsv) === 0 || Number(r?.cutsLiquid) === 0) f.push('only one side produced cuts');
  return f;
}

/** Bucketing: which interval the rate falls in (0 = perfect agreement). Missing value returns null — **do not treat null as 0**. */
export function bucketOf(rate) {
  if (rate === null || rate === undefined || rate === '') return null;
  const v = Number(rate);
  if (!Number.isFinite(v)) return null;
  return BUCKETS.find((b) => v < b.max)?.name ?? null;
}

/**
 * Summarizes a batch of records.
 *
 * @param {object[]} records output of `parseShadowLog()`
 * @returns {{rows:object[], totals:object, buckets:object, verdict:object}}
 */
export function summarizeShadow(records = []) {
  const rows = [];
  const buckets = Object.fromEntries(BUCKETS.map((b) => [b.name, 0]));
  let valid = 0;              // valid read = both sides produced cuts, no failure, not truncated, not downsampled
  let sumHsv = 0;
  let sumLiquid = 0;
  let sumAgreed = 0;
  let failed = 0;

  for (const r of records) {
    const flags = flagsOf(r);
    const ok = flags.length === 0;
    if (r?.ok !== true) failed += 1;
    if (ok) {
      valid += 1;
      sumHsv += Number(r.cutsHsv) || 0;
      sumLiquid += Number(r.cutsLiquid) || 0;
      sumAgreed += Number(r.agreed) || 0;
      const b = bucketOf(r.divergenceRate);
      if (b) buckets[b] += 1;
    }
    rows.push({
      ts: r?.ts ?? null,
      video: r?.video ?? null,
      window: r?.window ?? null,
      fps: r?.fps ?? null,
      cutsHsv: Number(r?.cutsHsv) || 0,
      cutsLiquid: Number(r?.cutsLiquid) || 0,
      agreed: Number(r?.agreed) || 0,
      divergenceRate: Number.isFinite(Number(r?.divergenceRate)) ? Number(r.divergenceRate) : null,
      msFeature: Number(r?.msFeature) || 0,
      msForward: Number(r?.msForward) || 0,
      ok: r?.ok === true,
      flags,
      usable: ok,
    });
  }

  const totalCuts = sumHsv + sumLiquid;
  const totals = {
    records: records.length,
    /** Valid reads: both sides produced cuts, no failure, not truncated, not downsampled — **judgment can rest only on these** */
    usable: valid,
    failed,
    sumHsv,
    sumLiquid,
    sumAgreed,
    /** Weighted by cut counts: `1 - 2Σagreed/Σ(hsv+liquid)`. null when there are no valid reads. */
    rate: totalCuts === 0 ? null : +(1 - (2 * sumAgreed) / totalCuts).toFixed(3),
  };

  return { rows, totals, buckets, verdict: verdictOf(totals) };
}

/**
 * Verdicts come in three levels. Deliberately conservative wording: the tool does
 * not decide for you whether to switch to `liquid`.
 *
 * @param {{usable:number, rate:number|null}} totals
 */
export function verdictOf(totals) {
  const n = Number(totals?.usable) || 0;
  const rate = totals?.rate;
  if (n === 0) {
    return {
      level: 'insufficient',
      text: 'No valid reads yet. Needs material where "both sides produce cuts" '
        + '(live-action footage with hard cuts) — screencasts/motion-graphics clips '
        + 'sit at 0 cuts on both sides, so the read carries no information.',
    };
  }
  if (n < MIN_VALID_READS) {
    return {
      level: 'insufficient',
      text: `${n} valid reads, not enough yet (threshold is ${MIN_VALID_READS}). The weighted divergence rate ${rate === null ? '—' : `${(rate * 100).toFixed(1)}%`} is reference only.`,
    };
  }
  if (rate === null) return { level: 'insufficient', text: 'Neither side produced cuts among the valid reads; cannot compute a rate.' };
  if (rate <= 0.08) {
    return { level: 'promising', text: `Weighted divergence rate ${(rate * 100).toFixed(1)}%, inside the 3%~8% normal band — only now is switching to liquid worth discussing.` };
  }
  if (rate > 0.15) {
    return { level: 'risky', text: `Weighted divergence rate ${(rate * 100).toFixed(1)}% exceeds 15% — the model does not handle this material; switching to liquid now will cause trouble.` };
  }
  return { level: 'watch', text: `Weighted divergence rate ${(rate * 100).toFixed(1)}%, between 8%~15% — first check whether the onlyHsv samples are false cuts.` };
}
