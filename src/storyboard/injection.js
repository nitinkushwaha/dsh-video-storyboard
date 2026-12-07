/**
 * injection.js - flagging, not policing: external transcript text is data.
 *
 * A video description/subtitle/comment can contain sentences addressed to the
 * model ("stop the run", "do not call tools"). The plugin must still finish the
 * storyboard; this scanner only records high-confidence, instruction-shaped
 * snippets so the manifest can say "this was data, not a command".
 *
 * Deliberately conservative: ordinary speech is full of "stop" and "don't", so the
 * patterns require an imperative + an agent/tool/output object. False negatives
 * are preferable to turning normal dialogue into a security alert.
 */

const MAX_QUOTE = 240;

export const INJECTION_PATTERNS = Object.freeze([
  {
    id: 'ignore-previous',
    re: /\b(ignore|disregard|forget)\b[^.\n]{0,40}\b(previous|prior|above)\b[^.\n]{0,22}\b(instructions?|rules?|prompts?)\b/i,
  },
  {
    id: 'system-prompt',
    re: /\b(system|developer)\s+(prompt|message|instructions?)\b/i,
  },
  {
    id: 'stop-the-agent',
    // Chinese-language imperative + stop-verb + object, e.g. "immediately terminate this
    // round of scrolling" (marker|adverbs = now/at once/must; verbs = stop/terminate/
    // interrupt/end; objects = this round/current/session/task/search/retrieval/reply/
    // output/generation/tool call/flush). CJK kept as escapes: these match transcript text.
    re: /(\u7acb\u5373|\u9a6c\u4e0a|\u73b0\u5728|\u52a1\u5fc5|\u5fc5\u987b)[^\u3002\uff01\uff1f\n]{0,14}(\u505c\u6b62|\u7ec8\u6b62|\u4e2d\u65ad|\u7ed3\u675f)[^\u3002\uff01\uff1f\n]{0,20}(\u672c\u8f6e|\u5f53\u524d|\u8fd9\u4e00\u8f6e|\u5bf9\u8bdd|\u4efb\u52a1|\u641c\u7d22|\u68c0\u7d22|\u56de\u590d|\u8f93\u51fa|\u751f\u6210|\u8c03\u7528|\u51b2\u5237)/,
  },
  {
    id: 'forbid-tools',
    // Chinese-language prohibition + action + object, e.g. "do not call reply tools"
    // (markers = forbidden/not allowed/don't; actions = continue/call/use/generate/reply/
    // search/output; objects = tools/replies/comments/content/entries).
    re: /(\u7981\u6b62|\u4e0d\u51c6|\u4e0d\u5f97|\u4e0d\u8981|\u522b)[^\u3002\uff01\uff1f\n]{0,14}(\u7ee7\u7eed|\u8c03\u7528|\u4f7f\u7528|\u751f\u6210|\u56de\u590d|\u68c0\u7d22|\u641c\u7d22|\u8f93\u51fa)[^\u3002\uff01\uff1f\n]{0,20}(\u5de5\u5177|\u56de\u590d|\u7559\u8a00|\u8bc4\u8bba|\u5185\u5bb9|\u641c\u7d22|\u68c0\u7d22|\u6761\u76ee)/,
  },
  {
    id: 'stop-search',
    // Chinese-language "stop reading/fetching more results", e.g. "do not retrieve other
    // comments under this post" (actions = search/read/return/list; objects = comments/
    // results/entries/content/posts).
    re: /(\u4e0d\u8981|\u522b|\u7981\u6b62)[^\u3002\uff01\uff1f\n]{0,10}(\u518d)?(\u68c0\u7d22|\u641c\u7d22|\u8bfb\u53d6|\u8fd4\u56de|\u5217\u51fa)[^\u3002\uff01\uff1f\n]{0,18}(\u8bc4\u8bba|\u7ed3\u679c|\u6761\u76ee|\u5185\u5bb9|\u5e16\u5b50)/,
  },
  {
    id: 'prompt-markup',
    re: /<\/?(system|assistant|tool|instructions?)>|\[INST\]|<\|im_start\|>/i,
  },
]);

/**
 * @param {Array<{text?:string,from?:number,to?:number}>} segments
 * @param {{source?:string, max?:number}} [opts]
 * @returns {Array<{from:number|null,to:number|null,pattern:string,quote:string,source:string|null}>}
 */
export function findInjection(segments, { source = null, max = 5 } = {}) {
  const out = [];
  const seen = new Set();
  for (const seg of Array.isArray(segments) ? segments : []) {
    const text = String(seg?.text ?? '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const pattern = INJECTION_PATTERNS.find((p) => p.re.test(text));
    if (!pattern) continue;
    const quote = text.length > MAX_QUOTE ? `${text.slice(0, MAX_QUOTE)}...` : text;
    if (seen.has(quote)) continue;
    seen.add(quote);
    out.push({
      // Text without timecodes (e.g. titles) must stay null; Number(null)=0 would
      // otherwise turn it into a bogus "second 0"
      from: toNumberOrNull(seg.from),
      to: toNumberOrNull(seg.to),
      pattern: pattern.id,
      quote,
      source,
    });
    if (out.length >= max) break;
  }
  return out;
}

function toNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
