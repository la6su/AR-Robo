import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { mkdir } from 'node:fs/promises';

// GET_CUR can retain the programmed manual register under AE. Only use
// the mode bit to classify automatic periods, and verify both ends.
export function validExposure(browser, data) {
  const expected = { safari: 'ABBA', yandex: 'BAAB' }[browser];
  if (
    !expected ||
    data?.order !== expected ||
    data.restored?.mode !== 8 ||
    data.checks?.length !== expected.length ||
    data.checks[0]?.before?.mode !== 8
  )
    return false;
  const target = data.checks[expected.indexOf('B')]?.set?.ms;
  if (![8.3, 12.5].includes(target)) return false;
  return data.checks.every(
    (check, i) =>
      check?.mode === expected[i] &&
      [check.set, check.start, check.end].every((v) =>
        check.mode === 'A' ? v?.mode === 8 : v?.mode === 1 && v.ms === target
      )
  );
}

export async function buildExposure() {
  await mkdir('.work/studio', { recursive: true });
  await promisify(execFile)('clang', [
    '-fobjc-arc',
    '-Wall',
    '-O2',
    '-framework',
    'Foundation',
    '-framework',
    'IOKit',
    'scripts/studio/zet-uvc.m',
    '-o',
    '.work/studio/zet-uvc',
  ]);
}

// Scope the helper to one live ZET stream. The browser can only advance the
// preselected test order, never supply USB requests or select another device.
export function exposureBench(browser) {
  const order = browser === 'safari' ? 'ABBA' : 'BAAB';
  const checks = [];
  let helper,
    lines,
    exited,
    active,
    slower = false,
    next = 0;
  async function send(command) {
    if (!helper) {
      helper = spawn('.work/studio/zet-uvc', ['bench'], { stdio: ['pipe', 'pipe', 'inherit'] });
      helper.stdin.on('error', () => {});
      lines = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
      exited = new Promise((resolve) => helper.once('close', resolve));
    }
    helper.stdin.write(command);
    const line = await lines.next();
    if (line.done) throw Error('Нет подтверждения режима выдержки ZET');
    const result = JSON.parse(line.value);
    return { mode: result.mode, ms: result.units / 10 };
  }
  async function advance(action) {
    if (action === 'begin' && !active && next < order.length) {
      const mode = order[next++];
      const before = await send('?');
      active = { mode, before };
      checks.push(active);
      active.set = await send(mode === 'B' && slower ? 'C' : mode);
    } else if (
      action === 'relax' &&
      active?.mode === 'B' &&
      !slower &&
      !checks.some((c) => c.mode === 'B' && c.end)
    ) {
      slower = true;
      active.trial = active.set;
      active.set = await send('C');
    } else if (action === 'start' && active && !active.start) active.start = await send('?');
    else if (action === 'end' && active?.start && !active.end) active.end = await send('?');
    else throw Error('Неверная последовательность проверки выдержки');
    const check = active.end ?? active.start ?? active.set;
    if (check.mode !== (active.mode === 'A' ? 8 : 1) || (check.mode === 1 && check.ms !== active.set.ms))
      throw Error('Камера изменила режим выдержки');
    console.log('ZET', next, active.mode, action, check);
    if (action === 'end') active = null;
    return check;
  }
  async function close() {
    if (!helper) return;
    try {
      const restored = await send('A');
      console.log('Restored', restored);
      if (restored.mode !== 8 || restored.ms !== checks[0]?.before.ms)
        throw Error('Проверьте восстановление исходных параметров ZET');
      return { order, checks, restored };
    } finally {
      helper.stdin.end('Q');
      if ((await exited) !== 0) throw Error('Проверьте возврат автоматической выдержки ZET');
    }
  }
  return { advance, close, order };
}
