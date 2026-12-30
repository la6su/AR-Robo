import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
const out = 'lab/studio';
await mkdir(out, { recursive: true });
await build({
  entryPoints: ['src/studio/app.js', 'src/studio/demo.js'],
  bundle: true,
  minify: true,
  format: 'esm',
  target: 'es2022',
  outdir: out,
  legalComments: 'eof',
  logLevel: 'info',
});
const font = 'node_modules/@fontsource-variable/onest/';
for (const subset of ['latin', 'cyrillic'])
  await copyFile(font + 'files/onest-' + subset + '-wght-normal.woff2', out + '/' + subset + '.woff2');
await copyFile(font + 'LICENSE', out + '/onest-license.txt');
await copyFile('node_modules/lucide/LICENSE', out + '/lucide-license.txt');
await copyFile('node_modules/three/LICENSE', out + '/three-license.txt');
