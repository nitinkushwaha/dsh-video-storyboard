#!/usr/bin/env node
/**
 * install-dev — syncs this package into the DSH desktop profile (for development) and
 * registers it as a bundle.
 *
 *   node scripts/install-dev.mjs            # install / sync
 *   node scripts/install-dev.mjs --remove   # uninstall (restores package.json)
 *   node scripts/install-dev.mjs --check    # report the current state only, change nothing
 *
 * Why this is done manually: the desktop profile is managed exclusively by the Electron
 * application, so `dsh plugin --profile desktop ...` gets rejected ("managed exclusively
 * by the Electron application").
 *
 * Why copy instead of symlink: Node resolves bare package names (`@deepseek-ai/dsh-tools`)
 * through the real path; a symlink would send it walking up from the source directory and
 * miss the host's packages. Copying into the profile's node_modules makes the resolution
 * chain profiles/desktop/node_modules → profiles/node_modules.
 */

import { cp, readFile, writeFile, rm, readdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const HERE = dirname(dirname(fileURLToPath(import.meta.url)));
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh');
const PROFILE = process.env.DSH_PROFILE || 'desktop';
const PROFILE_DIR = join(DSH_HOME, 'profiles', PROFILE);
const TARGET = join(PROFILE_DIR, 'node_modules', 'dsh-video-storyboard');
const PKG_NAME = 'dsh-video-storyboard';
// `.tmp` must be skipped: it holds debug output and a throwaway Edge profile (cp fails
// outright when the Cookies file is locked)
/**
 * What stays out of the copy.
 *
 * ⚠️ Real incident 2026-11-23: `bench/` (249M benchmark cache) + `.tmp-textgap` (93M)
 * + `.tmp-probe-text` (35M) + `out-packed` (26M) all got copied into the profile, making
 * the copy 423M; DSH was open at the time and HMR was watching that directory, reading
 * half-written files mid-copy → the plugin showed "Run failed" in settings. **Nothing at
 * runtime imports bench/** (`src` has zero `bench/` references), so skipping it is pure gain.
 *
 * Rule: a few explicitly listed large directories + everything dot-prefixed (.git/
 * .workbuddy/.tmp* and friends must not leak out).
 */
const SKIP = new Set(['node_modules', 'test', 'bench', 'out-packed']);
const skipName = (name) => SKIP.has(name) || name.startsWith('.');

const mode = process.argv.includes('--remove') ? 'remove'
  : process.argv.includes('--check') ? 'check' : 'install';

if (!existsSync(PROFILE_DIR)) {
  console.error(`profile not found: ${PROFILE_DIR}`);
  process.exit(2);
}
const pkgPath = join(PROFILE_DIR, 'package.json');
const backupGlob = `package.json.bak-`;   // the first install leaves one behind

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function patchProfile({ add }) {
  const pkg = await readJson(pkgPath);
  const bundles = pkg.dsh?.profile?.bundles ?? [];
  const hasDep = Object.hasOwn(pkg.dependencies ?? {}, PKG_NAME);

  if (add) {
    if (!hasDep) {
      const backup = join(PROFILE_DIR, `${backupGlob}${new Date().toISOString().replace(/[:.]/g, '-')}-preinstall`);
      await writeFile(backup, await readFile(pkgPath), 'utf8');
  console.log(`backed up package.json → ${backup}`);
    }
    pkg.dependencies = { ...(pkg.dependencies ?? {}), [PKG_NAME]: `file:${HERE.replace(/\\/g, '/')}` };
    if (!bundles.includes(PKG_NAME)) pkg.dsh.profile.bundles = [...bundles, PKG_NAME];
  } else {
    if (pkg.dependencies) delete pkg.dependencies[PKG_NAME];
    if (pkg.dsh?.profile?.bundles) {
      pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => b !== PKG_NAME);
    }
  }
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

async function syncFiles() {
  await rm(TARGET, { recursive: true, force: true });
  await cp(HERE, TARGET, {
    recursive: true,
    filter: (src) => !skipName(src.split(/[\\/]/).pop()),
  });
}

async function report() {
  const installed = existsSync(TARGET);
  const pkg = await readJson(pkgPath);
  const registered = (pkg.dsh?.profile?.bundles ?? []).includes(PKG_NAME);
  const dep = pkg.dependencies?.[PKG_NAME] ?? null;
  console.log(`profile      : ${PROFILE_DIR}`);
  console.log(`node_modules : ${installed ? 'installed' : 'not installed'}  ${TARGET}`);
  console.log(`bundle reg   : ${registered ? 'yes' : 'no'}`);
  console.log(`dependencies : ${dep ?? 'none'}`);
  return { installed, registered, dep };
}

if (mode === 'check') {
  await report();
  process.exit(0);
}

if (mode === 'remove') {
  await rm(TARGET, { recursive: true, force: true });
  await patchProfile({ add: false });
  console.log('Uninstalled. Takes effect after restarting DSH (the tool disappears).');
  await report();
  process.exit(0);
}

await syncFiles();
await patchProfile({ add: true });
await report();
console.log('\nDone. Takes effect after restarting DSH Desktop (the plugin tree is assembled at process start).');
