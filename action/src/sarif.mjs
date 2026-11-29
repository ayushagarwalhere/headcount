// `headcount lint --format sarif`: the lint result as SARIF 2.1.0, for GitHub code scanning
// (github/codeql-action/upload-sarif) and any other SARIF viewer.

import { readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { RULES } from './lint.mjs';

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
})();

const HELP_URI = 'https://github.com/ayushagarwalhere/headcount/blob/main/docs/lint.md';
export const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

/**
 * SARIF for a lint result. Paths are relative to the repository root: GITHUB_WORKSPACE when set
 * (lint may run in a subfolder), else the folder lint read.
 */
export function lintSarif(r, { workspace = process.env.GITHUB_WORKSPACE } = {}) {
  const ids = Object.keys(RULES);
  const rules = ids.map((id) => ({
    id,
    name: id.replace(/(^|-)([a-z])/g, (_, __, ch) => ch.toUpperCase()),
    shortDescription: { text: RULES[id] },
    helpUri: HELP_URI,
    properties: { tags: ['flagsmith', 'experiment'] },
  }));
  const root = workspace ? resolve(workspace) : resolve(r.cwd ?? '.');
  const uri = (file, fromDiff) => {
    // Diff paths are already repository-relative; locations are relative to the folder lint read.
    if (fromDiff || !r.cwd) return file.replace(/\\/g, '/');
    return relative(root, resolve(r.cwd, file)).split(sep).join('/');
  };
  const results = r.findings.map((f) => {
    const at = f.change ?? f.location;
    const result = {
      ruleId: f.rule,
      ruleIndex: Math.max(0, ids.indexOf(f.rule)),
      level: f.level === 'error' ? 'error' : 'warning',
      message: { text: f.causeTitle ? `${f.message} Likely cause (Flagsmith troubleshooting list): ${f.causeTitle}.` : f.message },
    };
    if (at?.file) {
      result.locations = [
        {
          physicalLocation: {
            artifactLocation: { uri: uri(at.file, Boolean(f.change)), uriBaseId: '%SRCROOT%' },
            region: { startLine: Math.max(1, at.line ?? 1) },
          },
        },
      ];
    }
    if (f.cause) result.properties = { cause: f.cause };
    return result;
  });
  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: { driver: { name: 'headcount-lint', informationUri: 'https://github.com/ayushagarwalhere/headcount', version: VERSION, semanticVersion: VERSION, rules } },
        automationDetails: { id: 'headcount-lint/' },
        results,
        properties: { sourceOnly: Boolean(r.sourceOnly), files: r.files?.length ?? 0 },
      },
    ],
  };
}
