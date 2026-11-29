// Read a unified diff into added and removed lines with their positions in the new file, so a
// cause can point at the line where the pull request touches an event name, flag name or call.

import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';

/**
 * Parse unified diff text.
 * Returns [{ file, line, kind: 'add'|'del', text }]. For 'del' lines, `line` is the line in the
 * new file where the removed text used to be (the next surviving line).
 */
export function parseUnifiedDiff(text) {
  const out = [];
  let file = null;
  let newLine = 0;
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith('+++ ')) {
      const p = raw.slice(4).trim();
      file = p === '/dev/null' ? null : p.replace(/^b\//, '');
      continue;
    }
    if (raw.startsWith('--- ')) continue;
    if (raw.startsWith('diff --git')) {
      file = null;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!file) continue;
    if (raw.startsWith('+')) {
      out.push({ file, line: newLine, kind: 'add', text: raw.slice(1) });
      newLine += 1;
    } else if (raw.startsWith('-')) {
      out.push({ file, line: Math.max(1, newLine), kind: 'del', text: raw.slice(1) });
    } else if (raw.startsWith(' ')) {
      newLine += 1;
    }
  }
  return out;
}

/**
 * Get the pull request's diff.
 *   diffFile: a patch file (used by the benchmark and by people who pipe a diff in)
 *   base:     a git ref to diff against (the Action passes the PR base)
 *   cwd:      the repository
 * Returns [] when there is no git repository or nothing to compare; causes then carry no location.
 */
export function loadDiff({ diffFile, base, cwd }) {
  try {
    if (diffFile) {
      return existsSync(diffFile) ? parseUnifiedDiff(readFileSync(diffFile, 'utf8')) : [];
    }
    const args = ['diff', '--unified=0', '--no-color', '--no-ext-diff'];
    if (base) args.push(`${base}...HEAD`);
    else args.push('HEAD');
    const text = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return parseUnifiedDiff(text);
  } catch {
    return [];
  }
}

/** First diff line matching any of the needles (strings or RegExps), preferring added lines. */
export function findInDiff(lines, needles, { kinds = ['add', 'del'] } = {}) {
  const matches = (text) =>
    needles.some((n) => (n instanceof RegExp ? n.test(text) : n && text.includes(n)));
  // A comment that mentions the name is not the change that broke counting: prefer code lines,
  // and fall back to a comment only when no code line matches.
  const isComment = (text) => /^\s*(\/\/|\/\*|\*|#|<!--)/.test(text);
  for (const kind of kinds) {
    const hit = lines.find((l) => l.kind === kind && matches(l.text) && !isComment(l.text));
    if (hit) return hit;
  }
  for (const kind of kinds) {
    const hit = lines.find((l) => l.kind === kind && matches(l.text));
    if (hit) return hit;
  }
  return null;
}
