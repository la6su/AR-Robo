import test from 'node:test';
import { Raycaster, Vector3 } from 'three';
import assert from 'node:assert/strict';
import {
  generate,
  parseDesign,
  requestFor,
  normalizeEndpoint,
  providers,
} from '../../src/studio/protocol.js';
import { buildExample, examples } from '../../src/studio/models.js';
import { fromDesign, fromFiles, bounds } from '../../src/studio/assets.js';
const part = { shape: 'box', size: [1, 1, 1], position: [0, 1, 0], color: '#00ff12' };
const design = { name: 'Мята', parts: [part] };
const input = {
  provider: 'custom',
  model: 'test',
  key: 'example',
  prompt: 'hello',
  image: 'data:image/jpeg;base64,QQ==',
  url: 'http://localhost:9000/v1/',
};
test('Strict shape validation, fences and removal of unknown fields', () => {
  const raw = JSON.stringify({ ...design, code: 'doSomething()' });
  assert.deepEqual(parseDesign('```json\n' + raw + '\n```'), {
    name: 'Мята',
    parts: [{ ...part, rotation: [0, 0, 0] }],
  });
  for (const value of [
    null,
    '<script>',
    '{}',
    { parts: [] },
    { parts: Array(81).fill(part) },
    ...[
      { shape: 'script' },
      { size: [0, 1, 1] },
      { position: [NaN, 0, 1] },
      { rotation: [0, -500, 0] },
      { color: 'url(a)' },
    ].map((bad) => ({ parts: [{ ...part, ...bad }] })),
  ])
    assert.throws(() => parseDesign(value));
});
test('Endpoint normalization and blocked URL schemes', () => {
  assert.equal(normalizeEndpoint(input.url), 'http://localhost:9000/v1/chat/completions');
  assert.equal(
    normalizeEndpoint('https://example.org/chat/completions/'),
    'https://example.org/chat/completions'
  );
  for (const url of [
    'file:///tmp',
    'javascript:alert(1)',
    'http://example.org',
    'https://foo:pass@host',
    'https://host?key=test',
    'data:,hey',
  ])
    assert.throws(() => normalizeEndpoint(url));
});
test('Text and vision adapters and authorization headers', () => {
  for (const provider of Object.keys(providers)) {
    const { body, headers, target } = requestFor({ ...input, provider });
    assert.equal(body.model, 'test');
    if (provider === 'ollama') assert.deepEqual(body.messages[1].images, ['QQ==']);
    else if (provider === 'anthropic') {
      assert.equal(headers['x-api-key'], 'example');
      assert.equal(headers.Authorization, undefined);
      assert.equal(body.messages[0].content[0].source.data, 'QQ==');
    } else {
      assert.ok(target.endsWith('/chat/completions'));
      assert.equal(headers.Authorization, 'Bearer example');
      assert.equal(body.messages[1].content[1].image_url.url, input.image);
    }
    assert.ok(!JSON.stringify(requestFor({ ...input, provider, image: '' }).body).includes('QQ=='));
  }
  for (const invalid of [
    { provider: 'constructor' },
    { prompt: '', image: '' },
    { model: ' ' },
    { image: 'https://example.org' },
  ])
    assert.throws(() => requestFor({ ...input, ...invalid }));
});
test('Three response types, provider errors, oversized responses', async (t) => {
  const content = JSON.stringify(design);
  let res;
  t.mock.method(globalThis, 'fetch', async () => res);
  for (const data of [
    { choices: [{ message: { content } }] },
    { content: [{ type: 'text', text: content }] },
    { message: { content } },
  ]) {
    res = Response.json(data);
    assert.deepEqual(await generate(input), parseDesign(design));
  }
  res = new Response('key hidden', { status: 401 });
  await assert.rejects(generate(input), /API-ключ/);
  res = new Response('a'.repeat(610000));
  await assert.rejects(generate(input), /большой ответ/);
});
test('All starter models have geometry and valid unique animated tracks', () => {
  for (const [id] of examples) {
    const { object, clips } = buildExample(id);
    assert.ok(bounds(object).extent > 0);
    assert.equal(clips.length, id === 'bip' ? 5 : 4);
    for (const clip of clips) {
      assert.ok(clip.validate() && clip.duration > 0 && clip.tracks.length > 0);
      for (const track of clip.tracks) assert.ok(object.getObjectByName(track.name.split('.')[0]));
    }
  }
});
test('All supported primitives are assembled, centered and get motion', () => {
  const a = fromDesign({
    parts: ['sphere', 'box', 'cylinder', 'capsule', 'torus', 'cone'].map((shape) => ({
      ...part,
      shape,
    })),
  });
  assert.equal(a.clips.length, 4);
  assert.ok(Math.abs(bounds(a.object).extent - 3.6) < 1e-4);
});
test('Local files only, invalid mesh indices rejected', async () => {
  const file = (data, name = 'a.json') => new File([JSON.stringify(data)], name);
  const mesh = { positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] };
  const a = await fromFiles([file({ meshes: [mesh] })]);
  assert.equal(a.clips.length, 4);
  await assert.rejects(fromFiles([file({ meshes: [{ ...mesh, indices: [0, 1, 5] }] })]), /индексы/);
  await assert.rejects(fromFiles([file({}), file({})]), /одну модель/);
  await assert.rejects(fromFiles([{ name: 'large.glb', size: 90000000 }]), /80/);
});
import { toy, animals, colors, accessories } from '../../src/studio/toys.js';
test('All 72 offline combinations have distinct validated designs', () => {
  const designs = new Set();
  for (const a of animals.keys())
    for (const c of colors.keys())
      for (const v of accessories.keys()) designs.add(JSON.stringify(parseDesign(toy(a, c, v))));
  assert.equal(designs.size, 72);
});

import { readFile } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { runSSH, sshProfile, checkHealth, checkGate, payload, decodeCompletion } from './ssh.mjs';
import { parseEnv } from 'node:util';

const env = {
  LUMO_MODEL: 'test-vision',
  LUMO_SSH_HOST: 'test-host',
  LUMO_SSH_PORT: '8080',
  LUMO_SSH_SERVICE: 'test-service',
  LUMO_SSH_GATE: 'check-availability',
  LUMO_SSH_LOCK_FILE: 'locks/example.lock',
  LUMO_SSH_KEY_FILE: 'config/key.json',
};
const profile = sshProfile(env);
const approved = { allowed: true, active: true };
const loaded = { loaded: true, service: profile.service, model: profile.model, status: 'ok' };
test('Template enables no providers and contains no credentials', async () => {
  const values = parseEnv(await readFile('.env.example', 'utf8'));
  assert.equal(sshProfile(values), null);
  for (const key of Object.keys(env)) assert.equal(values[key], '');
  for (const [key, value] of Object.entries(values)) if (key !== 'PORT') assert.equal(value, '');
});
test('SSH profile rejects missing checks, invalid paths, ports, and host options', () => {
  for (const key of Object.keys(env).filter((key) => key !== 'LUMO_SSH_HOST'))
    assert.throws(() => sshProfile({ ...env, [key]: '' }));
  for (const change of [
    { LUMO_SSH_HOST: '-v' },
    { LUMO_SSH_PORT: '65536' },
    { LUMO_SSH_KEY_FILE: '../key' },
    { LUMO_SSH_LOCK_FILE: '$HOME/file' },
  ])
    assert.throws(() => sshProfile({ ...env, ...change }));
});
test('SSH requires explicit permission and a matching loaded vision model', () => {
  checkGate(approved);
  checkHealth(loaded, profile);
  for (const state of [
    null,
    {},
    { allowed: true },
    { active: true },
    { ...approved, active: false },
    { ...approved, allowed: 'true' },
  ])
    assert.throws(() => checkGate(state));
  for (const change of [{ service: 'other' }, { loaded: false }, { model: 'other' }, { status: 'busy' }])
    assert.throws(() => checkHealth({ ...loaded, ...change }, profile));
  assert.throws(() => decodeCompletion('{"error":"private"}\n403', undefined, profile.model), /Сервер/);
});
test('Multi-stage SSH transport only sends the picture on an approved channel', async () => {
  for (const phase of ['busy', 'wrong-model', 'ready']) {
    const written = [];
    const launch = (file, args) => {
      assert.equal(file, '/usr/bin/ssh');
      assert.ok(!args.join(' ').includes('QQ=='));
      const child = new EventEmitter();
      child.exitCode = null;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.kill = () => {
        child.killed = true;
        child.emit('close', 1);
      };
      const send = (o) => {
        child.stdout.write(JSON.stringify(o) + '\n__LU');
        child.stdout.write('MO__\n');
      };
      child.stdin.on('data', (chunk) => {
        written.push(String(chunk));
        if (written.length === 1)
          setImmediate(() => send({ ...loaded, loaded: phase !== 'wrong-model' }));
        else
          setImmediate(() => {
            child.stdout.end(
              JSON.stringify({
                model: profile.model,
                choices: [{ message: { content: JSON.stringify(design) } }],
              }) + '\n200'
            );
            child.exitCode = 0;
            child.emit('close', 0);
          });
      });
      setImmediate(() => send({ ...approved, allowed: phase !== 'busy' }));
      return child;
    };
    if (phase === 'ready') {
      const response = await runSSH(profile, input, undefined, launch);
      assert.equal(response.design.name, design.name);
      const request = JSON.parse(written[1].slice(3));
      assert.equal(request.model, profile.model);
      assert.equal(request.messages[1].content[1].image_url.url, input.image);
      assert.ok(!written.join('').includes(input.url));
    } else {
      await assert.rejects(runSSH(profile, input, undefined, launch));
      assert.ok(!written.join('').includes('QQ=='));
    }
  }
});
test('The validated local drawing has connected end caps, detail tracks and closed loops', async () => {
  const raw = JSON.parse(await readFile('lab/studio/flight.json', 'utf8'));
  const a = fromDesign(raw);
  assert.deepEqual(a.design, raw);
  assert.equal(a.clips.length, 5);
  assert.equal(a.clips[0].name, 'Оживление');
  for (const clip of a.clips)
    for (const name of ['Part4', 'Part5']) {
      const track = clip.tracks.find((t) => t.name === name + '.scale');
      assert.ok(track);
      assert.deepEqual(track.values.slice(0, 3), track.values.slice(-3));
      assert.ok(new Set(track.values).size > 10);
    }
  const body = a.object.getObjectByName('Part1'),
    cap = a.object.getObjectByName('Part2');
  assert.equal(body.geometry.type, 'LatheGeometry');
  body.geometry.computeBoundingBox();
  cap.geometry.computeBoundingBox();
  assert.ok(
    body.geometry.boundingBox.max.y + body.position.y > cap.geometry.boundingBox.min.y + cap.position.y
  );
  for (const name of ['Part6', 'Part7'])
    assert.ok(Math.abs(a.object.getObjectByName(name).position.x) < 0.95);
  assert.equal(parseDesign({ parts: [{ ...part, motion: 'script' }] }).parts[0].motion, undefined);
});

test('Face and hands follow semantic attachments on ordinary generated characters', () => {
  const parts = [
    { ...part, shape: 'sphere', role: 'head', size: [1.6, 1.6, 1.6], position: [0, 2.2, 0] },
    {
      ...part,
      shape: 'sphere',
      role: 'eye',
      motion: 'blink',
      size: [0.25, 0.25, 0.15],
      position: [0.25, 1.3, 0.7],
    },
    { ...part, shape: 'sphere', role: 'nose', size: [0.15, 0.1, 0.1], position: [0, 1.15, 0.75] },
    {
      ...part,
      shape: 'capsule',
      role: 'arm',
      size: [0.4, 1, 0.4],
      position: [0.85, 1.1, 0],
      rotation: [0, 0, -20],
    },
    { ...part, shape: 'sphere', role: 'hand', size: [0.3, 0.3, 0.3], position: [1, 0.6, 0] },
  ];
  const { object, clips, design } = fromDesign({ parts });
  const get = (i) => object.getObjectByName('Part' + i);
  const eye = get(2),
    nose = get(3),
    forearm = get(4),
    hand = get(5);
  assert.ok(eye.position.y > nose.position.y && nose.position.y > 1.8);
  assert.ok(Math.abs(eye.position.distanceTo(get(1).position) - 0.8) < 0.015);
  const tip = new Vector3(0, -0.5, 0).applyQuaternion(forearm.quaternion).add(forearm.position);
  assert.ok(hand.position.distanceTo(tip) < 0.07);
  assert.ok(clips.every((c) => c.tracks.some((t) => t.name === 'Part2.scale')));
  assert.deepEqual(design.parts[1].position, parts[1].position);
  assert.deepEqual(fromDesign(design).object.getObjectByName('Part5').position, hand.position);
});

test('Original broken astronaut and regenerated recipe have visible eyes and connected paws', async () => {
  for (const sample of ['astro', 'explorer']) {
    const raw = JSON.parse(await readFile('lab/studio/' + sample + '.json', 'utf8'));
    const { object, design, clips } = fromDesign(raw);
    assert.equal(design.astronaut.species, 'cat');
    assert.equal(design.astronaut.suit, sample === 'astro' ? '#e8e8e8' : '#f0f0f0');
    assert.deepEqual(parseDesign(JSON.stringify(design)), design);
    assert.equal(clips.length, 5);
    object.updateMatrixWorld(true);
    for (const id of ['EyeL', 'EyeR', 'Nose']) {
      const feature = object.getObjectByName(id);
      const point = feature.getWorldPosition(new Vector3());
      point.z += 4;
      const hit = new Raycaster(point, new Vector3(0, 0, -1)).intersectObject(object, true)[0];
      assert.ok(
        hit && (hit.object === feature || hit.object.parent === feature),
        id + ' hidden behind ' + hit?.object.name
      );
    }
    for (const side of ['L', 'R']) {
      assert.equal(object.getObjectByName('Paw' + side).parent.name, 'Elbow' + side);
      for (const clip of clips) {
        assert.ok(clip.validate());
        assert.ok(clip.tracks.some((t) => t.name === 'Eye' + side + '.scale'));
        for (const track of clip.tracks) assert.ok(object.getObjectByName(track.name.split('.')[0]));
      }
    }
    assert.ok(
      clips.find((c) => c.name === 'Приветствие').tracks.some((t) => t.name === 'PawR.quaternion')
    );
    if (raw.parts) {
      const valid = structuredClone(raw);
      for (const p of valid.parts) if (p.motion === 'blink') p.position[1] = 2.22;
      assert.deepEqual(fromDesign(valid).design, valid);
    }
  }
  assert.equal(fromDesign({ ...design, name: 'Кот-космонавт' }).clips.length, 4);
});

test('Animal rig is validated, parameterized and bounded', () => {
  assert.throws(() => parseDesign({ astronaut: { species: '<script>' } }));
  for (const species of ['rabbit', 'fox', 'bear', 'dog', 'cat']) {
    const { object, design } = fromDesign({
      astronaut: {
        species,
        earScale: 500,
        headScale: -1,
        light: 'url(bad)',
        pose: 'jump',
        pattern: 'patch',
        badge: 'heart',
      },
    });
    assert.equal(design.astronaut.earScale, 1.15);
    assert.equal(design.astronaut.headScale, 0.85);
    assert.equal(design.astronaut.pose, 'wave');
    assert.notEqual(design.astronaut.light, 'url(bad)');
    assert.ok(bounds(object).extent < 6);
  }
});

import { AnimationMixer } from 'three';
import { silhouette, inflate } from '../../src/studio/inflate.js';
import { sculpt } from '../../src/studio/drawing.js';
function inkDrawing() {
  const n = 96,
    p = new Uint8ClampedArray(n * n * 4).fill(255);
  // A deliberately asymmetric diagonal figure. The inner patch is white.
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const r = Math.hypot((x - 48) / 1.3, y - 48);
      if ((r < 28 && r > 12) || (x > 15 && x < 55 && y > 16 && y < 28 && y + x > 43))
        p.set([22, 183, 187, 255], (y * n + x) * 4);
    }
  return silhouette(p, n, n);
}
test('An unseen drawn contour makes a closed oriented volume with controllable thickness', () => {
  const mask = inkDrawing();
  assert.equal(mask.outside[0], 1);
  assert.equal(mask.outside[48 * 96 + 48], 0);
  assert.throws(() => silhouette(new Uint8ClampedArray(128 * 128 * 4).fill(255), 128, 128));
  const { pos, uv, tris } = inflate(mask, 0.9, 64);
  const shallow = inflate(mask, 0.3, 64);
  assert.deepEqual(tris, shallow.tris);
  assert.ok(pos.every(Number.isFinite) && uv.every(Number.isFinite));
  let max = 0,
    volume = 0;
  const edges = new Map();
  for (let k = 0; k < tris.length; k += 3) {
    const tri = tris.slice(k, k + 3);
    const [a, b, c] = tri.map((i) => new Vector3().fromArray(pos, 3 * i));
    volume += a.dot(b.cross(c)) / 6;
    for (let i = 0; i < 3; i++) {
      const v = tri[i],
        w = tri[(i + 1) % 3];
      const id = Math.min(v, w) * pos.length + Math.max(v, w);
      const edge = edges.get(id) || [0, 0];
      edge[0]++;
      edge[1] += v < w ? 1 : -1;
      edges.set(id, edge);
    }
  }
  for (const [count, orientation] of edges.values()) {
    assert.equal(count, 2);
    assert.equal(orientation, 0);
  }
  for (let k = 2; k < pos.length; k += 3) {
    max = Math.max(max, Math.abs(pos[k]));
    assert.ok(Math.abs(pos[k] - 3 * shallow.pos[k]) < 0.00001);
  }
  assert.ok(max > 0.25 && volume > 1);
});

test('All drawing rigs have normalized skin weights, valid GLB tracks and real wing deformation', () => {
  const mask = inkDrawing();
  for (const style of ['soft', 'wings', 'swim', 'spring', 'solid']) {
    const { object, clips } = sculpt(mask, null, 0.76, style, 'Sketch');
    assert.equal(clips.length, 5);
    assert.ok(clips.every((c) => c.validate()));
    const mesh = object.getObjectByName('Drawing'),
      a = mesh.geometry.attributes;
    for (let i = 0; i < a.position.count; i += 17)
      assert.ok(Math.abs(a.skinWeight.getX(i) + a.skinWeight.getY(i) + a.skinWeight.getZ(i) - 1) < 1e-6);
    if (style === 'wings') {
      const mix = new AnimationMixer(object);
      mix.clipAction(clips[0]).play();
      let v = 0;
      for (let i = 0; i < a.position.count; i++) if (a.position.getX(i) > a.position.getX(v)) v = i;
      object.updateMatrixWorld(true);
      const rest = mesh.getVertexPosition(v, new Vector3());
      mix.update(0.1875);
      object.updateMatrixWorld(true);
      assert.ok(mesh.getVertexPosition(v, new Vector3()).distanceTo(rest) > 0.1);
    }
  }
});
test('A mirrored branch pivots with its decoration and cannot expand without bounds', () => {
  const body = { id: 'core', shape: 'box', size: [1, 1, 1], color: '#867afa' };
  const wing = {
    ...body,
    id: 'wing',
    parent: 'core',
    size: [1.5, 0.1, 0.95],
    shape: 'leaf',
    mount: 'right',
    pair: true,
    motion: 'flap',
  };
  const mark = {
    ...body,
    id: 'mark',
    parent: 'wing',
    shape: 'star',
    size: [0.3, 0.3, 0.04],
    mount: 'top',
  };
  const d = { name: 'Anything', action: 'fly', parts: [body, wing, mark] };
  const a = fromDesign(d);
  assert.deepEqual(parseDesign(a.design), a.design);
  const stars = ['Part4', 'Part5'].map((id) => a.object.getObjectByName(id));
  // Compare in the torso frame since the entire model banks during flight.
  const torso = a.object.getObjectByName('Volume1');
  const coords = () => stars.map((s) => torso.worldToLocal(s.getWorldPosition(new Vector3())));
  const start = coords();
  assert.ok(Math.abs(start[0].x + start[1].x) < 0.00001);
  const mixer = new AnimationMixer(a.object);
  mixer.clipAction(a.clips[0]).play();
  mixer.update(0.167);
  const end = coords();
  const expectedY = (start[0].x - 0.5) * Math.sin(0.51) + start[0].y * Math.cos(0.51);
  assert.ok(Math.abs(end[0].y - expectedY) < 0.001);
  assert.ok(Math.abs(end[0].y - end[1].y) < 0.00001);
  for (const invalid of [
    { parent: 'other' },
    { id: 'core' },
    { at: [NaN, 1] },
    { shape: 'script' },
    { mount: 'unknown' },
  ])
    assert.throws(() => parseDesign({ parts: [body, { ...wing, ...invalid }] }));
  let parent = 'core';
  const parts = [body];
  for (let i = 0; i < 10; i++) {
    parts.push({ ...wing, parent, id: 'wing' + i });
    parent = 'wing' + i;
  }
  assert.throws(() => parseDesign({ parts }), /копий/);
});
test('Generated text and vision designs survive JSON round trips with connected animation tracks', async () => {
  for (const key of ['truck', 'orbiter', 'glider', 'spirit']) {
    const design = JSON.parse(await readFile('lab/studio/' + key + '.json', 'utf8'));
    const { object, clips } = fromDesign(design);
    assert.deepEqual(parseDesign(design), design);
    assert.ok(bounds(object).extent > 0 && clips.length === 5);
    for (const c of clips) {
      assert.ok(c.validate());
      for (const track of c.tracks) assert.ok(object.getObjectByName(track.name.split('.')[0]));
    }
  }
});

test('Animated side attachments leave both eyes visible in the live drawing', async () => {
  const raw = JSON.parse(await readFile('lab/studio/spirit.json', 'utf8'));
  const { object, clips } = fromDesign(raw);
  const mixer = new AnimationMixer(object);
  mixer.clipAction(clips[0]).play();
  for (const time of [0, 0.16, 0.5, 1.08]) {
    mixer.setTime(time);
    object.updateMatrixWorld(true);
    for (const id of ['Part8', 'Part9']) {
      const eye = object.getObjectByName(id);
      const point = eye.getWorldPosition(new Vector3());
      point.z += 5;
      const hit = new Raycaster(point, new Vector3(0, 0, -1)).intersectObject(object, true)[0];
      assert.equal(hit?.object.parent, eye.parent);
    }
  }
});

import { parseAnswer } from '../../src/studio/protocol.js';
import { contourHints } from '../../src/studio/inflate.js';
import { rigInstructions } from '../../src/studio/rig-spec.js';
const landmarkRig = {
  name: 'Росток',
  action: 'sway',
  center: [500, 500],
  depth: 0.84,
  parts: [
    {
      label: 'Листик',
      joint: [640, 500],
      bend: [730, 440],
      tip: [826, 412],
      box: [620, 315, 870, 610],
      depth: 0.27,
      motion: 'sway',
    },
  ],
};
test('Vision requests need an image and use an isolated skeleton schema for all adapters', () => {
  const rigInput = { ...input, task: 'rig' };
  for (const provider of Object.keys(providers)) {
    const { body } = requestFor({ ...rigInput, provider });
    assert.equal(body.system || body.messages[0].content, rigInstructions);
    assert.ok(JSON.stringify(body).includes('QQ=='));
  }
  assert.equal(payload(rigInput, profile.model).messages[0].content, rigInstructions);
  assert.throws(() => requestFor({ ...rigInput, image: '' }));
  assert.throws(() => requestFor({ ...input, task: 'abuse' }));
  const result = {
    choices: [
      { message: { content: JSON.stringify({ ...landmarkRig, code: 'discard', inspection: ['tip'] }) } },
    ],
  };
  assert.deepEqual(
    decodeCompletion(JSON.stringify(result) + '\n200', 'rig', profile.model).design,
    landmarkRig
  );
  assert.throws(() => parseAnswer(landmarkRig));
  assert.throws(() => parseAnswer(design, 'rig'));
});

test('Reject unsafe or off-paper joints, malformed depth, implausible boxes and unbounded rigs', () => {
  const p = landmarkRig.parts[0];
  for (const bad of [
    { depth: 0 },
    { depth: Infinity },
    { action: 'custom' },
    { center: [0, -1] },
    { parts: Array(13).fill(p) },
    ...[
      { motion: 'eval' },
      { depth: 5 },
      { tip: p.joint },
      { joint: [0, 0] },
      { bend: [500, NaN] },
      { box: [500, 0, 100, 900] },
    ].map((change) => ({ parts: [{ ...p, ...change }] })),
  ])
    assert.throws(() => parseAnswer({ ...landmarkRig, ...bad }, 'rig'));
  for (const bad of [{ center: [0, 0] }, { parts: [{ ...p, bend: p.joint }] }])
    assert.throws(() => sculpt(inkDrawing(), null, 0.85, 'guided', 'x', { ...landmarkRig, ...bad }));
});

test('Regional thickness preserves every rest XY and UV, with local weighted deformation in all clips', () => {
  const mask = inkDrawing();
  assert.ok(contourHints(mask).length <= 10);
  const old = sculpt(mask, null, 0.85, 'soft', 'x').object.getObjectByName('Drawing').geometry;
  const { object, clips } = sculpt(mask, null, 0.85, 'guided', 'x', landmarkRig);
  const mesh = object.getObjectByName('Drawing'),
    geom = mesh.geometry;
  assert.deepEqual(geom.attributes.uv.array, old.attributes.uv.array);
  assert.deepEqual(geom.index.array, old.index.array);
  const { position, skinWeight, skinIndex } = geom.attributes;
  const tip = new Vector3(),
    target = new Vector3();
  let end = -1,
    core = -1;
  for (let i = 0; i < position.count; i++) {
    tip.fromBufferAttribute(old.attributes.position, i);
    target.fromBufferAttribute(position, i);
    assert.equal(tip.x, target.x);
    assert.equal(tip.y, target.y);
    let sum = 0;
    for (let n = 0; n < 4; n++) {
      const w = skinWeight.getComponent(i, n);
      assert.ok(w >= 0 && skinIndex.getComponent(i, n) < 3);
      sum += w;
    }
    assert.ok(Math.abs(sum - 1) < 1e-6);
    if (Math.abs(tip.z) < 0.01) continue;
    if (skinWeight.getX(i) === 1 && skinIndex.getX(i) === 2) {
      assert.ok(Math.abs(target.z / tip.z - 0.27) < 1e-5);
      end = i;
    }
    if (skinWeight.getX(i) === 1 && skinIndex.getX(i) === 0) {
      assert.ok(Math.abs(target.z / tip.z - 0.84) < 1e-5);
      core = i;
    }
  }
  assert.ok(end >= 0 && core >= 0);
  assert.equal(mesh.skeleton.bones.length, 3);
  assert.equal(mesh.skeleton.bones[2].parent, mesh.skeleton.bones[1]);
  assert.equal(clips.length, 5);
  const mix = new AnimationMixer(object);
  for (const clip of clips) {
    assert.ok(clip.validate());
    assert.ok(clip.tracks.some((t) => t.name === 'ArtFlex0.quaternion'));
    mix.clipAction(clip).play();
    mix.update(clip.duration * 0.091);
    object.updateMatrixWorld(true);
    for (const i of [end, core]) {
      const delta = mesh.getVertexPosition(i, target).distanceTo(tip.fromBufferAttribute(position, i));
      assert.ok(i === end ? delta > 0.01 : delta < 1e-6);
    }
    mix.stopAllAction();
  }
});
test('Every inferred motion has a periodic flex track and an independent rest pose', () => {
  const mask = inkDrawing();
  const motions = ['flap', 'fin', 'wag', 'step', 'wave', 'nod', 'sway', 'pulse'];
  for (const [i, motion] of motions.entries()) {
    const guide = {
      ...landmarkRig,
      action: ['swim', 'fly', 'walk', 'pulse', 'sway'][i % 5],
      parts: [{ ...landmarkRig.parts[0], motion }],
    };
    const { clips } = sculpt(mask, null, 0.85, 'guided', 'x', guide);
    for (const clip of clips) {
      const bones = clip.tracks.filter((t) => t.name.startsWith('Art'));
      assert.ok(bones.length >= 2);
      for (const track of bones) {
        const n = track.getValueSize(),
          v = track.values;
        for (let j = 0; j < n; j++) assert.ok(Math.abs(v[j] - v[v.length - n + j]) < 1e-5);
      }
    }
  }
});
