import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage();
  page.on('pageerror', console.error);
  page.on('console', (m) => {
    if (m.type() === 'error') console.error(m.text());
  });
  await page.goto('http://127.0.0.1:8079/studio/?renderThumbs');
  await page.waitForFunction(() => window.previewsDone);
  const images = await page.evaluate(() => window.previews);
  await mkdir('lab/studio/thumbs', { recursive: true });
  for (const [id, url] of Object.entries(images)) {
    if (!/^[a-z]+$/.test(id) || !url.startsWith('data:image/webp;base64,')) throw Error('bad thumbnail');
    await writeFile('lab/studio/thumbs/' + id + '.webp', Buffer.from(url.split(',')[1], 'base64'));
  }
} finally {
  await browser.close();
}
