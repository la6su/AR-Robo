import {
  createElement,
  ArrowUpRight,
  SwitchCamera,
  CodeXml,
  Download,
  Maximize,
  Orbit,
  Pause,
  Play,
  RotateCcw,
  Scan,
  ShieldCheck,
  X,
} from 'lucide';
import { savedRay } from './drawing.js';
import { createView } from './view.js';
import { connectAR } from './ar.js';

const icons = {
  external: ArrowUpRight,
  flip: SwitchCamera,
  code: CodeXml,
  download: Download,
  expand: Maximize,
  rotate: Orbit,
  pause: Pause,
  play: Play,
  reset: RotateCcw,
  scan: Scan,
  shield: ShieldCheck,
  close: X,
};
const $ = (id) => document.getElementById(id);
for (const el of document.querySelectorAll('[data-icon]'))
  el.replaceWith(createElement(icons[el.dataset.icon]));

let messageTimer;
function notify(message) {
  clearTimeout(messageTimer);
  $('notice').textContent = message;
  $('notice').hidden = false;
  messageTimer = setTimeout(() => ($('notice').hidden = true), 4300);
}
function playback(playing) {
  const button = $('play');
  button.title = playing ? 'Pause animation' : 'Play animation';
  button.setAttribute('aria-label', button.title);
  button.replaceChildren(createElement(playing ? Pause : Play));
}
async function launch() {
  const ray = await savedRay('./studio/');
  const view = createView(
    () => {},
    playback,
    () => {}
  );
  view.show(ray);
  $('loading').hidden = true;
  $('play').onclick = view.toggle;
  $('reset').onclick = view.reset;
  const stop = connectAR(view, $, notify, () => $('startAR').focus(), './worker.js');
  const stage = $('stage');
  new MutationObserver(() => {
    const active = stage.classList.contains('ar-mode');
    document.body.classList.toggle('viewing', active);
    for (const other of document.querySelectorAll('header, aside, footer')) other.inert = active;
    if (active) $('mode3').focus({ preventScroll: true });
    else if (stage.contains(document.activeElement)) $('startAR').focus({ preventScroll: true });
  }).observe(stage, { attributeFilter: ['class'] });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') stop();
  });
  for (const id of ['play', 'reset', 'startAR', 'testAR']) $(id).disabled = false;
  // A deep link may start synthetic tracking, never the camera.
  if (new URLSearchParams(location.search).get('demo') === '1') $('testAR').click();
}
launch().catch((error) => {
  console.error(error);
  $('loading').textContent =
    'Ray could not load. Check your connection and WebGL 2 support, then reload.';
});
