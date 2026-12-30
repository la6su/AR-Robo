// Build a standalone project site. Do not copy untracked files from the local lab.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, copyFile, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

export async function buildPages() {
  await mkdir('.work', { recursive: true });
  const dir = join(await mkdtemp('.work/pages-'), 'AR-Robo');
  await mkdir(dir);
  const files = execFileSync('git', ['ls-files', '-z', 'lab'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  for (const file of files) {
    const name = relative('lab', file);
    if (
      !/^(?:studio\/|vendor\/)?[\w.-]+\.(?:html|css|js|json|woff2|wasm|txt|svg|png)$/.test(name) &&
      !/^studio\/thumbs\/[\w-]+\.webp$/.test(name)
    )
      continue;
    const dest = join(
      dir,
      name === 'index.html' ? 'tracker.html' : name === 'demo.html' ? 'index.html' : name
    );
    await mkdir(dirname(dest), { recursive: true });
    if (name === 'demo.html') {
      const html = await readFile(file, 'utf8');
      await writeFile(
        dest,
        html.replace('./index.html?partial=1', './tracker.html?partial=1').replace('./demo.html', './')
      );
    } else if (name === 'studio/index.html') {
      const html = await readFile(file, 'utf8');
      await writeFile(dest, html.replace('<html ', '<html data-static '));
    } else {
      await copyFile(file, dest);
    }
  }
  await writeFile(join(dir, '.nojekyll'), '');
  return dir;
}

if (import.meta.filename === process.argv[1]) console.log(await buildPages());
