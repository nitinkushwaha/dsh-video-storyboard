/**
 * Minimal argument parser: `--k v` pairs and bare positionals. Zero deps, just enough.
 *
 * `$unknown` collects option names **missing from the defaults table** — unknown flags
 * are accepted as-is, but callers must be able to see them: 0.6 removed
 * `--cells` / `--sheets` / `--need`, while old commands are still out there; silently
 * ignoring them makes people think "the flag took effect, just with no visible effect".
 */
export function args(argv, defaults = {}) {
  const out = { ...defaults, _: [] };
  const unknown = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      if (!(key in defaults)) unknown.push(key);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i += 1; }
    } else {
      out._.push(token);
    }
  }
  out.$unknown = unknown;
  return out;
}
