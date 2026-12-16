// Node only. Exercise the real worker dispatcher against a fake worklet, clock and uplink.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

const web = process.env.AVC_GLASS_SRC
  ? pathToFileURL(resolve(process.env.AVC_GLASS_SRC, 'web') + '/')
  : new URL('../../web/', import.meta.url);
const { micPacket } = await import(new URL('proto.js', web));
const src = readFileSync(new URL('worker.js', web), 'utf8');
const body = src.slice(src.indexOf('const PING_INTERVAL_MS'));

function viewer() {
  const posted = [], voices = [], datagrams = [], controls = [], timers = new Map();
  let now = 0;
  const ctx = {
    TextEncoder, TextDecoder, Int16Array, micPacket,
    self: { addEventListener() {}, postMessage: m => posted.push(structuredClone(m)) },
    performance: { now: () => now },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    openVoice(callbacks) {
      const packets = [];
      const voice = { ...callbacks, packets, push: pcm => packets.push(pcm.slice()), close() {} };
      voices.push(voice);
      return voice;
    },
    voiceAvailable: () => true,
    controls: { async write(frame) { controls.push(JSON.parse(new TextDecoder().decode(frame.subarray(4)))); } },
    datagrams: { async write(frame) { datagrams.push(frame); } },
  };
  runInNewContext(body + `
    globalThis.attach = session => {
      clearMicSession();
      micWelcome = { session };
      controlWriter = controls;
      datagramWriter = datagrams;
    };
  `, ctx);
  const send = data => ctx.self.onmessage({ data });
  return {
    voices, posted, datagrams, controls, send,
    levels: () => posted.filter(m => m.type === 'micLevel'),
    modes: () => posted.filter(m => m.type === 'voiceMode').map(m => m.mode),
    meter: on => send({ type: 'micActivity', on }),
    async connect(session = 'a', opus = true) {
      ctx.attach(session);
      await send({ type: 'micRoute', session, opus });
    },
    async capture(capture = 1) {
      const port = { close() {}, postMessage() {} };
      await send({ type: 'micPort', port, capture });
      await send({ type: 'mic', on: true });
      return async (value, n = 16, step = 5) => {
        for (let i = 0; i < n; i++) {
          now += step;
          port.onmessage({ data: new Int16Array(240).fill(value).buffer });
          await Promise.resolve();
        }
      };
    },
    retry() {
      const timer = [...timers.keys()].find(fn => timers.get(fn) === 450);
      assert.ok(timer);
      timers.delete(timer);
      timer();
    },
  };
}

test('meter is opt-in, local, rate-limited and gated by Opus readiness', async () => {
  const v = viewer();
  await v.connect();
  const feed = await v.capture();
  const voice = v.voices[0];
  await v.meter(true);
  await feed(32767);
  assert.equal(v.levels().length, 0);
  assert.equal(voice.packets.length, 0);
  await v.meter(false);
  voice.ready();
  await feed(2000);
  assert.equal(v.levels().length, 0);
  await v.meter(true);
  await feed(0);
  await feed(2000);
  await feed(-32768);
  assert.deepEqual(v.levels()[0], { type: 'micLevel', session: 'a', capture: 1, level: 0 });
  assert.ok(v.levels()[1].level > 0 && v.levels()[1].level < 1);
  assert.equal(v.levels()[2].level, 1);
  assert.deepEqual(voice.packets.slice(0, 16), voice.packets.slice(32, 48));
  await feed(6000, 200, 0);
  assert.equal(v.levels().length, 3);
  await v.meter(false);
  await feed(12000);
  assert.equal(v.levels().length, 3);
  assert.equal(voice.packets.length, 280);
  assert.deepEqual(v.controls, [{ t: 'mic', on: true }]);
  assert.equal(v.datagrams.length, 0);
  assert.equal(v.posted.filter(m => m.type === 'log').length, 0);
});

test('retry, stop, session and capture changes discard partial windows and late callbacks', async () => {
  const v = viewer();
  await v.connect();
  const feed = await v.capture();
  await v.meter(true);
  const first = v.voices[0];
  first.ready();
  await v.send({ type: 'mic', on: true });
  assert.equal(v.voices.length, 1);
  await feed(32000, 15);
  first.lost('socket');
  first.ready();
  await feed(2000);
  assert.deepEqual(v.modes(), ['connecting', 'opus', 'retrying']);
  assert.equal(v.levels().length, 0);
  v.retry();
  const second = v.voices[1];
  second.ready();
  await feed(0);
  assert.equal(v.levels()[0].level, 0);
  await v.send({ type: 'mic', on: false });
  await feed(3000);
  const again = await v.capture(2);
  second.lost('socket');
  second.ready();
  v.voices[2].ready();
  await feed(3000);
  await again(32000, 15);
  await v.connect('b');
  v.voices[2].ready();
  v.voices[2].report({ frames: 1 });
  v.voices[3].ready();
  v.voices[3].report({ frames: 2 });
  await again(0);
  assert.deepEqual(v.posted.filter(m => m.type === 'voiceStats'),
    [{ type: 'voiceStats', session: 'b', capture: 2, data: { frames: 2 } }]);
  assert.deepEqual(v.levels().slice(1), [{ type: 'micLevel', session: 'b', capture: 2, level: 0 }]);
  assert.deepEqual(v.posted.filter(m => m.type === 'voiceMode').at(-1),
    { type: 'voiceMode', mode: 'opus', session: 'b', capture: 2 });
  v.voices[3].lost('codec');
  await again(30000);
  assert.equal(v.modes().at(-1), 'failed');
  assert.equal(v.levels().length, 2);
});

test('switching hosts immediately invalidates the active microphone', async () => {
  const v = viewer();
  await v.connect();
  const feed = await v.capture();
  await v.meter(true);
  v.voices[0].ready();
  await feed(2000, 15);
  await v.send({ type: 'switchHost', url: 'https://another.invalid/' });
  v.voices[0].ready();
  await feed(2000);
  assert.equal(v.levels().length, 0);
  assert.equal(v.voices[0].packets.length, 15);
});

test('PCM packets are unchanged, and a disabled partial window does not leak on re-enable', async () => {
  const v = viewer();
  await v.connect('b', false);
  const feed = await v.capture(9);
  await v.meter(true);
  await feed(-32768, 15);
  await v.meter(false);
  await feed(2000);
  await v.meter(true);
  await feed(0);
  assert.deepEqual(v.modes(), ['pcm']);
  assert.deepEqual(v.levels(), [{ type: 'micLevel', level: 0, capture: 9, session: 'b' }]);
  assert.equal(v.datagrams.length, 47);
  assert.deepEqual(v.datagrams[0], micPacket(1, 0, 1, new Int16Array(240).fill(-32768)));
});
