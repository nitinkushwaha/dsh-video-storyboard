/**
 * http-input.js — the HTTP parameters remote frame extraction / probing must carry.
 *
 * Bilibili's CDN answers a **missing User-Agent with an immediate 403** (measured), and it
 * also validates Referer; both must come before `-i`. Local paths produce no extra
 * parameters — headers must not be pushed onto every call, or ffmpeg starts failing in
 * ways beyond "unknown option".
 *
 * A standalone module (no dependencies) exists so both `probe.js` and `sheet.js` can use it
 * without importing each other: probing (ffprobe / cropdetect) and frame extraction
 * (ffmpeg) need **the same** headers, and a copied set drifts sooner or later.
 */

/**
 * @param {string} input Input path or URL (only http(s) produces arguments)
 * @param {{userAgent?:string, referer?:string}|null} http
 * @returns {string[]} Argument array ready to spread into argv
 */
export function httpInputArgs(input, http) {
  if (!http || !/^https?:\/\//i.test(String(input))) return [];
  const args = [];
  if (http.userAgent) args.push('-user_agent', http.userAgent);
  if (http.referer) args.push('-referer', http.referer);
  return args;
}