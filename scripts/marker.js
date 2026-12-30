import { bits } from '../lab/fixtures.js';
import { writeFileSync } from 'node:fs';
const path = bits
  .flatMap((row, y) =>
    row.split('').map((b, x) => (b === '1' ? 'M' + (x + 2) + ' ' + (y + 2) + 'h1v1h-1z' : ''))
  )
  .join('');
writeFileSync(
  new URL('../lab/tag36h11-0.svg', import.meta.url),
  '<svg xmlns="http://www.w3.org/2000/svg" width="120mm" height="120mm" viewBox="0 0 12 12">\n' +
    '  <title>AR-Robo · AprilTag 36h11 · ID 0 · 80 mm</title>\n' +
    '  <rect width="12" height="12" fill="white"/>\n  <path fill="black" shape-rendering="crispEdges" d="' +
    path +
    '"/>\n</svg>\n'
);
