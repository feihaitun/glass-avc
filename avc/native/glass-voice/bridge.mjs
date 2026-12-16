// Glass /fwd authenticates the owner, checks the forwarded port and rewrites Host.
// Only accept the matching browser origin. There is no token or audio in logs.
import { spawn } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';

const LOOPBACK = '127.0.0.1';
const PATH = '/avc-voice/v1';
const PROTOCOL = 'avc.opus.v1';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PACKET = 512;
// A recovering relay can flush the entire 40-packet sender window in one read.
// The real-time sink drops stale audio. This limiter is for sustained overrun.
const FRAME_MS = 1000 / 55;
const MAX_BURST = 48;
const READY_MS = 4000;
const IDLE_MS = 7500; // The client sends "ping" every two seconds, even in silence.
const usage = 'node bridge.mjs --port PORT --origin HTTPS_ORIGIN --sink ABSOLUTE_PATH [--test] [--dry-run]';

function options() {
  const { values: v } = parseArgs({ options: {
    port: { type: 'string' }, origin: { type: 'string' }, sink: { type: 'string' },
    test: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (v.help) return v;
  const origin = new URL(v.origin);
  const localTest = v.test && origin.protocol === 'http:' && origin.hostname === LOOPBACK;
  if (origin.origin !== v.origin || (!localTest && origin.protocol !== 'https:') || origin.port === '0') throw Error();
  if (!/^(0|[1-9]\d{0,4})$/.test(v.port) || +v.port > 65535 || (!v.test && +v.port === 0)) throw Error();
  if (!isAbsolute(v.sink) || !statSync(v.sink).isFile()) throw Error();
  accessSync(v.sink, constants.X_OK);
  return v;
}

function acceptKey(req, origin, port) {
  const headers = req.headersDistinct;
  const one = (name) => headers[name]?.length === 1 ? headers[name][0] : undefined;
  const key = one('sec-websocket-key');
  if (req.method !== 'GET' || req.url !== PATH || req.httpVersion !== '1.1' ||
      one('origin') !== origin || one('host') !== LOOPBACK + ':' + port ||
      !one('connection')?.toLowerCase().split(',').some(s => s.trim() === 'upgrade') ||
      one('upgrade')?.toLowerCase() !== 'websocket' || one('sec-websocket-version') !== '13' ||
      one('sec-websocket-protocol') !== PROTOCOL || headers['transfer-encoding'] || headers['content-length'] ||
      !key || Buffer.from(key, 'base64').length !== 16 || Buffer.from(key, 'base64').toString('base64') !== key) return;
  return createHash('sha1').update(key + GUID).digest('base64');
}

// Server replies are short text, pong or close frames, always <= 125 bytes.
function reply(opcode, payload) {
  const bytes = Buffer.from(payload);
  return Buffer.concat([Buffer.from([0x80 | opcode, bytes.length]), bytes]);
}

function closeCode(body) {
  if (body.length === 0) return 1000;
  if (body.length === 1) return 1002;
  const code = body.readUInt16BE();
  if (!(code >= 3000 && code <= 4999) && (code < 1000 || code > 1014 || [1004, 1005, 1006].includes(code))) return 1002;
  return isUtf8(body.subarray(2)) ? code : 1007;
}

function session(socket, config, released) {
  const child = spawn(config.sink, config.test ? ['--test'] : [], { stdio: ['pipe', 'pipe', 'ignore'] });
  const stats = { frames: 0, bytes: 0, acks: 0 };
  let closing = false, ready = false, previous, acknowledged, stdout = '', sinkStats;
  let lastActive = performance.now(), lastFrame = lastActive, credits = MAX_BURST;
  let controlWindow = lastActive, controls = 0;
  let tail = Buffer.alloc(0), terminate, kill;
  const watch = setInterval(() => {
    if (performance.now() - lastActive > (ready ? IDLE_MS : READY_MS)) finish(1008);
  }, 500);

  function finish(code) {
    if (closing) return;
    closing = true;
    clearInterval(watch);
    tail = Buffer.alloc(0);
    if (socket.writable) socket.end(reply(8, [code >> 8, code & 255]));
    else socket.destroy();
    socket.setTimeout(500, () => socket.destroy());
    // EOF lets the decoder dispose of its output and report test counters.
    child.stdin.end();
    terminate = setTimeout(() => child.kill('SIGTERM'), 500);
    kill = setTimeout(() => child.kill('SIGKILL'), 1500);
  }

  for (const stream of [child, child.stdin, child.stdout, socket]) stream.on('error', () => finish(1011));
  socket.on('end', () => finish(1000));
  socket.on('close', () => finish(1000));
  child.once('close', () => {
    finish(1011);
    clearTimeout(terminate);
    clearTimeout(kill);
    if (config.test) {
      if (sinkStats) console.log('SINK', JSON.stringify(sinkStats));
      console.log('STATS', JSON.stringify(stats));
    } else {
      // One aggregate per session. No samples, levels, identities or addresses.
      console.log('VOICE', JSON.stringify({ frames: stats.frames, bytes: stats.bytes,
        ready, decoded: sinkStats?.packets, rendered: sinkStats?.rendered,
        dropped: sinkStats?.dropped, underruns: sinkStats?.underruns, trimmedMs: sinkStats?.trimmedMs }));
    }
    released();
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (stdout.length + chunk.length > 1024) return finish(1011);
    stdout += chunk;
    let end;
    while ((end = stdout.indexOf('\n')) !== -1) {
      const line = stdout.slice(0, end);
      stdout = stdout.slice(end + 1);
      if (!ready && !closing && line === 'READY') {
        ready = true;
        lastActive = performance.now();
        socket.write(reply(1, 'ready'));
      } else if (line.startsWith('STATS ')) {
        try {
          const data = JSON.parse(line.slice(6));
          const fields = ['packets', 'samples', 'dropped', 'underruns', 'rendered', 'trimmedMs', 'peak'];
          sinkStats = Object.fromEntries(fields.filter(k => Number.isSafeInteger(data[k]) && data[k] >= 0).map(k => [k, data[k]]));
        } catch { finish(1011); }
      } else if (!closing) return finish(1011);
    }
  });

  function ack() {
    if (previous === acknowledged) return;
    socket.write(reply(1, 'ack ' + previous));
    acknowledged = previous;
    stats.acks++;
  }

  function consume(opcode, body) {
    const now = performance.now();
    if (opcode === 8) return finish(closeCode(body));
    if (!ready) return finish(1008);
    lastActive = now;
    if (opcode !== 2) {
      if (now - controlWindow >= 1000) { controlWindow = now; controls = 0; }
      if (++controls > 8) return finish(1008);
      if (opcode === 9) socket.write(reply(10, body));
      else if (opcode === 1 && body.equals(Buffer.from('ping'))) {
        // Flush a partial group if a muted source has stopped producing packets.
        ack();
        socket.write(reply(1, 'pong'));
      }
      else if (opcode !== 10) finish(1003);
      return;
    }
    const seq = body.readUInt32BE();
    // Allow gaps (silence suppression) and uint32 wrap, never stale audio.
    if (previous !== undefined && ((seq - previous) | 0) <= 0) return finish(1008);
    previous = seq;
    credits = Math.min(MAX_BURST, credits + (now - lastFrame) / FRAME_MS);
    lastFrame = now;
    if (credits < 1 || child.stdin.writableLength > 2048) return finish(1013);
    credits--;
    // Replace the last two bytes of the sequence with the sink's length prefix.
    body.writeUInt16BE(body.length - 4, 2);
    if (!child.stdin.write(body.subarray(2))) return finish(1013);
    stats.frames++;
    stats.bytes += body.length - 4;
    if (stats.frames === 1 || stats.frames % 5 === 0) ack();
  }

  // RFC 6455 subset. One packet per masked, unfragmented message. TCP itself
  // can split at any byte or coalesce many messages. Never trust a size hint.
  socket.on('data', (chunk) => {
    if (closing) return;
    if (chunk.length > 16 * 1024) return finish(1013);
    let bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    while (bytes.length >= 2 && !closing) {
      const opcode = bytes[0] & 15;
      if ((bytes[0] & 0xf0) !== 0x80 || !(bytes[1] & 0x80) || ![1, 2, 8, 9, 10].includes(opcode)) return finish(1002);
      let n = bytes[1] & 127;
      if (n === 127 || (opcode !== 2 && n > 125)) return finish(1002);
      const header = n === 126 ? 4 : 2;
      if (bytes.length < header) break;
      if (n === 126) {
        n = bytes.readUInt16BE(2);
        if (n < 126) return finish(1002);
      }
      if (opcode === 2 && (n < 5 || n > 4 + MAX_PACKET)) return finish(1009);
      if (bytes.length < header + 4 + n) break;
      if (socket.writableLength > 2048) return finish(1013);
      const body = bytes.subarray(header + 4, header + 4 + n);
      for (let i = 0; i < n; i++) body[i] ^= bytes[header + (i & 3)];
      consume(opcode, body);
      bytes = bytes.subarray(header + 4 + n);
    }
    if (!closing) tail = Buffer.from(bytes);
  });
  return () => finish(1001);
}

function serve(config) {
  let stop, stopping = false;
  const server = createServer({
    maxHeaderSize: 8192, headersTimeout: 4000, requestTimeout: 5000, connectionsCheckingInterval: 1000,
  }, (req, res) => {
    res.writeHead(404, { Connection: 'close' }).end();
  });
  server.maxConnections = 8;
  server.on('clientError', (_, socket) => socket.destroy());
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const key = acceptKey(req, config.origin, socket.localPort);
    if (!key || head.length || stop) {
      const code = key && stop ? '409 Conflict' : '403 Forbidden';
      socket.end('HTTP/1.1 ' + code + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.setTimeout(500, () => socket.destroy());
      return;
    }
    socket.setNoDelay(true);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + key + '\r\nSec-WebSocket-Protocol: ' + PROTOCOL + '\r\n\r\n');
    stop = session(socket, config, () => { stop = undefined; });
  });
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    server.close();
    server.closeAllConnections();
    stop?.();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  server.on('error', () => {
    console.error('Voice bridge unavailable');
    process.exitCode = 1;
    shutdown();
  });
  server.listen(Number(config.port), LOOPBACK, () => console.log('LISTEN', server.address().port));
}

try {
  const config = options();
  if (config.help) console.log(usage);
  else if (config['dry-run']) console.log('OK    voice bridge configuration');
  else serve(config);
} catch {
  console.error(usage);
  process.exitCode = 2;
}
