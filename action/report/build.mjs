// Build the banding wheel bundle once: three.js r170 (tree-shaken) plus the scene code, as one
// IIFE that report.html and the landing page inline. The output is committed; the Action never
// runs this. Usage: npm run build (in action/report).

import { build } from 'esbuild';
import { readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const out = new URL('./assets/wheel.iife.js', import.meta.url);
const threeLicense = readFileSync(new URL('./node_modules/three/LICENSE', import.meta.url), 'utf8').trim();
const threeVersion = JSON.parse(readFileSync(new URL('./node_modules/three/package.json', import.meta.url), 'utf8')).version;

await build({
  entryPoints: [new URL('./scene/index.mjs', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')],
  bundle: true,
  minify: true,
  format: 'iife',
  globalName: 'HeadcountWheel',
  target: ['es2020'],
  legalComments: 'none',
  banner: { js: `/* Headcount banding wheel. Includes three.js ${threeVersion}:\n${threeLicense}\n*/` },
  outfile: out.pathname.replace(/^\/([A-Za-z]:)/, '$1'),
});
const size = statSync(out).size;
const gz = gzipSync(readFileSync(out)).length;
console.log(`assets/wheel.iife.js  ${(size / 1024).toFixed(1)} KB minified, ${(gz / 1024).toFixed(1)} KB gzipped`);
