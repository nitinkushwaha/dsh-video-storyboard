/**
 * Settings-page token: **stable across process restarts**.
 *
 * The old implementation ran randomBytes(32) on every createSettingsPage(). After a host
 * restart the token changed while the already-open browser page still held the old injected
 * one, so the settings form showed "invalid token". Persisting the token under $DSH_HOME
 * lets the next boot keep using it, and an old page can keep saving without a refresh.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const TOKEN_NAME = 'video-settings-token';

export function settingsTokenPath(env = process.env) {
  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  return join(home, TOKEN_NAME);
}

export function settingsToken(env = process.env) {
  const path = settingsTokenPath(env);
  try {
    const raw = readFileSync(path, 'utf8').trim();
    if (/^[a-f0-9]{64}$/i.test(raw)) return raw;
  } catch { /* never created or unreadable; generate below */ }
  const token = randomBytes(32).toString('hex');
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, token + '\n', { mode: 0o600 });
  } catch { /* unwritable: keep the in-process token for this run */ }
  return token;
}
