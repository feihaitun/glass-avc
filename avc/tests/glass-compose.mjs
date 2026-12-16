// node tests/glass-compose.mjs [path/to/web/main.js]
// 在内存里跑 Glass 网页的实际函数和消息分发。DOM、剪贴板、连接和计时器都是假的。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(process.argv[2] || new URL('../../web/main.js', import.meta.url), 'utf8');
function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, '找不到 Glass 代码段 ' + start);
  return source.slice(from, to);
}
const code = [
  section('let clipboardWaiters', '// The Mac clipboard'),
  section('const MAX_CLIPBOARD_IMAGE', 'const statusEl'),
  'function message(msg) { switch (msg.t) {',
  section("case 'clipboard':", "case 'term':"),
  section("case 'textFocus':", "case 'privacy':"),
  '} }',
  'function disconnect() {', section("if (status !== 'connected') {", 'onConnectionStatus(status);'), '}',
  section('function onHidden() {', '// iPadOS suspends background'),
  section('function switchMachine(', '/** If tracks were negotiated'),
  'function welcome() { switch ("welcome") {', section("case 'welcome':", 'if (rtpVideo)'), '} }',
  'Object.assign(globalThis, { compose, pasteFromDevice, message, disconnect, switchMachine, welcome, nextClipboard, onHidden, copySharedPicture, isSinglePicture });',
].join('\n');

const tick = () => new Promise((resolve) => setImmediate(resolve));
function viewer() {
  const timers = new Map(), els = {}, sent = [], keys = [], stored = new Map(), prompts = [];
  let now = 0, next = 0;
  const nothing = () => {};
  const element = (id) => {
    const classes = new Set(['hidden']);
    return els[id] ??= {
      style: {}, events: {}, classList: { contains: (k) => classes.has(k), remove: (k) => classes.delete(k), add: (k) => classes.add(k) },
      addEventListener(k, fn) { this.events[k] = fn; },
      focus() { v.document.activeElement = this; this.events.focus?.(); },
      blur() { v.document.activeElement = null; },
      getBoundingClientRect: () => ({ top: 30, bottom: 120 }),
    };
  };
  const v = {
    micStream: null, micStarting: null, micHidden: false, voiceSession: undefined,
    keySink: element('keys'), keyBar: { connected: nothing, textFocus: (on) => { if (on) v.keySink.focus(); } },
    cancelAutoMic: nothing, micState: 'off',
    document: { getElementById: element }, window: { confirm: (msg) => { prompts.push(msg); return false; } }, innerHeight: 792,
    session: 1, K: { Enter: 'Enter', ControlLeft: 'Control', MetaLeft: 'Cmd', KeyV: 'V' },
    input: { sendCombo: (ks) => keys.push(ks.join('+')) },
    worker: { postMessage: (msg) => { if (msg.clip) sent.push(msg.clip); } }, control: (msg) => sent.push(msg),
    live: true, perms: { input: true, clipboard: true }, navigator: { clipboard: {} }, crypto,
    ui: { toast: () => ({ update: nothing, dismiss: nothing }), hideAuth: nothing },
    storage: (fn) => fn({ getItem: (k) => stored.get(k), setItem: (k, val) => stored.set(k, val), removeItem: (k) => stored.delete(k) }),
    log: nothing, status: 'disconnected', setLogSink: nothing, rtpCheck: 0, terminal: { setConnected: nothing },
    currentHost: 'a', homeHost: 'a', MACHINE_KEY: 'machine', showStatus: nothing, armMachineTimeout: nothing, wtUrl: nothing,
    resetPictureSize: nothing, slowSamples: 0, clearSamples: 0,
    floating: () => false, mobile: true, syncVideo: nothing, usedAt: 0,
    deniedToast: null, deniedMsg: null, displays: [], restarting: false, machineFailures: 0,
    setTimeout(fn, ms) {
      // 旧版死循环每次都新建 timer，立刻截住，避免真的耗尽内存。
      assert.ok(timers.size < 50, '同一回报重复创建 timer');
      timers.set(++next, { fn, at: now + ms });
      return next;
    },
    clearTimeout: (id) => timers.delete(id),
  };
  runInNewContext(code, v, { timeout: 1000 });
  async function advance(ms) {
    await tick();
    const end = now + ms;
    for (;;) {
      const first = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!first || first[1].at > end) break;
      now = first[1].at;
      timers.delete(first[0]);
      first[1].fn();
      await tick();
    }
    now = end;
  }
  const field = element('compose-text');
  function write(text) {
    v.compose.open();
    field.value = text;
    field.events.input();
  }
  return Object.assign(v, {
    field, sent, keys, stored, prompts, advance, write, timers,
    send: element('compose-send-return').events.click,
    report: (text, image = false, html) => v.message({ t: 'clipboard', text, image, html }),
    draft: () => stored.get('glass.composeDraft'),
  });
}

{
  const v = viewer();
  v.write('第一行\nnext');
  v.send();
  v.compose.open();
  v.send();
  assert.equal(v.sent.length, 1);
  await v.advance(500);
  const copy = v.nextClipboard(500);
  for (let i = 0; i < 100; i++) v.report('other');
  assert.equal((await copy).text, 'other');
  await v.advance(500);
  assert.equal(v.timers.size, 1);
  assert.equal(v.keys.length, 0);
  v.report('第一行\r\nnext');
  await v.advance(150);
  assert.deepEqual(v.keys, ['Enter']);
  assert.equal(v.draft(), undefined);
  assert.equal(v.document.getElementById('compose-send').disabled, true);
}
for (const change of ['disconnect', 'switchMachine', 'welcome', 'onHidden']) {
  const v = viewer();
  v.write('keep');
  v.send();
  v.report('keep');
  await v.advance(100);
  v[change]('b');
  v.welcome();
  await v.advance(500);
  assert.equal(v.keys.length, 0, change);
  assert.equal(v.draft(), 'keep');
}
{
  const v = viewer();
  v.write('late');
  v.send();
  await v.advance(16000);
  v.compose.open();
  v.send();
  assert.equal(v.prompts.length, 1);
  assert.equal(v.sent.length, 1);
  v.report('other');
  assert.equal(v.draft(), 'late');
  v.report('late');
  await v.advance(500);
  assert.equal(v.keys.length, 0);
  assert.equal(v.draft(), undefined);
}
{
  const v = viewer();
  v.write('same');
  v.send();
  await v.advance(16000);
  v.window.confirm = () => true;
  v.compose.open();
  v.send();
  v.report('same');
  v.report('same');
  await v.advance(500);
  assert.equal(v.sent.length, 2);
  assert.equal(v.keys.length, 0, '同文重发不拿旧回报自动按 Return');
}
{
  const v = viewer();
  v.write('old');
  v.send();
  v.write('next');
  v.report('old');
  await v.advance(150);
  assert.equal(v.draft(), 'next');
  v.send();
  v.stored.set('glass.composeDraft', 'newer draft in another tab');
  v.report('next');
  await v.advance(150);
  assert.equal(v.draft(), 'newer draft in another tab');
}
{
  const v = viewer();
  v.write('中文');
  await v.advance(500);
  v.message({ t: 'textFocus', on: true });
  v.keySink.focus();
  assert.equal(v.document.activeElement, v.field);
  v.field.events.keydown({ key: 'Enter', metaKey: true, isComposing: true });
  v.disconnect();
  v.send();
  assert.equal(v.sent.length, 0);
  assert.equal(v.draft(), '中文');
  v.compose.hide();
  v.message({ t: 'textFocus', on: true });
  assert.equal(v.document.activeElement, v.keySink);
}
{
  const v = viewer();
  v.navigator.clipboard.read = async () => [{ types: ['image/png'], getType: () => ({ size: 100 }) }];
  v.pasteFromDevice('terminal');
  v.pasteFromDevice('terminal');
  await tick();
  assert.equal(v.sent.length, 1);
  v.report('text');
  await tick();
  assert.equal(v.keys.length, 0);
  v.report('', true);
  await tick();
  assert.equal(v.keys.length, 0, '无关图片不能触发 ⌃V');
  v.report('', true, v.sent[0].html);
  await tick();
  assert.deepEqual(v.keys, ['Control+V']);
  v.pasteFromDevice('terminal');
  await tick();
  v.disconnect();
  v.welcome();
  v.report('', true);
  await tick();
  assert.equal(v.keys.length, 1);
}
{
  const v = viewer();
  let answer;
  v.navigator.clipboard.readText = () => new Promise((r) => { answer = r; });
  v.pasteFromDevice('cmd');
  v.switchMachine('b');
  v.welcome();
  answer('old computer');
  await tick();
  assert.equal(v.sent.length, 0);
}
// Android 分享到 Glass 的文件无需先出现在手机剪贴板。
const photo = { name: 'Screenshot.jpg', type: 'image/jpeg', size: 735045 };
const pasteButton = v => v.document.getElementById('shared-paste');
async function ready(v) {
  const copy = v.copySharedPicture(photo);
  assert.equal(v.sent.length, 1);
  assert.equal(v.sent[0].image, photo);
  assert.equal(v.sent[0].paste, false);
  v.report('', true, 'unrelated');
  assert.equal(pasteButton(v).disabled, true);
  v.report('', true, v.sent[0].html);
  await copy;
  assert.equal(pasteButton(v).disabled, false);
  assert.deepEqual(v.keys, []);
}
{
  const v = viewer();
  assert.ok(v.isSinglePicture([photo]));
  assert.ok(v.isSinglePicture([{ name: 'a.PNG', type: 'application/octet-stream' }]));
  assert.ok(!v.isSinglePicture([photo, photo]));
  assert.ok(!v.isSinglePicture([{ name: 'a.pdf', type: 'application/pdf' }]));
  await v.copySharedPicture({ ...photo, size: (8 << 20) + 1 });
  v.perms.clipboard = false;
  await v.copySharedPicture(photo);
  assert.equal(v.sent.length, 0);
}
for (const route of ['button', 'cmd', 'terminal']) {
  const v = viewer();
  await ready(v);
  if (route === 'button') pasteButton(v).events.click();
  else v.pasteFromDevice(route);
  pasteButton(v).events.click();
  await v.advance(800);
  assert.deepEqual(v.keys, [route === 'terminal' ? 'Control+V' : 'Cmd+V']);
  assert.equal(v.sent.length, 1);
  assert.ok(v.document.getElementById('shared-picture').classList.contains('hidden'));
}
for (const change of ['disconnect', 'switchMachine', 'welcome', 'onHidden', 'expiry', 'changed', 'permission', 'local']) {
  const v = viewer();
  await ready(v);
  if (change === 'expiry') await v.advance(60001);
  else if (change === 'changed') v.report('replaced');
  else if (change === 'permission') v.perms.input = false;
  else if (change === 'local') v.compose.open();
  else v[change]('b');
  pasteButton(v).events.click();
  assert.deepEqual(v.keys, [], change);
}
for (const change of ['dismiss', 'timeout', 'disconnect']) {
  const v = viewer();
  const copy = v.copySharedPicture(photo);
  if (change === 'dismiss') v.document.getElementById('shared-dismiss').events.click();
  else if (change === 'timeout') await v.advance(30001);
  else v.disconnect();
  await copy;
  v.report('', true, v.sent[0].html);
  assert.equal(pasteButton(v).disabled, true);
  assert.equal(v.timers.size, 0);
  assert.deepEqual(v.keys, []);
}
console.log('OK    Glass compose、剪贴板和分享单图离线回归通过');
