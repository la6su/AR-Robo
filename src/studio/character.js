// Character parameters are data only. The same validator runs on the server,
// in the browser, and on JSON reimport.
const species = ['cat', 'fox', 'bear', 'rabbit', 'dog'];
export const roles = ['head', 'eye', 'nose', 'mouth', 'cheek', 'arm', 'hand'];
export const characterInstructions = `
For a single animal in a space suit (astronaut, cosmonaut, space explorer) from the supported species, use the articulated astronaut format INSTEAD of parts. Example of the format:
{"name":"Short Russian name","astronaut":{"species":"fox","fur":"#ed8240","suit":"#fffaf0","trim":"#4a70cc","light":"#7efae1","pattern":"plain","badge":"planet","pose":"float","headScale":1,"earScale":1}}
Choose parameters from the actual subject, never copy the example blindly. Species: ${species.join(', ')}. Pattern: tabby, patch or plain. Badge: planet, star or heart. Pose: wave, float or stand. headScale and earScale are numbers from 0.85 to 1.15. Use contrasting colors for trim and suit. Do not output coordinates for these characters. Use ordinary parts for all other requests.`;

const color = (value) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
export function astronautParams(data) {
  if (!species.includes(data?.species)) throw Error('Не удалось определить вид зверька в скафандре.');
  const scale = (n) => (Number.isFinite(n) ? Math.min(1.15, Math.max(0.85, n)) : 1);
  const choose = (value, options) => (options.includes(value) ? value : options[0]);
  return {
    species: data.species,
    fur: color(data.fur) ? data.fur : '#ffae52',
    suit: color(data.suit) ? data.suit : '#fffaf1',
    trim: color(data.trim) ? data.trim : '#436de2',
    light: color(data.light) ? data.light : '#6ffff0',
    pattern: choose(data.pattern, ['plain', 'tabby', 'patch']),
    badge: choose(data.badge, ['star', 'planet', 'heart']),
    pose: choose(data.pose, ['wave', 'float', 'stand']),
    headScale: scale(data.headScale),
    earScale: scale(data.earScale),
  };
}

// Older flat designs have no roles. Recover only the identifiable failure:
// a concentric buried visor, feline ears, a helmet ring and a blinking pair
// below the shell. A title alone must never replace a valid hand-built model.
export function recoverAstronaut(parts) {
  const eyes = parts.filter((p) => p.motion === 'blink');
  if (eyes.length !== 2 || eyes[0].position[0] * eyes[1].position[0] >= 0) return null;
  const spheres = parts.filter((p) => p.shape === 'sphere');
  const shell = spheres.find(
    (p) =>
      p.size[0] > eyes[0].size[0] * 4 &&
      eyes.every((e) => e.position[1] < p.position[1] - p.size[1] * 0.5) &&
      parts.some(
        (r) =>
          r.shape === 'torus' &&
          Math.abs(r.position[1] - p.position[1]) < p.size[1] * 0.15 &&
          r.size[0] > p.size[0] * 0.9
      )
  );
  if (!shell) return null;
  const [x, y, z] = shell.position,
    [w, h, d] = shell.size;
  const visor = spheres.find(
    (p) =>
      p !== shell &&
      p.size[0] > 0.6 * w &&
      p.size[0] < w &&
      Math.hypot(p.position[0] - x, p.position[1] - y) < 0.1 * w &&
      p.position[2] > z &&
      p.position[2] + p.size[2] / 2 <= z + d / 2 + 0.001
  );
  const ears = parts.filter((p) => p.shape === 'cone' && p.position[1] > y + h * 0.25);
  if (!visor || ![-1, 1].every((s) => ears.some((e) => (e.position[0] - x) * s > 0))) return null;
  const torso = spheres.find((p) => p.position[1] < y - h / 2 && p.size[0] > 0.65 * w);
  if (!torso) return null;
  const trim = spheres.find(
    (p) => p.position[1] < y - h / 2 && p.size[0] > 0.2 * w && p.color !== torso.color
  );
  return astronautParams({
    species: 'cat',
    fur: ears[0].color,
    suit: torso.color,
    trim: trim?.color,
    light: visor.color,
    badge: 'planet',
    pose: 'wave',
    pattern: 'tabby',
    headScale: (w / torso.size[0]) * 0.94,
    earScale: (Math.max(...ears.map((p) => p.size[1])) / h) * 3.2,
  });
}
