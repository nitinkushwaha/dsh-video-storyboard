/**
 * offload.js — "omit" images from earlier in the session history so they stop being sent.
 *
 * **Same logic as `dsh-see-now/src/offload.js`** (both packages have carried this file since
 * 2026-11-06). The two packages release independently and cannot import each other, so each
 * keeps a copy; when changing this one **remember to sync the other**, especially the surface
 * replay rules and `image/offload`'s validation contract.
 *
 * ## Why it exists
 *
 * Once storyboard sheets enter the session history they ride along with every request until
 * the session ends. The host does not reclaim them — **but the host has a proper mechanism
 * called `image/offload`**: append one event to the session log declaring "from now on, these
 * images are replaced by placeholder text", after which `projectOffloadedImages` swaps them
 * for `offloadedImageText`; the images no longer enter requests and are never read from disk.
 *
 * So image files can be safely deleted (disk freed) while the conversation keeps going
 * (placeholder text stands in).
 *
 * ## Why not "swap the file for a tiny image"
 *
 * `dsh-attachment-local` triple-checks on read (content sha256, byte count, width/height);
 * changed content is a hard `ATTACHMENT_CORRUPT` — worse than deleting (deletion gives
 * `ATTACHMENT_NOT_FOUND`, which at least reads as "the file is gone").
 *
 * ## The cost
 *
 * Appending an event rewrites history → the prefix cache invalidates from the first omitted
 * message on → **one full recomputation**. So do not call it often; batch a pile and finish
 * in one go.
 */

/**
 * Callback for "images just delivered". `attachSheetImages` is a module-level function with
 * no reach into the plugin scope's config or session id, so it goes through this hook:
 * attached at `apply` time; after delivery it triggers the automatic omission.
 */
let afterDelivery = null;

/** Attach the post-delivery hook (called once when the plugin loads). */
export function setDeliveryHook(fn) {
  afterDelivery = typeof fn === 'function' ? fn : null;
}

/** Call after images are delivered; **no exception may ever affect that delivery**. */
export function notifyDelivery() {
  try { afterDelivery?.(); } catch { /* omission must never affect this round's result */ }
}


/** Surface event types that can carry images (the host's `image/offload` validation accepts exactly these two). */
const IMAGE_CARRYING = new Set(['user/message', 'tool/result']);

/**
 * Flatten a message's images in depth-first order (that is how the host numbers them).
 *
 * `bytes` comes along too — it is the **attachment's raw byte count**, byte-identical with
 * the file size under `objects/<hash>` (verified against 70 images on 2026-11-06, 70/70
 * equal). So the size threshold can be computed exactly from it.
 * @param {unknown} content - The message's content array
 * @returns {Array<{index:number, bytes:number}>}
 */
function imagesIn(content) {
  const out = [];
  if (!Array.isArray(content)) return out;
  const visit = (blocks) => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'image') {
        const b = block?.attachment?.bytes;
        out.push({ index: out.length, bytes: Number.isFinite(b) && b > 0 ? b : 0 });
      } else if (Array.isArray(block.content)) {
        visit(block.content);
      }
    }
  };
  visit(content);
  return out;
}

/**
 * Replay the surface to get the nodes "currently visible in the model's history", in
 * appearance order.
 *
 * Same rules as `attachments-gc.mjs`: `append` adds a node;
 * `{op:'replace',startSeq,endSeq}` shadows the range and then appends itself.
 * @param {Array} events - Session events (ascending by seq)
 * @returns {Array<{seq:number, event:object}>}
 */
function replaySurface(events) {
  const nodes = [];
  for (const e of events) {
    const op = e?.surfaceOp;
    if (op === undefined) continue;
    if (op === 'append') {
      nodes.push({ seq: e.seq, event: e });
      continue;
    }
    if (op && op.op === 'replace') {
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (nodes[i].seq >= op.startSeq && nodes[i].seq <= op.endSeq) nodes.splice(i, 1);
      }
      nodes.push({ seq: e.seq, event: e });
    }
  }
  return nodes;
}

/**
 * (seq, index) pairs already offloaded, to avoid duplicate marking — the host rejects
 * duplicate targets.
 * @param {Array} events
 * @returns {Set<string>} `"seq:index"`
 */
function alreadyOffloaded(events) {
  const done = new Set();
  for (const e of events) {
    if (e?.type !== 'image/offload') continue;
    const targets = e?.data?.targets;
    if (!Array.isArray(targets)) continue;
    for (const t of targets) {
      if (!t || !Array.isArray(t.imageIndexes)) continue;
      for (const i of t.imageIndexes) done.add(`${t.seq}:${i}`);
    }
  }
  return done;
}

/**
 * Work out which images to offload: **keep the newest `keep`, mark everything earlier**.
 *
 * `keep` is **where to stop after offloading**, not "offload on arrival" — when to act is
 * decided by `planOffloadWithTrigger()` (which has its own trigger threshold).
 *
 * @param {Array} events - Result of `session.snapshotEvents()`
 * @param {{keep?:number}} limits - How many images to keep (0 = keep none)
 * @returns {{targets: Array<{seq:number,imageIndexes:number[]}>, total:number, offloading:number,
 *            kept:number, keptBytes:number, offloadingBytes:number, totalBytes:number}}
 */
export function planOffload(events, limits = {}) {
  const keep = Math.max(0, Math.floor(Number(limits?.keep) || 0));

  const done = alreadyOffloaded(events);
  const nodes = replaySurface(events);

  // Flatten (seq, index, bytes) in the model-visible order
  const occurrences = [];
  let totalBytes = 0;
  for (const node of nodes) {
    if (!IMAGE_CARRYING.has(node.event?.type)) continue;
    const content = node.event?.data?.message?.content ?? node.event?.data?.content;
    for (const img of imagesIn(content)) {
      if (done.has(`${node.seq}:${img.index}`)) continue;
      occurrences.push({ seq: node.seq, index: img.index, bytes: img.bytes });
      totalBytes += img.bytes;
    }
  }

  const total = occurrences.length;
  const cut = Math.max(0, total - keep);
  const picked = occurrences.slice(0, cut);
  const kept = occurrences.slice(cut);
  const offloadingBytes = picked.reduce((a, o) => a + o.bytes, 0);
  const keptBytes = kept.reduce((a, o) => a + o.bytes, 0);

  // Group by seq (the host requires strictly increasing indexes within one seq, and each
  // seq to appear only once)
  const bySeq = new Map();
  for (const { seq, index } of picked) {
    if (!bySeq.has(seq)) bySeq.set(seq, []);
    bySeq.get(seq).push(index);
  }
  const targets = [...bySeq.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seq, imageIndexes]) => ({ seq, imageIndexes: imageIndexes.sort((a, b) => a - b) }));

  return { targets, total, offloading: picked.length, kept: kept.length, keptBytes, offloadingBytes, totalBytes };
}

/**
 * The plan with a **trigger threshold**: **act only once the count grows to `trigger`, and
 * offload down to just `keep` in one stroke**.
 *
 * ## Why two numbers
 *
 * With `keep` alone (offload as soon as it is exceeded): keep 200, image 201 arrives →
 * offload 1; image 202 → offload 1 again — **history rewritten on every single new image,
 * prefix cache fully invalidated every round**. The few hit tokens saved are nowhere near
 * the recomputation bill; more expensive than not offloading at all (pointed out by a user
 * on 2026-11-06).
 *
 * So it splits into "trigger line" and "floor": act at 300, offload down to 100 in one go —
 * 200 images accumulate before one recomputation. Both numbers are settings; the user weighs
 * "how many images to tolerate in a session" against "how much each recomputation must save".
 *
 * @param {Array} events - Result of `session.snapshotEvents()`
 * @param {{trigger?:number, keep?:number}} limits
 *   - `trigger`: act only when the count reaches this (**0 = disabled**); must be greater than `keep`
 *   - `keep`: how many images to keep after offloading
 * @returns {{triggered:boolean, plan:object}}
 */
export function planOffloadWithTrigger(events, limits = {}) {
  const trigger = Math.max(0, Math.floor(Number(limits?.trigger) || 0));
  const keep = Math.max(0, Math.floor(Number(limits?.keep) || 0));

  const plan = planOffload(events, { keep });
  // trigger=0 means "off"; keep >= trigger configs are clamped at write time — this is a
  // second safety net
  const triggered = trigger > 0 && trigger > keep && plan.total >= trigger && plan.offloading > 0;
  return { triggered, plan };
}

/**
 * Write the plan into the session and confirm it is persisted.
 *
 * `session.append`'s validation is strict (seq must be a current surface node, indexes
 * strictly increasing, no duplicate offloads), so **write immediately after computing** and
 * do not await anything in between — otherwise the surface changed and the append is rejected.
 *
 * @param {object} session - `agent.session`
 * @param {Array<{seq:number,imageIndexes:number[]}>} targets
 * @param {object|null} sessions - Sessions service used to flush (may be null)
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
export async function applyOffload(session, targets, sessions = null) {
  if (!session?.append) return { ok: false, reason: 'no-session' };
  if (!Array.isArray(targets) || targets.length === 0) return { ok: true, reason: 'nothing-to-do' };
  try {
    session.append('image/offload', { targets });
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e).slice(0, 200) };
  }
  try {
    if (sessions?.flush) await sessions.flush(session);
  } catch {
    /* a failed flush is not a failure: the event is already appended in memory and rides
       along with the next successful flush */
  }
  return { ok: true };
}
