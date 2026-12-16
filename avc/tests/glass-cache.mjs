// node tests/glass-cache.mjs [path/to/web/sw.js]
// 直接运行 service worker 的 fetch 处理器。网络、Cache Storage、页面都在内存里。
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { webcrypto as crypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(process.argv[2] || new URL('../../web/sw.js', import.meta.url), 'utf8');
const scope = 'https://glass.invalid/';
const url = (value) => new URL(value.url ?? value, scope).href;
const events = {}, stores = new Map(), clients = new Map(), requests = [];
const caches = {
  async keys() { return [...stores.keys()]; },
  async delete(name) { return stores.delete(name); },
  async open(name) {
    if (!stores.has(name)) stores.set(name, new Map());
    const store = stores.get(name);
    return {
      async match(key) { return store.get(url(key))?.clone(); },
      async put(key, response) { store.set(url(key), response.clone()); },
      async keys() { return [...store.keys()].map((key) => new Request(key)); },
      async delete(key) { return store.delete(url(key)); },
    };
  },
};
const self = {
  registration: { scope }, location: new URL('sw.js', scope),
  clients: { get: async (id) => clients.get(id), matchAll: async () => [...clients.values()] },
  addEventListener(name, cb) { events[name] = cb; },
};
const v1 = '1796956800000', v2 = '1796956801234';
let now = Number(v1), version = v1, offline = false, configDown = false, build = 'one';
const hits = (path) => requests.filter((key) => key === url(path)).length;
async function network(request) {
  const key = url(request);
  requests.push(key);
  if (offline || (configDown && key === url('config.json'))) throw new TypeError('offline');
  if (key === url('config.json')) return Response.json({ version, request: requests.length });
  const type = key.endsWith('.js') && !key.endsWith('error.js') ? 'application/javascript' : 'text/html';
  return new Response(build, { headers: { 'Content-Type': type } });
}
runInNewContext(source, {
  self, caches, URL, Request, Response, Headers, AbortController, AbortSignal, File, crypto, fetch: network, Date: { now: () => now },
  setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout,
}, { timeout: 1000 });

async function load(path, { clientId = '', resultingClientId = '', destination = '', mode = 'cors', method = 'GET', cache = 'default' } = {}) {
  const request = { url: url(path), mode, method, destination, cache };
  const lifetimes = [];
  let response;
  events.fetch({
    request, clientId, resultingClientId,
    respondWith(p) { assert.equal(response, undefined); response = p; },
    waitUntil(p) { lifetimes.push(p); },
  });
  const result = await (response ?? network(request));
  await Promise.all(lifetimes);
  return result.text();
}
function navigate(id) {
  clients.set(id, { id, url: scope });
  return load('/', { mode: 'navigate', destination: 'document', resultingClientId: id });
}
const script = (clientId, path = 'main.js') => load(path, { clientId, destination: 'script' });

await navigate('first');
assert.equal(await script('first'), 'one');
assert.equal(hits('main.js'), 1);
assert.ok(stores.get('glass-js-' + v1)?.has(url('main.js')), 'JS 进入对应版本的缓存');
await navigate('second');
assert.equal(await script('second'), 'one');
assert.equal(hits('main.js'), 1, '同版本重新打开时不拉取重复模块');

version = v2;
build = 'two';
const before = hits('config.json');
for (const clientId of ['first', 'second']) {
  const config = JSON.parse(await load('config.json', { clientId }));
  assert.equal(config.version, v2);
}
assert.equal(hits('config.json'), before + 2, '页面请求配置时总是先访问网络');
await navigate('third');
assert.equal(await script('third'), 'two');
assert.equal(await script('third'), 'two');
assert.equal(hits('main.js'), 2, '版本变更只拉一次新模块');
assert.ok(stores.get('glass-js-' + v2)?.has(url('main.js')));
assert.ok(!stores.has('glass-js-' + v1), '清理旧版 JS 缓存');
assert.ok(stores.has('glass-shell'), '保留离线 shell');

// 未绑定的页面、fetch() 读源码、普通脚本和 worker 都不能复用模块缓存。
for (const opts of [
  { clientId: 'unknown', destination: 'script' },
  { clientId: 'third' },
  { clientId: 'third', destination: 'script', cache: 'reload' },
  { clientId: 'third', destination: 'script', mode: 'no-cors' },
  { clientId: 'third', destination: 'worker' },
]) {
  const count = hits('main.js');
  await load('main.js', opts);
  assert.equal(hits('main.js'), count + 1, JSON.stringify(opts));
}
for (const path of ['main.js?bypass=1', 'error.js']) {
  await script('third', path);
  await script('third', path);
  assert.equal(hits(path), 2, '带查询参数的请求和 HTML 响应不进模块缓存');
}
for (const path of ['api/session', 'admin/status', 'ports/123/main.js', 'https://other.invalid/main.js']) {
  await script('third', path);
  await script('third', path);
  assert.equal(hits(path), 2);
  for (const store of stores.values()) assert.ok(!store.has(url(path)), '不能缓存 ' + path);
}
now += 30001;
const beforeExpiry = hits('main.js');
await script('third');
assert.equal(hits('main.js'), beforeExpiry + 1, '启动窗口过后恢复 networkFirst');

for (const bad of [undefined, '0', 'not-a-version']) {
  version = bad;
  const id = 'bad-' + bad;
  await navigate(id);
  const beforeBad = hits('main.js');
  await script(id);
  await script(id);
  assert.equal(hits('main.js'), beforeBad + 2, '不能复用缺失或格式错误的版本号');
}

// 单独让版本查询失败，仍可拿到新 JS，不能信任 shell 里的旧 config.json。
configDown = true;
build = 'unknown';
await navigate('unversioned');
const count = hits('main.js');
assert.equal(await script('unversioned'), 'unknown');
assert.equal(await script('unversioned'), 'unknown');
assert.equal(hits('main.js'), count + 2, '查不到版本时退回 networkFirst');
offline = true;
assert.equal(await navigate('offline'), 'unknown');
assert.equal(await script('offline'), 'unknown', '断网后仍能打开 shell');
// 两次分享即使同名也不能串图，前一个 tab 不得消费第二次分享。
async function postPicture(content) {
  const data = new FormData();
  data.append('files', new File([content], '截图.jpg', { type: 'image/jpeg' }));
  data.append('title', '截图');
  let response;
  events.fetch({
    request: { url: url('share'), method: 'POST', formData: async () => data },
    respondWith(p) { response = p; },
  });
  const result = await response;
  assert.equal(result.status, 303);
  const id = new URL(result.headers.get('location')).searchParams.get('shared');
  assert.ok(id);
  return 'shared/' + id + '/';
}
const a = await postPicture('one'), b = await postPicture('two');
assert.notEqual(a, b);
const share = await caches.open('glass-share');
assert.equal(await share.match(a + 'file/0'), undefined);
assert.equal(await (await share.match(b + 'file/0')).text(), 'two');
assert.equal(await (await share.match(b + 'text')).text(), '截图');
console.log('OK    Glass JS 缓存、连续分享离线回归通过');
