// avc 21: send speech separately from WebTransport input and video feedback.
// Glass authenticates the owner for /fwd. Never send a credential or voice to
// another machine, to a guest's origin or to an arbitrary forwarded service.
export const VOICE_PORT = 49371;
const PROTOCOL = 'avc.opus.v1';
const CONFIG = {
  codec: 'opus', sampleRate: 48000, numberOfChannels: 1, bitrate: 24000,
  bitrateMode: 'variable', opus: { frameDuration: 20000, usedtx: true },
};

export function voiceAvailable(msg, home, loc = location) {
  const secure = loc.protocol === 'https:' || (loc.protocol === 'http:' && loc.hostname === '127.0.0.1');
  return Boolean(home && secure && msg.perms?.owner && msg.perms?.input && msg.features?.mic &&
    msg.features?.forward_ports?.includes(VOICE_PORT) && typeof AudioEncoder === 'function' && typeof AudioData === 'function');
}

// All packets here represent exactly 20 ms of audio. Never keep a growing
// backlog: a stale word is of little use and still takes airtime from input.
export function openVoice({ ready, lost, report }) {
  let closed = false, live = false, sequence = 0, acknowledged = 0, queued = 0;
  let frames = 0, bytes = 0, skipped = 0, sample = 0, lastAck = performance.now(), lastSent = lastAck;
  const block = new Int16Array(960);
  const url = new URL('/fwd/' + VOICE_PORT + '/avc-voice/v1', location.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  let ws, encoder, timer, heartbeat, metrics;
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    clearInterval(heartbeat);
    clearInterval(metrics);
    if (encoder && encoder.state !== 'closed') encoder.close();
    if (ws) {
      ws.onerror = ws.onclose = ws.onmessage = null;
      ws.close();
    }
    block.fill(0);
    if (frames || skipped) stats();
  }
  function fail(reason) {
    if (closed) return;
    close();
    lost(reason);
  }
  function stats() {
    const inFlight = sequence - acknowledged;
    report({ frames, bytes, skipped, inFlight });
    frames = bytes = skipped = 0;
  }
  function send(chunk) {
    if (closed || !live) return;
    if (chunk.byteLength < 1 || chunk.byteLength > 512 || (chunk.duration && chunk.duration !== 20000)) {
      return fail('frame');
    }
    // bufferedAmount measures the browser queue only. The cumulative ack also
    // bounds data already in the TCP/relay path. Cover 575ms relay spikes plus ACK batching.
    if (ws.bufferedAmount > 640 || sequence - acknowledged >= 40) {
      skipped++;
      return;
    }
    const packet = new Uint8Array(4 + chunk.byteLength);
    new DataView(packet.buffer).setUint32(0, ++sequence);
    chunk.copyTo(packet.subarray(4));
    try { ws.send(packet); } catch { return fail('send'); }
    frames++;
    bytes += packet.length;
  }
  const onMessage = ({ data }) => {
    if (closed) return;
    if (!live && data === 'ready' && ws.protocol === PROTOCOL) {
      clearTimeout(timer);
      live = true;
      lastAck = lastSent = performance.now();
      heartbeat = setInterval(() => {
        if (performance.now() - lastAck > 3000) return fail('timeout');
        if (performance.now() - lastSent >= 1900) {
          try { ws.send('ping'); } catch { return fail('send'); }
          lastSent = performance.now();
        }
      }, 500);
      metrics = setInterval(stats, 5000);
      ready();
      return;
    }
    if (!live || typeof data !== 'string') return fail('protocol');
    if (data === 'pong') {
      if (sequence === acknowledged) lastAck = performance.now();
      return;
    }
    if (!/^ack [0-9]{1,10}$/.test(data)) return fail('protocol');
    const seq = Number(data.slice(4));
    if (seq <= acknowledged || seq > sequence) return fail('sequence');
    acknowledged = seq;
    lastAck = performance.now();
  };
  async function connect() {
    try {
      const support = await AudioEncoder.isConfigSupported(CONFIG);
      if (closed) return;
      if (!support.supported) return fail('codec');
      encoder = new AudioEncoder({ output: send, error: () => fail('codec') });
      encoder.configure(CONFIG);
      ws = new WebSocket(url.href, PROTOCOL);
      ws.onmessage = onMessage;
      ws.onclose = ws.onerror = () => fail('socket');
    } catch { fail('setup'); }
  }
  timer = setTimeout(() => fail('setup-timeout'), 4500);
  connect();
  return {
    close,
    push(pcm) {
      if (closed || !live) return;
      if (pcm.length !== 240) return fail('sample-size');
      block.set(pcm, queued);
      queued += pcm.length;
      if (queued < block.length) return;
      queued = 0;
      const timestamp = sample++ * 20000;
      if (encoder.encodeQueueSize >= 3) { skipped++; return; }
      let frame;
      try {
        frame = new AudioData({ format: 's16', sampleRate: 48000, numberOfFrames: 960,
          numberOfChannels: 1, timestamp, data: block });
        encoder.encode(frame);
      } catch { fail('codec'); } finally { frame?.close(); }
    },
  };
}
