/**
 * settings/page.js - reads the sibling page.html.
 *
 * HTML lives in its own file to avoid embedding a large scripted template inside JS:
 * backticks and dollar-braces in the template clash easily with the plugin source's own
 * strings. At runtime the page fetches paths from /state; no data is pre-baked.
 */

import { readFileSync } from 'node:fs';

const PAGE = readFileSync(new URL('./page.html', import.meta.url), 'utf8');

export function settingsPage() {
  return PAGE;
}
