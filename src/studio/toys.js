// The offline constructor produces the same editable part description as the AI adapters.
export const animals = ['Зайка', 'Мишка', 'Котёнок'];
export const colors = [
  ['Мята', '#65d5bf'],
  ['Лаванда', '#ac92f5'],
  ['Абрикос', '#ffa561'],
  ['Роза', '#ff90a5'],
  ['Небо', '#79bafa'],
  ['Какао', '#c99577'],
];
export const accessories = ['Шарф', 'Очки', 'Корона', 'Нет'];
export function toy(animal = 0, color = 0, accessory = 0) {
  const parts = [],
    base = colors[color][1],
    cream = '#fff5e3',
    ink = '#302745',
    pink = '#ff8d8a',
    gold = '#ffbc2d';
  const accent = ['#ff7960', '#ffba41', '#6879ec', '#7354db', '#ff774c', '#80d7c6'][color];
  function add(shape, color, position, size, rotation = [0, 0, 0]) {
    parts.push({ shape, color, position, size, rotation });
  }
  function ball(c, x, y, z, w, h = w, d = w) {
    add('sphere', c, [x, y, z], [w, h, d]);
  }
  ball(base, 0, 0.76, 0, 1.42, 1.44, 1.19);
  ball(cream, 0, 0.735, 0.377, 1.09, 1.12, 0.53);
  ball(base, 0, 1.99, 0, 2.13, 1.79, 1.64);
  for (const side of [-1, 1]) {
    const x = side;
    add('capsule', base, [0.672 * x, 0.853, 0.077], [0.385, 0.78, 0.424], [16, 0, 24 * x]);
    ball(base, x * 0.438, 0.288, 0.36, 0.692, 0.582, 0.78);
    ball(cream, x * 0.438, 0.277, 0.643, 0.497, 0.412, 0.267);
    if (animal === 0) {
      add('capsule', base, [x * 0.48, 2.988, -0.115], [0.525, 1.57, 0.428], [2, 0, -12 * x]);
      add('capsule', '#ffbdc3', [x * 0.498, 3.094, 0.019], [0.298, 1.084, 0.238], [2, 0, -12 * x]);
    } else if (animal === 1) {
      ball(base, x * 0.799, 2.58, -0.046, 0.826, 0.85, 0.496);
      ball('#ffb7ab', x * 0.817, 2.61, 0.111, 0.559, 0.547, 0.229);
    } else {
      add('cone', base, [x * 0.69, 2.753, -0.074], [0.925, 0.959, 0.731], [3, 0, -14 * x]);
      add('cone', '#ffbac0', [x * 0.711, 2.77, 0.091], [0.565, 0.63, 0.403], [3, 0, -14 * x]);
    }
    ball(ink, x * 0.427, 2.052, 0.746, 0.224, 0.28, 0.145);
    ball('#ffffff', x * 0.427 - 0.034, 2.112, 0.805, 0.066);
    ball(pink, x * 0.603, 1.865, 0.67, 0.219, 0.098, 0.062);
    ball(cream, x * 0.138, 1.806, 0.786, 0.391, 0.324, 0.202);
    if (accessory === 1) add('torus', ink, [x * 0.435, 2.037, 0.898], [0.738, 0.738, 0.084]);
  }
  ball(ink, 0, 1.888, 0.891, 0.178, 0.113, 0.079);
  if (accessory === 0) {
    add('torus', accent, [0, 1.329, 0], [1.58, 1.441, 0.296], [90, 0, 0]);
    add('box', accent, [0.406, 1.004, 0.627], [0.282, 0.72, 0.155], [2, 0, 12]);
    add('box', cream, [0.46, 0.762, 0.633], [0.294, 0.096, 0.166], [2, 0, 12]);
  } else if (accessory === 1) add('capsule', ink, [0, 2.07, 0.91], [0.07, 0.24, 0.079], [0, 0, 90]);
  else if (accessory === 2) {
    add('cylinder', gold, [0, 2.869, 0.32], [0.686, 0.223, 0.638]);
    for (let i = -1; i <= 1; i++) {
      add('cone', gold, [i * 0.236, 3.042, 0.393], [0.24, i ? 0.288 : 0.405, 0.284], [0, 0, -i * 14]);
      ball(gold, i * 0.273, i ? 3.185 : 3.251, 0.394, 0.095);
    }
    ball(accent, 0, 2.91, 0.643, 0.14, 0.153, 0.104);
  }
  return { name: animals[animal], parts };
}
