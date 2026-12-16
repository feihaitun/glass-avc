// Owns the WebTransport session, frame reassembly, WebCodecs decode and drawing,
// so none of the video path touches the main thread.

import {
  AUDIO_HEADER_LEN, KIND_AUDIO, KIND_AUDIO_OPUS, KIND_KEYFRAME_REQUEST, KIND_PONG, KIND_VIDEO, micPacket, ping, readAudioHeader, readPong, readVideoHeader, KIND_CURSOR, readCursor, frameAck, KIND_NACK, nack,
} from './proto.js';
import { VideoStream, probeCodecs, probeDecoders, setDecoderStep } from './video-stream.js';
import { RtcTransport } from './rtc-transport.js';
import { openVoice, voiceAvailable } from './voice-link.js';
import { BenchProbe } from './bench.js';

const PING_INTERVAL_MS = 500;
const CLOCK_SAMPLES = 16;
const RECONNECT_MIN_MS = 250;
const RECONNECT_MAX_MS = 5000;
// Pongs arrive every PING_INTERVAL_MS, so this long without any datagram means the
// session is dead even if the transport hasn't noticed (e.g. after iPadOS suspends the tab).
const SILENCE_TIMEOUT_MS = 3000;
// Until the first picture: reconnecting only restarts a large keyframe that's on its way.
const FIRST_SILENCE_TIMEOUT_MS = 10000;
// avc patch (reconnect when video stalls): see tick().
const VIDEO_PROBE_MS = 10000; // no video this long: ask for a picture
const VIDEO_STALL_MS = 5000; // asked for one and no video at all this long: new session
// avc patch (back off when the link backs up): see linkLagMs.
const LAG_SLACK_MS = 1000; // pongs this much slower than this connection's best: backed up
const JAM_MS = 8000; // this much slower: a new session, which starts with nothing queued
let lastVideoRxMs = 0;
let videoAskedAt; // when a stream started waiting for a keyframe
const NACK_TICK_MS = 20;
const SOUND_WAIT_MS = 6000;
// A transport can hang in its handshake without ever failing. Remote access takes longer:
// rtc.js bounds its own signalling and connecting, at about 50 s in all.
const CONNECT_TIMEOUT_MS = 20_000;
const REMOTE_CONNECT_TIMEOUT_MS = 60_000;

const log = (level, msg, data) => self.postMessage({ type: 'log', level, msg, data });
self.addEventListener('unhandledrejection', (e) =>
  log('error', `worker unhandled rejection: ${e.reason?.message ?? e.reason}`, { stack: e.reason?.stack }));

const STREAM_INPUT = 0x49; // 'I'
const STREAM_FILE = 0x46; // 'F'
const STREAM_LOSSLESS = 0x50; // 'P': a lossless picture (sharp text)
const STREAM_CLIPBOARD = 0x43; // 'C': a clipboard with an image, either way
const encoder = new TextEncoder();
const textDecoder = new TextDecoder();

let url;
let certHash;
let token;
let device; // e.g. "Safari on iPad", shown on the host
let rtcPort; // remote access: WebRTC over the main thread instead of WebTransport
let link; // magic link code; traded for a guest pass on first sign-in
let grant; // a secret the owner's passkey can vouch for (remote access, see accountPasskey)
let pass; // guest pass
let wideColor = false; // the screen shows Display P3: draw video in it
// This viewer draws the host's pointer itself (cursor.js), offered in hello.
let localCursor = false;
let codecs = ['h264']; // what this browser decodes, offered in hello (HEVC if hardware, Opus)
// The host turned this viewer away, so don't knock again on our own: 'token' (wait for a
// new one) or 'owner' (the person at the computer said no; asking again is the user's call).
let refused;
let controlWriter;
let audioPort; // MessagePort of the main thread's AudioWorkletNode
let audioOn = false;
let visible = true;
let audioPackets = 0;
let audioLost = 0;
let lastAudioSeq;
let audioUnderruns = 0;
let audioPeak = 0; // 0..32768, since the last stats
let audioCodec = ''; // 'pcm' or 'opus': what the host sends
let opusDecoder; // WebCodecs AudioDecoder for KIND_AUDIO_OPUS
let micOn = false;
let micSeq = 0;
let micWelcome, micRoute, voice, retryVoice, micSending = false;
let micAttempt = 0, voiceFailures = 0, stableVoice, pcmPending = 0;
let micIn; // MessagePort of the main thread's mic worklet
let micCapture; // distinguishes successive captures in the same session
let micActivity = false, micEnergy = 0, micSamples = 0, nextLevelAt = 0;
let transport;
let lastRxMs = 0;
let kill; // ends the current session's read loop even if the transport never reports closing
let wake; // resolves the reconnect backoff early
let aborted = false; // this session or attempt was ended on purpose: see endAttempt
let attemptAt = 0; // when this attempt started
let datagramWriter;
let inputWriter;
let bench; // BenchProbe, when the page asked for it (bench/ only)
let sawFrame = false; // this connection has drawn a picture
let soundWaiting = false; // playback starts after the first picture
let connectedAt = 0;
const controlBytes = {}; // for the log: what came on the control stream before the picture
let nackOn = false; // this host sends lost fragments again when asked

// Host clock offset (µs), taken from the lowest-RTT recent ping.
const clockSamples = [];
let clockOffsetUs = 0;
// Until the first pong, the host clock offset is unknown and latency can't be measured.
let clockSynced = false;
let rttMs = 0;
let minRttMs = Infinity; // avc patch: this connection's quickest ping
let lastPongMs = 0; // avc patch
let backedUp = false; // avc patch: for the log

const stats = { frames: 0, bytes: 0, latencySamples: 0, latencySum: 0, latencyMax: 0, dropped: 0, lossless: 0 };

const streamEnv = {
  log,
  post: (msg) => self.postMessage(msg),
  stats,
  hostNowUs: () => (clockSynced ? performance.now() * 1000 + clockOffsetUs : undefined),
  // Bench only: the first stream's frames go to the probe before they're closed.
  probe: (index, frame, hostNowUs) => {
    if (bench && index === 0) bench.read(frame, hostNowUs);
  },
  // The first picture of this connection.
  paused: () => !visible,
  firstFrame: () => {
    if (sawFrame) return;
    sawFrame = true;
    self.postMessage({ type: 'firstFrame' });
    startSound();
  },
  nackOn: () => nackOn,
  nack: (index, frameId, fragments) => datagramWriter?.write(nack(index, frameId, fragments)).catch(() => {}),
  requestKeyframe: (index) => datagramWriter?.write(new Uint8Array([KIND_KEYFRAME_REQUEST, index])).catch(() => {}),
  // Over WebTransport, or the WebRTC data channel (RtcTransport's datagrams).
  ack: (index, frameId, waitMs) => datagramWriter?.write(frameAck(index, frameId, waitMs)).catch(() => {}),
};
const streams = []; // VideoStream per host stream number
let streamCount = Infinity; // how many of them the host is sending, once main.js has said
function videoStream(index) {
  return (streams[index] ??= new VideoStream(index, streamEnv));
}

self.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    ({ url, certHash, token, link, pass, grant, rtcPort, device } = data);
    localCursor = Boolean(data.localCursor);
    wideColor = Boolean(data.wideColor);
    setDecoderStep(data.decoderStep ?? 0);
    if (data.bench) bench = new BenchProbe();
    await probeDecoders(log, undefined, data.decoder ?? null);
    codecs = await probeCodecs();
    // Opus system audio (~100 kbps instead of 1.5 Mbps of PCM) where WebCodecs decodes it;
    // without AudioDecoder (Safari < 26) the host keeps sending PCM.
    if (await decodesOpus()) codecs.push('opus');
    codecs.push('nack'); // Asks for lost fragments again instead of whole new keyframes.
    setInterval(() => datagramWriter?.write(ping(performance.now())).catch(() => {}), PING_INTERVAL_MS);
    setInterval(tick, 1000);
    setInterval(() => {
      if (!nackOn || !visible) return;
      for (let i = 0; i < streams.length && i < streamCount; i++) streams[i]?.repair(rttMs);
    }, NACK_TICK_MS);
    run();
  } else if (data.type === 'certHash') {
    // The host's self-signed WebTransport certificate was replaced (main.js refetched it).
    certHash = data.certHash;
    wake?.();
  } else if (data.type === 'canvas') {
    videoStream(data.stream).setCanvas(data.canvas, wideColor);
  } else if (data.type === 'streams') {
    // Streams the host no longer sends give up their decoders, and stop asking for pictures.
    streamCount = data.count;
    for (const s of streams.slice(data.count)) s?.release();
  } else if (data.type === 'input') {
    inputWriter?.write(data.bytes).catch(() => {});
  } else if (data.type === 'control') {
    sendControl(data.msg);
  } else if (data.type === 'localCursor') {
    if (localCursor === data.on) return;
    localCursor = data.on;
    sendControl({ t: 'localCursor', on: localCursor });
  } else if (data.type === 'sendFile') {
    const id = `${Date.now()}-${data.file.name}`;
    sendFile(id, data.file, data.dir).catch((e) => {
      log('error', `send file failed: ${e.message ?? e}`);
      self.postMessage({ type: 'fileFailed', id, name: data.file.name, direction: 'up', reason: e.message ?? String(e) });
    });
  } else if (data.type === 'sendClipboard') {
    sendClipboard(data.clip).catch((e) => log('error', `send clipboard failed: ${e.message ?? e}`));
  } else if (data.type === 'switchHost') {
    clearMicSession();
    url = data.url;
    refused = undefined;
    // End the session or attempt in progress (it may still be on its way to the old host);
    // the reconnect loop picks up the new URL immediately.
    endAttempt('switching machine');
    wake?.();
  } else if (data.type === 'token') {
    token = data.token;
    refused = undefined;
    endAttempt('new token');
    wake?.();
  } else if (data.type === 'visible') {
    setVisible(data.visible);
  } else if (data.type === 'audioPort') {
    audioPort = data.port;
    // Underruns are normal when a sound ends; count them for the stats instead of logging.
    audioPort.onmessage = ({ data: m }) => { audioUnderruns = m.underruns; };
  } else if (data.type === 'micActivity') {
    micActivity = Boolean(data.on);
    micEnergy = micSamples = 0;
  } else if (data.type === 'micPort') {
    if (micIn) stopVoice();
    stopMicPort();
    micCapture = data.capture;
    micOn = false; // Wait for this port's explicit mic-on message.
    const port = micIn = data.port;
    port.onmessage = ({ data: buffer }) => {
      if (port !== micIn || !micOn || !micSending || aborted) return;
      if (micRoute !== 'opus' && (micRoute !== 'pcm' || !datagramWriter || pcmPending >= 2)) return;
      const pcm = new Int16Array(buffer);
      if (micActivity) measureMic(pcm);
      if (micRoute === 'opus') return voice?.push(pcm);
      const captureUs = clockSynced ? performance.now() * 1000 + clockOffsetUs : 0;
      micSeq = (micSeq + 1) >>> 0;
      const attempt = micAttempt;
      pcmPending++;
      datagramWriter.write(micPacket(micSeq, captureUs, 1, pcm))
        .catch(() => {}).finally(() => { if (attempt === micAttempt) pcmPending--; });
    };
  } else if (data.type === 'micRoute') {
    if (!micWelcome || data.session !== micWelcome.session || aborted) return;
    const next = data.opus ? 'opus' : 'pcm';
    if (next === micRoute) return;
    stopVoice();
    micRoute = next;
    if (micOn) startMicrophone();
  } else if (data.type === 'mic') {
    if (data.on && micOn) return;
    micOn = data.on;
    if (!micOn) {
      stopMicPort();
      stopVoice();
      sendControl({ t: 'mic', on: false });
    } else if (micRoute) startMicrophone();
  } else if (data.type === 'audioToggle') {
    audioOn = !audioOn;
    sendControl({ t: 'audio', on: audioOn });
    self.postMessage({ type: 'audio', on: audioOn });
  } else if (data.type === 'askAgain') {
    refused = undefined;
    wake?.();
  } else if (data.type === 'leave') {
    leaving = true;
    endAttempt('page closing');
  } else if (data.type === 'suspend') {
    // Another tab of this browser shows this computer now: stay off until told otherwise.
    suspended = true;
    endAttempt('another tab took over');
  } else if (data.type === 'resume') {
    suspended = false;
    wake?.();
  } else if (data.type === 'wake') {
    leaving = false;
    // Tab became visible or network came back: skip the remaining backoff, and drop a
    // session that went quiet while suspended instead of waiting for the watchdog.
    if (transport && performance.now() - lastRxMs > PING_INTERVAL_MS * 2) kill?.('woke with a stale session');
    wake?.();
  }
};

// The page is going away (reload, navigation): close the session now rather than leave
// the host to notice, and don't reconnect unless the page comes back (bfcache).
let leaving = false;
let suspended = false;

/** What keeps this viewer from connecting: a status to show ('' for none), or undefined if nothing. */
function heldBack() {
  if (leaving || suspended) return '';
  // After a rejection, retrying would only be rejected again; wait for a new token.
  if (refused === 'token') return 'waiting for access token';
  if (refused === 'owner') return 'not let in';
}

/** Ends the session, or the attempt at one, on purpose: not a failure, and no retry delay. */
function endAttempt(reason) {
  aborted = true;
  kill?.(reason);
  try { transport?.close(); } catch {}
}

async function run() {
  let delay = RECONNECT_MIN_MS;
  for (;;) {
    // Asked again after every wake: any of these can change while another one holds.
    for (let why = heldBack(); why !== undefined; why = heldBack()) {
      if (why) self.postMessage({ type: 'status', text: why });
      await new Promise((resolve) => { wake = resolve; });
    }
    try {
      await connect();
      delay = RECONNECT_MIN_MS;
      self.postMessage({ type: 'status', level: 'warn', text: 'disconnected, reconnecting…' });
    } catch (e) {
      if (aborted) self.postMessage({ type: 'status', level: 'warn', text: 'disconnected, reconnecting…' });
      else self.postMessage({ type: 'status', level: 'error', text: `connection failed: ${e.message ?? e}, retrying…` });
    }
    const again = aborted;
    resetSession();
    if (again) {
      delay = RECONNECT_MIN_MS;
      continue;
    }
    await new Promise((resolve) => {
      wake = resolve;
      setTimeout(resolve, delay);
    });
    wake = undefined;
    delay = Math.min(delay * 2, RECONNECT_MAX_MS);
  }
}

function resetSession() {
  clearMicSession();
  kill = undefined;
  try { transport?.close(); } catch {}
  transport = datagramWriter = inputWriter = controlWriter = undefined;
  rttMs = lastPongMs = 0;
  sawFrame = backedUp = false;
  // Their decoders too: what's still queued in one is the old session's picture.
  for (const s of streams) s?.release();
  clockSamples.length = 0;
  clockSynced = false;
  clearStats();
}

function clearStats() {
  Object.assign(stats, { frames: 0, bytes: 0, latencySamples: 0, latencySum: 0, latencyMax: 0, dropped: 0, lossless: 0 });
}

// Local display only. Average power over 80 ms at 48 kHz and map -56..-8 dBFS
// onto the meter. The wall-clock guard also limits bursts after a worker stall.
function measureMic(pcm) {
  for (let i = 0; i < pcm.length; i++) micEnergy += pcm[i] * pcm[i];
  micSamples += pcm.length;
  if (micSamples < 3840) return;
  const now = performance.now();
  if (now < nextLevelAt) return;
  nextLevelAt = now + 80;
  const db = 10 * Math.log10(micEnergy / micSamples / (32768 * 32768));
  const level = Math.max(0, Math.min(1, (db + 56) / 48));
  micEnergy = micSamples = 0;
  self.postMessage({ type: 'micLevel', level, session: micWelcome.session, capture: micCapture });
}

// Audio is private to one authenticated session. A late socket, encoder or
// permission callback must never activate the next connection's microphone.
function stopVoice() {
  ++micAttempt;
  clearTimeout(retryVoice);
  clearTimeout(stableVoice);
  micSending = false;
  micEnergy = micSamples = 0;
  pcmPending = voiceFailures = 0;
  voice?.close();
  voice = undefined;
}

function clearMicSession() {
  stopVoice();
  micRoute = micWelcome = undefined;
}

function startMicrophone() {
  if (!micOn || !micWelcome || !micIn || !controlWriter || aborted) return;
  const attempt = ++micAttempt;
  const session = micWelcome.session, capture = micCapture;
  const signal = (mode) => self.postMessage({ type: 'voiceMode', mode, session, capture });
  const active = () => attempt === micAttempt && micOn && !aborted;
  let interrupted = false;
  function ready() {
    if (!active() || interrupted || micSending) return;
    micSending = true;
    signal(micRoute);
    stableVoice = setTimeout(() => { voiceFailures = 0; }, 10000);
  }
  function lost(reason) {
    if (!active() || interrupted) return;
    interrupted = true;
    clearTimeout(stableVoice);
    micSending = false;
    micEnergy = micSamples = 0;
    voice = undefined;
    log('warn', 'voice link interrupted', { reason });
    // Keep the same default input during a short outage. Don't put 0.8 Mbps
    // back into the control path if a compressed link was requested.
    // One half-open socket can occupy the bridge until its 7.5s idle timer.
    // Retry through that window without sending PCM or restarting the desktop.
    const delays = [450, 900, 1800, 3000, 3000];
    const delay = delays[voiceFailures++];
    if (delay && ['socket', 'timeout', 'send', 'setup-timeout'].includes(reason)) {
      signal('retrying');
      retryVoice = setTimeout(() => { if (active()) startMicrophone(); }, delay);
    } else {
      sendControl({ t: 'mic', on: false });
      signal('failed');
    }
  }
  if (!voiceFailures) sendControl({ t: 'mic', on: true });
  if (micRoute === 'pcm') return ready();
  if (rtcPort || !voiceAvailable(micWelcome, true)) return lost('codec');
  signal('connecting');
  voice = openVoice({ ready, lost, report: data => {
    log('info', 'voice uplink', data);
    if (active() && !interrupted) self.postMessage({ type: 'voiceStats', data, session, capture });
  } });
}

function stopMicPort() {
  // Lets its worklet stop: a stopped microphone still feeds it silence.
  micIn?.postMessage('stop');
  micIn?.close();
  micIn = undefined;
}

/** Resolves when the session ends; throws if it never came up. */
async function connect() {
  const options = certHash
    ? { serverCertificateHashes: [{ algorithm: 'sha-256', value: new Uint8Array(certHash) }] }
    : {};
  log('info', 'connecting', rtcPort ? { remote: true } : { url, pinned: !!certHash });
  aborted = false;
  attemptAt = performance.now();
  transport = rtcPort ? new RtcTransport(rtcPort) : new WebTransport(url, options);
  const session = transport;
  // Ended on purpose while it was coming up: nothing more goes to this host.
  const stillWanted = () => { if (aborted) throw new Error('attempt ended'); };
  session.closed.catch(() => {});
  await session.ready;
  stillWanted();
  lastRxMs = performance.now();
  sawFrame = false;
  nackOn = false;
  minRttMs = Infinity; // avc patch
  lastPongMs = 0;
  backedUp = false;
  log('info', 'transport ready', {
    createWritable: typeof transport.datagrams.createWritable === 'function',
    writable: !!transport.datagrams.writable,
    maxDatagramSize: transport.datagrams.maxDatagramSize,
  });
  self.postMessage({ type: 'status', text: 'connected' });
  self.postMessage({ type: 'connected' });

  // Current spec (Safari) uses createWritable(); Chromium still exposes `writable`.
  const writable = transport.datagrams.createWritable?.() ?? transport.datagrams.writable;
  datagramWriter = writable.getWriter();
  // Sync the clock right away instead of waiting for the ping interval.
  datagramWriter.write(ping(performance.now())).catch(() => {});

  // Control stream first: the host ignores everything else until hello is accepted.
  const control = await transport.createBidirectionalStream();
  stillWanted();
  controlWriter = control.writable.getWriter();
  sendControl({ t: 'hello', token, link, pass, grant, device, codecs, ua: navigator.userAgent, cursor: localCursor, acks: true });
  soundWaiting = audioOn;
  connectedAt = performance.now();
  if (!visible) sendControl({ t: 'video', on: false });
  readControl(control.readable, session).catch((e) => log('warn', `control read ended: ${e.message ?? e}`));

  const inputStream = await transport.createUnidirectionalStream();
  stillWanted();
  inputWriter = inputStream.getWriter();
  inputWriter.write(new Uint8Array([STREAM_INPUT]));
  acceptIncoming(transport).catch(() => {});

  const reader = transport.datagrams.readable.getReader();
  // Race the whole session once. Racing each read leaves a handler on the pending
  // kill promise for every datagram until disconnect, including during a long call.
  let stopped = false;
  const killed = new Promise((resolve) => {
    kill = (reason) => {
      if (stopped) return;
      stopped = true;
      log('warn', `session killed: ${reason}`);
      resolve();
    };
  });
  try {
    await Promise.race([readDatagrams(), killed]);
  } finally {
    stopped = true;
    kill = undefined;
    reader.releaseLock();
  }

  async function readDatagrams() {
    while (!stopped) {
      let result;
      try {
        result = await reader.read();
      } catch (e) {
        if (!stopped) log('warn', `datagram read ended: ${e.message ?? e}`);
        return;
      }
      // A read may already have resolved when the tab suspends or switches hosts.
      if (stopped || result.done) return;
      const { value } = result;
      lastRxMs = performance.now();
      const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
      const kind = view.getUint8(0);
      if (kind === KIND_VIDEO) {
        lastVideoRxMs = lastRxMs; // avc patch
        const h = readVideoHeader(view);
        videoStream(h.stream).onFragment(h, value);
      }
      else if (kind === KIND_AUDIO) onAudio(view, value);
      else if (kind === KIND_AUDIO_OPUS) onOpus(view, value);
      else if (kind === KIND_PONG) onPong(view);
      else if (kind === KIND_CURSOR && value.byteLength >= 16) self.postMessage({ type: 'cursor', pos: readCursor(view) });
      else if (kind === KIND_NACK) streams[view.getUint8(1)]?.frameGone(view.getUint32(4, true));
    }
  }
}

/**
 * iPadOS has few hardware decoders; a hidden tab gives its up and pauses video on the
 * host, then resumes from a fresh keyframe when shown again.
 */
function setVisible(next) {
  if (next === visible) return;
  visible = next;
  if (visible && lastPongMs) lastPongMs = performance.now(); // avc patch: not late, just hidden
  // Hidden: decoders go. Shown again: wait for the picture from now.
  for (const s of streams) {
    if (visible) s?.reset();
    else s?.release();
  }
  sendControl({ t: 'video', on: visible });
  log('info', `video ${visible ? 'resumed' : 'paused'} (tab ${visible ? 'visible' : 'hidden'})`);
}

function sendControl(msg) {
  if (!controlWriter) return;
  const body = encoder.encode(JSON.stringify(msg));
  const frame = new Uint8Array(4 + body.length);
  new DataView(frame.buffer).setUint32(0, body.length, true);
  frame.set(body, 4);
  controlWriter.write(frame).catch(() => {});
}

/** Reads exactly `n` bytes from a byte-stream reader, buffering leftovers. */
function byteReader(readable) {
  const reader = readable.getReader();
  let buf = new Uint8Array(0);
  return {
    async read(n) {
      while (buf.length < n) {
        const { value, done } = await reader.read();
        if (done) return undefined;
        const next = new Uint8Array(buf.length + value.length);
        next.set(buf);
        next.set(value, buf.length);
        buf = next;
      }
      const out = buf.slice(0, n);
      buf = buf.slice(n);
      return out;
    },
    /** Yields whatever is buffered, then the rest of the stream as-is. */
    async *rest() {
      if (buf.length) yield buf;
      buf = new Uint8Array(0);
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        yield value;
      }
    },
  };
}

async function readControl(readable, session) {
  const r = byteReader(readable);
  for (;;) {
    const len = await r.read(4);
    if (!len) return;
    const body = await r.read(new DataView(len.buffer).getUint32(0, true));
    if (!body) return;
    const msg = JSON.parse(textDecoder.decode(body));
    // From a session that has been left: it says nothing about the one that follows.
    if (session !== transport || aborted) return;
    if (msg.t === 'pass') {
      // The link is used up; reconnects sign in with the pass.
      pass = msg.pass;
      link = undefined;
    }
    if (msg.t === 'denied') refused = 'owner';
    if (msg.t === 'error' && msg.msg === 'unauthorized') {
      refused = 'token';
      link = undefined;
      pass = undefined;
      self.postMessage({ type: 'unauthorized' });
    }
    if (!sawFrame) controlBytes[msg.t] = (controlBytes[msg.t] ?? 0) + body.byteLength;
    if (msg.t === 'welcome') {
      clearMicSession();
      if (msg.perms?.input && (msg.features?.mic || msg.features?.mic_install)) {
        // Keep only capability bits and the session identifier. No token.
        micWelcome = { session: msg.session, perms: msg.perms, features: msg.features };
      }
      nackOn = Boolean(msg.features?.nack);
      for (const s of streams) s?.expectPicture();
    } else if (msg.t === 'micReady' && micWelcome) {
      micWelcome.features.mic = true;
      micRoute = 'pcm'; // First use immediately after installing the host driver.
    }
    self.postMessage({ type: 'control', msg });
  }
}

async function sendFile(id, file, dir) {
  if (!transport) throw new Error('not connected');
  // `dir`: the file browser's folder (relative to the home folder) instead of Downloads.
  const header = encoder.encode(JSON.stringify({ name: file.name, size: file.size, ...(dir != null && { dir }) }));
  const prefix = new Uint8Array(5 + header.length);
  prefix[0] = STREAM_FILE;
  new DataView(prefix.buffer).setUint32(1, header.length, true);
  prefix.set(header, 5);

  const stream = await transport.createUnidirectionalStream();
  const writer = stream.getWriter();
  await writer.write(prefix);
  const reader = file.stream().getReader();
  let sent = 0;
  let lastReport = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      await writer.write(value);
      sent += value.byteLength;
      if (performance.now() - lastReport > 200) {
        lastReport = performance.now();
        self.postMessage({ type: 'fileProgress', id, name: file.name, done: sent, total: file.size, direction: 'up' });
      }
    }
    await writer.close();
  } catch (e) {
    writer.abort(e).catch(() => {});
    throw e;
  }
  self.postMessage({ type: 'fileProgress', id, name: file.name, done: file.size, total: file.size, direction: 'up' });
  log('info', 'file sent', { name: file.name, size: file.size });
}

async function acceptIncoming(t) {
  const reader = t.incomingUnidirectionalStreams.getReader();
  for (;;) {
    const { value: stream, done } = await reader.read();
    if (done) return;
    receiveStream(stream).catch((e) => log('error', `receive stream failed: ${e.message ?? e}`));
  }
}

async function receiveStream(readable) {
  const r = byteReader(readable);
  const tag = await r.read(1);
  if (tag?.[0] === STREAM_FILE) return receiveFile(r);
  if (tag?.[0] === STREAM_LOSSLESS) return receiveLossless(r);
  if (tag?.[0] === STREAM_CLIPBOARD) return receiveClipboard(r);
}

/** The host clipboard's image, asked for with `clipboardImage`: header, then a PNG. */
async function receiveClipboard(r) {
  const len = await r.read(4);
  const header = JSON.parse(textDecoder.decode(await r.read(new DataView(len.buffer).getUint32(0, true))));
  const chunks = [];
  for await (const chunk of r.rest()) chunks.push(chunk);
  const image = new Blob(chunks, { type: header.mime || 'image/png' });
  if (image.size !== header.size) throw new Error(`clipboard image: got ${image.size} of ${header.size} bytes`);
  self.postMessage({ type: 'clipboardImage', image, id: header.id });
}

/** A clipboard with an image, to the host (and pasted there with `paste`). */
async function sendClipboard({ text = '', html, image, paste = false }) {
  if (!transport) throw new Error('not connected');
  const header = encoder.encode(JSON.stringify({ text, html, mime: image.type, size: image.size, paste }));
  const prefix = new Uint8Array(5 + header.length);
  prefix[0] = STREAM_CLIPBOARD;
  new DataView(prefix.buffer).setUint32(1, header.length, true);
  prefix.set(header, 5);
  const stream = await transport.createUnidirectionalStream();
  const writer = stream.getWriter();
  await writer.write(prefix);
  await writer.write(new Uint8Array(await image.arrayBuffer()));
  await writer.close();
  log('info', 'clipboard image sent', { size: image.size, type: image.type, paste });
}

/** A lossless picture of part of a stream: header (x, y, w, h of fw × fh), then a PNG. */
async function receiveLossless(r) {
  const len = await r.read(4);
  const h = JSON.parse(textDecoder.decode(await r.read(new DataView(len.buffer).getUint32(0, true))));
  const chunks = [];
  for await (const chunk of r.rest()) chunks.push(chunk);
  const stream = streams[h.stream];
  if (!stream) return;
  const bitmap = await createImageBitmap(new Blob(chunks, { type: 'image/png' }));
  if (!stream.onLossless(h, bitmap)) {
    sendControl({ t: 'losslessReset' });
    return;
  }
  stats.lossless++;
  // One pixel of what's now on screen, so tests can check it's exact.
  const cx = h.x + (h.w >> 1);
  const cy = h.y + (h.h >> 1);
  const scale = stream.ctx.canvas.width / h.fw;
  const [red, green, blue] = stream.ctx.getImageData(Math.floor(cx * scale), Math.floor(cy * scale), 1, 1).data;
  log('info', 'lossless refresh', { stream: h.stream, x: h.x, y: h.y, w: h.w, h: h.h, fw: h.fw, fh: h.fh, pixel: [cx, cy, red, green, blue] });
}

async function receiveFile(r) {
  const len = await r.read(4);
  const header = JSON.parse(textDecoder.decode(await r.read(new DataView(len.buffer).getUint32(0, true))));
  const id = `${Date.now()}-${header.name}`;
  const chunks = [];
  let got = 0;
  let lastReport = 0;
  try {
    for await (const chunk of r.rest()) {
      chunks.push(chunk);
      got += chunk.byteLength;
      if (performance.now() - lastReport > 200) {
        lastReport = performance.now();
        self.postMessage({ type: 'fileProgress', id, name: header.name, done: got, total: header.streamed ? null : header.size, direction: 'down' });
      }
    }
    // A folder zipped on the fly has no size up front: it's whole if it ends with the zip's
    // end record (a broken remote stream just ends early).
    if (header.streamed ? !endsLikeZip(chunks) : got !== header.size) throw new Error(`${header.name}: cut short after ${got} bytes`);
  } catch (e) {
    self.postMessage({ type: 'fileFailed', id, name: header.name, direction: 'down', reason: e.message ?? String(e) });
    throw e;
  }
  const file = new File(chunks, header.name);
  self.postMessage({ type: 'fileReceived', id, file });
  log('info', 'file received', { name: header.name, size: got });
}

/** The last 22 bytes start the zip's end-of-central-directory record (no comment). */
function endsLikeZip(chunks) {
  const tail = new Uint8Array(22);
  let need = 22;
  for (let i = chunks.length - 1; i >= 0 && need; i--) {
    const c = chunks[i];
    const n = Math.min(need, c.byteLength);
    tail.set(c.subarray(c.byteLength - n), need - n);
    need -= n;
  }
  return !need && tail[0] === 0x50 && tail[1] === 0x4b && tail[2] === 5 && tail[3] === 6;
}

function countAudio(seq, codec) {
  if (codec !== audioCodec) lastAudioSeq = undefined;
  audioCodec = codec;
  if (lastAudioSeq !== undefined && seq !== ((lastAudioSeq + 1) >>> 0)) audioLost++;
  lastAudioSeq = seq;
  audioPackets++;
}

function onAudio(view, bytes) {
  if (!audioPort || !audioOn) return;
  countAudio(view.getUint32(4, true), 'pcm');
  // Copy into a fresh, aligned buffer and hand it over without another copy.
  const pcm = bytes.slice(AUDIO_HEADER_LEN).buffer;
  // The loudest sample since the last stats (silence still comes as packets).
  const samples = new Int16Array(pcm);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > audioPeak) audioPeak = v;
  }
  audioPort.postMessage({ pcm, channels: view.getUint8(1) }, [pcm]);
}

const OPUS_CONFIG = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2 };

async function decodesOpus() {
  if (typeof AudioDecoder === 'undefined') return false;
  const { supported } = await AudioDecoder.isConfigSupported(OPUS_CONFIG).catch(() => ({}));
  return Boolean(supported);
}

/** One Opus packet: decoded by WebCodecs, played by the same worklet as PCM. */
function onOpus(view, bytes) {
  if (!audioPort || !audioOn) return;
  const h = readAudioHeader(view);
  countAudio(h.seq, 'opus');
  if (opusDecoder?.state !== 'configured') {
    opusDecoder = new AudioDecoder({
      output: playDecoded,
      error: (e) => {
        log('warn', `opus decoder error: ${e.message ?? e}`);
        // Made afresh on the next packet.
        opusDecoder = undefined;
      },
    });
    opusDecoder.configure(OPUS_CONFIG);
  }
  // A decoder that has fallen behind only adds delay: skip until it catches up.
  if (opusDecoder.decodeQueueSize > 10) return;
  try {
    // Every Opus packet decodes on its own.
    opusDecoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: h.captureUs, data: bytes.subarray(AUDIO_HEADER_LEN) }));
  } catch (e) {
    log('warn', `opus decode failed: ${e.message ?? e}`);
    opusDecoder = undefined;
  }
}

function playDecoded(audio) {
  const frames = audio.numberOfFrames;
  // f32-planar is the one format every browser must convert to.
  const planes = [];
  for (let c = 0; c < Math.min(audio.numberOfChannels, 2); c++) {
    const plane = new Float32Array(frames);
    audio.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
    planes.push(plane);
  }
  audio.close();
  if (!audioPort || !audioOn || !planes.length) return;
  for (const plane of planes) {
    for (let i = 0; i < plane.length; i++) {
      const v = Math.abs(plane[i]) * 32768;
      if (v > audioPeak) audioPeak = v;
    }
  }
  audioPort.postMessage({ planes }, planes.map((p) => p.buffer));
}

function onPong(view) {
  const now = performance.now();
  const { clientMs, hostUs } = readPong(view);
  const rtt = now - clientMs;
  clockSamples.push({ rtt, offsetUs: hostUs - ((clientMs + now) / 2) * 1000 });
  if (clockSamples.length > CLOCK_SAMPLES) clockSamples.shift();
  const best = clockSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
  clockOffsetUs = best.offsetUs;
  clockSynced = true;
  rttMs = rtt;
  minRttMs = Math.min(minRttMs, rtt); // avc patch
  lastPongMs = now; // avc patch
}

// avc patch (back off when the link backs up): on a link slower than what's sent, the host
// can stop hearing frame acknowledgements; it then drops this viewer's bitrate cap and goes
// by the once-a-second reports. A report only counts as congestion with frames dropped or
// latency climbing, and none is sent while no picture gets through, so the host kept
// sending at its full rate into the queue (2026-12-13: 2.4-3 Mbps into ~0.3 for 83 s, and
// pongs 100 s late). Pongs come every PING_INTERVAL_MS on the same datagrams as video, a
// quiet screen included: how much later than this connection's best they are is the queue.
// Backed up: every report says frames were dropped (the host cuts 30% each time). Jammed:
// a new session, as a reload would; the queue was this connection's, and a new one starts
// with nothing in it. The host ignores dropped frames from a viewer it hears acks from.
function linkLagMs() {
  if (!lastPongMs || !Number.isFinite(minRttMs)) return 0;
  return Math.max(rttMs, performance.now() - lastPongMs) - minRttMs;
}

/** Start playback after the picture. The independent uplink starts on welcome. */
function startSound() {
  if (!soundWaiting) return;
  soundWaiting = false;
  if (audioOn) sendControl({ t: 'audio', on: true });
}

function tick() {
  // A page that isn't showing never gets a picture: don't keep sound waiting for it.
  if (soundWaiting && performance.now() - connectedAt > SOUND_WAIT_MS) startSound();
  // Still coming up after all this time: give up on this attempt.
  if (transport && !kill && performance.now() - attemptAt > (rtcPort ? REMOTE_CONNECT_TIMEOUT_MS : CONNECT_TIMEOUT_MS)) {
    log('warn', 'connection attempt timed out');
    attemptAt = performance.now();
    try { transport.close(); } catch {}
  }
  if (!sawFrame && transport && visible && streams[0]) log('info', 'waiting for first picture', { rtt: Math.round(rttMs), control: controlBytes, ...streams[0].waitingState() });
  const silence = sawFrame ? SILENCE_TIMEOUT_MS : FIRST_SILENCE_TIMEOUT_MS;
  if (kill && performance.now() - lastRxMs > silence) {
    kill(`no data for ${silence} ms`);
    kill = undefined;
  }
  // avc patch (reconnect when video stalls): pings, pongs and sound keep the timer above
  // fresh, so a video stream that stopped by itself (the host waiting on frames it never
  // heard back about) froze the picture until a reload. A quiet screen sends nothing for a
  // while, so first ask for a picture; asked and nothing at all comes: start a new session,
  // as a reload would.
  if (kill && sawFrame && visible && streams.some(Boolean)) {
    const now = performance.now();
    const quiet = now - Math.max(lastVideoRxMs, connectedAt);
    const waiting = streams.some((v) => v?.waitingForKeyframe);
    if (!waiting) videoAskedAt = undefined;
    else if (videoAskedAt === undefined) videoAskedAt = now;
    if (!waiting && quiet > VIDEO_PROBE_MS) {
      for (const v of streams) v?.requestKeyframe();
    } else if (waiting && quiet > VIDEO_STALL_MS && now - videoAskedAt > VIDEO_STALL_MS) {
      log('warn', 'video stalled, reconnecting', { quietMs: Math.round(quiet) });
      videoAskedAt = undefined;
      kill('video stalled');
      kill = undefined;
    }
  }
  // avc patch (back off when the link backs up): see linkLagMs.
  if (kill && sawFrame && visible && linkLagMs() > JAM_MS) {
    log('warn', 'link jammed, reconnecting', { lagMs: Math.round(linkLagMs()), rtt: Math.round(rttMs) });
    kill('link jammed');
    kill = undefined;
  }
  reportStats();
}

function reportStats() {
  // Feeds the host's adaptive bitrate. Hidden tabs decode nothing, so they don't report.
  // avc patch (back off when the link backs up): a backed-up link reports, picture or not.
  const lag = linkLagMs();
  const backed = visible && sawFrame && lag > LAG_SLACK_MS;
  if (backed !== backedUp) {
    backedUp = backed;
    log(backed ? 'warn' : 'info', backed ? 'link backed up: asking the host for less' : 'link caught up', { lagMs: Math.round(lag), rtt: Math.round(rttMs) });
  }
  if (visible && (stats.frames || stats.dropped || backed)) {
    sendControl({
      t: 'netStats',
      dropped: backed ? Math.max(stats.dropped, 1) : stats.dropped,
      frames: stats.frames,
      latency_ms: stats.latencySamples ? stats.latencySum / stats.latencySamples : null,
      // How much of the allowance was used: the host only raises it when it's needed.
      received_bps: stats.bytes * 8,
    });
  }
  self.postMessage({
    type: 'stats',
    fps: stats.frames,
    mbps: (stats.bytes * 8) / 1e6,
    latencyAvg: stats.latencySamples ? stats.latencySum / stats.latencySamples : 0,
    latencyMax: stats.latencyMax,
    rtt: rttMs,
    // A session without a first picture or a pong cannot count towards recovery.
    linkLagMs: visible && sawFrame && lastPongMs && transport ? Math.round(lag) : null,
    dropped: stats.dropped,
    audioPackets,
    audioLost,
    audioUnderruns,
    audioPeak: audioPeak / 32768,
    audioCodec,
    lossless: stats.lossless,
    // Showing a lossless picture now (until the screen changes).
    holding: streams.some((v) => v?.holding),
  });
  if (bench) {
    self.postMessage({
      type: 'bench', ...bench.flush(), fps: stats.frames, mbps: (stats.bytes * 8) / 1e6, dropped: stats.dropped,
      glassLatency: stats.latencySamples ? stats.latencySum / stats.latencySamples : null, rtt: rttMs,
    });
  }
  audioPackets = 0;
  audioLost = 0;
  audioPeak = 0;
  clearStats();
}
