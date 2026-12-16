// Main thread: wires input, UI and the worker together. Video and networking live
// in worker.js so the main thread only handles input and small DOM updates.

import { voiceAvailable, VOICE_PORT } from './voice-link.js';
import { Input, inputEvent } from './proto.js';
import { attachInput } from './input.js';
import { attachGamepads } from './gamepad.js';
import { createUI, onPress, positionNames, setPressed } from './ui.js';
import { log, setLogSink } from './log.js';
import { MAC_KEYCODES as K } from './keymap.js';
import { hostIdFor, rtpPictureOverdue, rtpVideoStats, serveRtc } from './rtc.js';
import { imageRequests } from './clip-image.js';
import { createChat } from './chat.js';
import { loadProfile, saveProfile } from './keyboard-profile.js';
import { answerPasskey } from './passkey.js';
import { createTerminal } from './terminal.js';
import { createChats } from './chats.js';
import { createViewMemory, displayKey, findDisplay } from './view-memory.js';
import { createAnnotator } from './annotate.js';
import { createThumbs } from './thumbs.js';
import { createAgent } from './agent.js';
import { createPush } from './push.js';
import { createDevice } from './device.js';
import { createEdges } from './edges.js';
import { createFiles } from './files.js';
import { createCursor } from './cursor.js';
import { createKeyBar } from './keybar.js';
import { createViewerKeys } from './viewer-keys.js';

// Shortcuts iPadOS keeps for itself (no web page or app can capture them), sent as one tap.
const CMD = K.MetaLeft;
const SHORTCUTS = [
  // avc patch (write, then send): see compose.
  { label: 'Write, then send', keysLabel: '✎', compose: true },
  // avc patch (paste from this device): see pasteFromDevice.
  { label: 'Paste from this device', keysLabel: '⌘V', keys: [CMD, K.KeyV], paste: 'cmd' },
  { label: 'Picture into a terminal', keysLabel: '⌃V', keys: [K.ControlLeft, K.KeyV], paste: 'terminal' },
  { label: 'App switcher', keysLabel: '⌘⇥', keys: [CMD, K.Tab] },
  { label: 'Spotlight', keysLabel: '⌘Space', keys: [CMD, K.Space] },
  { label: 'Mission Control', keysLabel: '⌃↑', keys: [K.ControlLeft, K.ArrowUp] },
  { label: 'Hide app', keysLabel: '⌘H', keys: [CMD, K.KeyH] },
  { label: 'Quit app', keysLabel: '⌘Q', keys: [CMD, K.KeyQ] },
  { label: 'Close window', keysLabel: '⌘W', keys: [CMD, K.KeyW] },
  { label: 'Screenshot area', keysLabel: '⌘⇧4', keys: [CMD, K.ShiftLeft, K.Digit4] },
  { label: 'Force quit…', keysLabel: '⌘⌥⎋', keys: [CMD, K.AltLeft, K.Escape] },
  { label: 'Lock screen', keysLabel: '⌃⌘Q', keys: [K.ControlLeft, CMD, K.KeyQ] },
];

const TOKEN_KEY = 'glass.token';
const RESOLUTION_KEY = 'glass.resolution'; // 'auto' (sized to this screen) or 'native'
const SHARP_KEY = 'glass.sharp'; // '1': sharp text (for reading)
const PASS_KEY = 'glass.pass'; // guest pass from a magic link: { pass, expires }
const SWAP_KEY = 'glass.swapCmdOption';
const CTRL_AS_CMD_KEY = 'glass.ctrlAsCmd';
const DECODER_STEP_KEY = 'glass.decoderStep';
// A video decoder chosen for this device: ?decoder=hw-lowlatency|hw|sw|auto (kept),
// ?decoder=default to go back to choosing automatically.
const DECODER_KEY = 'glass.decoder';
const DECODER_CHOICES = ['hw-lowlatency', 'hw', 'sw', 'auto'];
{
  const asked = new URLSearchParams(location.search).get('decoder');
  if (asked !== null) {
    const choice = DECODER_CHOICES.includes(asked) ? asked : null;
    // Forget a fallback found with another decoder (not one found with this same choice).
    if (choice !== (storage((s) => s.getItem(DECODER_KEY)) ?? null)) storage((s) => s.removeItem(DECODER_STEP_KEY));
    storage((s) => (choice ? s.setItem(DECODER_KEY, choice) : s.removeItem(DECODER_KEY)));
  }
}
// avc patch (low data): ?lowdata=1 turns it on, ?lowdata=0 off (kept, like ?decoder).
const LOW_DATA_KEY = 'glass.lowData';
{
  const asked = new URLSearchParams(location.search).get('lowdata');
  if (asked !== null) storage((s) => (asked === '1' ? s.setItem(LOW_DATA_KEY, '1') : s.removeItem(LOW_DATA_KEY)));
}
// avc patch (low data on cellular): on a phone network Low data is on whatever was saved; on
// Wi-Fi or Ethernet the saved choice applies again. A change by hand on cellular holds until
// the network changes or the page reloads, and isn't saved. ?autolowdata=0 stops this in
// this browser, ?autolowdata=1 brings it back (kept, like ?mic).
const AUTO_LOW_DATA_KEY = 'glass.autoLowData';
{
  const asked = new URLSearchParams(location.search).get('autolowdata');
  if (asked !== null) storage((s) => (asked === '0' ? s.setItem(AUTO_LOW_DATA_KEY, '0') : s.removeItem(AUTO_LOW_DATA_KEY)));
}
const autoLowData = storage((s) => s.getItem(AUTO_LOW_DATA_KEY)) !== '0';
// 'none' (between networks) and unknown types leave things as they are.
const knownNetType = () => (['cellular', 'wifi', 'ethernet'].includes(navigator.connection?.type) ? navigator.connection.type : null);
let netType = knownNetType();
const PC_KEYBOARD_KEY = 'glass.pcKeyboard';
const MACHINE_KEY = 'glass.machine';
const REMOTES_KEY = 'glass.remotes'; // computers opened from anywhere, for glassdesk.dev/computers
// Give up on a remembered machine after this many failed connects and return to the
// machine that served this page.
const MACHINE_MAX_FAILURES = 3;
// ...or after this long without connecting: an unreachable host may never refuse, so
// attempts just time out slowly.
const MACHINE_CONNECT_TIMEOUT_MS = 12_000;
// Default to PC keyboard conventions on Linux, Windows and ChromeOS clients.
const isPC = /Linux|Windows|CrOS/.test(navigator.userAgent) && !/Android/.test(navigator.userAgent);
const pcKeyboard = (storage((s) => s.getItem(PC_KEYBOARD_KEY)) ?? (isPC ? '1' : '0')) === '1';
// Phones and iPads freeze hidden pages and have few hardware decoders, so a hidden tab
// gives its decoders up at once (iPadOS reports itself as a Mac with a touchscreen).
const mobile = /iPhone|iPad|Android/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
// Desktop browsers also call a window hidden whenever another one covers it (every Alt+Tab
// to a maximized app on Windows). Keep streaming that long, so switching back is instant
// instead of waiting for a keyframe and a new decoder.
const PAUSE_HIDDEN_AFTER_MS = 60_000;
const ctrlAsCmd = storage((s) => s.getItem(CTRL_AS_CMD_KEY)) !== '0'; // on by default

const screens = document.getElementById('screens');
const hud = document.getElementById('hud');
const keySink = document.getElementById('keys');

function storage(fn) {
  try { return fn(localStorage); } catch { return undefined; }
}
// What this browser last had on each machine (see view-memory.js).
const memory = createViewMemory(storage);

// The host prints a link with `#t=<token>`; remember it and drop it from the URL.
// A magic link carries `#l=<code>` instead: single use, so it's never stored.
// Remote access (glassdesk.dev/app/#r=<host key>) keeps `r` in the URL: it names the
// computer, and isn't secret.
const hashParams = new URLSearchParams(location.hash.slice(1));
const hashToken = hashParams.get('t');
const link = hashParams.get('l') ?? undefined;
const remoteKey = hashParams.get('r') ?? undefined;
// An app link (`glass link --app Figma`, `#a=<bundle id>`): that one app, filling this
// screen. Kept in the URL, so a Home Screen icon made from it opens the app again; it has
// its own pass, apart from any for the whole computer.
const appParam = hashParams.get('a') ?? undefined;
const remoteId = remoteKey && (await hostIdFor(remoteKey));
// glassdesk.dev/app/ without a computer: the list of your computers instead. Stops here.
if (!remoteKey && location.pathname.startsWith('/app/')) {
  location.replace('/computers');
  await new Promise(() => {});
}
// Every remote computer shares this page's origin, so credentials are kept per computer:
// one computer's token must never be offered to another.
const tokenKey = remoteId ? `${TOKEN_KEY}.${remoteId}` : TOKEN_KEY;
const passKey = (remoteId ? `${PASS_KEY}.${remoteId}` : PASS_KEY) + (appParam ? `.app.${appParam}` : '');
if (hashToken) storage((s) => s.setItem(tokenKey, hashToken));
// Back from single sign-on: the host handed this device a pass (like a link would).
const ssoPass = hashParams.get('p');
if (ssoPass) storage((s) => s.setItem(passKey, JSON.stringify({ pass: ssoPass, expires: Number(hashParams.get('e')) })));
if (hashToken || link || ssoPass) {
  const keep = new URLSearchParams();
  if (remoteKey) keep.set('r', remoteKey);
  if (appParam) keep.set('a', appParam);
  history.replaceState(null, '', location.pathname + location.search + (keep.size ? `#${keep}` : ''));
}

// Directory (LDAP) sign-in on the token screen: the host checks the password and hands
// back a guest pass, kept like one from a link; then connect with it.
{
  const box = document.getElementById('ldap');
  const field = (name) => box.querySelector(`input[name="${name}"]`);
  const error = document.getElementById('ldap-error');
  const submit = document.getElementById('ldap-submit');
  submit.addEventListener('click', async () => {
    const user = field('ldap-user').value.trim();
    const password = field('ldap-password').value;
    if (!user || !password) return;
    submit.disabled = true;
    error.classList.add('hidden');
    try {
      const r = await fetch('sso/ldap', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ user, password }) });
      const body = await r.json().catch(() => ({}));
      if (!r.ok || !body.pass) throw new Error(body.error ?? 'Sign-in didn\'t work. Try again.');
      storage((s) => s.setItem(passKey, JSON.stringify({ pass: body.pass, expires: body.expires })));
      location.reload();
    } catch (e) {
      error.textContent = e.message;
      error.classList.remove('hidden');
      field('ldap-password').select();
    } finally {
      submit.disabled = false;
    }
  });
  // Enter in these fields signs in here, not with the (empty) token form.
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    e.stopPropagation();
    submit.click();
  });
}
// An app link signs in with its own pass only: this device's token would open everything.
const token = appParam ? undefined : hashToken ?? storage((s) => s.getItem(tokenKey));
// From the app's shortcuts, a share or opened files (see manifest.webmanifest), or "use all
// my screens" (one window per Mac display).
const query = new URLSearchParams(location.search);
const openParam = query.get('open');
// Kept for this tab until it's delivered: a reload before the first welcome mustn't lose it.
const sharedParam = (() => {
  const id = query.get('shared');
  try {
    if (id) sessionStorage.setItem('glass.shared', id);
    return id || sessionStorage.getItem('glass.shared');
  } catch { return id; }
})();
const displayParam = query.get('display');
// A machine to open: from a per-machine app shortcut (?machine=dns) or a web+glass:// link.
const machineParam = query.get('machine') ?? (() => {
  const l = query.get('link');
  return l ? decodeURIComponent(l).replace(/^web\+glass:(\/\/)?/i, '').replace(/[/?#].*$/, '') || undefined : undefined;
})();
if (openParam || query.has('shared') || machineParam) history.replaceState(null, '', location.pathname + location.hash);
const savedPass = (() => {
  try {
    const p = JSON.parse(storage((s) => s.getItem(passKey)) ?? 'null');
    return p && p.expires * 1000 > Date.now() ? p.pass : undefined;
  } catch { return undefined; }
})();
let guest = false; // signed in with a magic link: no switching machines, no updating the host
// 'auto', 'native', or 'fit:WxH' ("fit this device": lasts only for this tab, so a later
// visit never reshapes the Mac's displays by itself).
let resolutionMode = (() => {
  try { const fit = sessionStorage.getItem('glass.fit'); if (fit) return fit; } catch {}
  return storage((s) => s.getItem(RESOLUTION_KEY)) === 'native' ? 'native' : 'auto';
})();
// Remote video over WebRTC (see videoFor / showStreams): declared early, set up below.
let rtc;
let rtpVideo = false;
let streamCount = 1;
const videos = [];
// Dynamic resolution: tell the host how many device pixels each display gets here (its
// area × pixel ratio × zoom), so it encodes no more and no less. "This Mac" asks for full
// resolution. Sizes come from ResizeObserver, so measuring never forces a layout.
let zoomScale = 1;
const areas = new Map(); // element -> [css width, css height]
const areaObserver = new ResizeObserver((entries) => {
  for (const e of entries) areas.set(e.target, [e.contentRect.width, e.contentRect.height]);
  queueViewport();
});
matchMedia(`(resolution: ${devicePixelRatio}dppx)`).addEventListener?.('change', () => queueViewport());
let viewportTimer;
let firstViewport = false; // this connection hasn't sent its viewport
let lastViewport = '';

// Remote: no host serves this page, so there's no config to fetch.
const config = remoteKey
  ? { wtPort: 0, wtHost: null, certHash: null, version: null }
  : await fetch('config.json').then((r) => r.json());

// Reload into new client code when the host's web files change (checked on reconnect
// and when the tab comes back), so a long-lived tab never runs stale code.
async function reloadIfUpdated(reason) {
  if (remoteKey) return;
  try {
    const latest = await fetch('config.json').then((r) => r.json());
    if (latest.version && latest.version !== config.version) {
      log('info', `client updated (${reason}), reloading`, { from: config.version, to: latest.version });
      setTimeout(() => location.reload(), 300); // let the log flush
    }
  } catch {}
}
// The host replaces its self-signed WebTransport certificate before it expires (it's
// valid for 14 days), so a long-lived tab would keep pinning the old one: when connecting
// fails, fetch the current hash and hand it to the worker for the next try.
let certHashCheck = 0;
async function refreshCertHash() {
  if (remoteKey || currentHost !== homeHost || performance.now() - certHashCheck < 5000) return;
  certHashCheck = performance.now();
  try {
    const latest = await fetch('config.json').then((r) => r.json());
    if (JSON.stringify(latest.certHash ?? null) !== JSON.stringify(config.certHash ?? null)) {
      config.certHash = latest.certHash;
      log('info', 'new WebTransport certificate hash', { pinned: !!latest.certHash });
      worker.postMessage({ type: 'certHash', certHash: latest.certHash });
    }
  } catch {}
}
const worker = new Worker('worker.js', { type: 'module' });
worker.onerror = (e) => log('error', `worker: ${e.message}`, { src: `${e.filename}:${e.lineno}` });

const control = (msg) => worker.postMessage({ type: 'control', msg });
// A view-only link sends no input (the host would drop it anyway).
let inputAllowed = true;
// Text events come ready made (textEvents); the rest from their fields.
const send = (kind, fields) => inputAllowed && worker.postMessage({ type: 'input', bytes: kind === Input.TEXT ? fields.bytes : inputEvent(kind, fields) });
let session = 0; // this session's id, from welcome (chat from it is our own)
let live = false; // the host has welcomed this viewer on the connection it has now
// An app link's app (`welcome`'s `app`: name, icon), and the size last asked for it.
let appInfo = null;
let appSent = '';
let perms = { input: true, clipboard: true, files: true, owner: true };
let features = {};
let sharpWanted = storage((s) => s.getItem(SHARP_KEY)) === '1';
// avc patch (low data): ask for a smaller picture than this screen's device pixels (see setLowData).
let lowData = storage((s) => s.getItem(LOW_DATA_KEY)) === '1';
let lowDataAuto = false; // avc patch: on because this is a phone network, not saved
const ADAPT_KEY = 'glass.adaptLowData';
let adaptLowData = storage((s) => s.getItem(ADAPT_KEY)) !== '0';
let smallPicture = false;
let slowSamples = 0;
let clearSamples = 0;
if (!lowData && autoLowData && netType === 'cellular') lowData = lowDataAuto = true;
if (lowData) sharpWanted = false;
let sharpPending = false; // to ask for once the first picture is up
let sharpMode = 'off'; // what the host is doing: 'off', 'sharp' or '4:2:2'
let deniedMsg; // why the host last turned us away
let deniedToast; // its "Ask again"
let passToast; // "You're in", taken back if the person at the computer says no

// Resolves with the next clipboard the Mac reports (used for Cmd+C / Cmd+X):
// { text, html?, image } where `image` says there's one to fetch (macImages).
let clipboardWaiters = [];
let lastMacClipboard;
function nextClipboard(timeoutMs) {
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject };
    clipboardWaiters.push(waiter);
    setTimeout(() => {
      if (clipboardWaiters.includes(waiter)) {
        clipboardWaiters = clipboardWaiters.filter((w) => w !== waiter);
        // Nothing new (e.g. copied the same text again): fall back to the last known value.
        if (lastMacClipboard !== undefined) resolve(lastMacClipboard);
        else reject(new Error('no clipboard update'));
      }
    }, timeoutMs);
  });
}

// The Mac clipboard's image, fetched when needed (it can be several MB).
const macImages = imageRequests({ ask: (id) => control({ t: 'clipboardImage', id }), timeoutMs: 8000 });

/**
 * After ⌘C copied rich text or an image on the Mac (the text is already on this device's
 * clipboard): put the whole thing there. Browsers that want a tap for that (Safari) get a
 * Copy button.
 */
async function copyRich(clip) {
  if (!clip.html && !clip.image) return;
  const items = { 'text/plain': new Blob([clip.text], { type: 'text/plain' }) };
  if (clip.html) items['text/html'] = new Blob([clip.html], { type: 'text/html' });
  if (clip.image) {
    try {
      items['image/png'] = await macImages.next();
    } catch (e) {
      if (e.superseded) return;
      log('warn', `clipboard image: ${e.message}`);
    }
  }
  const write = () => navigator.clipboard.write([new ClipboardItem(items)]);
  try {
    await write();
    log('info', 'rich clipboard copied', { types: Object.keys(items) });
  } catch {
    // Text is there already; only an image is worth asking for a tap.
    if (!items['image/png']) return;
    ui.toast({
      text: `Image copied on ${machineName(currentHost)}`,
      icon: 'file',
      timeout: 10_000,
      action: { label: 'Copy here', run: () => write().catch((e) => ui.toast({ text: `Couldn't copy the image: ${e.message ?? e}`, kind: 'error' })) },
    });
  }
}

/** A clipboard from this device to the Mac; with `paste`, the Mac pastes it too. */
const MAX_CLIPBOARD_IMAGE = 8 << 20; // the host's limit
function sendClip({ text = '', html, image }, paste = false) {
  if (image?.size > MAX_CLIPBOARD_IMAGE) {
    ui.toast({ text: 'That image is too big to paste on the Mac (over 8 MB). Send it as a file instead.', kind: 'error' });
    image = undefined;
    if (!text && !html) return;
  }
  if (image) worker.postMessage({ type: 'sendClipboard', clip: { text, html, image, paste } });
  else control({ t: 'clipboard', text, ...(html && { html }), paste });
}

// avc patch (paste from this device): a tap in the ⌘ menu (or the shortcut bar) puts what
// was copied here, text or a picture, on the Mac and pastes it, with no keyboard needed.
// The browser asks once to see the clipboard. 'cmd': the Mac presses ⌘V, for text anywhere
// and pictures in ordinary apps. 'terminal': a picture goes onto the Mac clipboard on its own
// and, once the Mac reports it there, ⌃V is pressed: that is how Codex and Claude Code take
// a picture in a terminal. Text there is pasted with ⌘V as usual.
async function readDeviceClipboard() {
  if (!navigator.clipboard?.read) return { text: await navigator.clipboard.readText() };
  const clip = { text: '' };
  // read() is called before the first await, still inside the tap.
  for (const item of await navigator.clipboard.read()) {
    const get = (type) => (item.types.includes(type) ? item.getType(type) : undefined);
    if (!clip.text) clip.text = (await (await get('text/plain'))?.text()) ?? '';
    clip.html ??= await (await get('text/html'))?.text();
    clip.image ??= await get('image/png');
  }
  return clip;
}
// The host broadcasts clipboard changes, without request IDs. Only one operation may
// issue a follow-up key. A different connection must never inherit that key.
let pendingClip;
let macClipboard = true;
function resetClipboard() {
  shareGeneration++;
  clearSharedPicture();
  const op = pendingClip;
  pendingClip = undefined;
  op?.cancel?.();
  lastMacClipboard = undefined;
  for (const w of clipboardWaiters.splice(0)) w.reject(new Error('connection changed'));
}
async function withClipboard(run, text) {
  if (!live || !perms.input || !perms.clipboard) {
    ui.toast({ text: live ? 'This connection does not allow pasting.' : 'Wait for the Mac to reconnect before sending.', kind: 'error' });
    return;
  }
  let retry = false;
  if (pendingClip) {
    if (!pendingClip.late) {
      ui.toast({ text: 'Still waiting for the previous paste.', timeout: 2500 });
      return;
    }
    // After the timeout the user can still choose to retry. Retire the old listener.
    retry = text !== undefined && sameText(text, pendingClip.text);
    if (retry && !window.confirm('The previous paste may still arrive. Paste again without pressing Return?')) return;
    pendingClip.cancel?.();
  }
  clearSharedPicture();
  const op = { text, retry };
  pendingClip = op;
  try {
    await run(op);
  } finally {
    if (op === pendingClip) pendingClip = undefined;
  }
}
// One timer for the entire wait. Ignore unrelated reports without re-enqueuing a
// waiter while the same message is being dispatched.
function macReports(op, matches, timeoutMs) {
  return new Promise((resolve) => {
    const finish = (matched) => {
      clearTimeout(timer);
      op.onClip = op.cancel = undefined;
      resolve(matched);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    op.cancel = () => finish(false);
    op.onClip = (clip) => { if (matches(clip)) finish(true); };
  });
}
function pasteFromDevice(mode) {
  if (sharedPicture) return pasteSharedPicture(mode);
  return withClipboard((op) => pasteClipboard(op, mode));
}
async function pasteClipboard(op, mode) {
  log('info', 'paste from this device: reading the clipboard', { mode });
  let clip;
  // The browser's question about the clipboard can go unseen; say what it's waiting for.
  const slow = setTimeout(() => ui.toast({ text: 'Waiting to read the clipboard: allow it if the browser asks.', timeout: 6000 }), 10_000);
  op.cancel = () => clearTimeout(slow);
  try {
    clip = await readDeviceClipboard();
  } catch (e) {
    if (op !== pendingClip) return;
    log('info', `paste from this device: ${e.message ?? e}`);
    ui.toast({ text: "Couldn't read what was copied here. Allow the clipboard when the browser asks.", kind: 'error' });
    return;
  } finally {
    clearTimeout(slow);
    op.cancel = undefined;
  }
  if (op !== pendingClip) return;
  if (!clip.text && !clip.image && !clip.html) {
    ui.toast({ text: 'Nothing copied here yet.', timeout: 3000 });
    return;
  }
  log('info', 'paste from this device', { mode, length: clip.text.length, html: Boolean(clip.html), image: clip.image?.size });
  if (mode !== 'terminal' || !clip.image) {
    sendClip(clip, true);
    return;
  }
  if (clip.image.size > MAX_CLIPBOARD_IMAGE) {
    sendClip({ image: clip.image }); // says it's too big
    return;
  }
  const t = ui.toast({ text: 'Sending the picture…', timeout: 0 });
  // The Mac echoes HTML alongside the image flag. Correlate this terminal
  // paste without downloading the image again or changing its pixels or text.
  const receipt = macClipboard ? `<!--glass:${crypto.randomUUID()}-->` : undefined;
  const there = macReports(op, (c) => c.image && (!receipt || c.html === receipt), 30_000);
  sendClip({ image: clip.image, html: receipt });
  const arrived = await there;
  if (op !== pendingClip) {
    t.update({ text: 'Connection changed. No ⌃V sent.' });
    t.dismiss(4000);
  } else if (arrived) {
    input.sendCombo([K.ControlLeft, K.KeyV]);
    t.update({ text: 'Picture pasted with ⌃V' });
    t.dismiss(1500);
    log('info', 'paste from this device: picture on the Mac, sent ⌃V');
  } else {
    t.update({ text: "The picture didn't reach the Mac. Try again, or share it to Glass as a file." });
    t.dismiss(5000);
    log('warn', 'paste from this device: the Mac never reported the picture');
  }
}

// avc patch (write, then send): a box to type or dictate in first (✎ in the ⌘ menu, on the
// shortcut bar and on the key bar above the keyboard). Nothing reaches the Mac while you
// write; Send puts it all on the Mac's clipboard and presses ⌘V, in one go, and Send ⏎ also
// presses Return once the Mac has it (Codex, a chat box). The draft stays on this device
// until the Mac reports that text on its clipboard, so a dropped link loses nothing. The box
// sits at the top, clear of the keyboard whether it's docked or floating.
const COMPOSE_DRAFT_KEY = 'glass.composeDraft';
const COMPOSE_ECHO_MS = 15_000;
const COMPOSE_LATE_MS = 120_000; // still listening after that, to clear the draft
const sameText = (a, b) => a === b || a?.replace(/\r\n?/g, '\n') === b.replace(/\r\n?/g, '\n');
const compose = (() => {
  const box = document.getElementById('compose');
  const field = document.getElementById('compose-text');
  const note = document.getElementById('compose-note');
  const sendButtons = [document.getElementById('compose-send'), document.getElementById('compose-send-return')];
  const vv = window.visualViewport;
  const isOpen = () => !box.classList.contains('hidden');
  field.value = storage((s) => s.getItem(COMPOSE_DRAFT_KEY)) ?? '';
  let revision = 0;
  let saved = true;
  const save = () => {
    saved = storage((s) => {
      if (field.value) s.setItem(COMPOSE_DRAFT_KEY, field.value);
      else s.removeItem(COMPOSE_DRAFT_KEY);
      return true;
    });
  };
  const refresh = () => {
    for (const b of sendButtons) b.disabled = !field.value.trim();
    note.textContent = !saved ? 'Draft not saved. Keep this page open.' :
      field.value ? `${field.value.length} characters, kept here until sent` : 'Stays on this device until you send it';
  };
  function clearSent(text, sentRevision) {
    if (revision !== sentRevision || field.value !== text) return;
    // Another tab may have saved a newer draft while the reply was in flight.
    storage((s) => { if (s.getItem(COMPOSE_DRAFT_KEY) === text) s.removeItem(COMPOSE_DRAFT_KEY); });
    field.value = '';
    saved = true;
    refresh();
  }
  // Keep the buttons above a docked keyboard (the layout viewport's bottom is behind it):
  // the text area gives up height to what's visible.
  const fit = () => {
    if (!isOpen()) return;
    const bottom = vv ? vv.offsetTop + vv.height : innerHeight;
    const f = field.getBoundingClientRect();
    const below = box.getBoundingClientRect().bottom - f.bottom; // the buttons and padding
    field.style.maxHeight = `${Math.max(48, bottom - f.top - below - 8)}px`;
  };
  vv?.addEventListener('resize', fit);
  vv?.addEventListener('scroll', fit);
  field.addEventListener('input', () => { revision++; save(); refresh(); });
  field.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); hide(); }
    else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); if (!e.repeat) send(true); }
  });
  // A menu finishing its close, or a delayed automatic Keyboard chip, can refocus
  // the hidden field while the user is still typing their local draft.
  keySink.addEventListener('focus', () => { if (isOpen()) field.focus({ preventScroll: true }); });
  document.getElementById('compose-hide').addEventListener('click', () => hide());
  sendButtons[0].addEventListener('click', () => send(false));
  sendButtons[1].addEventListener('click', () => send(true));
  function open() {
    box.classList.remove('hidden');
    refresh();
    fit();
    field.focus({ preventScroll: true });
    // A menu that closes hands the focus back to its button a moment later: take it back.
    for (const ms of [80, 400]) setTimeout(() => isOpen() && document.activeElement !== field && field.focus({ preventScroll: true }), ms);
    log('info', 'write, then send: open', { draft: field.value.length });
  }
  function hide() {
    box.classList.add('hidden');
    field.blur();
  }
  function send(withReturn) {
    const text = field.value;
    if (!text.trim()) return;
    // Retrying identical text: the old echo and the new one are indistinguishable.
    return withClipboard((op) => deliver(op, text, revision, withReturn && !op.retry), text);
  }
  async function deliver(op, text, sentRevision, withReturn) {
    hide();
    const matches = (c) => sameText(c.text, text);
    const there = macReports(op, matches, COMPOSE_ECHO_MS);
    sendClip({ text }, true);
    log('info', 'write, then send: sent', { length: text.length, return: withReturn });
    const t = ui.toast({ text: 'Sending…', timeout: 0 });
    const arrived = await there;
    if (arrived && withReturn && op === pendingClip) {
      // The Mac pasted it as it set its clipboard; give the app a moment before Return.
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (op !== pendingClip) {
      t.update({ text: 'Connection changed. Check the Mac before sending again. Your draft is kept.' });
      t.dismiss(6000);
      return;
    }
    if (arrived) {
      if (withReturn) input.sendCombo([K.Enter]);
      clearSent(text, sentRevision);
      t.update({ text: op.retry ? 'Check the paste before pressing Return.' : withReturn ? 'Sent, and pressed Return' : 'Sent' });
      t.dismiss(1200);
      log('info', 'write, then send: on the Mac', { return: withReturn });
    } else {
      // On a jammed link the Mac's report can come much later than the paste itself: keep
      // the draft, say so, and still listen for it, so a second Send doesn't paste it twice.
      t.update({ text: "No word from the Mac yet, so Return wasn't pressed. It may still arrive: check the Mac before sending again. Your text is kept." });
      t.dismiss(8000);
      log('warn', 'write, then send: no report from the Mac yet');
      op.late = true;
      if (await macReports(op, matches, COMPOSE_LATE_MS) && op === pendingClip) {
        clearSent(text, sentRevision);
        ui.toast({ text: withReturn ? 'Your text reached the Mac after all. Return wasn\'t pressed.' : 'Your text reached the Mac after all.', timeout: 6000 });
        log('info', 'write, then send: on the Mac, late');
      }
    }
  }
  return { open, hide, get isOpen() { return isOpen(); } };
})();

// avc 24: a single shared photo uses the Mac clipboard. A tap pastes only the
// confirmed item; the device clipboard and the file transfer path stay separate.
const shareBox = document.getElementById('shared-picture');
const sharePaste = document.getElementById('shared-paste');
const shareLabel = document.getElementById('shared-label');
let shareGeneration = 0, readingShare = false, sharedPicture, shareExpiry;
function clearSharedPicture() {
  clearTimeout(shareExpiry);
  sharedPicture?.op.cancel?.();
  sharedPicture = undefined;
  sharePaste.disabled = true;
  shareBox.classList.add('hidden');
}
function pictureMatches(clip) {
  return Boolean(sharedPicture && clip?.image && clip.html === sharedPicture.receipt);
}
function pictureAllowed() {
  return live && macClipboard && perms.input && perms.clipboard && !document.hidden;
}
function pasteSharedPicture(mode) {
  if (!sharedPicture?.ready || pendingClip) return;
  if (!pictureAllowed() || !pictureMatches(lastMacClipboard) ||
      sharedPicture.session !== session || sharedPicture.host !== currentHost) {
    clearSharedPicture();
    return;
  }
  const active = document.activeElement;
  if (compose.isOpen || (active !== keySink && (active?.isContentEditable || active?.matches?.('input,textarea')))) {
    ui.toast({ text: 'Select a field on the Mac first.' });
    return;
  }
  // Consume before sending. Keep the disabled button under the finger for a double tap.
  sharedPicture.ready = false;
  sharePaste.disabled = true;
  clearTimeout(shareExpiry);
  const terminal = mode === 'terminal';
  input.sendCombo([terminal ? K.ControlLeft : K.MetaLeft, K.KeyV]);
  shareLabel.textContent = terminal ? '⌃V sent' : '⌘V sent';
  shareExpiry = setTimeout(clearSharedPicture, 650);
}
shareBox.addEventListener('pointerdown', e => e.preventDefault());
sharePaste.addEventListener('click', () => pasteSharedPicture('cmd'));
document.getElementById('shared-dismiss').addEventListener('click', clearSharedPicture);

function isSinglePicture(files) {
  if (files.length !== 1) return false;
  const [file] = files;
  return /^image\//i.test(file.type) || ((!file.type || file.type === 'application/octet-stream') &&
    /\.(?:png|jpe?g|webp|gif|heic|heif|avif|bmp|tiff?)$/i.test(file.name));
}
async function copySharedPicture(image) {
  if (!pictureAllowed() || !image.size || image.size > MAX_CLIPBOARD_IMAGE) {
    ui.toast({ text: image.size > MAX_CLIPBOARD_IMAGE
      ? 'Picture over 8 MB. Use ↑ Send files for the original.'
      : 'Cannot copy this picture. Check the Mac clipboard permission.', kind: 'error', timeout: 6500 });
    return;
  }
  await withClipboard(async op => {
    const picture = sharedPicture = {
      op, receipt: `<!--glass:${crypto.randomUUID()}-->`, session, host: currentHost, ready: false,
    };
    shareLabel.textContent = 'Copying picture…';
    sharePaste.disabled = true;
    shareBox.classList.remove('hidden');
    const there = macReports(op, clip => clip.image && clip.html === picture.receipt, 30000);
    sendClip({ image, html: picture.receipt });
    const ok = await there;
    if (op !== pendingClip || sharedPicture !== picture) return;
    if (!ok || !pictureAllowed() || !pictureMatches(lastMacClipboard)) {
      clearSharedPicture();
      ui.toast({ text: 'Picture not confirmed. Share again or use ↑ Send files.', kind: 'error', timeout: 6000 });
      return;
    }
    picture.ready = true;
    shareLabel.textContent = 'On Mac clipboard';
    sharePaste.disabled = false;
    shareExpiry = setTimeout(clearSharedPicture, 60000);
  });
}

const statusEl = document.getElementById('status');
// Friendly machine names from the last machines.json, by machine id.
let machineNames = {};
const brandNames = {}; // machine -> its `glass config name`
const STATS_KEY = 'glass.stats';
let statsVisible = storage((s) => s.getItem(STATS_KEY)) === '1';
hud.classList.toggle('hidden', !statsVisible);
let tokenTried = Boolean(token);
let restarting; // 'Glass' or 'computer' after a restart request, until it's back
// Glass's own shortcuts, rebindable on this device.
const viewerKeys = createViewerKeys({
  get: () => storage((s) => s.getItem('glass.viewerKeys')),
  set: (v) => storage((s) => s.setItem('glass.viewerKeys', v)),
});
// Above the input layer: in draw mode it takes the pointer, so nothing reaches the host.
const annotator = createAnnotator({ screens, send: control });
const input = attachInput({
  screens,
  keySink,
  send,
  control,
  nextClipboard,
  onMacCopy: (clip) => copyRich(clip),
  onPaste: (clip) => {
    clearSharedPicture();
    sendClip(clip, true);
  },
  localShortcut: (e) => viewerKeys.match(e),
  onLocalShortcut: (action) => (action === 'fullscreen' ? toggleFullscreen() : toggleStats()),
  swapCmdOption: storage((s) => s.getItem(SWAP_KEY)) === '1',
  ctrlAsCmd,
  pcKeyboard,
  onZoom: (s) => {
    zoomScale = s;
    queueViewport();
    annotator.invalidate();
    // avc patch (no zoom pill): keep the screen clean while zoomed. Pinching back to about 1x
    // resets the zoom by itself (input.js), so the Reset button isn't needed.
    document.getElementById('zoom-pill').classList.add('hidden');
    document.getElementById('zoom-level').textContent = `${s.toFixed(1)}×`;
    cursor.refresh();
  },
  onResize: () => cursor.refresh(),
});
// The host's pointer, drawn here rather than in the video (where the host supports it).
const cursor = createCursor({
  screens,
  overlay: document.getElementById('remote-cursor'),
  contentRect: (el) => input.contentRect(el),
  // avc patch: trackpad mode draws its own pointer (#tp-cursor) and still wants the host's
  // position, so that pointer can jump to the Mac's when something else moves it (the Mac's
  // own mouse, an agent). Saying "draws its own" keeps the position coming and the pointer
  // out of the video, which would otherwise show a second, lagging one.
  onWanted: () => worker.postMessage({ type: 'localCursor', on: true }),
});
document.getElementById('zoom-reset').addEventListener('click', () => input.resetZoom());
let micContext;
let micStream;
const VOICE_PREF = 'glass.compressedVoice';
const MIC_AUTO_KEY = 'glass.micAuto';
const METER_KEY = 'glass.micActivity';
let useOpus = storage(s => s.getItem(VOICE_PREF)) !== '0';
let micActivity = storage(s => s.getItem(METER_KEY)) === '1';
let micAuto = storage(s => s.getItem(MIC_AUTO_KEY)) !== '0';
// Keep old bookmarks working, without overriding a later menu choice on refresh.
if (query.has('mic')) {
  micAuto = query.get('mic') !== '0';
  storage(s => s.setItem(MIC_AUTO_KEY, micAuto ? '1' : '0'));
  const url = new URL(location.href);
  url.searchParams.delete('mic');
  history.replaceState(history.state, '', url);
}
let voiceHere = false, voiceSession, voiceMode = '', voiceInfo = '';
let micCapture = 0, micMuted = false, micState = 'off';
const meter = document.querySelector('#btn-mic .mic-meter');
function routeVoice() {
  worker.postMessage({ type: 'micRoute', session: voiceSession, opus: voiceHere && useOpus });
  ui.setVoice(voiceHere, useOpus, { auto: micAuto, activity: micActivity });
}
function syncMicActivity() {
  const show = micActivity && micState === 'live';
  worker.postMessage({ type: 'micActivity', on: show });
  const labels = {
    off: 'Microphone off', connecting: 'Microphone connecting', retrying: 'Microphone reconnecting',
    muted: 'Microphone muted', error: 'Microphone stopped. Tap to retry',
    live: 'Microphone on · ' + (voiceMode === 'opus' ? 'Opus' : 'PCM'),
  };
  ui.setMicrophone(micState, labels[micState], show);
}
// The permission prompt, a live local track and a ready uplink are different states.
function refreshMic() {
  micState = voiceMode === 'failed' ? 'error' : !voiceMode ? 'off' :
    micMuted ? 'muted' : voiceMode === 'opus' || voiceMode === 'pcm' ? 'live' : voiceMode;
  syncMicActivity();
  if (statsVisible && lastStats) renderHud(lastStats);
}
function showMicMode(mode) {
  voiceInfo = '';
  voiceMode = mode;
  document.getElementById('btn-mic').dataset.voice = mode;
  refreshMic();
}
function currentMicMessage(data) {
  return micStream && data.session === voiceSession && data.capture === micCapture;
}
const gamepads = attachGamepads({
  send,
  log,
  onConnect: (g) => ui.toast({ text: `Controller connected: ${g.id.replace(/\s*\(.*$/, '') || 'gamepad'}`, timeout: 3000 }),
});

// Drawing on the screen (everyone connected sees it), and recording on the host.
const drawButton = document.getElementById('btn-draw');
const recordButton = document.getElementById('btn-record');
let recording = false;
annotator.onChange((on) => setPressed(drawButton, on));
onPress(drawButton, () => annotator.toggle());
onPress(recordButton, () => control({ t: 'record', on: !recording }));
function onRecording({ on, path }) {
  recording = on;
  setPressed(recordButton, on);
  recordButton.title = on ? 'Stop recording' : 'Record on the host';
  const where = path?.replace(/^\/(Users|home)\/[^/]+/, '~');
  if (on) ui.toast({ text: 'Recording on the host', timeout: 3000 });
  else if (where) ui.toast({ text: `Recording saved on ${machineName(currentHost)}: ${where}`, icon: 'file', timeout: 8000 });
  log('info', `recording ${on ? 'started' : 'stopped'}`, { path });
}

// Arrow keys over the on-screen keyboard, and the keyboard up when a text field has focus.
const keyBar = mobile ? createKeyBar({ keySink: document.getElementById('keys'), screens, sendCombo: (keys) => input.sendCombo(keys), K, storage, watch: (on) => control({ t: 'watchTextFocus', on }) }) : null;
// avc patch (write, then send): ✎ on the key bar moves the typing into the box.
if (keyBar) {
  const b = Object.assign(document.createElement('button'), { type: 'button', textContent: '✎', title: 'Write, then send' });
  b.setAttribute('aria-label', 'Write, then send');
  b.addEventListener('pointerdown', (e) => e.preventDefault()); // the keyboard stays up
  b.addEventListener('click', () => compose.open());
  const wrap = document.createElement('ui-toolbar-button');
  wrap.append(b);
  const bar = document.getElementById('key-bar');
  bar.insertBefore(wrap, bar.querySelector('.hide')?.parentElement ?? null);
}

const ui = createUI({
  onOpenMachines: loadMachines,
  onWakeMachine: (m) => control({ t: 'wake', dns: m.dns }),
  onSelectMachine: (m) => switchMachine(machineId(m), m.name),
  onSelectDisplay: (id) => selectDisplay(id),
  onSharp: (on) => {
    if (on && lowData) setLowData(false); // avc patch: sharp text wants full size
    sharpWanted = on;
    sharpPending = false;
    storage((s) => s.setItem(SHARP_KEY, on ? '1' : '0'));
    memory.set(profileId(), { sharp: on });
    ui.setSharp({ on });
    control({ t: 'sharp', on });
    // Back to sizing by this screen: the host ignored our viewport while sharp.
    if (!on) queueViewport(true);
    log('info', `sharp text ${on ? 'on' : 'off'}`);
  },
  lowData, // avc patch (low data)
  lowDataAuto,
  onLowData: (on) => setLowData(on),
  adaptLowData,
  onAdaptLowData: (on) => {
    adaptLowData = on;
    storage((s) => s.setItem(ADAPT_KEY, on ? '1' : '0'));
    resetPictureSize();
  },
  onListWindows: () => control({ t: 'listWindows' }),
  onSelectWindow: (id) => {
    streamedWindows.add(id);
    control({ t: 'selectWindow', id });
  },
  shortcuts: SHORTCUTS,
  swapCmdOption: storage((s) => s.getItem(SWAP_KEY)) === '1',
  ctrlAsCmd,
  pcKeyboard,
  onPcKeyboard: (on) => {
    storage((s) => s.setItem(PC_KEYBOARD_KEY, on ? '1' : '0'));
    keyboard.pc = on;
    saveKeyboard();
    input.setPcKeyboard(on);
    log('info', `pc keyboard ${on ? 'on' : 'off'}`);
  },
  onCtrlAsCmd: (on) => {
    storage((s) => s.setItem(CTRL_AS_CMD_KEY, on ? '1' : '0'));
    keyboard.ctrlAsCmd = on;
    saveKeyboard();
    input.setCtrlAsCmd(on);
    log('info', `ctrl as cmd ${on ? 'on' : 'off'}`);
  },
  onSwapCmdOption: (on) => {
    storage((s) => s.setItem(SWAP_KEY, on ? '1' : '0'));
    keyboard.swap = on;
    saveKeyboard();
    input.setSwapCmdOption(on);
    log('info', `swap cmd/option ${on ? 'on' : 'off'}`);
  },
  onShortcut: (sc) => (sc.compose ? compose.open() : sc.paste ? pasteFromDevice(sc.paste) : input.sendCombo(sc.keys)), // avc patch
  resolution: resolutionMode,
  onResolution: (mode) => setResolution(mode),
  fitSizes: () => fitSizes(),
  deviceName: () => deviceLabel().replace(/^.* on /, ''),
  onKeyboard: () => {
    if (!inputAllowed) return;
    if (!keyBar?.available) return input.focusKeys();
    ui.setKeyboardMode(keyBar.toggleMode());
  },
  viewerKeys,
  onUploadFiles: uploadFiles,
  onRequestFiles: () => {
    control({ t: 'pickFiles' });
    ui.toast({ text: 'Choose files in the dialog on the computer' });
  },
  onAudio: toggleAudio,
  onMic: toggleMic,
  onMicActivity: (on) => {
    micActivity = on;
    storage(s => s.setItem(METER_KEY, on ? '1' : '0'));
    syncMicActivity();
  },
  onMicAuto: (on) => {
    micAuto = on;
    storage(s => s.setItem(MIC_AUTO_KEY, on ? '1' : '0'));
    // The preference governs future page loads. It never starts a live capture.
    cancelAutoMic();
  },
  onVoice: (on) => {
    useOpus = on;
    storage(s => s.setItem(VOICE_PREF, on ? '1' : '0'));
    if (micStream) showMicMode('connecting');
    routeVoice();
    if (!on) ui.toast({ text: 'Original microphone audio uses more mobile data.', timeout: 3500 });
  },
  onFullscreen: toggleFullscreen,
  onToggleStats: toggleStats,
  onPrivacy: (on) => control({ t: 'privacy', on }),
  onSas: () => control({ t: 'sas' }),
  onRestart: (glass) => {
    restarting = glass ? 'Glass' : 'computer';
    control({ t: 'restart', glass });
    log('info', `restart ${restarting}`);
    onConnectionStatus('restarting');
  },
  onTerminal: () => terminal.toggle(),
  onTrackpad: () => setTrackpad(!trackpadOn, true),
  onPad: (on) => setPad(on, true),
  onExtend: (on) => setExtended(on),
  onOpenMore: () => device.render(),
  onOpenDevice: () => {
    storage((s) => s.setItem('glass.deviceSeen', '1'));
    ui.setDeviceHint(false);
    device.render();
  },
  onToken: (t) => {
    signedInToken = t;
    tokenTried = true;
    showStatus('connecting', 'Connecting', machineName(currentHost));
    storage((s) => s.setItem(tokenKey, t));
    worker.postMessage({ type: 'token', token: t });
  },
});
const terminal = createTerminal({ control, log, toast: (o) => ui.toast(o) });
const chats = createChats({
  control,
  toast: (o) => ui.toast(o),
  openTerminal: () => terminal.toggle(),
  // Folder, permissions, model, and whether a chat was open: each machine its own.
  prefs: {
    get: () => memory.get(profileId()).chats ?? {},
    set: (patch) => memory.set(profileId(), { chats: { ...(memory.get(profileId()).chats ?? {}), ...patch } }),
  },
});
// Which display each stream shows, for placing the agent's marker.
let streamIds = [];
/**
 * Where (x, y) (0..1) on `display` is on this screen, in client pixels, once any zoom
 * under way has settled: from the layout, which a zoom's transform doesn't change.
 */
function locatePoint(display, x, y) {
  const i = streamIds.indexOf(display);
  const el = (rtpVideo ? videos : canvases)[i];
  if (i < 0 || !el) return null;
  const [w, h] = (videoSizes[i] ?? '').split('×').map(Number);
  const bw = el.offsetWidth;
  const bh = el.offsetHeight;
  if (!w || !h || !bw) return null;
  // object-fit: contain centres the picture in its box.
  const scale = Math.min(bw / w, bh / h);
  const left = el.offsetLeft + (bw - w * scale) / 2;
  const top = el.offsetTop + (bh - h * scale) / 2;
  return input.toClient({ x: left + x * w * scale, y: top + y * h * scale });
}
const agent = createAgent({
  control,
  follow: followAgent,
  following: {
    get: () => following,
    set(on) {
      following = on;
      storage((s) => s.setItem(FOLLOW_KEY, on ? '1' : '0'));
      if (!on) {
        clearTimeout(followIdle);
        if (followZoomed) input.easeOut();
        followZoomed = false;
      }
    },
  },
  locate: locatePoint,
});
// ---- Follow the agent: the view zooms to where an agent acts, and back out after ----

const FOLLOW_KEY = 'glass.followAgent'; // '0': off (on by default)
/** Zoom while following: closer on a small screen, where the whole display is tiny. */
const followZoom = () => (Math.min(innerWidth, innerHeight) < 600 ? 2.6 : 2);
/** Back to the whole picture once the agent has been quiet this long. */
const FOLLOW_IDLE_MS = 6000;
/** Zooming or panning yourself pauses following for this long. */
const FOLLOW_PAUSE_MS = 15_000;
let following = storage((s) => s.getItem(FOLLOW_KEY)) !== '0';
let followZoomed = false; // the zoom now is following's, not this person's
let followIdle;
let followWaiting; // an action on a display that's on its way into view

/**
 * An agent acted at (x, y) (0..1) on `display`, or somewhere unsaid: bring it into view.
 * Returns how long the view takes to get there (ms), so its marker lands after it.
 */
function followAgent(display, x, y) {
  if (!following) return 0;
  const paused = performance.now() - input.userZoomedAt() < FOLLOW_PAUSE_MS;
  if (paused) {
    followZoomed = false;
    return 0;
  }
  // Ease out once it has been quiet for a while: but not if this person zoomed meanwhile.
  clearTimeout(followIdle);
  followIdle = setTimeout(() => {
    if (followZoomed && performance.now() - input.userZoomedAt() >= FOLLOW_IDLE_MS) input.easeOut();
    followZoomed = false;
  }, FOLLOW_IDLE_MS);
  if (display == null || x == null) return 0;
  if (!streamIds.includes(display)) {
    // On a display not in view: show it (the host shows one layout to everyone), then zoom.
    // Only the owner moves everyone's view.
    if (!perms.owner || extended || !displays.some((d) => d.id === display)) return 0;
    followWaiting = { display, x, y };
    log('info', 'follow: showing display', { display });
    control({ t: 'selectDisplay', id: display });
    return 0;
  }
  const at = locatePoint(display, x, y);
  if (!at) return 0;
  followZoomed = true;
  return input.focusOn(at, followZoom());
}

const thumbs = createThumbs({
  control,
  onSelect: (id) => selectDisplay(id),
  names: positionNames,
  screens,
  pictures: () =>
    (rtpVideo ? videos : canvases).slice(0, streamCount).map((el, i) => {
      const [w, h] = (videoSizes[i] ?? '').split('×').map(Number);
      return { el, w, h };
    }),
});
// The token this page signed in with (if any), for opening forwarded ports.
let signedInToken = token;

/** A forwarded port on this host: with a token, via /fwd/auth so the tab gets its cookie. */
function portUrl(port) {
  const path = `/fwd/${port}/`;
  return signedInToken ? `${location.origin}/fwd/auth?t=${encodeURIComponent(signedInToken)}&to=${encodeURIComponent(path)}` : `${location.origin}${path}`;
}

// This machine's keyboard remaps (each machine keeps its own).
let keyboard = { pc: pcKeyboard, ctrlAsCmd, swap: storage((s) => s.getItem(SWAP_KEY)) === '1' };
// Keyed by host and port, so two Glass hosts on one name (tests, or several on a box) differ.
const profileId = () => (currentHost.includes(':') ? currentHost : `${currentHost}:${config.wtPort}`);
function saveKeyboard() {
  storage((s) => saveProfile((k, v) => s.setItem(k, v), profileId(), keyboard));
}
function applyKeyboard(hostOs) {
  const p = storage((s) => loadProfile((k) => s.getItem(k), profileId(), { fallback: keyboard, hostOs, isPC })) ?? keyboard;
  keyboard = { pc: p.pc, ctrlAsCmd: p.ctrlAsCmd, swap: p.swap };
  input.setPcKeyboard(keyboard.pc);
  input.setCtrlAsCmd(keyboard.ctrlAsCmd);
  input.setSwapCmdOption(keyboard.swap);
  ui.setKeyboardProfile(keyboard);
}

const chat = createChat({ onSend: (text) => control({ t: 'chat', text }), toast: (o) => ui.toast(o) });
chat.setAvailable(false);

const files = createFiles({
  control,
  log,
  toast: (o) => ui.toast(o),
  upload: (list, dir) => uploadFiles(list, dir),
  // A plain browser download, from this page's own host (not over remote access).
  // `name` '': the host's name for it (Content-Disposition).
  download: (url, name) => {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
  },
  rawUrl: (ticket, path) =>
    ticket && !remoteKey && currentHost === homeHost
      ? `${location.origin}/files/raw?t=${encodeURIComponent(ticket)}&path=${encodeURIComponent(path)}`
      : undefined,
});

const push = createPush({
  control,
  log,
  toast: (o) => ui.toast(o),
  // Where a notification opens: this page (remote: with the computer's key, not secret).
  url: `${location.origin}${location.pathname}${remoteKey ? `#r=${remoteKey}` : ''}`,
  actions: !remoteKey,
});
// A struggling device asks for a smaller picture (Compute Pressure).
let pressureScale = 1;

// Launched from the home screen there's no browser UI to leave, so fullscreen is moot.
const standalone = matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches || navigator.standalone;
// Unless it's how keyboard capture is turned on (Chromium): then it stays, as Capture keyboard.
if (standalone && !(navigator.keyboard?.lock && document.documentElement.requestFullscreen)) {
  document.getElementById('btn-fullscreen').classList.add('hidden');
}
log('info', 'display mode', { standalone: !!standalone });
if (lowData) log('info', lowDataAuto ? 'low data on (cellular)' : 'low data on'); // avc patch

// A page can be reported hidden while it is on screen and in use: Edge on Windows did, for
// minutes at a time (its window-occlusion check misfires, e.g. under an always-on-top
// overlay), which froze the picture while clicks still reached the computer. Input only
// reaches a page that's on screen, so it counts as being seen. Declared above createDevice:
// its idle watcher can call syncVideo while this file is still loading.
let away = false; // "Pause while away" says nobody is here
let padOn = false; // keyboard and mouse mode: see setPad
let usedAt = -Infinity; // while hidden: when it was hidden (desktop only), or the last input
let videoOn = true;
let pauseTimer;
let floatWindow = false; // a Document Picture-in-Picture window is open (from device.js)
let rtpCheck; // see checkRtpVideoArrives

function floating() {
  return Boolean(document.pictureInPictureElement || floatWindow);
}
/** Whether video should run. Everything that can change the answer calls syncVideo. */
function wantsVideo() {
  if (away || padOn) return false;
  return document.visibilityState === 'visible' || floating() || performance.now() - usedAt < PAUSE_HIDDEN_AFTER_MS;
}
function syncVideo() {
  clearTimeout(pauseTimer);
  const was = videoOn;
  videoOn = wantsVideo();
  if (videoOn && !was && rtpVideo && live) checkRtpVideoArrives();
  worker.postMessage({ type: 'visible', visible: videoOn });
  // On only because it was used lately: look again when that runs out. Input just moves usedAt.
  if (videoOn && document.visibilityState !== 'visible' && !floating()) {
    pauseTimer = setTimeout(syncVideo, usedAt + PAUSE_HIDDEN_AFTER_MS - performance.now());
  }
}

/** No longer floating, with the page still hidden: pause now. */
function floatEnded() {
  if (document.visibilityState !== 'hidden') return;
  usedAt = -Infinity;
  syncVideo();
}

const device = createDevice({
  ui,
  edges: createEdges(),
  push,
  control,
  log,
  input,
  screens,
  streams: () => (rtpVideo ? videos : canvases).slice(0, streamCount),
  // A delayed 'Sync clipboard' must not overwrite a picture shared from Photos.
  sendClip: (clip) => {
    if (!readingShare && !sharedPicture && !pendingClip) sendClip(clip);
  },
  displays: () => displays,
  onFloatWindow: (open) => {
    floatWindow = open;
    if (!open) floatEnded();
  },
  onPause: (isAway) => {
    away = isAway;
    syncVideo();
  },
  onPressure: (scale) => {
    if (scale === pressureScale) return;
    pressureScale = scale;
    log('info', `cpu pressure: picture at ${scale}×`);
    queueViewport(true);
  },
  standalone,
});

// No token is fine on your own tailnet; the host asks for one only if it can't identify us.

// The page can drive any Glass host on the tailnet: same client, different WebTransport
// endpoint. Start on the machine picked last time, if any.
const homeHost = config.wtHost ?? location.hostname;
// A shortcut or link naming a machine: its full name (or name:port), or a short one
// ("studio") looked up among this tailnet's machines.
if (machineParam && !remoteKey) {
  let id = machineParam;
  if (!id.includes('.') && id !== 'localhost') {
    const { machines = [] } = await fetch('machines.json').then((r) => r.json()).catch(() => ({}));
    const want = id.toLowerCase();
    const m = machines.find((x) => x.glass && (x.name.toLowerCase() === want || x.dns.split('.')[0].toLowerCase() === want));
    id = m ? (m.wt_port && m.wt_port !== config.wtPort ? `${m.dns}:${m.wt_port}` : m.dns) : homeHost;
  }
  storage((s) => (id === homeHost ? s.removeItem(MACHINE_KEY) : s.setItem(MACHINE_KEY, id)));
}
let currentHost = storage((s) => s.getItem(MACHINE_KEY)) ?? homeHost;
// A fallback connection must never inherit another computer's pending share.
const shareHost = currentHost;
let machineFailures = 0;
let machineTimer;

/** The host has answered (it wants a token, or someone to let this viewer in): it's reachable. */
function hostAnswered() {
  machineFailures = 0;
  clearTimeout(machineTimer);
}

function giveUpOnMachine() {
  ui.toast({ text: `Couldn't reach ${currentHost}; back to this machine`, kind: 'error' });
  switchMachine(homeHost);
}

/** Falls back to the home machine if `currentHost` doesn't connect in time. */
function armMachineTimeout() {
  clearTimeout(machineTimer);
  if (currentHost !== homeHost) machineTimer = setTimeout(giveUpOnMachine, MACHINE_CONNECT_TIMEOUT_MS);
}
// A machine is "host" (default port) or "host:port".
const wtUrl = (machine) => `https://${machine.includes(':') ? machine : `${machine}:${config.wtPort}`}/`;
const machineId = (m) => (m.wt_port && m.wt_port !== config.wtPort ? `${m.dns}:${m.wt_port}` : m.dns);

// Remote access: the WebRTC connection lives here (the main thread) and is relayed to the
// worker over a MessagePort.
let rtcPort;
// Opened from your account with no pass yet: a computer that pinned your passkey lets this
// device in once glassdesk.dev/computers confirms with it, naming this secret's hash.
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256b64url = async (text) => b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
const grantSecret = remoteKey ? b64url(crypto.getRandomValues(new Uint8Array(32))) : undefined;
if (remoteKey) {
  const channel = new MessageChannel();
  const signalUrl = `${location.origin.replace(/^http/, 'ws')}/signal/connect/${remoteId}`;
  rtc = serveRtc({
    port: channel.port1,
    hostKey: remoteKey,
    signalUrl,
    log,
    onVideo: (stream, track) => {
      const v = videoFor(stream);
      v.srcObject = new MediaStream([track]);
      v.play().catch(() => {});
    },
    onMode: (rtp) => {
      rtpVideo = rtp;
      codec = rtp ? 'H.264 · WebRTC' : codec;
      log('info', `remote video: ${rtp ? 'RTP tracks' : 'data channel'}`);
      showStreams(streamCount);
    },
  });
  rtcPort = channel.port2;
}

worker.postMessage({
  type: 'init',
  url: wtUrl(currentHost),
  certHash: config.certHash,
  token,
  link,
  pass: savedPass,
  grant: grantSecret,
  rtcPort,
  device: deviceLabel(),
  // A wide-colour screen: a Display P3 stream is drawn in P3, not clipped to sRGB.
  wideColor: matchMedia('(color-gamut: p3)').matches,
  decoderStep: Number(storage((s) => s.getItem(DECODER_STEP_KEY)) ?? 0),
  // bench/ only: read the test host's frame marker (see bench.js).
  bench: storage((s) => s.getItem('glass.bench')) === '1',
  decoder: storage((s) => s.getItem(DECODER_KEY)) ?? null,
}, rtcPort ? [rtcPort] : []);
armMachineTimeout();
showStatus('connecting', 'Connecting', machineName(currentHost));
ui.setStatsPressed(statsVisible);

// Canvases are created on demand (one per host stream) and handed to the worker once;
// extras are hidden rather than destroyed so they can be reused.
const canvases = [];
// Remote viewers get video as WebRTC tracks, shown in <video> elements in place of the
// worker's canvases (input maps onto either: both carry data-stream).

function videoFor(stream) {
  while (videos.length <= stream) {
    const i = videos.length;
    const v = document.createElement('video');
    v.dataset.stream = String(i);
    v.tabIndex = -1;
    v.autoplay = true;
    v.muted = true;
    v.playsInline = true;
    v.disablePictureInPicture = true;
    v.disableRemotePlayback = true;
    v.setAttribute('playsinline', '');
    v.style.order = String(i);
    v.classList.add('hidden');
    v.addEventListener('resize', () => {
      if (!v.videoWidth) return;
      videoSizes[i] = `${v.videoWidth}×${v.videoHeight}`;
      input.setVideoSize(i, v.videoWidth, v.videoHeight);
      thumbs.measure();
      if (pictureUp()) hideStatus();
    });
    screens.append(v);
    input.observeCanvas(v);
    areaObserver.observe(v);
    videos.push(v);
  }
  return videos[stream];
}

function showStreams(count) {
  streamCount = count;
  if (rtpVideo) {
    for (let i = 0; i < count; i++) videoFor(i);
    videos.forEach((v, i) => v.classList.toggle('hidden', i >= count));
    canvases.forEach((c) => c.classList.add('hidden'));
    return;
  }
  videos.forEach((v) => v.classList.add('hidden'));
  while (canvases.length < count) {
    const canvas = document.createElement('canvas');
    canvas.dataset.stream = String(canvases.length);
    canvas.style.order = String(canvases.length);
    canvas.tabIndex = -1;
    screens.append(canvas);
    input.observeCanvas(canvas);
    areaObserver.observe(canvas);
    const offscreen = canvas.transferControlToOffscreen();
    worker.postMessage({ type: 'canvas', stream: canvases.length, canvas: offscreen }, [offscreen]);
    canvases.push(canvas);
  }
  canvases.forEach((c, i) => c.classList.toggle('hidden', i >= count));
  worker.postMessage({ type: 'streams', count });
}
showStreams(1);

const videoSizes = [];
let status = 'connecting…';
let codec = '';
let statsCount = 0;
let lastStats;
let loggedPeak = 0; // the highest audioPeak since stats were last logged
let targetMbps;
let displays = [];
// Ids of windows (not displays) this viewer has seen or picked, so a streamed window never
// shows up in the displays list.
const streamedWindows = new Set();
const transfers = new Map(); // id -> toast

worker.onmessage = ({ data }) => {
  switch (data.type) {
    case 'cursor':
      cursor.setPosition(data.pos);
      input.followHost(data.pos); // avc patch
      break;
    case 'connected':
      reloadIfUpdated('reconnect');
      break;
    case 'status':
      if (data.level === 'error' && /connection failed/.test(data.text)) refreshCertHash();
      if (data.level === 'error' && /connection failed/.test(data.text) && currentHost !== homeHost) {
        if (++machineFailures >= MACHINE_MAX_FAILURES) giveUpOnMachine();
      }
      status = data.text;
      // Logs wait (in log.js) until the next session is signed in.
      if (status !== 'connected') {
        setLogSink(undefined);
        // Keep the smaller first picture on reconnect, never reuse old samples.
        slowSamples = clearSamples = 0;
        live = false;
        voiceSession = undefined;
        keyBar?.connected(false);
        cancelAutoMic();
        if (micStream) showMicMode('connecting');
        resetClipboard();
        clearTimeout(rtpCheck);
        terminal.setConnected(false);
      }
      onConnectionStatus(status);
      log(data.level ?? 'info', `status: ${status}`);
      break;
    case 'log':
      log(data.level, data.msg, data.data);
      break;
    case 'codec':
      codec = data.codec;
      log('info', `decoder configured: ${codec}`);
      break;
    case 'size':
      videoSizes[data.stream] = `${data.width}×${data.height}`;
      input.setVideoSize(data.stream, data.width, data.height);
      thumbs.measure();
      annotator.invalidate();
      if (pictureUp()) hideStatus();
      break;
    case 'stats':
      // Over RTP the worker sees no video; the connection's own stats describe it.
      if (rtpVideo) data = { ...data, ...rtpStats };
      adaptPictureSize(data.linkLagMs);
      // Logged every fifth: with the loudest sound since the last one logged.
      loggedPeak = Math.max(loggedPeak, data.audioPeak ?? 0);
      if (++statsCount % 5 === 0) {
        log('info', 'stats', { ...data, audioPeak: loggedPeak });
        loggedPeak = 0;
      }
      if (data.fps > 0 && pictureUp()) hideStatus();
      lastStats = data;
      if (statsVisible) renderHud(data);
      break;
    case 'firstFrame':
      window.glassFirstFrame ??= performance.now();
      // Sharp text restarts capture and the encoder: not while the first picture is coming.
      if (sharpPending) control({ t: 'sharp', on: true });
      sharpPending = false;
      startAfterFirstPicture(0);
      break;
    case 'bench':
      // One second of the bench probe, for bench/run.mjs to collect.
      (window.glassBench ??= []).push(data);
      break;
    case 'decoderStep':
      storage((s) => s.setItem(DECODER_STEP_KEY, String(data.step)));
      break;
    case 'unauthorized':
      hostAnswered();
      storage((s) => s.removeItem(tokenKey));
      storage((s) => s.removeItem(passKey));
      log('warn', 'token rejected');
      hideStatus();
      ui.showAuth({ rejected: tokenTried });
      // Single sign-on is this host's own web page, so not from a remote (WebRTC) viewer.
      document.getElementById('sso').classList.toggle('hidden', !(config.sso && !remoteKey));
      document.getElementById('ldap').classList.toggle('hidden', !(config.ldap && !remoteKey));
      break;
    case 'control':
      onControl(data.msg);
      break;
    case 'fileProgress':
      onFileProgress(data);
      break;
    case 'fileReceived':
      onFileReceived(data);
      break;
    case 'fileFailed':
      onFileFailed(data);
      break;
    case 'clipboardImage':
      macImages.received(data.image, data.id);
      break;
    case 'micLevel':
      if (currentMicMessage(data) && micActivity && micState === 'live') {
        meter.style.setProperty('--level', String(data.level));
      }
      break;
    case 'voiceMode':
      if (!currentMicMessage(data)) break;
      if (data.mode !== 'failed') showMicMode(data.mode);
      log('info', 'voice mode ' + data.mode);
      if (data.mode === 'retrying') ui.toast({ text: 'Reconnecting the microphone…', timeout: 1800 });
      if (data.mode === 'failed') {
        stopMic('failed');
        ui.toast({ text: 'Microphone stopped. Retry or turn off Compressed microphone in More.', kind: 'error', timeout: 7000 });
      }
      break;
    case 'voiceStats':
      if (currentMicMessage(data) && voiceMode === 'opus') {
        voiceInfo = ' · ' + Math.round(data.data.bytes * 8 / 5000) + ' kbps · skipped ' + data.data.skipped;
      }
      break;
    case 'audio':
      audioOn = data.on;
      ui.setAudioOn(data.on);
      if (!data.on) audioContext?.suspend();
      log('info', `audio ${data.on ? 'on' : 'off'}`);
      break;
  }
};

// On a slow link the first picture has to share it with everything else, so it goes first:
// the main screen, then sound and the mic (the worker), then the other displays' previews,
// then the rest. Only a picture that never comes (a hidden page) holds them to the wait.
const FIRST_PICTURE_WAIT_MS = 6000;
const PREVIEWS_AFTER_MS = 1000;
const REST_AFTER_MS = 2000;
let startTimers = [];
function cancelStart() {
  startTimers.forEach(clearTimeout);
  startTimers = [];
}
function startAfterFirstPicture(wait) {
  cancelStart();
  startTimers = [
    setTimeout(() => thumbs.setConnected(true), wait + PREVIEWS_AFTER_MS),
    setTimeout(() => { if (remoteKey) setLogSink((lines) => control({ t: 'log', lines })); }, wait + REST_AFTER_MS),
  ];
}

function onControl(msg) {
  switch (msg.t) {
    case 'welcome':
      resetClipboard();
      live = true;
      if (rtpVideo) checkRtpVideoArrives();
      ui.hideAuth();
      deniedToast?.dismiss();
      startAfterFirstPicture(FIRST_PICTURE_WAIT_MS);
      cursor.reset();
      cursor.setHostSupports(Boolean(msg.features?.cursor));
      agent.reset();
      agent.setOwner(Boolean(msg.perms ? msg.perms.owner : !msg.guest));
      machineFailures = 0;
      clearTimeout(machineTimer);
      displays = msg.displays;
      applyBranding(msg);
      appInfo = msg.app ?? null;
      if (appInfo) enterApp(appInfo);
      // Quick support (`glass support`): this viewer is someone helping.
      if (msg.features?.support) {
        const who = msg.name ?? 'them';
        document.title = `Helping ${who}`;
        ui.toast({ text: `You're helping ${who}. They can end this any time.`, timeout: 6000 });
      }
      // Nothing being streamed (e.g. capture failed): fall back to the first display.
      if (!msg.streams.length && displays.length) control({ t: 'selectDisplay', id: displays[0].id });
      // How this browser left this machine: its display (or all), sharp text, picture size.
      const view = memory.get(profileId());
      if (!appInfo) restoreDisplay(view.display, msg);
      if (typeof view.sharp === 'boolean') sharpWanted = view.sharp && !lowData; // avc patch: low data wins
      if ((view.resolution === 'auto' || view.resolution === 'native') && view.resolution !== resolutionMode && !resolutionMode.startsWith('fit:')) {
        resolutionMode = view.resolution;
        ui.setResolution(resolutionMode);
      }
      ui.setAudioAvailable(msg.audio);
      input.setHostOs(msg.host_os ?? 'macos');
      macClipboard = (msg.host_os ?? 'macos') === 'macos';
      input.setViewerTyping(msg.features?.viewer_typing_v1);
      ui.setHostOs(msg.host_os ?? 'macos');
      applyKeyboard(msg.host_os ?? 'macos');
      keyBar?.setHostTells((msg.host_os ?? 'macos') !== 'linux');
      files.setHostOs(msg.host_os ?? 'macos');
      if (remoteKey) rememberRemote(msg.computer);
      guest = Boolean(msg.guest);
      // Remote: other machines aren't reachable from here, so no machines menu either.
      ui.setGuest(guest || Boolean(remoteKey));
      ui.setCanFit(!guest && msg.features?.fit !== false);
      // A new session has no second display (the host removed it when the last one ended).
      extended = undefined;
      extendsOwed = 0;
      extendAcks = Boolean(msg.features?.extend_ack);
      ui.setExtend({ available: Boolean(msg.features?.extend && (msg.perms ? msg.perms.owner : !guest)), on: false });
      session = msg.session ?? 0;
      perms = msg.perms ?? perms;
      features = msg.features ?? {};
      inputAllowed = perms.input;
      keyBar?.connected(perms.input);
      ui.setKeyboardMode(keyBar?.available ? keyBar.auto : null);
      ui.setPerms(perms);
      chat.setAvailable(true);
      files.setAvailable(Boolean(msg.features?.browse));
      files.reset(currentHost);
      restarting = undefined;
      onNowPlaying(null); // the host says what it's playing right after welcome
      push.connected({ key: msg.features?.push, isOwner: Boolean(msg.perms ? msg.perms.owner : !guest) }).then(() => {
        // Point out the new menu until it's been opened once (notifications are off).
        if (push.state === 'off' && storage((s) => s.getItem('glass.deviceSeen')) !== '1') ui.setDeviceHint(true);
      });
      device.setConnected(true);
      onFirstWelcome();
      ui.setComputerControls({
        isOwner: msg.perms ? msg.perms.owner : !guest,
        privacy: Boolean(msg.features?.privacy),
        // The console is served by the host this page came from (not over remote access).
        console: !remoteKey && currentHost === homeHost
          ? (signedInToken ? `${location.origin}/admin/auth?t=${encodeURIComponent(signedInToken)}` : `${location.origin}/admin/`)
          : undefined,
      });
      ui.setPrivacyOn(false);
      ui.setWindowsAvailable(Boolean(msg.features?.windows));
      // Sharp text is this device's choice: ask again on every (re)connect.
      sharpMode = 'off';
      ui.setSharp({ available: perms.input, on: sharpWanted && perms.input, mode: 'off' });
      sharpPending = sharpWanted && perms.input;
      {
        // Controllers and the mic count as input: not for view-only links.
        const canInput = msg.perms?.input ?? true;
        gamepads.setEnabled(Boolean(msg.features?.gamepad) && canInput);
        gamepads.resend();
        // On a Mac without its driver yet, the owner still gets the button: it offers to
        // install it.
        micReady = Boolean(msg.features?.mic);
        micInstallable = Boolean(msg.features?.mic_install);
        ui.setMicAvailable((micReady || micInstallable) && canInput);
        voiceSession = msg.session;
        voiceHere = voiceAvailable(msg, !remoteKey && currentHost === homeHost);
        if (canInput && micReady) {
          routeVoice();
          if (micHidden && !outOfSight()) micFollowPage();
          else autoMic();
        } else {
          cancelAutoMic();
          micHidden = false;
          if (micStream || micStarting) stopMic();
          ui.setVoice(false, useOpus);
        }
      }
      terminal.reset();
      terminal.setAvailable(Boolean(msg.perms?.owner && msg.features?.terminal));
      chats.setAvailable(Boolean(msg.perms?.owner && msg.features?.chats));
      chats.reset();
      // Forwarded ports are this page's host's, over plain HTTPS on the tailnet.
      const ports = msg.perms?.owner && !remoteKey && currentHost === homeHost ? msg.features?.forward_ports ?? [] : [];
      ui.setPorts(ports.filter(p => p !== VOICE_PORT), portUrl);
      annotator.setSession(msg.session);
      recordButton.classList.toggle('hidden', !(msg.features?.record && msg.perms?.owner));
      if (guest && resolutionMode.startsWith('fit:')) setResolution('auto');
      onLayout(msg.streams);
      // At once: the host holds the first picture for it, to send it at this size.
      firstViewport = true;
      lastViewport = '';
      sendViewport();
      // A reload or reconnect: the host put the displays back when the session ended.
      if (resolutionMode.startsWith('fit:') && !guest) sendFit();
      if (appInfo) sendAppSize(true);
      log('info', 'welcome', { displays: displays.length, streams: msg.streams.map((d) => d.id), audio: msg.audio });
      break;
    case 'cursor':
      cursor.setShape(msg);
      break;
    case 'appState':
      showAppNotice(msg.on ? null : msg.msg ?? `${appInfo?.name ?? 'The app'} isn't open.`);
      break;
    case 'layout':
      if (extended) extended.asking = false;
      // The host's current displays (a fit adds a virtual one and hides the one it mirrors).
      if (msg.displays) displays = msg.displays;
      onLayout(msg.streams);
      break;
    case 'waiting':
      hostAnswered();
      showStatus('connecting', 'Waiting to be let in', msg.msg);
      break;
    case 'accountPasskey': {
      hostAnswered();
      showStatus('connecting', 'Confirm with your passkey', 'Your account can open this computer. Confirm in the page that opens, then come back here.');
      sha256b64url(`glass-open-grant-v1\n${grantSecret}`).then((hash) =>
        showStatusAction('Confirm with passkey', `/computers#grant=${encodeURIComponent(msg.host)}.${hash}`));
      break;
    }
    case 'denied':
      hostAnswered();
      deniedMsg = msg.msg;
      showStatus('error', 'Not let in', msg.msg);
      deniedToast?.dismiss();
      if (msg.ended) {
        passToast?.dismiss();
        storage((s) => s.removeItem(passKey));
      }
      // `ended`: the host took back this guest's pass with its answer, so only a new link helps.
      deniedToast = ui.toast({ text: msg.msg, kind: 'error', timeout: 0, action: msg.ended ? undefined : { label: 'Ask again', run: () => {
        showStatus('connecting', 'Connecting', machineName(currentHost));
        worker.postMessage({ type: 'askAgain' });
      } } });
      break;
    case 'extended':
      // Only the answer to the latest request says where things stand.
      extendsOwed = Math.max(0, extendsOwed - 1);
      if (!extendsOwed && !msg.on && extended) {
        extended = undefined;
        ui.setExtend({ on: false });
      }
      break;
    case 'nowPlaying':
      onNowPlaying(msg.info);
      break;
    case 'micReady':
      micReady = true;
      routeVoice();
      ui.toast({ text: `The microphone works on ${machineName(currentHost)} now.`, timeout: 6000, action: { label: 'Turn on', run: () => toggleMic() } });
      break;
    case 'notice':
      ui.toast({ text: msg.msg });
      break;
    case 'push':
      push.onMessage(msg);
      break;
    case 'files':
    case 'filesThumb':
      files.onMessage(msg);
      break;
    case 'chat':
      if (msg.sender !== session) chat.receive(msg);
      break;
    case 'thumbs':
      thumbs.onMessage(msg);
      break;
    case 'agentStatus':
    case 'agentAction':
    case 'agentAsk':
    case 'agentAnswered':
      agent.onMessage(msg);
      break;
    case 'windows':
      for (const w of msg.windows) streamedWindows.add(w.id);
      ui.renderWindows(msg.windows, msg.icons);
      break;
    case 'pass':
      storage((s) => s.setItem(passKey, JSON.stringify({ pass: msg.pass, expires: msg.expires })));
      if (msg.renewed) break; // the pass it had, with more time
      passToast = ui.toast({ text: `You're in. This device has access until ${formatExpiry(msg.expires)}.`, icon: 'link', timeout: 6000 });
      log('info', 'signed in with a magic link', { expires: msg.expires });
      break;
    case 'sharp':
      sharpMode = msg.mode;
      ui.setSharp({ mode: msg.mode });
      log('info', `sharp text: ${msg.mode}`);
      break;
    case 'textFocus':
      if (!msg.on || !compose.isOpen) keyBar?.textFocus(msg.on);
      break;
    case 'privacy':
      ui.setPrivacyOn(msg.on);
      log('info', `privacy screen ${msg.on ? 'on' : 'off'}`);
      break;
    case 'bitrate':
      targetMbps = msg.bps / 1e6;
      break;
    case 'updateAvailable':
      offerUpdate(msg);
      break;
    case 'clipboard':
      log('info', 'mac clipboard changed', { length: msg.text.length, html: Boolean(msg.html), image: Boolean(msg.image) });
      lastMacClipboard = { text: msg.text, html: msg.html, image: Boolean(msg.image) };
      for (const w of clipboardWaiters.splice(0)) w.resolve(lastMacClipboard);
      if (sharedPicture?.ready && !pictureMatches(lastMacClipboard)) clearSharedPicture();
      pendingClip?.onClip?.(lastMacClipboard);
      break;
    case 'term':
      terminal.onMessage(msg);
      break;
    case 'chats':
      chats.onMessage(msg);
      break;
    case 'fileSaved':
      files.onFileSaved();
      ui.toast({ text: `Saved on ${machineName(currentHost)}: ${msg.path.replace(/^\/(Users|home)\/[^/]+/, '~')}`, icon: 'file' });
      break;
    case 'passkey':
      // A --passkey link: create one now, or prove this is the device that did.
      hostAnswered();
      showStatus('connecting', 'Confirm with your passkey…', msg.mode === 'create' ? 'This link asks this device to save a passkey for Glass.' : machineName(currentHost));
      answerPasskey(msg).then((answer) => {
        if (answer.mode === 'error') log('warn', `passkey: ${answer.error}`);
        else log('info', `passkey ${answer.mode} answered`);
        control({ t: 'passkey', ...answer });
      });
      break;
    case 'annotate':
    case 'annotateClear':
      annotator.onMessage(msg);
      break;
    case 'recording':
      onRecording(msg);
      break;
    case 'error':
      // An older host has no answer to a display request but this: it didn't happen.
      if (!extendAcks && extended?.asking) {
        extended = undefined;
        ui.setExtend({ on: false });
      }
      // A fit that failed isn't kept, or every reconnect would try it again.
      if (msg.msg.startsWith("Couldn't fit") && resolutionMode.startsWith('fit:')) setResolution('auto');
      if (msg.msg !== 'unauthorized') ui.toast({ text: msg.msg, kind: 'error', timeout: 6000 });
      log('error', `host: ${msg.msg}`);
      break;
  }
}

// ---- Connection state overlay and stats HUD ----


/** "Safari on iPad", "Chrome on Windows": how the host lists this viewer. */
function deviceLabel() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'A browser';
  // iPadOS reports itself as a Mac; touch gives it away.
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
    : /Android/.test(ua) ? 'Android' : /CrOS/.test(ua) ? 'ChromeOS' : /Windows/.test(ua) ? 'Windows'
    : /Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

function machineName(id) {
  if (brandNames[id]) return brandNames[id];
  if (remoteKey) return 'your computer';
  return machineNames[id] ?? id.split('.')[0].split(':')[0];
}

/** Lists this computer at glassdesk.dev/computers (same origin), newest first. */
function rememberRemote(name) {
  storage((s) => {
    const others = JSON.parse(s.getItem(REMOTES_KEY) ?? '[]').filter((c) => c.key !== remoteKey);
    s.setItem(REMOTES_KEY, JSON.stringify([{ key: remoteKey, name: name || 'Computer' }, ...others].slice(0, 32)));
  });
}

// Branding (glass config name / accent), from a machine's welcome.
function applyBranding({ name, accent }) {
  if (name) brandNames[currentHost] = name;
  else delete brandNames[currentHost];
  document.title = name ?? 'Glass';
  const root = document.documentElement.style;
  if (/^#[0-9a-f]{6}$/i.test(accent ?? '')) {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(accent.slice(i, i + 2), 16) / 255);
    // WCAG relative luminance: dark ink on light accents, light ink on dark ones.
    const lin = (c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const luminance = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    root.setProperty('--accent', accent);
    root.setProperty('--accent-ink', luminance > 0.18 ? '#04121f' : '#ffffff');
  } else {
    root.removeProperty('--accent');
    root.removeProperty('--accent-ink');
  }
}

function showStatus(state, title, detail = '') {
  showStatusAction(null);
  statusEl.dataset.state = state;
  document.getElementById('status-title').textContent = title;
  document.getElementById('status-detail').textContent = detail;
  statusEl.classList.remove('gone');
}

function hideStatus() {
  statusEl.classList.add('gone');
  showStatusAction(null);
}

/** A link on the status card (`null` takes it away). */
function showStatusAction(label, href) {
  const a = document.getElementById('status-action');
  a.classList.toggle('hidden', !label);
  if (!label) return;
  a.textContent = label;
  a.href = href;
}


/** A picture may take over from the overlay only on a connection that's up and staying. */
function pictureUp() {
  return status === 'connected' && !elsewhere && !restarting;
}

/** Maps the worker's status text to what the person should see. */
// [title, detail] while another tab of this browser has the session (see navigator.locks).
let elsewhere;

function onConnectionStatus(text) {
  if (elsewhere) {
    cancelStart();
    thumbs.setConnected(false);
    device.setConnected(false);
    showStatus('error', ...elsewhere);
    return;
  }
  if (text !== 'connected') {
    cancelStart();
    thumbs.setConnected(false);
    device.setConnected(false);
  }
  const name = machineName(currentHost);
  // Restarting: the connection drops and retries for a while; that's expected.
  if (restarting && text !== 'connected' && !text.startsWith('waiting for access token')) {
    showStatus('reconnecting', 'Restarting…', restarting === 'Glass' ? `Glass is restarting on ${name}. Reconnecting…` : `${name} is restarting. This reconnects once it's back and someone is logged in.`);
    return;
  }
  if (text === 'connected') showStatus('connecting', `Connected to ${name}`, 'Waiting for the screen…');
  else if (text.startsWith('disconnected')) showStatus('reconnecting', 'Reconnecting', `Lost the connection to ${name}. Trying again…`);
  else if (text.startsWith('connection failed') && remoteKey) {
    // Remote: the reason is specific (offline, identity check, no route), so show it.
    const reason = text.replace(/^connection failed: /, '').replace(/, retrying…$/, '');
    showStatus('error', `Can't reach ${name}`, `${reason} Retrying…`);
  } else if (text.startsWith('connection failed'))
    showStatus('error', `Can't reach ${name}`, 'Retrying. Make sure Glass is running there and this device is on its network, a VPN into it, or the same Tailscale.');
  else if (text.startsWith('waiting for access token')) hideStatus();
  else if (text === 'not let in') showStatus('error', 'Not let in', deniedMsg ?? `The person at ${name} didn't let you in.`);
}

function hudLine(...parts) {
  const div = document.createElement('div');
  div.append(...parts);
  return div;
}

function latencyClass(ms) {
  return ms < 40 ? 'good' : ms < 80 ? 'warn' : 'bad';
}

function renderHud(d) {
  const host = document.createElement('b');
  host.textContent = machineName(currentHost);
  const latency = document.createElement('span');
  latency.className = latencyClass(d.latencyAvg);
  latency.textContent = `${d.latencyAvg.toFixed(1)} ms`;
  const lines = [
    hudLine(host, `  ${status}  ${codec}${sharpMode === 'off' ? '' : ` · ${d.holding ? '4:4:4' : sharpMode}`}  ${videoSizes.filter(Boolean).join(' + ')}`),
    hudLine('latency ', latency, ` (max ${d.latencyMax.toFixed(1)})  rtt ${d.rtt.toFixed(1)} ms`),
    hudLine(
      `${d.fps} fps  ${d.mbps.toFixed(1)} Mbps` + (targetMbps ? ` (target ${targetMbps.toFixed(0)})` : '') + `  dropped ${d.dropped}`,
    ),
  ];
  if (lowData || d.linkLagMs > 1000) {
    const mode = smallPicture ? 'Low data · reduced' : lowData ? 'Low data' : 'Full quality';
    lines.push(hudLine(mode, d.linkLagMs > 1000 ? ` · link delay +${(d.linkLagMs / 1000).toFixed(1)} s` : ''));
  }
  if (micState !== 'off') {
    const label = micState === 'live' ? (voiceMode === 'opus' ? 'Opus' : 'PCM') + voiceInfo : micState;
    lines.push(hudLine('Mic · ' + label));
  }
  if (d.audioPackets) lines.push(hudLine(`audio ${d.audioPackets} pkt/s  lost ${d.audioLost}  ${d.audioCodec}`));
  hud.replaceChildren(...lines);
}

async function loadMachines() {
  ui.renderMachines(undefined, currentHost);
  try {
    const { machines, groups = [] } = await fetch('machines.json').then((r) => r.json());
    machineNames = Object.fromEntries(machines.map((m) => [machineId(m), m.name]));
    ui.renderMachines(machines.map((m) => ({ ...m, id: machineId(m) })), currentHost, groups);
  } catch {
    ui.renderMachines([], currentHost);
  }
}

function switchMachine(host, name = host) {
  cancelAutoMic();
  keyBar?.connected(false);
  if (micStream || micStarting || micState === 'error') stopMic();
  micHidden = false;
  voiceSession = undefined;
  currentHost = host;
  resetPictureSize();
  machineFailures = 0;
  live = false;
  restarting = undefined;
  deniedMsg = undefined;
  deniedToast?.dismiss();
  resetClipboard();
  ui.hideAuth();
  storage((s) => (host === homeHost ? s.removeItem(MACHINE_KEY) : s.setItem(MACHINE_KEY, host)));
  displays = [];
  showStatus('connecting', `Connecting to ${name}`);
  armMachineTimeout();
  worker.postMessage({ type: 'switchHost', url: wtUrl(host) });
  log('info', 'switch machine', { host });
  ui.toast({ text: `Connecting to ${name}…`, timeout: 2500 });
}

/** If tracks were negotiated but no picture comes, go back to data-channel video. */
function checkRtpVideoArrives() {
  clearTimeout(rtpCheck);
  rtpCheck = setTimeout(() => {
    if (!rtpPictureOverdue({ rtp: rtpVideo, live, showing: videoOn, picture: videos.some((v) => v.videoWidth > 0) })) return;
    log('warn', 'remote video: no picture over RTP; falling back to the data channel');
    try { sessionStorage.setItem('glass.rtp', '0'); } catch {}
    location.reload();
  }, 6000);
}

// Video numbers over RTP, from the connection's stats (once a second, no layout reads).
const rtpStats = {};
let lastInbound;
setInterval(async () => {
  if (!rtpVideo || !rtc) return;
  const report = await rtc.stats?.();
  if (!report) {
    // No connection: nothing is arriving, and the next one counts from zero.
    lastInbound = undefined;
    Object.assign(rtpStats, { fps: 0, mbps: 0, dropped: 0 });
    return;
  }
  const { now, stats } = rtpVideoStats(report, lastInbound);
  lastInbound = now;
  Object.assign(rtpStats, stats);
}, 1000);

function queueViewport(force = false) {
  if (force) lastViewport = '';
  clearTimeout(viewportTimer);
  viewportTimer = setTimeout(sendViewport, 300);
}
// avc patch (zoom keeps resolution): zooming only scales the picture on this screen. The size
// asked of the host stays the 1x one, so a pinch never restarts the host's encoder (each new
// size starts over with a full picture, and a phone asked for several a minute).
{
  const send = sendViewport;
  sendViewport = () => {
    const z = zoomScale;
    zoomScale = 1;
    try { send(); } finally { zoomScale = z; }
  };
}
function sendViewport() {
  const elements = rtpVideo ? videos : canvases;
  const streams = [];
  for (let i = 0; i < streamCount; i++) {
    // Keyboard and mouse mode shows no picture: ask for the least, so it never raises the
    // size another viewer gets (the largest request wins).
    if (padOn) {
      streams.push([1, 1]);
      continue;
    }
    // Before the first layout: this window, near enough for the first picture's size.
    const area = areas.get(elements[i])?.[0] ? areas.get(elements[i]) : firstViewport ? [innerWidth, innerHeight] : undefined;
    if ((resolutionMode !== 'auto' && !lowData) || !area || !area[0]) {
      streams.push(null);
      continue;
    }
    // During sustained congestion go down to one pixel per CSS pixel.
    const pixels = lowData ? (smallPicture ? 1 : Math.max(1, devicePixelRatio * 0.6)) : devicePixelRatio;
    const scale = pixels * zoomScale * pressureScale;
    streams.push([Math.round(area[0] * scale), Math.round(area[1] * scale)]);
  }
  firstViewport = false;
  const msg = JSON.stringify(streams);
  if (msg === lastViewport) return;
  lastViewport = msg;
  control({ t: 'viewport', streams });
}

// "Use as a second display": the host adds a display in this screen's shape beside its main
// one and streams it here. `extended` keeps what was shown before, to go back to it.
let extended; // `asking`: the host hasn't shown it yet, and an error from it means it failed
let extendAcks = false; // this host answers with `extended`
let extendsOwed = 0; // `extended` answers still to come
// An older host answers with a layout or an error, once its new display is up.
const EXTEND_WAIT_MS = 10_000;
/** The area the screens get, in CSS pixels: the window less any room kept for system bars. */
function viewArea() {
  const cs = getComputedStyle(screens);
  const px = (v) => parseFloat(v) || 0;
  return [
    innerWidth - px(cs.paddingLeft) - px(cs.paddingRight),
    innerHeight - px(cs.paddingTop) - px(cs.paddingBottom),
  ];
}
function setExtended(on) {
  if (on && !extended) {
    const asked = (extended = { before: streamIds.length > 1 ? 'all' : streamIds[0], asking: true });
    setTimeout(() => { asked.asking = false; }, EXTEND_WAIT_MS);
    const dpr = devicePixelRatio;
    const [vw, vh] = viewArea();
    const size = [Math.round(vw * dpr), Math.round(vh * dpr)];
    extendsOwed++;
    control({ t: 'extend', size, hidpi: dpr >= 1.5 });
    log('info', 'second display', { size, dpr });
  } else if (!on && extended) {
    const { before } = extended;
    extended = undefined;
    control({ t: 'extend', size: null });
    if (before === 'all') control({ t: 'showAll' });
    else if (before != null) control({ t: 'selectDisplay', id: before });
    log('info', 'second display off');
  }
  ui.setExtend({ on: Boolean(extended) });
}

// The host ignores synthetic drops while frame acknowledgements are coming in.
// Reduce the request directly, only under Low data. Resizing costs a keyframe,
// so ignore a single spike and require a longer clear run before going back.
function adaptPictureSize(lag) {
  if (!lowData || !adaptLowData || !live || !videoOn || padOn || rtpVideo ||
      document.hidden || !Number.isFinite(lag) || devicePixelRatio * 0.6 <= 1) {
    slowSamples = clearSamples = 0;
    return;
  }
  slowSamples = lag > 1000 ? slowSamples + 1 : 0;
  clearSamples = lag < 700 ? clearSamples + 1 : 0;
  if (smallPicture ? clearSamples < 20 : slowSamples < 2 && lag <= 8000) return;
  smallPicture = !smallPicture;
  slowSamples = clearSamples = 0;
  ui.setLowData(lowData, lowDataAuto, adaptLowData, smallPicture);
  queueViewport();
  log('info', smallPicture ? 'low data reduced' : 'low data restored', { lagMs: lag });
}

function resetPictureSize() {
  const changed = smallPicture;
  smallPicture = false;
  slowSamples = clearSamples = 0;
  ui.setLowData(lowData, lowDataAuto, adaptLowData, false);
  if (changed) queueViewport();
}

// avc patch (low data): for a slow or capped network. The host is asked for 60% of this
// screen's device pixels (at least its CSS pixels), so on a 3x phone it encodes about a third
// of the Mac's width instead of half: fewer bytes, slightly softer text. It also
// applies under "This Mac" and Fit, and turns Sharp text off (that asks for full size).
// `auto` (avc patch, low data on cellular): changed for the network, so nothing is saved.
function setLowData(on, auto = false) {
  lowData = on;
  lowDataAuto = auto && on;
  // By hand on a phone network: this page only, the saved choice is for Wi-Fi.
  const save = !auto && !(autoLowData && netType === 'cellular');
  if (save) storage((s) => (on ? s.setItem(LOW_DATA_KEY, '1') : s.removeItem(LOW_DATA_KEY)));
  if (on && sharpWanted) {
    sharpWanted = false;
    sharpPending = false;
    if (save) {
      storage((s) => s.setItem(SHARP_KEY, '0'));
      memory.set(profileId(), { sharp: false });
    }
    ui.setSharp({ on: false });
    control({ t: 'sharp', on: false });
  }
  resetPictureSize();
  queueViewport(true);
  log('info', `low data ${on ? 'on' : 'off'}${auto ? (on ? ' (cellular)' : ' (off cellular)') : ''}`);
}

// avc patch (low data on cellular): follow the network when it goes onto or off a phone
// network. A change within one (signal, 3g/4g) leaves a choice made by hand alone.
function followNetwork() {
  const type = knownNetType();
  if (!type) return;
  const was = netType;
  netType = type;
  if (was === type) return;
  if (!autoLowData || (was === 'cellular') === (type === 'cellular')) {
    resetPictureSize();
    return;
  }
  const want = type === 'cellular' || storage((s) => s.getItem(LOW_DATA_KEY)) === '1';
  if (want !== lowData) setLowData(want, true);
  else {
    lowDataAuto = want && type === 'cellular';
    resetPictureSize();
  }
}

function setResolution(mode) {
  const wasFit = resolutionMode.startsWith('fit:');
  resolutionMode = mode;
  if (mode.startsWith('fit:')) {
    try { sessionStorage.setItem('glass.fit', mode); } catch {}
    sendFit();
  } else {
    try { sessionStorage.removeItem('glass.fit'); } catch {}
    storage((s) => s.setItem(RESOLUTION_KEY, mode));
    memory.set(profileId(), { resolution: mode });
    if (wasFit && !guest) control({ t: 'fit', size: null });
  }
  ui.setResolution(mode);
  queueViewport(true);
  log('info', `resolution: ${mode}`);
}

function sendFit() {
  const [w, h] = resolutionMode.slice(4).split('x').map(Number);
  if (w && h) control({ t: 'fit', size: [w, h] });
}

// Turning the device while fitted: the same share of the screen, the other way round (the
// host resizes the display it made, so windows stay on it).
let turnTimer;
addEventListener('resize', () => {
  clearTimeout(turnTimer);
  turnTimer = setTimeout(() => {
    if (!resolutionMode.startsWith('fit:') || guest) return;
    const [w, h] = resolutionMode.slice(4).split('x').map(Number);
    if (!w || !h || (w > h) === (innerWidth > innerHeight)) return;
    const sizes = fitSizes();
    const near = (s) => Math.abs(s[0] * s[1] - w * h);
    const [nw, nh] = sizes.length ? sizes.reduce((a, b) => (near(b) < near(a) ? b : a)) : [h, w];
    log('info', 'fit: turned', { from: [w, h], to: [nw, nh] });
    setResolution(`fit:${nw}x${nh}`);
  }, 400);
});

/**
 * Desktop sizes in this device's shape (its viewing area, in device pixels, at full, ¾ and
 * ½ size), when that shape differs from the Mac display's. Empty when they already match.
 */
function fitSizes() {
  const native = displays.find((d) => d.main) ?? displays[0];
  if (!native) return [];
  const dpr = devicePixelRatio;
  const [vw, vh] = viewArea();
  const w = Math.round(vw * dpr);
  const h = Math.round(vh * dpr);
  const mine = w / h;
  const theirs = native.width / native.height;
  if (Math.abs(mine - theirs) < theirs * 0.03) return [];
  const even = (n) => Math.round(n / 2) * 2;
  return [1, 0.75, 0.5]
    .map((f) => [even(w * f), even(h * f)])
    .filter(([a, b]) => Math.max(a, b) >= 1024 && Math.min(a, b) >= 640 && a <= 7680 && b <= 4320);
}

// ---- App links ----
// The app's display takes this screen's shape. Its short side gets at least this many
// points, so a Mac app made for bigger windows still fits a phone (a little smaller).
const APP_MIN_POINTS = 500;

/** This screen's shape, as Retina pixels of a display of the app's own. */
function appSize() {
  const [vw, vh] = viewArea();
  const k = Math.max(1, APP_MIN_POINTS / Math.max(1, Math.min(vw, vh)));
  const four = (n) => Math.max(4, Math.round(n / 4) * 4);
  return [four(vw * k * 2), four(vh * k * 2)];
}

/** Asks for the app at this screen's size (`force`: even if that's what it last asked). */
function sendAppSize(force = false) {
  if (!appInfo || !live) return;
  const size = appSize();
  if (!force && size.join('x') === appSent) return;
  appSent = size.join('x');
  control({ t: 'app', size });
  log('info', 'app size', { size });
}

/**
 * An app link's look: the app's name and icon (Home Screen, tab), the toolbar tucked away.
 * The page's manifest goes, so Add to Home Screen keeps this address (with its app) and
 * uses the app's icon rather than Glass's.
 */
function enterApp({ name, icon }) {
  ui.setAppMode();
  document.title = name;
  document.querySelector('link[rel="manifest"]')?.remove();
  const meta = (n, content) => {
    let el = document.querySelector(`meta[name="${n}"]`);
    if (!el) el = Object.assign(document.createElement('meta'), { name: n });
    el.content = content;
    document.head.append(el);
  };
  meta('apple-mobile-web-app-title', name);
  meta('application-name', name);
  if (icon) {
    for (const rel of ['apple-touch-icon', 'icon']) {
      let el = document.querySelector(`link[rel="${rel}"]`);
      if (!el) el = Object.assign(document.createElement('link'), { rel });
      el.href = icon;
      document.head.append(el);
    }
  }
}

let appNotice;
/** Why the app isn't showing (and a way to open it again), or `null` once it is. */
function showAppNotice(text) {
  if (!text) {
    appNotice?.remove();
    appNotice = undefined;
    return;
  }
  if (!appNotice) {
    appNotice = document.createElement('div');
    appNotice.id = 'app-notice';
    appNotice.className = 'glass';
    appNotice.setAttribute('role', 'status');
    appNotice.innerHTML = '<p></p><button type="button" class="primary"></button>';
    appNotice.querySelector('button').addEventListener('click', () => {
      appNotice.querySelector('p').textContent = `Opening ${appInfo?.name ?? 'the app'}…`;
      sendAppSize(true);
    });
    document.body.append(appNotice);
  }
  appNotice.querySelector('p').textContent = text;
  appNotice.querySelector('button').textContent = `Open ${appInfo?.name ?? 'the app'}`;
}

// Turned or resized: the app's display follows (once it's settled).
let appResizeTimer;
addEventListener('resize', () => {
  if (!appInfo) return;
  clearTimeout(appResizeTimer);
  appResizeTimer = setTimeout(() => sendAppSize(), 400);
});

/** Shows display `id` (or 'all'), and remembers it for this machine. */
function selectDisplay(id) {
  control(id === 'all' ? { t: 'showAll' } : { t: 'selectDisplay', id });
  const d = displays.find((x) => x.id === id);
  memory.set(profileId(), { display: id === 'all' ? 'all' : { id, key: d ? displayKey(d) : undefined } });
}

/**
 * Back to the display this browser last chose here, if the host shows another. The host
 * shows one layout to everyone, so a ?display= link, a second display or a view-only link
 * leaves it be.
 */
function restoreDisplay(saved, welcome) {
  if (displayParam || extended || welcome.perms?.input === false) return;
  const want = findDisplay(saved, displays);
  if (want == null) return;
  const now = welcome.streams.map((d) => d.id);
  if (now.some((id) => streamedWindows.has(id))) return;
  const showing = want === 'all' ? now.length >= displays.length : now.length === 1 && now[0] === want;
  if (showing) return;
  log('info', 'restoring display', { want });
  control(want === 'all' ? { t: 'showAll' } : { t: 'selectDisplay', id: want });
}

function onLayout(streams) {
  annotator.invalidate();
  input.setStreams(streams);
  input.refreshCursor();
  cursor.setStreams(streams);
  for (const d of streams) if (!streamedWindows.has(d.id) && !displays.some((x) => x.id === d.id)) displays.push(d);
  // The host orders streams as arranged in macOS; lay them out the same way.
  screens.dataset.arrange = arrangement(streams);
  videoSizes.length = streams.length;
  showStreams(streams.length);
  ui.renderDisplays(displays, streams.map((d) => d.id));
  streamIds = streams.map((d) => d.id);
  if (followWaiting && streamIds.includes(followWaiting.display)) {
    const { display, x, y } = followWaiting;
    followWaiting = undefined;
    // Once its picture has a size to place the point in.
    setTimeout(() => followAgent(display, x, y), 400);
  }
  thumbs.setDisplays(displays.filter((d) => !streamedWindows.has(d.id)), streams.map((d) => d.id));
}

/** 'row' if the displays sit side by side in macOS, 'column' if stacked. */
function arrangement(list) {
  if (list.length < 2) return 'row';
  const spread = (key) => Math.max(...list.map((d) => d[key])) - Math.min(...list.map((d) => d[key]));
  return spread('x') >= spread('y') ? 'row' : 'column';
}

let updateOffered = false;
/** "6:40 PM" today, "Tue 6:40 PM" this week, else "Oct 28, 6:40 PM". */
function formatExpiry(unixSecs) {
  const d = new Date(unixSecs * 1000);
  const days = (d - Date.now()) / 86400e3;
  const opts = days < 1 && d.getDate() === new Date().getDate()
    ? { hour: 'numeric', minute: '2-digit' }
    : days < 6 ? { weekday: 'short', hour: 'numeric', minute: '2-digit' }
    : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
  return d.toLocaleString(undefined, opts);
}

function offerUpdate({ current, version }) {
  if (updateOffered || guest) return;
  updateOffered = true;
  // avc patch (no update button): an update replaces this whole web client and drops the
  // local patches, so updates are done on the Mac on purpose (patches/glass/README.md),
  // never with one tap here. Say that a new version is out, without the button.
  log('info', 'update available, not offered here', { from: current, to: version });
  ui.toast({
    text: `Glass ${version} 出了（现在 ${current}）。这里不能一键更新：到 Mac 上让 Claude 按补丁清单升级。`,
    icon: 'update',
    timeout: 8000,
  });
}

/** Sends files to the computer: into Downloads, or `dir` (the file browser's folder). */
function uploadFiles(list, dir) {
  for (const file of list) worker.postMessage({ type: 'sendFile', file, dir });
}

function onFileProgress({ id, name, done, total, direction }) {
  let t = transfers.get(id);
  const verb = direction === 'up' ? 'Sending' : 'Receiving';
  // `total` null: a folder zipped as it comes, so no total (an indeterminate bar).
  const fraction = total === null ? null : total ? done / total : 1;
  if (!t) {
    t = ui.toast({ text: `${verb} ${name}`, progress: fraction, timeout: 0 });
    transfers.set(id, t);
  }
  t.update({ progress: fraction, text: total === null ? `${verb} ${name} · ${formatBytes(done)}` : undefined });
  if (done >= total && direction === 'up') {
    t.update({ text: `Sent ${name}` });
    t.dismiss(1500);
    transfers.delete(id);
  }
}

function onFileReceived({ id, file }) {
  transfers.get(id)?.dismiss();
  transfers.delete(id);
  // Saving needs a user gesture on iPad, so offer a button.
  ui.toast({
    text: `${file.name} (${formatBytes(file.size)})`,
    icon: 'file',
    timeout: 0,
    action: { label: 'Save', run: () => saveFile(file) },
  });
}

function onFileFailed({ id, name, direction, reason }) {
  transfers.get(id)?.dismiss();
  transfers.delete(id);
  ui.toast({ text: `Couldn't ${direction === 'up' ? 'send' : 'get'} ${name}: ${reason}`, kind: 'error', timeout: 8000 });
}

async function saveFile(file) {
  // Desktop Chromium: a real Save dialog (pick the folder and name).
  if (!mobile && window.showSaveFilePicker) {
    try {
      const handle = await showSaveFilePicker({ suggestedName: file.name });
      const out = await handle.createWritable();
      await out.write(file);
      await out.close();
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (e) {
      if (e.name === 'AbortError') return;
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

let audioContext;
let audioLoading = false; // its worklet is on the way, and sound starts when it's in
let audioOn = false; // what the worker is doing; audioContext.state is the browser's own
function toggleAudio() {
  if (audioLoading) return;
  if (!audioContext) {
    // Must be created and resumed inside the tap: Safari can start it suspended.
    // 'playback' keeps it audible when the iPad's silent mode is on.
    setAudioSession(true);
    audioContext = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    audioContext.resume();
    audioLoading = true;
    audioContext.audioWorklet
      .addModule('audio-worklet.js')
      .then(() => {
        const node = new AudioWorkletNode(audioContext, 'glass-audio', { outputChannelCount: [2] });
        node.connect(audioContext.destination);
        worker.postMessage({ type: 'audioPort', port: node.port }, [node.port]);
        worker.postMessage({ type: 'audioToggle' });
        setMediaSession();
        log('info', 'audio started', { sampleRate: audioContext.sampleRate, baseLatency: audioContext.baseLatency });
      })
      .catch((e) => {
        log('error', `audio init failed: ${e.message ?? e}`);
        // Start over on the next tap.
        audioContext.close().catch(() => {});
        audioContext = undefined;
        setAudioSession();
        ui.toast({ text: `Couldn't turn the sound on: ${e.message ?? e}`, kind: 'error' });
      })
      .finally(() => { audioLoading = false; });
    return;
  }
  if (audioContext.state === 'suspended') audioContext.resume();
  worker.postMessage({ type: 'audioToggle' });
}

// The viewer's microphone, as a microphone on the host.
let micReady = false;
let micInstallable = false;
let micStarting; // the start in progress (a permission prompt, say); a second tap cancels it
let micGraph; // what carries micStream to the worklet
function toggleMic() {
  // A manual tap owns the rest of this page, including a pending first-tap timer.
  cancelAutoMic();
  micAutoDone = true;
  micHidden = false;
  if (micStream || micStarting) return stopMic();
  return startMic();
}
async function startMic() {
  if (!inputAllowed || voiceSession == null || micStream || micStarting) return;
  if (!micReady) {
    ui.toast({
      text: `Your microphone on ${machineName(currentHost)} needs a small audio driver. Installing it asks for that computer's password, on its screen.`,
      timeout: 0,
      action: {
        label: 'Install',
        run: () => {
          control({ t: 'micInstall' });
          ui.toast({ text: 'Asking for the password on the computer\'s screen. The mic is ready once it\'s typed.', timeout: 8000 });
        },
      },
    });
    return;
  }
  const start = (micStarting = {});
  showMicMode('connecting');
  let stream;
  try {
    setAudioSession(Boolean(audioContext), true);
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (micStarting !== start) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    start.stream = stream;
    micContext ??= new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    await micContext.resume();
    await micContext.audioWorklet.addModule('mic-worklet.js');
    if (micStarting !== start) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    const node = new AudioWorkletNode(micContext, 'glass-mic', { numberOfOutputs: 0 });
    const source = micContext.createMediaStreamSource(stream);
    source.connect(node);
    micGraph = { source, node };
    micStream = stream;
    micMuted = stream.getAudioTracks().some(track => track.muted);
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (micStream !== stream) return;
        log('warn', 'microphone track ended');
        stopMic('failed');
        ui.toast({ text: 'Microphone stopped. Tap the microphone to resume.', timeout: 5000 });
      });
      for (const event of ['mute', 'unmute']) track.addEventListener(event, () => {
        if (micStream !== stream) return;
        micMuted = event === 'mute';
        refreshMic();
        log('info', 'microphone track ' + event);
      });
    }
    refreshMic();
    worker.postMessage({ type: 'micPort', capture: ++micCapture, port: node.port }, [node.port]);
    worker.postMessage({ type: 'mic', on: true });
    micStarting = undefined;
    log('info', 'microphone on', { sampleRate: micContext.sampleRate });
  } catch (e) {
    stream?.getTracks().forEach((t) => t.stop());
    if (micStarting !== start) return;
    stopMic('failed');
    ui.toast({ text: `Couldn't use the microphone: ${e.message ?? e}`, kind: 'error' });
    log('error', `microphone failed: ${e.message ?? e}`);
  }
}

// Safari (iOS/iPadOS): 'playback' keeps the Mac's sound audible in silent mode but blocks
// the microphone; while the mic is on it needs 'play-and-record'. Set before each start.
function setAudioSession(playing = Boolean(audioContext), recording = Boolean(micStream)) {
  if (!navigator.audioSession) return;
  navigator.audioSession.type = recording ? 'play-and-record' : playing ? 'playback' : 'auto';
}

function stopMic(mode = '') {
  const wasOn = Boolean(micStream);
  micStarting?.stream?.getTracks().forEach(t => t.stop());
  micStarting = undefined;
  micMuted = false;
  micStream?.getTracks().forEach((t) => t.stop());
  micStream = undefined;
  micGraph?.source.disconnect();
  micGraph = undefined;
  setAudioSession();
  showMicMode(mode);
  if (!wasOn) return;
  worker.postMessage({ type: 'mic', on: false });
  log('info', 'microphone off');
}

// Auto-start once per page. A hidden tab releases capture except in picture-in-picture.
// Cancel both the gesture listener and the timer on manual action or a host change.
let micAutoDone = false, micHidden = false, pendingAutoMic;
const outOfSight = () => document.visibilityState !== 'visible' && !floating();
function cancelAutoMic() {
  if (!pendingAutoMic) return;
  removeEventListener('pointerdown', pendingAutoMic.first, true);
  removeEventListener('keydown', pendingAutoMic.first, true);
  clearTimeout(pendingAutoMic.timer);
  pendingAutoMic = undefined;
}
function autoMic() {
  if (!micAuto || micAutoDone || !micReady || pendingAutoMic || micStarting || micStream) return;
  const go = () => {
    cancelAutoMic();
    if (micAutoDone || !micAuto || !inputAllowed || !micReady || voiceSession == null) return;
    micAutoDone = true;
    if (outOfSight()) micHidden = true;
    else startMic();
  };
  if (navigator.userActivation?.hasBeenActive ?? true) return go();
  log('info', 'microphone waits for the first tap');
  const first = () => {
    removeEventListener('pointerdown', first, true);
    removeEventListener('keydown', first, true);
    pendingAutoMic.timer = setTimeout(go, 400);
  };
  pendingAutoMic = { first };
  addEventListener('pointerdown', first, true);
  addEventListener('keydown', first, true);
}
function micFollowPage() {
  if (outOfSight() && (micStream || micStarting)) {
    stopMic();
    micContext?.suspend().catch(() => {});
    micHidden = true;
    log('info', 'microphone handed back while the page is out of sight');
  } else if (!outOfSight() && micHidden && voiceSession != null && inputAllowed && micReady) {
    micHidden = false;
    startMic();
  }
}
document.addEventListener('visibilitychange', micFollowPage);
document.addEventListener('leavepictureinpicture', micFollowPage, true);

function toggleStats() {
  statsVisible = !statsVisible;
  if (statsVisible && lastStats) renderHud(lastStats);
  hud.classList.toggle('hidden', !statsVisible);
  ui.setStatsPressed(statsVisible);
  storage((s) => s.setItem(STATS_KEY, statsVisible ? '1' : '0'));
}

// Keyboard capture (fullscreen + Keyboard Lock, Chromium) is remembered on this device:
// turned on once, the next launch asks again on the first tap (a gesture is required).
const CAPTURE_KEY = 'glass.keyboardCapture';
const canLock = Boolean(navigator.keyboard?.lock && document.documentElement.requestFullscreen);
let captureWanted = canLock && storage((s) => s.getItem(CAPTURE_KEY)) === '1';
let leavingOnPurpose = false;

async function enterCapture() {
  try {
    await document.documentElement.requestFullscreen?.();
    // Chromium only: lets Cmd+W, Cmd+Tab and similar shortcuts reach the remote Mac.
    await navigator.keyboard?.lock?.();
    return true;
  } catch (e) {
    log('info', 'keyboard capture not granted', { error: String(e?.message ?? e) });
    return false;
  }
}

async function toggleFullscreen() {
  if (document.fullscreenElement) {
    leavingOnPurpose = true;
    captureWanted = false;
    storage((s) => s.setItem(CAPTURE_KEY, '0'));
    navigator.keyboard?.unlock();
    await document.exitFullscreen().catch(() => {});
    return;
  }
  if (await enterCapture() && canLock) {
    captureWanted = true;
    storage((s) => s.setItem(CAPTURE_KEY, '1'));
  }
}

if (canLock) {
  // Left fullscreen while on screen without asking here (held Esc): not again this visit.
  // Left by switching apps: the next tap asks again.
  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement) return;
    if (!leavingOnPurpose && document.visibilityState === 'visible') captureWanted = false;
    leavingOnPurpose = false;
  });
  screens.addEventListener('pointerdown', () => {
    if (captureWanted && !document.fullscreenElement) {
      enterCapture().then((ok) => { if (ok) log('info', 'keyboard capture restored on tap'); });
    }
  }, { capture: true });
}

// Input on a page reported hidden: keep its video going, and resume it if it was paused (on
// mobile too, which then waits like a desktop page: it was evidently on screen).
for (const type of ['pointerdown', 'pointermove', 'keydown', 'wheel']) {
  addEventListener(type, () => {
    if (document.visibilityState === 'visible') return;
    usedAt = performance.now();
    if (videoOn) return;
    syncVideo();
    if (!videoOn) return;
    log('info', 'input while reported hidden: video resumed');
    worker.postMessage({ type: 'wake' });
  }, { capture: true, passive: true });
}

function onHidden() {
  if (readingShare || sharedPicture) resetClipboard();
  // A delayed key must not land in a different app after the phone is put away.
  if (pendingClip && !pendingClip.late && !floating()) resetClipboard();
  // Floating in picture in picture: still on screen, so that decides, not this.
  // Mobile pauses synchronously: the page may be frozen before a timer could run.
  if (!floating()) usedAt = mobile ? -Infinity : performance.now();
  syncVideo();
}
// iPadOS suspends background tabs; reconnect as soon as we're back.
document.addEventListener('visibilitychange', () => {
  log('info', `visibility: ${document.visibilityState}`);
  if (document.visibilityState !== 'visible') {
    onHidden();
    return;
  }
  usedAt = -Infinity;
  syncVideo();
  worker.postMessage({ type: 'wake' });
  reloadIfUpdated('visible');
});
// Back from picture in picture with the page still hidden: pause now.
document.addEventListener('leavepictureinpicture', floatEnded, true);
// Opened in a background tab, or reloaded while reported hidden.
if (document.visibilityState !== 'visible') onHidden();
addEventListener('online', () => worker.postMessage({ type: 'wake' }));
// Leaving (a reload included): end the session now. Safari can keep a dead page's
// connection open otherwise, and the host would list this device twice.
addEventListener('pagehide', () => worker.postMessage({ type: 'leave' }));
addEventListener('pageshow', (e) => e.persisted && worker.postMessage({ type: 'wake' }));

// The browser's media controls (Chrome's media hub, the lock screen, media keys) show what
// the computer is playing (its title, artist and artwork) and control it there. Without a
// track they show the computer, and play/pause turn Glass's sound on and off.
let nowPlaying = null; // { title, artist, album, playing, rate, duration, elapsed, at }
let artworkUrl;
function onNowPlaying(info) {
  if (info?.artwork) {
    if (artworkUrl) URL.revokeObjectURL(artworkUrl);
    const bytes = Uint8Array.from(atob(info.artwork), (c) => c.charCodeAt(0));
    artworkUrl = URL.createObjectURL(new Blob([bytes], { type: info.artworkType || 'image/jpeg' }));
  } else if (info && info.artworkId === '' && artworkUrl) {
    URL.revokeObjectURL(artworkUrl);
    artworkUrl = undefined;
  }
  nowPlaying = info && (info.title || info.artist) ? { ...info, receivedAt: Date.now() } : null;
  setMediaSession();
}

function setMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const ms = navigator.mediaSession;
  const handle = (action, fn) => { try { ms.setActionHandler(action, fn); } catch {} };
  const np = nowPlaying;
  if (np) {
    ms.metadata = new MediaMetadata({
      title: np.title ?? '',
      artist: np.artist ?? '',
      album: np.album ?? '',
      artwork: artworkUrl ? [{ src: artworkUrl, sizes: '600x600' }] : [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }],
    });
    ms.playbackState = np.playing ? 'playing' : 'paused';
    if (np.duration > 0 && np.elapsed != null) {
      // Where it is now: the reported position, moved on by the time since it was reported.
      const since = np.playing ? (Date.now() - (np.at ?? np.receivedAt)) / 1000 * (np.rate || 1) : 0;
      try {
        ms.setPositionState({ duration: np.duration, position: Math.min(np.duration, Math.max(0, np.elapsed + since)), playbackRate: np.rate > 0 ? np.rate : 1 });
      } catch {}
    }
    const media = (action, position) => () => control({ t: 'media', action, ...(position != null && { position }) });
    handle('play', media('play'));
    handle('pause', media('pause'));
    handle('nexttrack', media('next'));
    handle('previoustrack', media('previous'));
    handle('seekto', (d) => d.seekTime != null && control({ t: 'media', action: 'seek', position: d.seekTime }));
    return;
  }
  ms.metadata = new MediaMetadata({
    title: machineName(currentHost),
    artist: 'Glass',
    artwork: [{ src: 'icon-512.png', sizes: '512x512', type: 'image/png' }],
  });
  ms.playbackState = audioOn ? 'playing' : 'paused';
  for (const [action, on] of [['play', true], ['pause', false]]) {
    handle(action, () => {
      if (on === audioOn) {
        // On, but the browser suspended it: bring it back rather than turn it off.
        if (on) audioContext?.resume();
        return;
      }
      toggleAudio();
      ms.playbackState = on ? 'playing' : 'paused';
    });
  }
  for (const action of ['nexttrack', 'previoustrack', 'seekto']) handle(action, null);
}

// A new network (Wi-Fi to cellular, a VPN coming up): reconnect now instead of waiting.
navigator.connection?.addEventListener?.('change', () => {
  const c = navigator.connection;
  log('info', 'network changed', { type: c.type, effectiveType: c.effectiveType, downlink: c.downlink, rtt: c.rtt });
  followNetwork(); // avc patch (low data on cellular)
  worker.postMessage({ type: 'wake' });
});

// One viewer per browser: a second tab of this computer would be a second session (and
// fight the first over the stream). The newest tab asks before taking over. Windows
// opened for "use all my screens" each show their own display, so they don't count.
if (navigator.locks && !displayParam) {
  const name = `glass-viewer:${remoteKey ?? homeHost}`;
  let waiting;
  const away = (title, text) => {
    elsewhere = [title, 'Glass is showing this computer in another tab of this browser.'];
    worker.postMessage({ type: 'suspend' });
    onConnectionStatus('elsewhere');
    waiting = ui.toast({ text, timeout: 0, action: { label: 'Use it here', run: () => hold(true) } });
  };
  const hold = (steal) =>
    navigator.locks.request(name, steal ? { steal: true } : { ifAvailable: true }, async (lock) => {
      if (!lock) return away('Open in another tab', 'Glass is open in another tab.');
      waiting?.dismiss();
      if (elsewhere) {
        elsewhere = undefined;
        showStatus('connecting', 'Connecting', machineName(currentHost));
        worker.postMessage({ type: 'resume' });
      }
      await new Promise(() => {}); // held until the tab closes or another takes it
    }).catch((e) => {
      if (e.name === 'AbortError') away('Moved to another tab', 'Glass moved to another tab.');
    });
  hold(false);
}

// Files opened with Glass (File Handling: "Open with" on the desktop), sent once connected.
let pendingFiles = [];
if ('launchQueue' in window) {
  launchQueue.setConsumer(async (params) => {
    const files = await Promise.all((params.files ?? []).map((h) => h.getFile()));
    if (params.targetURL) {
      const open = new URL(params.targetURL).searchParams.get('open');
      if (open && open !== 'files') runOpen(open);
    }
    if (!files.length) return;
    if (live) uploadFiles(files);
    else pendingFiles.push(...files);
  });
}

/** A shortcut from the app icon: open chat, the machines list, or send files. */
function runOpen(what) {
  if (what === 'chat') chat.open();
  else if (what === 'machines') ui.openMenu('machines');
  else if (what === 'send') {
    // Choosing files needs a tap.
    ui.toast({ text: 'Send files to the Mac', icon: 'file', timeout: 0, action: { label: 'Choose…', run: () => document.getElementById('file-input').click() } });
  }
}

let welcomed = false;
async function onFirstWelcome() {
  if (displayParam) control({ t: 'selectDisplay', id: Number(displayParam) });
  if (pendingFiles.length) {
    uploadFiles(pendingFiles);
    pendingFiles = [];
  }
  if (welcomed) return;
  welcomed = true;
  if (openParam && openParam !== 'files') runOpen(openParam);
  // Shared to Glass from another app (Web Share Target), stashed by the service worker.
  if (sharedParam && 'caches' in window) {
    const generation = shareGeneration;
    readingShare = true;
    try {
      const cache = await caches.open('glass-share');
      // Read the previous service worker's ?shared=1 format during upgrades too.
      const prefix = sharedParam === '1' ? '/shared/' : '/shared/' + sharedParam + '/';
      const requests = (await cache.keys()).filter(req => {
        const path = new URL(req.url).pathname;
        return path.endsWith(prefix + 'text') || path.includes(prefix + 'file/');
      });
      const files = [];
      let text = '';
      for (const req of requests) {
        const r = await cache.match(req);
        if (!r) throw new Error('share replaced');
        if (new URL(req.url).pathname.endsWith('/text')) text = await r.text();
        else files.push(new File([await r.blob()], decodeURIComponent(r.headers.get('x-name') ?? 'file'),
          { type: r.headers.get('content-type') ?? '' }));
      }
      // Delete only the entries read from this cache, never a newer incoming share.
      await Promise.all(requests.map(req => cache.delete(req)));
      if (generation !== shareGeneration || !live) return;
      if (!requests.length) throw new Error('share missing');
      if (currentHost !== shareHost) {
        ui.toast({ text: 'Computer changed. Share again to send here.', kind: 'error' });
        return;
      }
      // Android often includes a title or caption. Never let it replace the photo.
      if (isSinglePicture(files) && macClipboard) {
        await copySharedPicture(files[0]);
      } else {
        if (text && perms.clipboard) {
          control({ t: 'clipboard', text });
          ui.toast({ text: 'Text copied to the computer.' });
        }
        if (files.length && perms.files) uploadFiles(files);
        else if (files.length || (text && !perms.clipboard)) {
          ui.toast({ text: 'This connection does not allow sharing.', kind: 'error' });
        }
      }
    } catch {
      if (generation === shareGeneration) {
        clearSharedPicture();
        ui.toast({ text: 'Could not receive this share. Try sharing again.', kind: 'error' });
      }
    } finally {
      readingShare = false;
      try { sessionStorage.removeItem('glass.shared'); } catch {}
    }
  }
}

// Trackpad mode (touch screens): on by default on phones, where fingers are big next to
// what they'd tap; remembered per device.
const TRACKPAD_KEY = 'glass.trackpad';
const touchScreen = matchMedia('(hover: none)').matches || navigator.maxTouchPoints > 0;
const phone = touchScreen && Math.min(screen.width, screen.height) < 600;
let trackpadOn = touchScreen && (storage((s) => s.getItem(TRACKPAD_KEY)) ?? (phone ? '1' : '0')) === '1';
function setTrackpad(on, chosen = false) {
  trackpadOn = on;
  input.setTrackpad(on);
  // Trackpad mode draws its own pointer (#tp-cursor): the host's goes back in the video.
  cursor.setWanted(!on);
  ui.setTrackpad({ available: touchScreen, on });
  if (!chosen) return;
  storage((s) => s.setItem(TRACKPAD_KEY, on ? '1' : '0'));
  log('info', `trackpad mode ${on ? 'on' : 'off'}`);
  ui.toast({
    text: on
      ? 'Trackpad: drag to move the pointer, tap to click, two-finger tap to right-click, double-tap and hold to drag, two fingers to scroll, pinch to zoom.'
      : 'Touch: tap where you want to click.',
    timeout: on ? 7000 : 2500,
  });
}
setTrackpad(trackpadOn);

// Keyboard and mouse mode (touch screens, from the Computer menu): another screen shows the
// computer (a car, a TV) and this one is only its trackpad and keyboard. The picture is
// paused here (the host stops sending it) and hidden, and the whole screen is the trackpad.
let padWasTrackpad = false;
function setPad(on, chosen = false) {
  if (padOn === on) return;
  padOn = on;
  document.body.classList.toggle('pad', on);
  if (on) {
    padWasTrackpad = trackpadOn;
    setTrackpad(true);
  } else {
    setTrackpad(padWasTrackpad);
  }
  syncVideo();
  sendViewport();
  ui.setPad({ available: touchScreen, on });
  log('info', `keyboard and mouse mode ${on ? 'on' : 'off'}`);
  if (chosen && on) ui.toast({ text: 'This screen is the trackpad now. Tap the keyboard button to type.', timeout: 5000 });
}
document.getElementById('pad-exit').addEventListener('click', () => setPad(false, true));
ui.setPad({ available: touchScreen, on: false });
