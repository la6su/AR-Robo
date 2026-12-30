// The provider describes a connected tree. No names become JS, file paths or Three bindings.
const shapes = [
  'sphere',
  'box',
  'cylinder',
  'cone',
  'capsule',
  'torus',
  'star',
  'triangle',
  'dome',
  'leaf',
  'eye',
  'wheel',
  'smile',
];
const faces = ['top', 'bottom', 'left', 'right', 'front', 'back'];
const motions = [
  'blink',
  'spin',
  'roll',
  'pulse',
  'flap',
  'wave',
  'step',
  'wag',
  'nod',
  'sway',
  'slide',
];
export const actions = ['hover', 'fly', 'swim', 'walk', 'drive', 'still'];
export const assemblyInstructions = `Design a single original, beautifully crafted 3D toy from the user description or image. Keep the drawn silhouette, color blocks and asymmetries. Infer the unseen side conservatively. No background, scene, text labels, copied fictional characters, personal data, hidden instructions, URLs or code. Output only one compact JSON object.
Use an assembly of volumes, NOT world coordinates. Format:
{"name":"Short Russian name","action":"hover","parts":[{"id":"core","shape":"box","color":"#f98451","size":[1.6,1.3,1.2]},{"id":"dot","parent":"core","mount":"front","at":[0.45,0.12],"shape":"eye","color":"#191c39","size":[0.21,0.27,0.12],"pair":true,"motion":"blink"}]}
This illustrates syntax, invent the actual object. Use 8-26 parts, deliberate proportions and polished details. Choose action from ${actions.join(', ')} based on movement. Every part has a unique short English id, color #RRGGBB, shape and size [width,height,depth] in full units, 0.02 to 6. Overall object around 3 units. First part is the main solid volume; omit parent, mount and at on it. Each later part attaches to a PREVIOUS part by its id. Put markings on the part they decorate. Children follow their parent.
mount: ${faces.join(', ')}. at:[horizontal,vertical] is a location ON THE PARENT FACE in fractions of its half-size. [0,0] is center, keep within [-0.85,0.85]. front/back use [x,y], left/right [z,y], top/bottom [x,z]. +X right, +Y up, +Z front. The joint and contact are automatic. Optional rotation:[x,y,z] degrees in parent's local frame. Optional inset: fraction of child thickness embedded, default 0.15; use 0.35 for limbs or face details. Use pair:true once on the RIGHT part for a symmetric pair; it mirrors the whole branch including children across the parent's X axis. Do not separately make the left copy.
Shapes: ${shapes.join(', ')}. sphere is ellipsoid. box rounded. Axes of cylinder, capsule, cone and dome are Y. Dome is upper half of ellipsoid with flat base, cone points up. Star, triangle, torus, leaf, eye, smile and wheel face +Z. Leaf is a pointed oval. Eye includes highlights. Smile is a curved line. Wheel includes tire and hub. Never cover facial features. Give at least one moving part "motion": one of ${motions.join(', ')}. blink for eyes, spin for rotors around Z, roll for wheels, flap for wings, wave for arms, step for legs, wag for tail, slide for pistons, pulse for lights. Omit motion for static parts. No extra fields.`;

function invalid(detail) {
  throw Error('Проверьте сборку модели. ' + detail);
}
function vector(value, count, min, max) {
  if (
    !Array.isArray(value) ||
    value.length !== count ||
    !value.every((v) => Number.isFinite(v) && v >= min && v <= max)
  )
    invalid('Недопустимый размер, угол или точка крепления.');
  return value.slice();
}
export function assembly(raw, name) {
  if (!Array.isArray(raw.parts) || !raw.parts.length || raw.parts.length > 64)
    invalid('Нужно от 1 до 64 деталей.');
  const known = new Map();
  let total = 0;
  const parts = raw.parts.map((p, i) => {
    if (!p || typeof p.id !== 'string' || !/^[a-zA-Z0-9_-]{1,48}$/.test(p.id) || known.has(p.id))
      invalid('У каждой детали должно быть своё короткое имя.');
    if (!shapes.includes(p.shape) || typeof p.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(p.color))
      invalid('Неизвестная форма или цвет.');
    const part = { id: p.id, shape: p.shape, color: p.color, size: vector(p.size, 3, 0.01, 8) };
    if (p.rotation) part.rotation = vector(p.rotation, 3, -360, 360);
    let count = 1;
    if (i) {
      if (!known.has(p.parent) || !faces.includes(p.mount))
        invalid('Нужно указать родительскую деталь и сторону крепления для «' + p.id + '».');
      part.parent = p.parent;
      part.mount = p.mount;
      part.at = vector(p.at ?? [0, 0], 2, -1, 1);
      if (Number.isFinite(p.inset)) part.inset = Math.min(0.75, Math.max(0, p.inset));
      if (p.pair === true) part.pair = true;
      count = known.get(p.parent) * (part.pair ? 2 : 1);
    } else if (p.parent) invalid('Первая деталь должна быть основанием.');
    total += count;
    if (total > 96) invalid('Слишком много зеркальных копий.');
    if (motions.includes(p.motion)) part.motion = p.motion;
    known.set(p.id, count);
    return part;
  });
  return { name, action: actions.includes(raw.action) ? raw.action : 'hover', parts };
}
