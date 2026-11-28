// Bundle the shelf scene (three.js r170, tree-shaken) into public/scene/shelf.js, committed.
// The shop serves it as a static file; it is only imported on the shop view, never under test
// automation and never on checkout. Usage: npm install && npm run build (in scene-src).
import { build } from 'esbuild';
import { readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const p = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const lic = readFileSync(p('./node_modules/three/LICENSE'), 'utf8').trim();
await build({
  entryPoints: [p('./shelf.mjs')],
  bundle: true,
  minify: true,
  format: 'esm',
  target: ['es2020'],
  external: ['/lib/forms.mjs'],
  legalComments: 'none',
  banner: { js: `/* Kiln & Co. shelf scene. Includes three.js 0.170.0:\n${lic}\n*/` },
  outfile: p('../public/scene/shelf.js'),
});
const out = p('../public/scene/shelf.js');
console.log(`public/scene/shelf.js ${(statSync(out).size / 1024).toFixed(1)} KB minified, ${(gzipSync(readFileSync(out)).length / 1024).toFixed(1)} KB gzipped`);
