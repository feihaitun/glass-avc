// Exercise the shipped controller with a virtual one-second clock, no real network.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(process.argv[2] || new URL('../../web/main.js', import.meta.url), 'utf8');
const block = source.match(/function adaptPictureSize\(lag\) \{[\s\S]*?function resetPictureSize\(\) \{[\s\S]*?^\}/m);
assert.ok(block, 'missing Glass low data controller');
const uiStates = [];
const viewer = {
  lowData: true, lowDataAuto: true, adaptLowData: true, live: true, videoOn: true,
  rtpVideo: false, padOn: false, document: { hidden: false }, devicePixelRatio: 3.5,
  slowSamples: 0, clearSamples: 0, smallPicture: false, log() {},
  ui: { setLowData(on, auto, adapt, small) { uiStates.push([on, auto, adapt, small]); } },
  queueViewport() { viewer.requests++; }, requests: 0,
};
runInNewContext(block[0], viewer, { timeout: 500 });
const tick = (lag, repeats = 1) => {
  for (let n = 0; n < repeats; n++) viewer.adaptPictureSize(lag);
};
tick(1000, 5);
tick(2500);
tick(60);
tick(1100);
tick(null);
assert.equal(viewer.requests, 0, '偶发慢包和缺测不触发降档');
for (const [key, value] of Object.entries({ lowData: false, adaptLowData: false, live: false,
  videoOn: false, rtpVideo: true, padOn: true, devicePixelRatio: 1.5, document: { hidden: true } })) {
  const before = viewer[key];
  viewer[key] = value;
  tick(9000, 3);
  assert.equal(viewer.requests, 0, key);
  viewer[key] = before;
}
tick(1001, 2);
tick(3000, 8);
assert.equal(viewer.requests, 1);
assert.deepEqual(uiStates.at(-1), [true, true, true, true]);
tick(300, 19);
tick(700);
tick(100, 19);
tick(null);
tick(100, 19);
assert.equal(viewer.requests, 1, '20 次有效稳定采样之前不能恢复');
tick(100);
assert.deepEqual(uiStates.at(-1), [true, true, true, false]);
assert.equal(viewer.requests, 2);
tick(8500);
assert.equal(viewer.smallPicture, true);
viewer.live = false;
tick(null, 30);
assert.equal(viewer.smallPicture, true, '重连保留较小首帧');
viewer.adaptLowData = false;
viewer.resetPictureSize();
assert.equal(viewer.smallPicture, false);
assert.deepEqual(uiStates.at(-1), [true, true, false, false]);
assert.equal(viewer.requests, 4);
console.log('OK    Low data 自适应画质回归通过');
