import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const from = join(root, 'node_modules/@sapphi-red/web-noise-suppressor');
const to = join(root, 'public/vendor/noise');

const files = [
  ['dist/index.js', 'index.js'],
  ['dist/rnnoise/workletProcessor.js', 'rnnoise-worklet.js'],
  ['dist/rnnoise.wasm', 'rnnoise.wasm'],
  ['dist/rnnoise_simd.wasm', 'rnnoise_simd.wasm'],
  ['LICENSE', 'LICENSE'],
];

const stripSourceMap = (text) => text.replace(/\n\/\/# sourceMappingURL=\S*\s*$/, '\n');

for (const [src, dest] of files) {
  const target = join(to, dest);
  mkdirSync(dirname(target), { recursive: true });
  const data = readFileSync(join(from, src));
  writeFileSync(target, src.endsWith('.js') ? stripSourceMap(data.toString()) : data);
  console.log(`vendor ${dest}`);
}
