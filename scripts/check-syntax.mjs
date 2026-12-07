// Cross-platform syntax check: the batch version of `node --check`.
//
// Why not a bash for loop: on Windows npm runs scripts through cmd.exe, where the POSIX
// syntax `for f in src/*.js; do ... done` fails outright, making `npm run check`
// effectively unusable on Windows.
import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

const DIRS = ['src', 'lib', 'bin', 'scripts', 'examples'];
const EXT = /\.(mjs|js)$/;

// **Must recurse**: without scanning subdirectories like src/tools/, you leave yourself a
// hole where "syntax is broken but check still passes".
async function walk(dir) {
  let entries = [];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p));
    else if (e.isFile() && EXT.test(e.name)) out.push(p);
  }
  return out;
}

const files = [];
for (const dir of DIRS) files.push(...await walk(dir));

if (files.length === 0) {
  console.error('check: no source files found (run from the repo root)');
  process.exit(1);
}

const failures = [];
for (const file of files.sort()) {
  try {
    await run(process.execPath, ['--check', file]);
  } catch (err) {
    failures.push({ file, message: (err.stderr || err.message || '').trim() });
  }
}

if (failures.length > 0) {
  for (const f of failures) console.error(`✗ ${f.file}\n${f.message}\n`);
  console.error(`check: ${failures.length} of ${files.length} file(s) failed`);
  process.exit(1);
}

console.log(`check: ${files.length} file(s) ok`);
