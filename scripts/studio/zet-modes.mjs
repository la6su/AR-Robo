// Measure presentation timestamps before any scaling, JPEG conversion or browser work.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFile } from 'node:fs/promises';
import { nativeBinary, summarizeTimes as summary } from './zet-macos.mjs';

const run = promisify(execFile);
const device = 'ZET USB WEBCAM';
const started = new Date();
const native = process.argv.includes('--native');
const binary = native ? await nativeBinary() : null;
const destination =
  'results/studio/rigged/modes-' + (native ? 'native-' : 'ffmpeg-') + started.getTime() + '.json';
const rows = [];
const modes = native ? JSON.parse((await run(binary, [])).stdout) : null;
const version = (await run('ffmpeg', ['-version'])).stdout.split('\n')[0];
async function ffmpegMode(size, pixel, fps = 30) {
  const { stdout, stderr } = await run(
    'ffmpeg',
    [
      '-hide_banner',
      '-nostdin',
      '-nostats',
      '-loglevel',
      'info',
      '-f',
      'avfoundation',
      '-framerate',
      String(fps),
      '-video_size',
      size,
      '-pixel_format',
      pixel,
      '-i',
      device + ':none',
      '-an',
      '-t',
      '4',
      '-c:v',
      'copy',
      '-f',
      'framecrc',
      '-',
    ],
    { timeout: 14000, killSignal: 'SIGKILL' }
  );
  const header = stderr
    .split('Stream mapping:')[0]
    .split('\n')
    .find((l) => l.includes('Video:'));
  const timebase = stdout.match(/#tb 0: (\d+)\/(\d+)/);
  const packets = stdout
    .split('\n')
    .filter((l) => l.startsWith('0,'))
    .map((l) => l.split(',').map((x) => x.trim()));
  const pts = packets.map(
    (fields) => (Number(fields[2]) * 1000 * Number(timebase[1])) / Number(timebase[2])
  );
  return {
    size,
    pixel,
    requestedFps: fps,
    header: header?.trim(),
    sizeReceived: stdout.match(/#dimensions 0: (\d+x\d+)/)?.[1],
    fallback: /falling back|overrid/i.test(stderr),
    warnings: stderr
      .split('\n')
      .filter((l) => /falling back|overrid/i.test(l))
      .map((l) => l.slice(l.indexOf(']') + 1).trim()),
    identicalNeighbors: packets.slice(1).filter((p, i) => p[5] === packets[i][5]).length,
    pts,
    ...summary(pts),
  };
}
const plan = native
  ? modes.formats.map((m) => [m.format, Math.round(Math.max(...m.fps.map((range) => range[1])))])
  : [
      ['1280x720', 'uyvy422'],
      ['1280x720', 'nv12'],
      ['1280x720', 'yuyv422'],
      ['1920x1080', 'nv12'],
      ['1024x576', 'nv12'],
      ['800x600', 'nv12'],
      ['640x480', 'nv12'],
      ['640x480', 'uyvy422'],
      ['320x240', 'uyvy422'],
      ['1280x720', 'nv12', 25],
      ['1280x720', 'uyvy422', 10],
    ];
for (const params of plan) {
  try {
    let r;
    if (native) {
      r = JSON.parse(
        (await run(binary, ['probe', ...params.map(String)], { timeout: 14000, killSignal: 'SIGKILL' }))
          .stdout
      );
      if (r.requested !== r.active || r.output !== r.active)
        throw Error('Mode was reset to ' + r.active + ' / ' + r.output);
      Object.assign(r, summary(r.pts), { delivery: summary(r.arrival) });
    } else r = await ffmpegMode(...params);
    rows.push(r);
    console.log(
      ...params,
      '=>',
      r.active || r.sizeReceived,
      r.fps.toFixed(2),
      'fps p95',
      r.p95Ms.toFixed(1),
      r.fallback ? 'fallback' : '',
      r.identicalNeighbors,
      'repeats'
    );
  } catch (e) {
    const error = (e.stderr || e.message).slice(-600);
    rows.push({ params, error });
    console.log(params, error);
    if (/not authorized|not found|permission denied/i.test(error)) break;
  }
}
await writeFile(
  destination,
  JSON.stringify({ device, started, version, native, modes, rows }, null, 2) + '\n',
  { flag: 'wx' }
);
console.log(destination);
if (rows.some((r) => r.error)) process.exitCode = 1;
