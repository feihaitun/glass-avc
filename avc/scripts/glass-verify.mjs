// glass-verify.mjs：avc-glass-verify（scripts/glass-verify.sh）起好测试模式的 Glass 和 headless Chrome
// 之后跑这个。它让 Chrome 假装成一台手机（竖屏 424×924、3 倍屏、触屏、Android UA）连上去，按
// docs/Glass改动清单.md 每条补丁的「怎么验」试一遍。
//
// 输出：每项一行，制表符分隔「状态\t项\t说明」，由 glass-verify.sh 转成 OK/FAIL/SKIP 行。
// 过程（--verbose）写 stderr。只用 Node 22 自带的 fetch 和 WebSocket，不装依赖。
//
// 看结果靠三处：
//   - 测试模式的 Glass 自带的 /test/input（收到的键鼠事件）、/test/updates；
//   - host.log（麦克风开关）；
//   - 页面里预先包一层 Worker：记下 worker 发回来的画面尺寸、状态、日志、帧率，和页面发给 Mac 的
//     viewport（要多大的画面）请求。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const opt = { cdp: '', host: '', tokenFile: '', logs: '', only: [], verbose: false };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  const next = () => process.argv[++i] ?? '';
  if (a === '--cdp') opt.cdp = next();
  else if (a === '--host') opt.host = next().replace(/\/+$/, '');
  else if (a === '--token-file') opt.tokenFile = next();
  else if (a === '--logs') opt.logs = next();
  else if (a === '--only') opt.only = next().split(',').map((s) => s.trim()).filter(Boolean);
  else if (a === '--verbose') opt.verbose = true;
  else {
    process.stderr.write(`glass-verify.mjs：未知参数 ${a}\n`);
    process.exit(2);
  }
}
if (!opt.cdp || !opt.host || !opt.tokenFile || !opt.logs) {
  process.stderr.write('glass-verify.mjs：要 --cdp、--host、--token-file、--logs\n');
  process.exit(2);
}

// 检查项，按执行顺序。名字和 README 的补丁编号对应关系写在说明里。
const CHECKS = [
  'connect',
  'update-prompt', // 补丁 9
  'cursor-edge', // 补丁 1
  'cursor-follow', // 改动 10
  'toolbar-layout', // 改动 11、12
  'mic-auto', // 补丁 8
  'mic-handback', // 补丁 8
  'two-finger-scroll', // 补丁 5
  'pinch-threshold', // 补丁 4
  'zoom-pill', // 补丁 3
  'zoom-resolution', // 补丁 6
  'stall-reconnect', // 补丁 7
  'low-data', // 补丁 2
  'low-data-cellular', // 改动 13
  'paste-from-device', // 改动 14
  'compose', // 改动 15
  'link-backup', // 改动 16
  'adaptive-quality', // 改动 19
  'warm-start', // 改动 20
  'clear-feedback', // 改动 23
  'share-picture', // 改动 24，最后才在临时 Downloads 验证多图回退
  ...(opt.only.length === 1 && opt.only[0] === 'voice-uplink' ? ['voice-uplink'] : []),
];
const unknown = opt.only.filter((n) => !CHECKS.includes(n));
if (unknown.length) {
  process.stderr.write(`glass-verify.mjs：没有这些检查项：${unknown.join(', ')}（有：${CHECKS.join(', ')}）\n`);
  process.exit(2);
}
const want = (name) => name === 'connect' || !opt.only.length || opt.only.includes(name);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const debug = (...a) => {
  if (opt.verbose) process.stderr.write(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${a.join(' ')}\n`);
};
function report(status, name, detail) {
  process.stdout.write(`${status}\tglass-verify/${name}\t${String(detail).replace(/[\t\n]+/g, ' ')}\n`);
}
async function waitFor(fn, ms, step = 250) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(step);
  }
}

// ---------------------------------------------------------------- Glass 那边
const token = readFileSync(opt.tokenFile, 'utf8').trim();
const pageUrl = (query = '') => `${opt.host}/${query}#t=${token}`;
async function hostJson(path) {
  const r = await fetch(`${opt.host}${path}`);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return r.json();
}
const inputEvents = async () => (await hostJson('/test/input')).events ?? [];
function hostLog() {
  try {
    return readFileSync(join(opt.logs, 'host.log'), 'utf8');
  } catch {
    return '';
  }
}
const countLog = (re) => hostLog().split('\n').filter((l) => re.test(l)).length;
const micOnCount = () => countLog(/: microphone on\s*$/);
const micOffCount = () => countLog(/: microphone off\s*$/);

// ---------------------------------------------------------------- Chrome（CDP）
let browserWs;
await waitFor(async () => {
  try {
    browserWs = (await (await fetch(`http://127.0.0.1:${opt.cdp}/json/version`)).json()).webSocketDebuggerUrl;
  } catch {}
  return browserWs;
}, 15000);
if (!browserWs) {
  report('FAIL', 'connect', `连不上 headless Chrome 的调试端口 ${opt.cdp}`);
  process.exit(1);
}
const ws = new WebSocket(browserWs);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', reject);
});
let seq = 0;
const pending = new Map();
const events = [];
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  } else if (m.method) events.push(m);
});
function cmd(method, params = {}, sessionId) {
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
}
const { result: { targetId } } = await cmd('Target.createTarget', { url: 'about:blank' });
const { result: { sessionId: page } } = await cmd('Target.attachToTarget', { targetId, flatten: true });
async function evaluate(expression, session = page) {
  const r = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, session);
  if (r.result?.exceptionDetails) throw new Error(`evaluate: ${r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text}`);
  return r.result?.result?.value;
}

// 每次打开页面前先包一层 Worker，Glass 的 main.js 拿到的就是包过的。
const HOOK = `(() => {
  // Test copy/paste without reading or replacing the Mac's real clipboard.
  let items = [];
  const clipboard = Object.assign(new EventTarget(), {
    async write(v) { items = [...v]; },
    async read() { return [...items]; },
    async writeText(v) { items = [new ClipboardItem({'text/plain':new Blob([v],{type:'text/plain'})})]; },
    async readText() { return items[0]?.types.includes('text/plain') ? (await items[0].getType('text/plain')).text() : ''; },
  });
  Object.defineProperty(navigator, 'clipboard', { value: clipboard });
  const W = window.Worker;
  const avc = (window.__avc = { sizes: 0, viewports: [], logs: [], statuses: [], stats: [], updates: 0, uploads: 0 });
  window.Worker = class extends W {
    constructor(...a) {
      super(...a);
      this.addEventListener('message', ({ data: d }) => {
        if (!d) return;
        const at = Date.now();
        if (d.type === 'size') {
          avc.sizes++;
          if (d.stream === 0) avc.picture = { width: d.width, height: d.height };
        }
        else if (d.type === 'log') avc.logs.push({ at, msg: String(d.msg) });
        else if (d.type === 'status') avc.statuses.push({ at, text: String(d.text) });
        else if (d.type === 'stats') avc.stats.push({ at, fps: d.fps, lag: d.linkLagMs, mbps: d.mbps });
      });
    }
    postMessage(m, ...r) {
      try {
        if (m?.type === 'localCursor') avc.localCursor = m.on;
        if (m?.type === 'sendFile') avc.uploads++;
        if (m && m.type === 'control' && m.msg) {
          if (m.msg.t === 'viewport') avc.viewports.push({ at: Date.now(), streams: m.msg.streams });
          if (m.msg.t === 'update') avc.updates++;
        }
      } catch {}
      return super.postMessage(m, ...r);
    }
  };
})();`;

const W = 424;
const H = 924;
await cmd('Emulation.setUserAgentOverride', {
  userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Mobile Safari/537.36',
  platform: 'Android',
}, page);
await cmd('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 3, mobile: true }, page);
await cmd('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, page);
await cmd('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, page);
await cmd('Page.addScriptToEvaluateOnNewDocument', { source: HOOK }, page);
await cmd('Page.enable', {}, page);

const avc = (expr) => evaluate(`(() => { const a = window.__avc; return a ? (${expr}) : undefined; })()`);
async function openGlass(query = '') {
  const mark = events.length;
  await cmd('Page.navigate', { url: pageUrl(query) }, page);
  const ok = await waitFor(async () => (await avc('a.sizes')) > 0, 40000);
  // worker.js 的调试会话（停住视频那一项要在 worker 里下断点）
  const attached = events.slice(mark).filter((e) => e.method === 'Target.attachedToTarget'
    && e.params.targetInfo.type === 'worker' && /worker\.js/.test(e.params.targetInfo.url));
  return { ok: Boolean(ok), worker: attached.at(-1)?.params.sessionId };
}

function touch(type, points) {
  return cmd('Input.dispatchTouchEvent', {
    type,
    touchPoints: points.map(([x, y], i) => ({ x, y, id: i + 1, radiusX: 5, radiusY: 5, force: 1 })),
  }, page);
}
async function drag(from, step, n, gap = 16) {
  await touch('touchStart', [from]);
  for (let i = 1; i <= n; i++) {
    await touch('touchMove', [[from[0] + step[0] * i, from[1] + step[1] * i]]);
    await sleep(gap);
  }
  await touch('touchEnd', []);
}
async function tap(x, y) {
  await touch('touchStart', [[x, y]]);
  await sleep(60);
  await touch('touchEnd', []);
}
// 两指：a、b 是起点，move(i) 给第 i 步两指的位置
async function twoFinger(a, b, steps, move, gap = 30) {
  await touch('touchStart', [a, b]);
  for (let i = 1; i <= steps; i++) {
    await touch('touchMove', move(i));
    await sleep(gap);
  }
  await touch('touchEnd', []);
}
const zoomNow = async () => parseFloat((await evaluate(`document.getElementById('zoom-level')?.textContent ?? '1'`)) || '1');
const C = [W / 2, H / 2]; // 屏幕中间（测试图案 16:9，竖屏时在中间一条）
async function pinch(fromHalf, toHalf, steps = 12) {
  await twoFinger([C[0] - fromHalf, C[1]], [C[0] + fromHalf, C[1]], steps, (i) => {
    const d = fromHalf + ((toHalf - fromHalf) * i) / steps;
    return [[C[0] - d, C[1]], [C[0] + d, C[1]]];
  }, 40);
}
async function resetZoom() {
  if ((await zoomNow()) === 1) return;
  await evaluate(`document.getElementById('zoom-reset')?.click(), true`);
  await sleep(500);
  if ((await zoomNow()) !== 1) await pinch(Math.min(150, 60 * (await zoomNow())), 60);
  await sleep(500);
}
const setVisibility = (state) => evaluate(`(() => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => '${state}' });
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => ${state === 'hidden'} });
  document.dispatchEvent(new Event('visibilitychange'));
  return document.visibilityState;
})()`);

// Clear Feedback：只看实际工具栏状态，不能拿已获取录音权限代替语音连通。
async function expectMic(state, timeout = 3000) {
  const live = state === 'live';
  const ok = await waitFor(() => evaluate(`(() => {
    const b = document.getElementById('btn-mic');
    return b.dataset.state === '${state}' && b.getAttribute('aria-pressed') === '${live}'
      && b.hasAttribute('data-pressed') === ${live} && (${live} || !b.hasAttribute('data-meter'));
  })()`), timeout, 40);
  if (!ok) {
    const got = await evaluate("document.getElementById('btn-mic').dataset.state");
    throw Error(`麦克风状态预期 ${state}，实际 ${got}，请核对按下态和音量指示`);
  }
}
async function menuToggle(label, value) {
  const found = await evaluate(`(() => {
    const el = document.querySelector('ui-menu-checkbox-item[value="${label}"]');
    el?.dispatchEvent(new CustomEvent('checkedchange', { detail: { value: ${value} }, cancelable: true }));
    return !!el;
  })()`);
  if (!found) throw Error('More 里找不到 ' + label);
}

// ---------------------------------------------------------------- 开始
const testingVoice = opt.only.length === 1 && opt.only[0] === 'voice-uplink';
if (testingVoice) {
  // 交替的两段合成音与停顿。不读取真话筒，也不用 Chrome 的间歇蜂鸣。
  await cmd('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ac = new AudioContext({ sampleRate: 48000 });
      const out = ac.createMediaStreamDestination();
      const osc = ac.createOscillator(), gain = ac.createGain();
      osc.type = 'sawtooth';
      for (let i = 0; i < 30; i++) {
        const t = ac.currentTime + i * 0.75;
        osc.frequency.setValueAtTime(180 + i % 5 * 42, t);
        osc.frequency.linearRampToValueAtTime(290, t + 0.55);
        gain.gain.setValueAtTime(0.22, t);
        gain.gain.setValueAtTime(0, t + 0.56);
      }
      osc.connect(gain).connect(out);
      osc.start();
      await ac.resume();
      const track = out.stream.getAudioTracks()[0], stop = track.stop.bind(track);
      window.__avc.track = track;
      track.stop = () => { stop(); ac.close(); };
      return out.stream;
    };
  })()` }, page);
}
const first = await openGlass();
if (!first.ok) {
  report('FAIL', 'connect', '40 秒内没连上测试模式的 Glass（没收到画面）');
  for (const n of CHECKS.slice(1)) if (want(n)) report('SKIP', n, '没连上');
  ws.close();
  process.exit(1);
}
report('OK', 'connect', '连上测试模式的 Glass，收到画面');
await sleep(1500);
const firstViewport = (await avc('a.viewports[0]?.streams?.[0]')) ?? null;
debug('first viewport', JSON.stringify(firstViewport));
const micOnBase = micOnCount();

// 补丁 9：有新版时只提示，没有 Update 按钮
if (want('update-prompt')) {
  try {
    if (!first.worker) throw new Error('找不到 worker.js 的调试会话');
    const before = (await hostJson('/test/updates')).count;
    // 在 worker 里伪造一条 Mac 发来的 updateAvailable，走的是 Glass 自己的消息处理
    await evaluate(`self.postMessage({ type: 'control', msg: { t: 'updateAvailable', current: '0.0.1', version: '9.9.9' } }), true`, first.worker);
    await sleep(1500);
    const seen = await evaluate(`document.body.innerText.includes('9.9.9')`);
    const buttons = await evaluate(`[...document.querySelectorAll('button')].filter((b) => b.offsetParent && /^\\s*update\\s*$/i.test(b.textContent || '')).length`);
    const after = (await hostJson('/test/updates')).count;
    if (!seen) report('FAIL', 'update-prompt', '伪造了 9.9.9 的更新消息，页面上没出现提示');
    else if (buttons > 0) report('FAIL', 'update-prompt', `更新提示里有 Update 按钮（${buttons} 个），补丁 9 没起作用`);
    else if (after !== before) report('FAIL', 'update-prompt', 'Mac 收到了更新请求');
    else report('OK', 'update-prompt', '有新版只提示，没有 Update 按钮');
  } catch (e) {
    report('FAIL', 'update-prompt', e.message);
  }
}

// 改动 10：测试 host 没有真实鼠标，从 worker 注入两种 cursor 消息。
if (want('cursor-follow')) {
  try {
    if (!first.worker) throw new Error('找不到 worker.js 的调试会话');
    if (!(await avc('a.localCursor'))) throw new Error('Trackpad 模式没向 host 请求由本机绘制指针');
    const sendPosition = (x, y, flags) => evaluate(`self.postMessage({ type: 'cursor',
      pos: { stream: 0, shape: 0, x: ${x}, y: ${y}, flags: ${flags} } }), true`, first.worker);
    // 画面按 object-fit:contain 居中，先扣掉黑边再把手机箭头换算到 host 坐标。
    const atTarget = () => evaluate(`(() => {
      const pointer = document.querySelector('#tp-cursor:not(.hidden)');
      const display = document.querySelector('#screens > [data-stream="0"]:not(.hidden)');
      const size = window.__avc.picture;
      if (!pointer || !display || !size) return false;
      const p = pointer.getBoundingClientRect(), r = display.getBoundingClientRect();
      const scale = Math.min(r.width / size.width, r.height / size.height);
      const x = r.left + r.width / 2 + 0.25 * size.width * scale;
      const y = r.top + r.height / 2 - 0.25 * size.height * scale;
      return Math.hypot(x - p.left, y - p.top) < 2;
    })()`);
    await sendPosition(0.75, 0.25, 1); // CURSOR_VISIBLE
    if (!(await waitFor(atTarget, 1500, 40))) throw new Error('远端鼠标移到画面右上，手机箭头没跟上');
    await sendPosition(0.25, 0.75, 3); // CURSOR_VISIBLE | CURSOR_YOURS
    await sleep(150);
    if (!(await atTarget())) throw new Error('自己的回传把箭头拉回了旧位置');
    const base = (await inputEvents()).length;
    await tap(...C);
    const move = await waitFor(async () => (await inputEvents()).slice(base).find(e => e.t === 'move'), 1500, 60);
    if (!move || !(Math.hypot(move.x - 0.75, move.y - 0.25) < 0.01)) {
      throw new Error('点按时测试 host 收到的位置与箭头不一致');
    }
    report('OK', 'cursor-follow', '箭头跟随远端鼠标，忽略自己的回传，点按落在新位置');
  } catch (e) {
    report('FAIL', 'cursor-follow', e.message);
  }
}

// 改动 11、12：在同一连接里模拟转屏，按实际按钮位置判断有没有多换一排或出界。
if (want('toolbar-layout')) {
  const resize = (width, height) => cmd('Emulation.setDeviceMetricsOverride',
    { width, height, deviceScaleFactor: 3, mobile: true }, page);
  try {
    for (const [width, height, mode] of [[363, 792, 'rows'], [792, 363, 'side']]) {
      await resize(width, height);
      const ready = await waitFor(() => evaluate(`innerWidth === ${width} && innerHeight === ${height}
        && document.documentElement.dataset.toolbar === '${mode}'`), 2000, 50);
      if (!ready) throw new Error(`${width}×${height} 没切到 ${mode} 模式`);
      const layout = await evaluate(`(() => {
        const bar = document.getElementById('toolbar').getBoundingClientRect();
        // Stats is off by default. Measure it in both orientations without persisting a preference.
        const hud = document.getElementById('hud');
        const hidden = hud.classList.contains('hidden');
        hud.classList.remove('hidden');
        const info = hud.getBoundingClientRect();
        hud.classList.toggle('hidden', hidden);
        const buttons = [...document.querySelectorAll('#toolbar button')]
          .filter(b => b.getClientRects().length).map(b => ({ id: b.id, r: b.getBoundingClientRect() }));
        const side = document.documentElement.dataset.toolbar === 'side';
        const axis = b => Math.round(side ? b.r.left : b.r.top);
        const lines = [...new Set(buttons.map(axis))].sort((a, b) => a - b);
        const on = (id, i) => buttons.some(b => b.id === id && axis(b) === lines[i]);
        const fits = r => r.width > 0 && r.height > 0 && r.left >= -0.5 && r.top >= -0.5 &&
          r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5;
        const panels = [...document.querySelectorAll('[anchor="#toolbar"]')];
        return { counts: lines.map(line => buttons.filter(b => axis(b) === line).length),
          fits: fits(bar) && buttons.every(b => fits(b.r)),
          statsClear: fits(info) && (side ? info.right <= bar.left : info.top >= bar.bottom),
          placed: (side ? bar.left > innerWidth - 110 : bar.bottom < 110)
            && on('btn-machines', 0) && on('btn-upload', 0)
            && on('btn-fullscreen', 1) && on('btn-hide-toolbar', 1),
          menus: panels.length > 0 && panels.every(p => p.getAttribute('side') === (side ? 'left' : 'bottom')
            && p.getAttribute('align') === (side ? 'start' : 'end')) };
      })()`);
      debug('toolbar-layout', width, height, JSON.stringify(layout));
      if (layout.counts.join('+') !== '10+9' || !layout.fits || !layout.placed || !layout.menus || !layout.statsClear) {
        throw new Error(`${width}×${height} 菜单栏布局异常，${JSON.stringify(layout)}`);
      }
    }
    report('OK', 'toolbar-layout', '363×792 顶部两排、792×363 右边两列，Stats 无遮挡，19 个按钮都在屏幕内，横屏菜单向左开');
  } catch (e) {
    report('FAIL', 'toolbar-layout', e.message);
  } finally {
    await resize(W, H);
    await sleep(500);
  }
}

// 补丁 1：光标能到屏幕最右、最下一像素
if (want('cursor-edge')) {
  try {
    const base = (await inputEvents()).length;
    // 触控板模式：单指往右下拖两次，光标早就该顶到角上
    await drag([120, 300], [8, 16], 30);
    await sleep(200);
    await drag([120, 300], [8, 16], 30);
    await sleep(500);
    const moves = (await inputEvents()).slice(base).filter((e) => e.t === 'move');
    if (!moves.length) {
      report('FAIL', 'cursor-edge', '单指拖动后 Mac 没收到光标移动');
    } else {
      const mx = Math.max(...moves.map((e) => e.x));
      const my = Math.max(...moves.map((e) => e.y));
      const where = `x=${mx.toFixed(5)}, y=${my.toFixed(5)}`;
      if (mx >= 0.999 && my >= 0.999) report('OK', 'cursor-edge', `光标到了右下角（${where}）`);
      else report('FAIL', 'cursor-edge', `光标最远到 ${where}，要 ≥ 0.999 才碰得到最边上一像素`);
    }
  } catch (e) {
    report('FAIL', 'cursor-edge', e.message);
  }
}

if (testingVoice) {
  const rows = (tag) => readFileSync(join(opt.logs, 'voice.log'), 'utf8').split('\n')
    .filter(line => line.startsWith(tag + ' ')).map(line => JSON.parse(line.slice(tag.length + 1)));
  const mode = () => evaluate("document.getElementById('btn-mic').dataset.voice");
  const expectMode = async (name) => {
    if (!await waitFor(async () => await mode() === name, 6500, 60)) {
      const trace = await avc("a.logs.filter(e=>/voice|microphone/.test(e.msg)).slice(-8).map(e=>e.msg)");
      throw Error(`预期 ${name}，实际 ${await mode()}，${trace}`);
    }
    await expectMic(name === 'retrying' ? name : 'live');
  };
  // 合成输入有停顿。数值既要有变化，又要能在关闭后彻底停掉。
  const movingMeter = async () => {
    const levels = new Set();
    if (!await waitFor(async () => {
      const level = await evaluate(`(() => {
        const meter = document.querySelector('#btn-mic[data-meter] .mic-meter');
        if (!meter?.getClientRects().length) return null;
        return parseFloat(getComputedStyle(meter).getPropertyValue('--level'));
      })()`);
      if (Number.isFinite(level) && level >= 0 && level <= 1) levels.add(level);
      return levels.size >= 2;
    }, 2500, 50)) throw Error('开麦后音量指示没有随合成输入变化');
  };
  try {
    // 在真实编码器和 WebSocket 之间串一个受限的发送队列，200 kbps、单程 50 ms。
    // 只计音频应用数据。另算等时长的 PCM 排队，不实际向慢链路灌入大包。
    if (!first.worker) throw Error('找不到测试用 worker');
    await evaluate(`(() => {
      // 暂缓第一次能力查询的返回，稳定覆盖本地采集已启动但还没握手的状态。
      const supported = AudioEncoder.isConfigSupported.bind(AudioEncoder);
      AudioEncoder.isConfigSupported = async (config) => {
        AudioEncoder.isConfigSupported = supported;
        await new Promise(resolve => { self.allowEncoder = resolve; });
        return supported(config);
      };
      const send = WebSocket.prototype.send;
      const path = self.voicePath = { total: 0, maxQueueMs: 0, last: 0 };
      WebSocket.prototype.send = function(packet) {
        if (this.protocol !== 'avc.opus.v1' || typeof packet === 'string') return send.call(this, packet);
        self.testVoiceSocket = this;
        const now = performance.now();
        const start = Math.max(now, path.last);
        path.maxQueueMs = Math.max(path.maxQueueMs, start - now);
        path.total++;
        path.last = start + packet.byteLength / 25;
        setTimeout(() => { if (this.readyState === 1) send.call(this, packet); }, path.last - now + 50);
      };
    })()`, first.worker);
    await expectMic('off');
    await tap(C[0], C[1]);
    await expectMic('connecting');
    if (!await waitFor(() => evaluate("typeof self.allowEncoder === 'function'", first.worker), 3000, 40)) {
      throw Error('没有开始查询 Opus 编码支持');
    }
    await evaluate('self.allowEncoder()', first.worker);
    await expectMode('opus');
    if (await evaluate("document.querySelector('#btn-mic').hasAttribute('data-meter') || localStorage.getItem('glass.micActivity') === '1'")) {
      throw Error('音量指示应默认关闭');
    }
    await sleep(5250);
    const path = await evaluate('self.voicePath', first.worker);
    if (path.total < 225 || path.maxQueueMs > 150) throw Error('200 kbps 语音通道持续积压');
    const pcm = async () => (await hostJson('/test/records?kind=mic')).records.length;
    if (await pcm()) throw Error('压缩时仍在走原始麦克风通道');
    const before = micOffCount();
    await setVisibility('hidden');
    if (!await waitFor(() => micOffCount() > before && rows('STATS').length, 4000)) throw Error('退后台没有释放话筒');
    await expectMic('off');
    const [rx] = rows('STATS'), [sink] = rows('SINK');
    if (!sink || rx.frames < 225 || rx.frames > 295 || rx.frames !== sink.packets ||
        sink.samples !== rx.frames * 960 || sink.peak < 1000 || sink.dropped || rx.acks < rx.frames / 5) {
      throw Error(`解码或回执不一致 ${JSON.stringify({rx, sink})}`);
    }
    const raw = rx.frames * 496 * 4;
    const bytes = rx.bytes + rx.frames * 4;
    if (raw / bytes < 10) throw Error('上行音频应用数据没有减少一个数量级');
    await setVisibility('visible');
    await expectMode('opus');
    await menuToggle('Show microphone activity', true);
    if (!await evaluate("localStorage.getItem('glass.micActivity') === '1'")) throw Error('没有保存音量指示偏好');
    await movingMeter();
    await avc("a.track.dispatchEvent(new Event('mute'))");
    await expectMic('muted');
    await avc("a.track.dispatchEvent(new Event('unmute'))");
    await expectMic('live');
    await movingMeter();
    const down = micOffCount();
    const connections = await avc('a.statuses.length');
    await evaluate('self.testVoiceSocket.close()', first.worker);
    await expectMode('retrying');
    await expectMode('opus');
    await sleep(600);
    if (micOffCount() !== down || await pcm() || await avc('a.statuses.length') !== connections) {
      throw Error('模拟语音链路断开导致控制连接重建、输入设备断开或 PCM 回流');
    }
    await movingMeter();
    await menuToggle('Compressed microphone', false);
    await expectMode('pcm');
    if (!await waitFor(() => rows('STATS').length >= 3, 3000)) throw Error('新连接未释放');
    if (!await waitFor(async () => await pcm() > 30, 2000)) throw Error('菜单切换没有恢复 PCM');
    await evaluate("document.getElementById('btn-mic').click()");
    await expectMic('off');
    const next = await openGlass('?avc-check=voice-pcm');
    if (!next.ok) throw Error('原始模式未连上');
    await tap(C[0], C[1]);
    await expectMode('pcm');
    if (!await waitFor(async () => (await pcm()) > 40, 3000)) throw Error('原始音频未恢复');
    await movingMeter();
    await menuToggle('Show microphone activity', false);
    await sleep(250);
    if (await evaluate("document.querySelector('#btn-mic').hasAttribute('data-meter') || localStorage.getItem('glass.micActivity') === '1'")) {
      throw Error('关闭音量指示后仍在显示或未保存偏好');
    }
    await expectMic('live');
    await evaluate("document.getElementById('btn-mic').click()");
    await expectMic('off');
    await evaluate(`navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('No permission', 'NotAllowedError'); };
      document.getElementById('btn-mic').click()`);
    await expectMic('error');
    report('OK', 'voice-uplink', `${sink.packets} 包，${sink.samples} 样本，PCM ${raw} B → Opus 含序号 ${bytes} B，减少 ${(raw / bytes).toFixed(1)} 倍。模拟 200 kbps，Opus 最长排队 ${path.maxQueueMs.toFixed(1)} ms，同步长 PCM 理论积压 ${Math.round(raw/25 - rx.frames*20)} ms。后台释放、前台恢复、音频单独重连、切换记忆、麦克风六种状态与可选音量指示通过`);
  } catch (e) { report('FAIL', 'voice-uplink', e.message); }
}

// 补丁 8：点一下屏幕麦克风就自己开；切走让出，切回来再开
let micOn = false;
if (want('mic-auto') || want('mic-handback')) {
  if (!(await evaluate('navigator.userActivation.hasBeenActive'))) await tap(C[0], C[1]);
  micOn = Boolean(await waitFor(() => micOnCount() > micOnBase, 5000));
}
if (want('mic-auto')) {
  if (micOn) report('OK', 'mic-auto', '第一次点屏幕后麦克风自己开了');
  else report('FAIL', 'mic-auto', '点过屏幕 5 秒，host 日志里没有 microphone on');
}
if (want('mic-handback')) {
  if (!micOn) {
    report('SKIP', 'mic-handback', '麦克风没开，没法验让出');
  } else {
    try {
      const off0 = micOffCount();
      await setVisibility('hidden');
      const off = await waitFor(() => micOffCount() > off0, 4000);
      const on0 = micOnCount();
      await setVisibility('visible');
      const on = await waitFor(() => micOnCount() > on0, 5000);
      if (!off) report('FAIL', 'mic-handback', '页面切到后台 4 秒，麦克风没关');
      else if (!on) report('FAIL', 'mic-handback', '切到后台关了，切回来 5 秒没再开');
      else report('OK', 'mic-handback', '切到后台麦克风关，切回来又开');
    } catch (e) {
      report('FAIL', 'mic-handback', e.message);
    }
  }
}

// 补丁 5：两指一起滑不滚动 Mac
if (want('two-finger-scroll')) {
  try {
    const base = (await inputEvents()).length;
    await twoFinger([C[0] - 60, C[1] + 100], [C[0] + 60, C[1] + 100], 16, (i) => [
      [C[0] - 60, C[1] + 100 - i * 14],
      [C[0] + 60, C[1] + 100 - i * 14],
    ], 25);
    await sleep(600);
    const fresh = (await inputEvents()).slice(base);
    const scrolls = fresh.filter((e) => /scroll|wheel/i.test(String(e.t)));
    if (scrolls.length) report('FAIL', 'two-finger-scroll', `两指上滑，Mac 收到 ${scrolls.length} 个滚动事件`);
    else report('OK', 'two-finger-scroll', `两指上滑没发滚动（Mac 收到 ${fresh.length} 个输入事件）`);
    await resetZoom();
  } catch (e) {
    report('FAIL', 'two-finger-scroll', e.message);
  }
}

// 补丁 4：两指一起移、顺带张开 10%，不算放大
if (want('pinch-threshold')) {
  try {
    await sleep(800);
    const a = [C[0] - 60, C[1] + 100];
    const b = [C[0] + 60, C[1] + 100];
    // 前 8 像素里两指间距从 120 变成 132（10%），之后一起往上移
    await twoFinger(a, b, 15, (i) => {
      if (i === 1) return [[a[0] - 6, a[1] - 8], [b[0] + 6, b[1] - 8]];
      return [[a[0] - 6, a[1] - 8 - (i - 1) * 14], [b[0] + 6 + ((i % 3) - 1), b[1] - 8 - (i - 1) * 14]];
    }, 25);
    await sleep(400);
    const z = await zoomNow();
    if (z > 1.01) report('FAIL', 'pinch-threshold', `两指一起移、间距只变 10%，画面放大到 ${z}×`);
    else report('OK', 'pinch-threshold', '两指一起移、间距只变 10%，没有放大');
    await resetZoom();
  } catch (e) {
    report('FAIL', 'pinch-threshold', e.message);
  }
}

// 补丁 3 和 6：正常捏合放大；不显示 Reset 小条；不向 Mac 要更大的画面
if (want('zoom-pill') || want('zoom-resolution')) {
  try {
    await sleep(800);
    const before = await avc('a.viewports.at(-1)?.streams?.[0]');
    const mark = await avc('a.viewports.length');
    await pinch(60, 120);
    await sleep(500);
    const z = await zoomNow();
    if (z < 1.5) {
      for (const n of ['zoom-pill', 'zoom-resolution']) if (want(n)) report('FAIL', n, `两指从 120 张到 240 像素，只放大到 ${z}×，没法验`);
    } else {
      if (want('zoom-pill')) {
        const hidden = await evaluate(`document.getElementById('zoom-pill')?.classList.contains('hidden') ?? true`);
        if (hidden) report('OK', 'zoom-pill', `放大到 ${z}×，没有 Reset 小条`);
        else report('FAIL', 'zoom-pill', `放大到 ${z}×，屏幕上有「${z.toFixed(1)}× Reset」小条`);
      }
      if (want('zoom-resolution')) {
        await sleep(3500); // 原版放大停下后才换分辨率，等它一会儿
        const after = (await avc(`a.viewports.slice(${mark}).map((v) => v.streams?.[0])`)) ?? [];
        const w0 = before?.[0] ?? firstViewport?.[0];
        const bigger = after.filter((s) => s && w0 && s[0] > w0 * 1.3);
        if (bigger.length) report('FAIL', 'zoom-resolution', `放大到 ${z}× 后向 Mac 要了 ${bigger.at(-1).join('×')} 的画面（原来 ${w0} 宽）`);
        else report('OK', 'zoom-resolution', `放大到 ${z}× 后没换分辨率（还是 ${w0 ?? '?'} 宽）`);
      }
    }
    await resetZoom();
  } catch (e) {
    for (const n of ['zoom-pill', 'zoom-resolution']) if (want(n)) report('FAIL', n, e.message);
  }
}

// 补丁 7：视频停住时自己重连。在 worker 收视频包那一行后面下条件断点，让它看起来一直没来视频、
// 又在等完整画面（和真卡住时一样），看 worker 会不会自己结束这次连接、再连上。
if (want('stall-reconnect')) {
  let bp;
  try {
    if (!first.worker) throw new Error('找不到 worker.js 的调试会话');
    const src = await (await fetch(`${opt.host}/worker.js`)).text();
    const line = src.split('\n').findIndex((l) => /lastVideoRxMs\s*=\s*lastRxMs/.test(l));
    if (line < 0) {
      report('FAIL', 'stall-reconnect', 'worker.js 里没有补丁 7 的代码（lastVideoRxMs = lastRxMs）');
    } else {
      await cmd('Debugger.enable', {}, first.worker);
      const r = await cmd('Debugger.setBreakpointByUrl', {
        urlRegex: 'worker\\.js',
        lineNumber: line + 1, // 0 起算：赋值那一行的下一行
        condition: '(lastVideoRxMs = -1e9, streams.forEach((v) => v && (v.waitingForKeyframe = true)), false)',
      }, first.worker);
      bp = r.result?.breakpointId;
      if (!bp) throw new Error(`下不了断点：${JSON.stringify(r.error ?? r.result)}`);
      const stalledAt = Date.now();
      const said = await waitFor(async () => (await avc(`a.logs.some((l) => l.at >= ${stalledAt} && /video stalled/.test(l.msg))`)), 25000);
      await cmd('Debugger.removeBreakpoint', { breakpointId: bp }, first.worker);
      bp = undefined;
      if (!said) {
        report('FAIL', 'stall-reconnect', '模拟视频停住 25 秒，worker 没有自己重连');
      } else {
        const back = await waitFor(async () => (await avc(`a.statuses.some((s) => s.at >= ${stalledAt} && s.text === 'connected') && a.stats.some((s) => s.at >= ${stalledAt} && s.fps > 0)`)), 20000);
        const secs = ((Date.now() - stalledAt) / 1000).toFixed(0);
        if (back) report('OK', 'stall-reconnect', `模拟视频停住后自己重连，画面恢复（${secs} 秒内）`);
        else report('FAIL', 'stall-reconnect', '说了 video stalled 并断开，但 20 秒内没重新连上出画面');
      }
    }
  } catch (e) {
    if (bp) await cmd('Debugger.removeBreakpoint', { breakpointId: bp }, first.worker).catch(() => {});
    report('FAIL', 'stall-reconnect', e.message);
  }
}

// Low data（原来的补丁 2，Glass 0.22.3 起官方自带）：打开后向 Mac 要的画面是设备像素的 60%。
// 官方和我们都把开关记在 localStorage 的 glass.lowData，直接写它再重开页面，新旧版本都能验。
if (want('low-data')) {
  try {
    const w0 = firstViewport?.[0];
    await evaluate("localStorage.setItem('glass.lowData', '1')");
    // 网址要和现在的不一样：一样的话（只差 # 后面也算一样）浏览器不重新加载。Glass 不认这个参数。
    const again = await openGlass('?avc-check=low-data');
    await sleep(1000);
    const vp = await avc('a.viewports[0]?.streams?.[0]');
    const kept = await evaluate("localStorage.getItem('glass.lowData')");
    const said = await avc("a.logs.filter((l) => /low data|sharp/i.test(JSON.stringify(l))).map((l) => JSON.stringify(l).slice(0, 120))");
    await evaluate("localStorage.removeItem('glass.lowData')");
    if (!again.ok) report('FAIL', 'low-data', '打开 Low data 后重新打开，40 秒内没连上');
    else if (!w0 || !vp) report('FAIL', 'low-data', `没拿到 viewport（普通 ${JSON.stringify(firstViewport)}，Low data ${JSON.stringify(vp)}）`);
    else {
      const ratio = vp[0] / w0;
      if (ratio > 0.5 && ratio < 0.7) report('OK', 'low-data', `Low data 要 ${vp.join('×')}，普通 ${firstViewport.join('×')}（${Math.round(ratio * 100)}%）`);
      else report('FAIL', 'low-data', `Low data 要 ${vp.join('×')}，普通 ${firstViewport.join('×')}，应该是 60% 左右（重开后 glass.lowData=${kept}；${(said ?? []).join(' | ') || '页面没说 low data'}）`);
    }
  } catch (e) {
    report('FAIL', 'low-data', e.message);
  }
}

// 改动 13：手机流量下 Low data 自己开，回到 Wi-Fi 恢复存着的选择，自动开的不存。
// 假一个 navigator.connection（只在网址带 avc-net= 时生效，别的检查不受影响），
// 先以 cellular 打开，再切 wifi、切回 cellular，看每次向 Mac 要的画面大小。
if (want('low-data-cellular')) {
  try {
    const w0 = firstViewport?.[0];
    await cmd('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
      const m = /[?&]avc-net=([a-z]+)/.exec(location.search);
      if (!m) return;
      let type = m[1];
      const t = new EventTarget();
      const c = { get type() { return type; }, effectiveType: '4g', downlink: 1, rtt: 100,
        addEventListener: t.addEventListener.bind(t), removeEventListener: t.removeEventListener.bind(t) };
      Object.defineProperty(Navigator.prototype, 'connection', { configurable: true, get: () => c });
      window.__avcSetNet = (v) => { type = v; t.dispatchEvent(new Event('change')); return type; };
    })();` }, page);
    await evaluate("localStorage.removeItem('glass.lowData'); localStorage.removeItem('glass.autoLowData')");
    const again = await openGlass('?avc-check=low-data-cellular&avc-net=cellular');
    await sleep(1000);
    const lastVp = () => avc('a.viewports.at(-1)?.streams?.[0]');
    const onCell = await lastVp();
    await evaluate('window.__avcSetNet("wifi")');
    await sleep(1500);
    const onWifi = await lastVp();
    await evaluate('window.__avcSetNet("cellular")');
    await sleep(1500);
    const back = await lastVp();
    // 流量下手动关：信号变了（还是流量）也不自动开回来，也不存
    await evaluate(`(() => { const el = document.querySelector('ui-menu-checkbox-item[value="Low data"]');
      el?.dispatchEvent(new CustomEvent('checkedchange', { detail: { value: false }, cancelable: true })); return !!el; })()`);
    await sleep(800);
    await evaluate('window.__avcSetNet("cellular")');
    await sleep(1500);
    const byHand = await lastVp();
    const saved = await evaluate("localStorage.getItem('glass.lowData')");
    const said = (await avc("a.logs.filter((l) => /low data/i.test(l.msg)).map((l) => l.msg)")) ?? [];
    const r = (vp) => (vp && w0 ? vp[0] / w0 : NaN);
    const small = (vp) => r(vp) > 0.5 && r(vp) < 0.7;
    const full = (vp) => r(vp) > 0.95 && r(vp) < 1.05;
    const show = (vp) => (vp ? `${vp.join('×')}（${Math.round(r(vp) * 100)}%）` : '没有');
    const detail = `流量 ${show(onCell)}，Wi-Fi ${show(onWifi)}，切回流量 ${show(back)}，流量下手动关 ${show(byHand)}；glass.lowData=${saved}${said.length ? `；${said.join(' | ')}` : ''}`;
    if (!again.ok) report('FAIL', 'low-data-cellular', '假装用流量重新打开，40 秒内没连上');
    else if (small(onCell) && full(onWifi) && small(back) && full(byHand) && saved === null) report('OK', 'low-data-cellular', detail);
    else report('FAIL', 'low-data-cellular', `应该是流量 60%、Wi-Fi 100%、切回 60%、手动关后 100%、都不存：${detail}`);
  } catch (e) {
    report('FAIL', 'low-data-cellular', e.message);
  }
}

// 改动 14：⌘ 菜单里的「Paste from this device」把这台设备剪贴板里的文字发到 Mac 并让 Mac 按 ⌘V；
// 「Picture into a terminal」把图片放进 Mac 剪贴板，等 Mac 报告收到了再按 ⌃V（Codex、Claude Code 这样收图片）。
// 测试模式的假剪贴板不会像真 Mac 那样回报变化，图片到了以后由这里替它回报一次（POST /test/clipboard/rich）。
// 改动 14、15 共用：带用户手势执行（读写剪贴板、聚焦要它），点 ⌘ 菜单里的一项，看测试 Glass 的假剪贴板和收到的键
const gesture = async (expression) => {
  const r = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, page);
  return r.result?.result?.value ?? r.result?.exceptionDetails?.exception?.description ?? 'no result';
};
const pick = (label) => gesture(`(() => {
  const el = [...document.querySelectorAll('#shortcuts-panel ui-menu-item')].find((e) => e.textContent.includes(${JSON.stringify(label)}));
  if (!el) return 'no item';
  el.dispatchEvent(new CustomEvent('select', { cancelable: true }));
  return 'ok';
})()`);
const rich = () => hostJson('/test/clipboard/rich');
const clearInput = () => fetch(`${opt.host}/test/input`, { method: 'DELETE' });
const keyDown = (evs, code) => evs.some((e) => e.t === 'keydown' && e.keycode === code);
const yes = (b) => (b ? '是' : '否');

if (want('paste-from-device')) {
  try {
    const firstItems = await evaluate(`Array.from(document.querySelectorAll('#shortcuts-panel [label]'), e => e.getAttribute('label')).slice(0,3)`);
    if (firstItems?.join('|') !== 'Write, then send|Paste from this device|Picture into a terminal') throw new Error('⌘ 菜单最前面没有写字、粘贴、发图三项');
    const ctrlV = (evs) => keyDown(evs, 0x3b) && keyDown(evs, 0x09);
    // 文字
    const text = `avc paste ${Date.now()}`;
    const w1 = await gesture(`navigator.clipboard.writeText(${JSON.stringify(text)}).then(() => 'ok', (e) => String(e))`);
    await clearInput();
    const p1 = await pick('Paste from this device');
    const gotText = await waitFor(async () => (await rich()).text === text, 5000);
    await sleep(300);
    const pastes1 = (await hostJson('/test/input')).pastes;
    // 图片
    const w2 = await gesture(`(async () => {
      const c = new OffscreenCanvas(64, 48);
      const g = c.getContext('2d');
      g.fillStyle = '#c33';
      g.fillRect(0, 0, 64, 48);
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': await c.convertToBlob({ type: 'image/png' }) })]);
      return 'ok';
    })().catch((e) => String(e))`);
    await clearInput();
    const p2 = await pick('Picture into a terminal');
    const gotImage = await waitFor(async () => Boolean((await rich()).image), 8000);
    await sleep(500);
    const uploaded = await rich();
    if (gotImage) {
      await fetch(`${opt.host}/test/clipboard/rich`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...uploaded, html: null }) });
      await sleep(350);
    }
    const early = ctrlV(await inputEvents());
    if (gotImage) {
      await fetch(`${opt.host}/test/clipboard/rich`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(uploaded) });
    }
    const pressed = await waitFor(async () => ctrlV(await inputEvents()), 5000);
    const pastes2 = (await hostJson('/test/input')).pastes;
    const detail = `写剪贴板 ${w1}/${w2}，点菜单 ${p1}/${p2}；文字到 Mac ${yes(gotText)}、Mac 粘贴 ${pastes1} 次；图片到 Mac ${yes(gotImage)}、Mac 回报前按了 ⌃V ${yes(early)}、回报后按 ⌃V ${yes(pressed)}、Mac 自己粘贴 ${pastes2} 次`;
    if (gotText && pastes1 === 1 && gotImage && !early && pressed && pastes2 === 0) report('OK', 'paste-from-device', detail);
    else report('FAIL', 'paste-from-device', detail);
  } catch (e) {
    report('FAIL', 'paste-from-device', e.message);
  }
}

// 改动 15：⌘ 菜单里的「Write, then send」（✎）打开一个输入框。打字时 Mac 什么都收不到；草稿存在这台设备上，
// 重新打开页面还在；Send ⏎ 把整段放进 Mac 剪贴板并让 Mac 按 ⌘V，等 Mac 报告收到了才按 Return、才清草稿。
// 测试模式的假剪贴板不会自己回报变化，由这里替它回报一次。
if (want('compose')) {
  try {
    await evaluate("localStorage.removeItem('glass.composeDraft')");
    await openGlass('?avc-check=compose');
    await sleep(800);
    const state = () => evaluate(`(() => { const b = document.getElementById('compose'), f = document.getElementById('compose-text');
      return b && f ? { open: !b.classList.contains('hidden'), focused: document.activeElement === f, value: f.value, draft: localStorage.getItem('glass.composeDraft') } : null; })()`);
    const p1 = await pick('Write, then send');
    await sleep(600);
    const s1 = await state();
    // 用户手机竖屏只有 363 px 宽：框和 Send ⏎ 不能出界（2026-12-13 出过界，Send ⏎ 只露出半个）
    await cmd('Emulation.setDeviceMetricsOverride', { width: 363, height: 792, deviceScaleFactor: 3, mobile: true }, page);
    await sleep(400);
    const fits = await evaluate(`(() => { const r = (id) => document.getElementById(id).getBoundingClientRect().right;
      return r('compose') <= innerWidth + 0.5 && r('compose-send-return') <= innerWidth + 0.5 && r('compose-text') <= innerWidth + 0.5; })()`);
    await cmd('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 3, mobile: true }, page);
    await sleep(400);
    const text = `avc compose ${Date.now()} 你好\nsecond line`;
    await clearInput();
    if (s1?.focused) {
      for (const part of text.split('\n')) {
        await cmd('Input.insertText', { text: part }, page);
        if (part !== text.split('\n').at(-1)) await cmd('Input.insertText', { text: '\n' }, page);
      }
    }
    await sleep(700);
    const leaked = (await inputEvents()).length;
    const s2 = await state();
    // 重新打开页面：草稿还在
    await openGlass('?avc-check=compose-resume');
    await sleep(800);
    const p2 = await pick('Write, then send');
    await sleep(600);
    const s3 = await state();
    await clearInput();
    const clicked = await gesture("(() => { const b = document.getElementById('compose-send-return'); if (!b || b.disabled) return 'disabled'; b.click(); return 'ok'; })()");
    const onMac = await waitFor(async () => (await rich()).text === text, 5000);
    const received = await rich();
    if (onMac) {
      await fetch(`${opt.host}/test/clipboard/rich`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'unrelated' }) });
    }
    await sleep(800);
    const evs1 = await inputEvents();
    const earlyReturn = keyDown(evs1, 0x24);
    const pastes = (await hostJson('/test/input')).pastes;
    const s4 = await state();
    if (onMac) {
      await fetch(`${opt.host}/test/clipboard/rich`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(received) });
    }
    const pressed = await waitFor(async () => keyDown(await inputEvents(), 0x24), 4000);
    await sleep(300);
    const returnCount = (await inputEvents()).filter((e) => e.t === 'keydown' && e.keycode === 0x24).length;
    const s5 = await state();
    // Mac 的回报来晚了（链路堵）：15 秒内没回报就不按 Return、草稿留着；晚到的回报到了再清草稿，还是不按 Return
    const late = `avc compose late ${Date.now()}`;
    const p3 = await pick('Write, then send');
    await sleep(600);
    await cmd('Input.insertText', { text: late }, page);
    await sleep(300);
    await clearInput();
    await gesture("document.getElementById('compose-send-return').click()");
    const lateOnMac = await waitFor(async () => (await rich()).text === late, 5000);
    await sleep(16000);
    const s6 = await state();
    const lateReturn1 = keyDown(await inputEvents(), 0x24);
    if (lateOnMac) {
      await fetch(`${opt.host}/test/clipboard/rich`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(await rich()) });
    }
    await sleep(1500);
    const s7 = await state();
    const lateReturn2 = keyDown(await inputEvents(), 0x24);
    const lateGood = p3 === 'ok' && lateOnMac && s6?.draft === late && !lateReturn1 && s7 && !s7.value && s7.draft === null && !lateReturn2;
    const detail = `点菜单 ${p1}/${p2}，打开 ${yes(s1?.open)}、光标在框里 ${yes(s1?.focused)}、363 px 宽不出界 ${yes(fits)}；打字时 Mac 收到 ${leaked} 个输入事件、草稿存了 ${yes(s2?.draft === text)}；`
      + `重开页面草稿还在 ${yes(s3?.value === text)}；Send ⏎ ${clicked}：整段到 Mac ${yes(onMac)}、Mac 粘贴 ${pastes} 次、Mac 回报前按了 Return ${yes(earlyReturn)}、回报前草稿还在 ${yes(s4?.draft === text)}；`
      + `回报后按 Return ${yes(pressed)}、草稿清了 ${yes(s5 && !s5.value && s5.draft === null)}、框关了 ${yes(s5 && !s5.open)}；`
      + `回报晚到：16 秒时草稿还在 ${yes(s6?.draft === late)}、按了 Return ${yes(lateReturn1)}，晚到的回报后草稿清了 ${yes(s7 && !s7.value && s7.draft === null)}、按了 Return ${yes(lateReturn2)}`;
    const good = s1?.open && s1.focused && fits && leaked === 0 && s2?.draft === text && s3?.value === text && onMac && pastes === 1
      && !earlyReturn && s4?.draft === text && pressed && returnCount === 1 && s5 && !s5.value && s5.draft === null && !s5.open && lateGood;
    report(good ? 'OK' : 'FAIL', 'compose', detail);
  } catch (e) {
    report('FAIL', 'compose', e.message);
  }
}

// 改动 16：链路堵了（pong 比这条连接最快的那次慢 1 秒以上），回报里就说丢了帧，哪怕一张画面都没收到；
// 慢到 8 秒以上就换一条新连接。
// 手机上是 Mac 15 秒听不到帧回执以后改按回报定码率；本机回环上帧不会积压，那条路走不到。所以重连一次
// （借改动 7 的「视频停住就重连」），让 hello 说这个查看端不回执、也真的不回执（Mac 收到一个回执就当它会回执，
// 回报里的丢帧就不看了），Mac 从一开始就按回报定码率，走的是同一段。
// 然后把 rtt 加 2.5 秒，看 Mac 的码率是不是一路往下降；再加到 9 秒，看会不会自己重连、画面回来。
if (want('link-backup')) {
  const bps = [];
  const w = { id: undefined };
  const setW = async (expr) => (await cmd('Runtime.evaluate', { expression: expr, returnByValue: true }, w.id)).result?.result?.value;
  try {
    const again = await openGlass('?avc-check=link-backup');
    w.id = again.worker;
    if (!w.id) throw new Error('找不到 worker.js 的调试会话');
    await sleep(2500);
    const src = (await (await fetch(`${opt.host}/worker.js`)).text()).split('\n');
    const at = (re) => src.findIndex((l) => re.test(l));
    const reportLine = at(/^function reportStats\(\) \{/);
    const rttLine = at(/^\s*rttMs = rtt;\s*$/);
    const stallLine = at(/lastVideoRxMs\s*=\s*lastRxMs/);
    // 解出一帧就回执的那一行（video-stream.js，我们没改过它）：不回执就把共用的 env.ack 拿掉
    const ackLine = (await (await fetch(`${opt.host}/video-stream.js`)).text()).split('\n').findIndex((l) => /this\.env\.ack\?\.\(this\.index, ack\.id/.test(l));
    if (reportLine < 0 || rttLine < 0 || stallLine < 0 || ackLine < 0) throw new Error('找不到下断点的地方');
    await cmd('Debugger.enable', {}, w.id);
    const vs = await cmd('Debugger.setBreakpointByUrl', { urlRegex: '/video-stream\\.js', lineNumber: ackLine,
      condition: '(self.__avcAck ??= this.env.ack, this.env.ack = self.__avcNoAck ? undefined : self.__avcAck, false)' }, w.id);
    if (!vs.result?.breakpointId) throw new Error(`下不了断点：${JSON.stringify(vs.error ?? vs.result)}`);
    bps.push(vs.result.breakpointId);
    for (const [lineNumber, condition] of [
      // hello 里说不回执（只改这一项）
      [reportLine + 1, "(self.__avcNoAck && !self.__avcSend && (self.__avcSend = sendControl, sendControl = (m) => self.__avcSend(m.t === 'hello' && self.__avcNoAck ? { ...m, acks: false } : m)), false)"],
      [rttLine + 1, '(rttMs += self.__avcJam || 0, false)'],
      [stallLine + 1, '(self.__avcStall && (lastVideoRxMs = -1e9, streams.forEach((v) => v && (v.waitingForKeyframe = true))), false)'],
    ]) {
      const r = await cmd('Debugger.setBreakpointByUrl', { urlRegex: '/worker\\.js', lineNumber, condition }, w.id);
      if (!r.result?.breakpointId) throw new Error(`下不了断点：${JSON.stringify(r.error ?? r.result)}`);
      bps.push(r.result.breakpointId);
    }
    // 1. 换成不回执的连接
    await setW('self.__avcNoAck = true');
    await sleep(1500);
    const t0 = Date.now();
    await setW('self.__avcStall = true');
    const stalled = await waitFor(async () => avc(`a.logs.some((l) => l.at >= ${t0} && /video stalled/.test(l.msg))`), 25000);
    await setW('self.__avcStall = false');
    const noAcks = stalled && await waitFor(async () => avc(`a.statuses.some((s) => s.at >= ${t0} && s.text === 'connected') && a.stats.some((s) => s.at >= ${t0} && s.fps > 0)`), 20000);
    await sleep(4000);
    // 2. 堵：rtt 加 2.5 秒
    const mark = hostLog().split('\n').length;
    const t1 = Date.now();
    await setW('self.__avcJam = 2500');
    await sleep(8000);
    const rates = hostLog().split('\n').slice(mark).map((l) => /bitrate → ([\d.]+) Mbps/.exec(l)?.[1]).filter(Boolean).map(Number);
    const saidBacked = await avc(`a.logs.some((l) => l.at >= ${t1} && /link backed up/.test(l.msg))`);
    const top = Math.max(...rates, 0);
    const fell = rates.length >= 3 && rates.at(-1) <= top * 0.5;
    // 3. 堵得更厉害：自己换连接（换回会回执的连接）
    await setW('self.__avcJam = 0; self.__avcNoAck = false; if (self.__avcSend) sendControl = self.__avcSend');
    await sleep(2000);
    const t2 = Date.now();
    await setW('self.__avcJam = 9000');
    const jammed = await waitFor(async () => avc(`a.logs.some((l) => l.at >= ${t2} && /link jammed, reconnecting/.test(l.msg))`), 8000);
    await setW('self.__avcJam = 0');
    const back = jammed && await waitFor(async () => avc(`a.statuses.some((s) => s.at >= ${t2} && s.text === 'connected') && a.stats.some((s) => s.at >= ${t2} && s.fps > 0)`), 20000);
    const detail = `换成按回报定码率的连接 ${yes(noAcks)}；rtt 加 2.5 秒：说了 link backed up ${yes(saidBacked)}，8 秒内码率 ${rates.length ? rates.join(' → ') : '（没变）'} Mbps，降到一半以下 ${yes(fell)}；`
      + `rtt 加 9 秒：自己重连 ${yes(jammed)}、画面回来 ${yes(back)}（${((Date.now() - t2) / 1000).toFixed(0)} 秒）`;
    report(noAcks && saidBacked && fell && jammed && back ? 'OK' : 'FAIL', 'link-backup', detail);
  } catch (e) {
    report('FAIL', 'link-backup', e.message);
  } finally {
    if (w.id) {
      await setW('self.__avcJam = 0; self.__avcNoAck = false; self.__avcStall = false; if (self.__avcSend) sendControl = self.__avcSend').catch(() => {});
      for (const b of bps) await cmd('Debugger.removeBreakpoint', { breakpointId: b }, w.id).catch(() => {});
    }
  }
}

// Keep frame acknowledgements enabled. Only perturb the observed RTT, never
// the actual network. Measure the outgoing viewport and the decoded test image separately.
if (want('adaptive-quality')) {
  let worker, bp;
  try {
    await cmd('Emulation.setDeviceMetricsOverride', { width: 792, height: 363, deviceScaleFactor: 3.5, mobile: true }, page);
    await evaluate("localStorage.setItem('glass.lowData','1'); localStorage.setItem('glass.stats','1'); localStorage.removeItem('glass.adaptLowData')");
    const session = await openGlass('?avc-check=adaptive');
    worker = session.worker;
    if (!session.ok || !worker) throw new Error('没有收到测试画面或没有 worker');
    const viewport = () => avc('a.viewports.at(-1)?.streams?.[0]');
    const imageSize = () => avc('a.picture.width + "×" + a.picture.height');
    const lag = (ms) => evaluate(`self.__avcLag = ${ms}`, worker);
    const line = (await (await fetch(`${opt.host}/worker.js`)).text()).split('\n').findIndex(l => /^\s*rttMs = rtt;\s*$/.test(l));
    if (line < 0) throw new Error('找不到 worker 的 RTT 采样');
    await cmd('Debugger.enable', {}, worker);
    const r = await cmd('Debugger.setBreakpointByUrl', { urlRegex: '/worker\\.js', lineNumber: line + 1,
      condition: '(rttMs += self.__avcLag || 0, false)' }, worker);
    bp = r.result?.breakpointId;
    if (!bp) throw new Error('无法模拟 RTT 升高');
    await sleep(2300);
    const before = await viewport();
    const firstSize = await imageSize();
    const initialWidth = await avc('a.picture.width');
    const mark = await avc('a.viewports.length');
    await lag(2300);
    if (!await waitFor(async () => (await viewport())?.[0] < before[0] * 0.6, 6500)) throw new Error('拥堵后 viewport 没缩小');
    if (!await waitFor(async () => (await avc('a.picture.width')) === initialWidth / 2, 5000)) {
      throw new Error(`viewport 缩小了，解码画面没有减半（${firstSize} → ${await imageSize()}）`);
    }
    const small = await viewport();
    const secondSize = await imageSize();
    const hud = await evaluate("document.getElementById('hud').textContent.includes('Low data · reduced')");
    const factor = before[0] * before[1] / (small[0] * small[1]);
    const reducedAt = Date.now();
    debug('adaptive-quality', before, small, firstSize, secondSize, 'HUD', hud);
    await lag(0);
    const back = await waitFor(async () => (await viewport())?.[0] === before[0], 27000);
    const elapsed = (Date.now() - reducedAt) / 1000;
    const changes = await avc(`a.viewports.slice(${mark}).length`);
    const restored = await waitFor(async () => (await imageSize()) === firstSize, 4000);
    // Rotate after recovery. Disabling adaptation while congested must restore
    // the normal picture immediately, without changing Low data itself.
    await cmd('Emulation.setDeviceMetricsOverride', { width: 363, height: 792, deviceScaleFactor: 3.5, mobile: true }, page);
    await sleep(2200);
    const portrait = await avc('a.picture.width');
    await lag(2300);
    const shrunk = await waitFor(async () => (await avc('a.picture.width')) < portrait, 8500);
    const narrow = await imageSize();
    const disabled = await evaluate(`(() => {
      const el = document.querySelector('ui-menu-checkbox-item[value="Adapt to congestion"]');
      el?.dispatchEvent(new CustomEvent('checkedchange', { detail: { value: false }, cancelable: true }));
      return localStorage.getItem('glass.adaptLowData') === '0' && localStorage.getItem('glass.lowData') === '1';
    })()`);
    await sleep(4200);
    const stayed = (await avc('a.picture.width')) === portrait && await avc('a.stats.at(-1)?.lag > 1000');
    const detail = `横屏请求 ${before.join('×')} → ${small.join('×')}（像素比 ${factor.toFixed(2)}∶1），解码 ${firstSize} → ${secondSize}，Stats 提示 ${yes(hud)}，${elapsed.toFixed(1)} 秒后恢复 ${yes(back && restored)}，尺寸改变 ${changes} 次，竖屏测试图 ${portrait} px 宽 → ${narrow}，手动关闭后恢复原宽 ${yes(disabled && stayed)}`;
    report(hud && factor > 4 && factor < 4.8 && back && restored && elapsed >= 18 && changes === 2 && shrunk && disabled && stayed ? 'OK' : 'FAIL', 'adaptive-quality', detail);
  } catch (e) {
    report('FAIL', 'adaptive-quality', e.message);
  } finally {
    if (bp) await cmd('Debugger.removeBreakpoint', { breakpointId: bp }, worker).catch(() => {});
  }
}

// 改动 20：只在临时 profile 的 service worker 里统计回源请求、模拟版本变化。
// transferSize 单独看不出 worker 是否又下载了一次，所以同时检查 fetch 和 CacheStorage。
if (want('warm-start')) {
  let sw;
  const visit = async (n) => {
    if (!(await openGlass('?avc-check=warm-' + n)).ok) throw new Error('第 ' + n + ' 次打开没收到画面');
  };
  try {
    await visit(1);
    const ready = await waitFor(() => evaluate("navigator.serviceWorker?.controller?.state === 'activated'"), 5000);
    if (!ready) throw new Error('service worker 没有接管页面');
    const targets = (await cmd('Target.getTargets')).result.targetInfos;
    const target = targets.find(t => t.type === 'service_worker' && t.url === opt.host + '/sw.js');
    if (!target) throw new Error('找不到测试页的 service worker');
    sw = (await cmd('Target.attachToTarget', { targetId: target.targetId, flatten: true })).result?.sessionId;
    if (!sw) throw new Error('连不上 service worker');
    await visit(2);
    const version = (await hostJson('/config.json')).version;
    if (!/^\d+$/.test(version)) throw new Error('config.json 缺少版本号');
    const next = String(Number(version) + 1);
    const cached = (v) => evaluate(`(async () => {
      const key = 'glass-js-${v}';
      if (!await caches.has(key)) return false;
      const paths = (await (await caches.open(key)).keys()).map(k => new URL(k.url).pathname);
      return paths.includes('/main.js') && paths.some(p => p.startsWith('/vendor/') && p.endsWith('.js'));
    })()`);
    if (!await waitFor(() => cached(version), 3000)) throw new Error('当前版本没有缓存 main.js 和 vendor');
    await evaluate(`(() => {
      self.__avcFetch = self.fetch;
      self.__avcHits = { html: 0, config: 0, main: 0, vendor: 0 };
      self.fetch = async (...args) => {
        const path = new URL(args[0].url || args[0], self.location.href).pathname;
        const hits = self.__avcHits;
        if (path === '/' || path === '/index.html') hits.html++;
        if (path === '/main.js') hits.main++;
        if (path.startsWith('/vendor/') && path.endsWith('.js')) hits.vendor++;
        const response = await self.__avcFetch(...args);
        if (path !== '/config.json') return response;
        hits.config++;
        if (!self.__avcUpgrade) return response;
        const config = await response.json();
        return Response.json({ ...config, version: '${next}' });
      };
      return true;
    })()`, sw);
    await visit(3);
    const hits = await evaluate('self.__avcHits', sw);
    const loaded = await evaluate(`(() => {
      const paths = performance.getEntriesByType('resource').filter(r => r.initiatorType === 'script')
        .map(r => new URL(r.name).pathname);
      return paths.includes('/main.js') && paths.some(p => p.startsWith('/vendor/') && p.endsWith('.js'));
    })()`);
    debug('warm-start 同版本', JSON.stringify(hits));
    if (!loaded || !hits?.html || !hits.config || hits.main || hits.vendor) {
      throw new Error('同版本应重新获取 HTML 和 config，复用 main.js 和 vendor，实际请求 ' + JSON.stringify(hits));
    }
    await evaluate('self.__avcUpgrade = true', sw);
    await visit(4);
    const fresh = await evaluate('self.__avcHits', sw);
    debug('warm-start 升级后累计', JSON.stringify(fresh));
    if (!fresh?.main || !fresh.vendor || fresh.html <= hits.html || fresh.config <= hits.config
        || !await waitFor(() => cached(next), 3000)) throw new Error('版本变化后没有重新下载并缓存 main.js 和 vendor');
    report('OK', 'warm-start', '每次获取 HTML 和 config，同版本复用 main.js 和 vendor，模拟升级后重新下载并缓存');
  } catch (e) {
    report('FAIL', 'warm-start', e.message);
  } finally {
    if (sw) {
      await evaluate('if (self.__avcFetch) self.fetch = self.__avcFetch; delete self.__avcFetch; delete self.__avcHits; delete self.__avcUpgrade', sw).catch(() => {});
      await cmd('Target.detachFromTarget', { sessionId: sw });
    }
  }
}

// 最后做跨页偏好测试，让其他用例继续从原始默认值开始。
if (want('clear-feedback')) {
  const visit = async (name) => {
    const view = await openGlass('?avc-check=feedback-' + name);
    if (!view.ok || !view.worker) throw Error('键盘测试页面没有连接到 worker');
    return view.worker;
  };
  const press = async (id) => {
    const point = await evaluate(`(() => {
      const r = document.getElementById('${id}').getBoundingClientRect();
      return r.width && r.height && [r.x + r.width / 2, r.y + r.height / 2];
    })()`);
    if (!point) throw Error(id + ' 按钮不可见');
    await tap(...point);
  };
  const keyboard = async (on, focused) => {
    const ok = await waitFor(() => evaluate(`(() => {
      const b = document.getElementById('btn-keyboard'), keys = document.getElementById('keys');
      return b.getAttribute('aria-pressed') === '${on}' && b.hasAttribute('data-pressed') === ${on}
        && (localStorage.getItem('glass.autoKeyboard') === '1') === ${on}
        && ${focused ? "document.activeElement === keys && keys.inputMode !== 'none'" : "document.activeElement !== keys"}
        && (${on} || document.getElementById('key-chip').classList.contains('hidden'));
    })()`), 1500, 40);
    if (!ok) throw Error(`键盘模式或焦点异常，预期开启=${on}、聚焦=${focused}`);
  };
  const textFocus = (worker, on) => evaluate(`self.postMessage({type:'control',msg:{t:'textFocus',on:${on}}})`, worker);
  try {
    await evaluate("for (const k of ['autoKeyboard','micAuto','toolbarHidden','toolbarCompact']) localStorage.removeItem('glass.' + k)");
    const firstVisit = await visit('default');
    await keyboard(false, false);
    await textFocus(firstVisit, true);
    await sleep(100);
    await keyboard(false, false);
    await press('btn-keyboard');
    await keyboard(true, true);
    await expectMic('live', 5000);
    await press('btn-mic');
    await expectMic('off');
    const n = micOnCount();
    await setVisibility('hidden');
    await setVisibility('visible');
    await sleep(700);
    await expectMic('off');
    if (micOnCount() !== n) throw Error('手动关闭的麦克风回前台又开了');
    const restored = await visit('enabled');
    await keyboard(true, false);
    await tap(...C);
    // CDP can return before the page's touchend. Simulate the Mac's reply only
    // after the viewer has armed the field for this tap.
    if (!await waitFor(() => evaluate("document.activeElement === document.getElementById('keys')"), 1500, 30)) {
      throw Error('点远程画面后没有聚焦键盘输入框');
    }
    await textFocus(restored, true);
    await keyboard(true, true);
    await press('btn-keyboard');
    await keyboard(false, false);
    await textFocus(restored, true);
    await sleep(750); // 等过键盘提示的 600 ms 延迟，验证没有迟到的自动弹出。
    await keyboard(false, false);
    await expectMic('live', 5000);
    await menuToggle('Auto-enable microphone', false);
    await visit('disabled');
    await keyboard(false, false);
    await tap(...C);
    await sleep(800);
    await expectMic('off');
    await press('btn-mic');
    await expectMic('live', 5000);
    await press('btn-mic');
    await expectMic('off');
    // The first tap can also be the mic button. Cancel a pending permission
    // request before the 400 ms auto-start fires and before the track arrives.
    await menuToggle('Auto-enable microphone', true);
    await visit('cancel');
    await evaluate(`(() => {
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      window.starts = 0;
      navigator.mediaDevices.getUserMedia = async (opts) => {
        window.starts++;
        await new Promise(resolve => { window.releaseMic = resolve; });
        window.lateMic = await real(opts);
        return window.lateMic;
      };
    })()`);
    await press('btn-mic');
    await expectMic('connecting');
    await press('btn-mic');
    await expectMic('off');
    await sleep(550);
    if (await evaluate('window.starts') !== 1) throw Error('自动开麦覆盖了手动取消');
    await evaluate('window.releaseMic()');
    if (!await waitFor(() => evaluate("window.lateMic?.getAudioTracks()[0]?.readyState === 'ended'"), 3500)) {
      throw Error('取消开麦后迟到的音轨未释放');
    }
    await expectMic('off');
    report('OK', 'clear-feedback', '键盘默认关、焦点和刷新记忆通过，迟到的 textFocus 不重开。手动关麦、回前台、开麦偏好和首次点击取消授权等待通过');
  } catch (e) {
    report('FAIL', 'clear-feedback', e.message);
  }
}

// 改动 24：通过真实的 /share 处理 multipart 数据。测试 host 的剪贴板和 Downloads 均已隔离。
if (want('share-picture')) {
  const downloaded = async () => (await hostJson('/test/downloads')).files;
  const echo = async (clip) => {
    const res = await fetch(opt.host + '/test/clipboard/rich', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(clip),
    });
    if (!res.ok) throw Error('测试端回报剪贴板失败');
  };
  const share = async (count) => {
    await clearInput();
    await echo({ text: '' });
    if (!await waitFor(() => evaluate("navigator.serviceWorker?.controller?.state === 'activated'"), 5000)) {
      throw Error('service worker 没有接管分享入口');
    }
    // OnePlus 的截图是 JPEG，分享时还可能附带文件名。让浏览器自己生成 multipart 边界。
    const result = await evaluate(`(async () => {
      const canvas = new OffscreenCanvas(1272, 2772);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#3a6192';
      ctx.fillRect(0, 0, 1272, 2772);
      const jpeg = await canvas.convertToBlob({ type: 'image/jpeg' });
      const form = document.createElement('form');
      form.action = './share';
      form.method = 'post';
      form.enctype = 'multipart/form-data';
      const photos = new DataTransfer();
      const file = document.createElement('input'), title = document.createElement('input');
      file.type = 'file';
      file.multiple = true;
      file.name = 'files';
      title.name = 'title';
      title.value = 'Screenshot.jpg';
      for (let i = 0; i < ${count}; i++) photos.items.add(new File([jpeg], 'Screenshot-' + i + '.jpg', { type: 'image/jpeg' }));
      file.files = photos.files;
      form.append(title, file);
      document.body.appendChild(form);
      const digest = await crypto.subtle.digest('SHA-256', await jpeg.arrayBuffer());
      window.awaitShare = true;
      setTimeout(() => form.submit(), 100);
      return { size: jpeg.size, digest: Array.from(new Uint8Array(digest)) };
    })()`);
    if (!result || !await waitFor(async () => {
      try { return await evaluate('!window.awaitShare && window.__avc?.sizes > 0'); } catch { return false; }
    }, 12500)) throw Error('相册分享后未回到 Glass');
    return result;
  };
  const pastePoint = () => evaluate(`(() => {
    const button = document.getElementById('shared-paste');
    if (!button || button.disabled || !button.getClientRects().length) return null;
    const b = button.getBoundingClientRect(), x = b.x + b.width / 2, y = b.y + b.height / 2;
    return button.contains(document.elementFromPoint(x, y)) ? [x, y] : null;
  })()`);
  const noInput = async () => {
    const { pastes, events } = await hostJson('/test/input');
    if (pastes || events.some(e => e.t === 'keydown' || e.t === 'text')) throw Error('未点 Paste 就有输入');
  };
  const receive = async () => {
    const source = await share(1);
    const clip = await waitFor(async () => {
      const c = await rich();
      return c.image && c;
    }, 6500, 100);
    if (!clip || !clip.html || clip.text) throw Error('没有收到带独立回执的单张图片');
    const digest = await crypto.subtle.digest('SHA-256', Buffer.from(clip.image, 'base64'));
    if (!Buffer.from(digest).equals(Buffer.from(source.digest))) throw Error('剪贴板图片与分享的 JPEG 原图不符');
    if (await avc('a.uploads') || (await downloaded()).length) throw Error('单张图片触发了文件上传');
    // 测试 host 不会自动回报。先回显不带回执的同一张图，再送达真正的回执。
    await echo({ ...clip, html: null });
    await sleep(250);
    if (await pastePoint()) throw Error('不匹配的回报提前启用了 Paste');
    await echo(clip);
    const point = await waitFor(pastePoint, 4000, 60);
    if (!point) throw Error('回执匹配后没有可点击的 Paste');
    await noInput();
    return point;
  };
  try {
    const point = await receive();
    await tap(...point);
    if (!await waitFor(async () => keyDown(await inputEvents(), 0x09), 2500, 60)) throw Error('轻点 Paste 没有发出 V');
    await sleep(350);
    const { pastes, events } = await hostJson('/test/input');
    const keys = events.filter(e => e.t === 'keydown' || e.t === 'keyup').map(e => e.t + e.keycode);
    if (pastes || events.some(e => e.t === 'text') || keys.join() !== 'keydown55,keydown9,keyup9,keyup55' || await pastePoint()) {
      throw Error('Paste 应只执行一次 ⌘V 并收起，实际 ' + keys.join());
    }
    await receive();
    await echo({ text: 'another clipboard' });
    if (!await waitFor(async () => !(await pastePoint()), 2500, 50)) throw Error('Mac 剪贴板已换，旧 Paste 仍可点击');
    await noInput();
    // 多图从原文件通道送达，单图不能留下同名文件或副本。
    const pair = await share(2);
    const both = await waitFor(async () => {
      const files = await downloaded();
      return files.length === 2 && [0, 1].every(i => files.some(f => f.name === 'Screenshot-' + i + '.jpg' && f.size === pair.size));
    }, 6000);
    if (!both || await avc('a.uploads') !== 2 || await pastePoint()) throw Error('多图分享没有保留文件上传行为');
    await noInput();
    report('OK', 'share-picture', '1272×2772 JPEG 经 /share 到剪贴板，单图零文件，匹配后轻点只发一次 ⌘V，剪贴板变化取消，多图上传两份');
  } catch (e) {
    report('FAIL', 'share-picture', e.message);
  }
}

ws.close();
process.exit(0);
