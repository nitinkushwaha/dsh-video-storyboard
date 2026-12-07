/**
 * url.js — link validation, allowlist, and normalization. **Zero-dependency leaf**, safe
 * for anyone to import.
 *
 * Split out of fetch.js: both `direct-url.js` and `fetch.js` need it, and keeping it on
 * either side would create a cycle. The three functions look trivial, but every rule has
 * an incident behind it (see the per-function comments), so they deserve a file of their
 * own — changing rules here means changing "what counts as the same video", which should
 * not be buried in stream-fetching code.
 */

/** Is this an http(s) URL? Everything else (including file:// and bare paths) is treated as a local file. */
export function isHttpUrl(value) {
  if (typeof value !== 'string') return false;
  if (!/^https?:\/\//i.test(value.trim())) return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** Private/reserved ranges: v4 as [base, prefix length]; v6 judged separately (see `v6IsPrivate`). */
const V4_BLOCKS = [
  [0x00000000, 8],    // 0.0.0.0/8      "this network"
  [0x0a000000, 8],    // 10.0.0.0/8
  [0x64400000, 10],   // 100.64.0.0/10  CGNAT
  [0x7f000000, 8],    // 127.0.0.0/8
  [0xa9fe0000, 16],   // 169.254.0.0/16 link-local + cloud metadata
  [0xac100000, 12],   // 172.16.0.0/12
  [0xc0000000, 24],   // 192.0.0.0/24
  [0xc0000200, 24],   // 192.0.2.0/24   TEST-NET-1
  [0xc0586300, 24],   // 192.88.99.0/24 6to4 relay
  [0xc0a80000, 16],   // 192.168.0.0/16
  [0xc6120000, 15],   // 198.18.0.0/15  benchmarking range
  [0xc6336400, 24],   // 198.51.100.0/24 TEST-NET-2
  [0xcb007100, 24],   // 203.0.113.0/24 TEST-NET-3
  [0xe0000000, 4],    // 224.0.0.0/4    multicast
  [0xf0000000, 4],    // 240.0.0.0/4    reserved + broadcast
];

/** Single-label hostnames (`nas`, `router`, `intranet`) can only resolve to an intranet — the public internet has no such names. */
const PRIVATE_NAME = [
  /^localhost$/i,
  /\.localhost$/i,
  /\.local$/i,
  /\.internal$/i,
  /\.home\.arpa$/i,
];

/**
 * Normalize a hostname: strip brackets and **trailing dots** (`localhost.` is legal syntax,
 * and also a bypass). Lowercase before judging, otherwise `LOCALHOST` slips through.
 */
export function normalizeHost(hostname) {
  return String(hostname).trim().toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function v4IsPrivate(ip) {
  const n = ip.split('.').reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
  return V4_BLOCKS.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)));
}

/**
 * Expand things like `::ffff:7f00:1` into 8 16-bit groups; a dotted tail
 * (`::ffff:127.0.0.1`) is accepted too.
 *
 * ⚠️ The dotted tail always lands in the **last two groups**. `[::ffff:127.0.0.1]` passed
 * through a URL is WHATWG-normalized to `[::ffff:7f00:1]`, so the link path never exposes
 * this ordering problem; but the raw AAAA from `dns.lookup()` comes back dotted
 * (`family:6, address:'::ffff:127.0.0.1'`) — that is the **resolution layer**, exactly
 * where this must block, so the ordering has to be right.
 */
function expandV6(raw) {
  let ip = String(raw).replace(/^\[|\]$/g, '');
  const tail = ip.match(/(\d+\.\d+\.\d+\.\d+)$/);
  let tailGroups = [];
  if (tail) {
    const oct = tail[1].split('.').map(Number);
    if (!oct.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return null;
    tailGroups = [(oct[0] << 8) | oct[1], (oct[2] << 8) | oct[3]];
    // After removing the dotted segment one trailing colon remains; it belongs to `::`, not a separator
    ip = ip.slice(0, -tail[1].length).replace(/:$/, '');
  }
  const parts = ip.split('::');
  if (parts.length > 2) return null; // more than one `::` is invalid syntax
  const [head, rest] = parts;
  const toGroups = (s) => s.split(':').filter(Boolean)
    .map((g) => (/^[0-9a-f]{1,4}$/i.test(g) ? parseInt(g, 16) : NaN));
  const left = head ? toGroups(head) : [];
  const right = rest === undefined ? [] : toGroups(rest);
  if ([...left, ...right].some((n) => Number.isNaN(n))) return null;
  if (rest === undefined) {
    // No `::`: the group count must fill exactly 8 (dotted tail counts as two groups)
    return left.length + tailGroups.length === 8 ? [...left, ...tailGroups] : null;
  }
  const fill = 8 - left.length - right.length - tailGroups.length;
  if (fill < 0) return null;
  return [...left, ...Array(fill).fill(0), ...right, ...tailGroups];
}

/**
 * v6 private criteria: `::`, `::1`, fe80::/10, fc00::/7, plus **IPv4-mapped/compatible
 * addresses**. The last one starred in this round's incident: `http://[::ffff:127.0.0.1]/`
 * has hostname `[::ffff:7f00:1]`, which the regex allowlist reads as an ordinary v6, so
 * loopback slipped through (AploSec 2026-12-03 report).
 */
function v6IsPrivate(raw) {
  const g = expandV6(raw);
  if (!g) return false;
  if (g.every((x) => x === 0)) return true;                       // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if ((g[0] & 0xffc0) === 0xfe80) return true;                    // fe80::/10 link-local
  if ((g[0] & 0xfe00) === 0xfc00) return true;                    // fc00::/7 ULA
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
    // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible)
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return v4IsPrivate(v4);
  }
  // 64:ff9b::/96 (NAT64) and 2002::/16 (6to4): the address embeds a v4 segment; if that
  // embedded v4 is private, reject it too
  if (g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    return v4IsPrivate(`${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`);
  }
  if (g[0] === 0x2002) {
    return v4IsPrivate(`${g[1] >> 8}.${g[1] & 0xff}.${g[2] >> 8}.${g[2] & 0xff}`);
  }
  return false;
}

/** Is a literal address private (handles v4 / v6; anything not an IP is false). */
export function isPrivateAddress(raw) {
  const host = normalizeHost(raw);
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return v4IsPrivate(host);
  if (/:/.test(host)) return v6IsPrivate(host);
  return false;
}

function hostIsPrivateLiteral(hostname) {
  const host = normalizeHost(hostname);
  if (!host) return true;
  if (isPrivateAddress(host)) return true;
  if (PRIVATE_NAME.some((re) => re.test(host))) return true;
  // No dot and not an IP ⇒ single-label intranet name
  if (!host.includes('.') && !/:/.test(host)) return true;
  return false;
}

/**
 * Allowed links: http(s) only, and **private addresses are refused**.
 * The reason is not fastidiousness — yt-dlp hands the URL to ffmpeg, and one
 * 169.254.169.254 is enough to read cloud metadata.
 *
 * This checks the **literal** only (sync, no IO). Hostnames that resolve to a private
 * address (`nas.example.com → 10.0.0.5`) need `assertFetchableUrlResolved`; the async
 * version is what truly request-sending call sites must use.
 */
export function assertFetchableUrl(raw) {
  const value = String(raw).trim();
  if (!isHttpUrl(value)) {
    throw new Error('only http(s) links are fetched; for a local file pass the path directly');
  }
  const { hostname } = new URL(value);
  if (hostIsPrivateLiteral(hostname)) {
    throw new Error(`refusing to fetch a private/loopback host: ${hostname}`);
  }
  return value;
}

/**
 * Same as above, but **resolves the hostname and judges that too**.
 *
 * Why this version must exist: the literal check cannot catch `http://evil.example/`
 * (an A record pointing at 127.0.0.1). Anything handed to yt-dlp must go through here —
 * otherwise "the guard is active" is an illusion.
 *
 * Residual risk (documented in SECURITY.md): DNS rebinding (public at resolution time,
 * private at connection time) and the 30x redirects yt-dlp follows on its own are invisible
 * to this layer. Closing them fully means filtering at the connection layer — cost far
 * above benefit.
 */
export async function assertFetchableUrlResolved(raw, { lookup } = {}) {
  const value = assertFetchableUrl(raw);
  const { hostname } = new URL(value);
  const host = normalizeHost(hostname);
  if (isPrivateAddress(host)) return value;

  const resolve = lookup ?? (await import('node:dns')).promises.lookup;
  let addrs;
  try {
    addrs = await resolve(host, { all: true, verbatim: true });
  } catch {
    return value; // unresolvable ⇒ the handshake would fail too; let yt-dlp report the
                  // original error instead of inventing a fake one here
  }
  for (const a of Array.isArray(addrs) ? addrs : [addrs]) {
    if (a?.address && isPrivateAddress(a.address)) {
      throw new Error(`refusing to fetch ${host}: it resolves to a private host (${a.address})`);
    }
  }
  return value;
}

/**
 * Normalize a URL for use as a cache key.
 * Drops off-site tracking params (Bilibili appends a long spm_id_from tail), but **keeps
 * `p`** (the part number) — otherwise different parts would collide on one key.
 */
export function normalizeUrl(raw) {
  try {
    const url = new URL(String(raw).trim());
    url.hash = '';
    const drop = [];
    for (const key of url.searchParams.keys()) {
      if (/^(spm_id_from|vd_source|share_source|share_medium|share_plat|share_tag|timestamp|unique_k|from_source|from_spmid|bbid|ts)$/i.test(key)) {
        drop.push(key);
      }
    }
    for (const key of drop) url.searchParams.delete(key);
    url.hostname = url.hostname.toLowerCase();
    return url.toString();
  } catch {
    return String(raw).trim();
  }
}
