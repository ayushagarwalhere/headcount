// Write faults/<id>.patch for every fault in faults.mjs, as unified diffs against the current
// sample app. Each patch is what that fault's pull request would contain. An edit on a file that
// does not exist yet, written as [file, '', contents], adds that file.

import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { FAULTS } from './faults.mjs';

const app = fileURLToPath(new URL('..', import.meta.url));

export function applyEdits(fault, read) {
  const files = new Map();
  for (const [file, find, replace] of fault.edits) {
    const before = files.get(file) ?? read(file) ?? '';
    if (!before.includes(find)) throw new Error(`${fault.id}: text not found in ${file}:\n${find}`);
    files.set(file, before.replace(find, replace));
  }
  return files;
}

export function patchFor(fault) {
  const work = mkdtempSync(join(tmpdir(), 'hc-patch-'));
  try {
    const read = (f) => (existsSync(join(app, f)) ? readFileSync(join(app, f), 'utf8') : null);
    const files = applyEdits(fault, read);
    let patch = `Subject: ${fault.title}\n\n`;
    for (const [file, after] of files) {
      const isNew = read(file) == null;
      const a = join(work, 'a', file);
      const b = join(work, 'b', file);
      mkdirSync(dirname(a), { recursive: true });
      mkdirSync(dirname(b), { recursive: true });
      writeFileSync(a, read(file) ?? '');
      writeFileSync(b, after);
      let out = '';
      try {
        execFileSync('diff', ['-u', '--label', isNew ? '/dev/null' : `a/${file}`, '--label', `b/${file}`, a, b], { encoding: 'utf8' });
      } catch (err) {
        out = err.stdout; // diff exits 1 when files differ
      }
      patch += `diff --git a/${file} b/${file}\n${isNew ? 'new file mode 100644\n' : ''}${out}`;
    }
    return patch;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const fault of FAULTS) {
    writeFileSync(join(app, 'faults', `${fault.id}.patch`), patchFor(fault));
    console.log(`faults/${fault.id}.patch  ${fault.title}`);
  }
}
