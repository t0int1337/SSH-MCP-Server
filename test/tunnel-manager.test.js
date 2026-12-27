import assert from 'node:assert/strict';
import { createConnection, createServer } from 'node:net';
import test from 'node:test';
import { Duplex } from 'node:stream';
import { once } from 'node:events';
import { TunnelManager } from '../src/tunnels/tunnel-manager.js';

test('configured idle timeout tears down the client and SSH channel', { timeout: 3000 }, async (t) => {
  let upstream;
  const tunnels = new TunnelManager({ connections: {
    forwardOut: async () => {
      upstream = new Duplex({ read() {}, write(chunk, encoding, done) { done(); } });
      return upstream;
    },
  } });
  t.after(() => tunnels.close());
  const tunnel = await tunnels.open('alpha', { bindPort: 0, destinationHost: '127.0.0.1', destinationPort: 1080, idleTimeoutMs: 60 });
  const socket = createConnection({ host: '127.0.0.1', port: tunnel.bindPort });
  t.after(() => socket.destroy());
  await once(socket, 'close');
  assert.equal(upstream.destroyed, true);
});

test('closing a local client destroys a half-open SSH channel', { timeout: 3000 }, async (t) => {
  let upstream;
  let resolveForwarded;
  const forwarded = new Promise((resolve) => { resolveForwarded = resolve; });
  const tunnels = new TunnelManager({ connections: {
    forwardOut: async () => {
      upstream = new Duplex({ allowHalfOpen: true, read() {}, write(chunk, encoding, done) { done(); } });
      resolveForwarded();
      return upstream;
    },
  } });
  t.after(() => tunnels.close());
  const tunnel = await tunnels.open('alpha', { bindPort: 0, destinationHost: '127.0.0.1', destinationPort: 1080 });
  const socket = createConnection({ host: '127.0.0.1', port: tunnel.bindPort });
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  await forwarded;
  const closed = once(upstream, 'close');
  socket.destroy();
  await closed;
  assert.equal(upstream.destroyed, true);
});

test('closing a tunnel destroys active clients and upstream channels', { timeout: 3000 }, async (t) => {
  let upstream;
  let resolveForwarded;
  const forwarded = new Promise((resolve) => { resolveForwarded = resolve; });
  const tunnels = new TunnelManager({ connections: {
    forwardOut: async () => {
      upstream = new Duplex({ allowHalfOpen: true, read() {}, write(chunk, encoding, done) { done(); } });
      resolveForwarded();
      return upstream;
    },
  } });
  t.after(() => tunnels.close());
  const tunnel = await tunnels.open('alpha', { bindPort: 0, destinationHost: '127.0.0.1', destinationPort: 1080 });
  const socket = createConnection({ host: '127.0.0.1', port: tunnel.bindPort });
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  await forwarded;
  const closed = once(upstream, 'close');
  await tunnels.closeTunnel(tunnel.id);
  await closed;
  assert.equal(upstream.destroyed, true);
});

function listen(server) {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => resolvePromise(server.address().port));
  });
}

test('local tunnel forwards bytes and reports lifecycle state', async (t) => {
  const echo = createServer((socket) => socket.pipe(socket));
  const echoPort = await listen(echo);
  const connections = {
    forwardOut: async (server, host, port) => createConnection({ host, port }),
  };
  const tunnels = new TunnelManager({ connections });
  t.after(async () => {
    await tunnels.close();
    await new Promise((resolvePromise) => echo.close(resolvePromise));
  });
  const tunnel = await tunnels.open('alpha', { type: 'local', bindHost: '127.0.0.1', bindPort: 0, destinationHost: '127.0.0.1', destinationPort: echoPort });
  const reply = await new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection({ host: '127.0.0.1', port: tunnel.bindPort }, () => socket.write('hello'));
    socket.once('data', (data) => { socket.end(); resolvePromise(data.toString()); });
    socket.once('error', rejectPromise);
  });
  assert.equal(reply, 'hello');
  assert.equal(tunnels.list()[0].connections, 1);
  assert.equal((await tunnels.closeTunnel(tunnel.id)).closed, true);
});

test('dynamic tunnel implements SOCKS5 CONNECT', async (t) => {
  const echo = createServer((socket) => socket.pipe(socket));
  const echoPort = await listen(echo);
  const tunnels = new TunnelManager({
    connections: { forwardOut: async (server, host, port) => createConnection({ host, port }) },
  });
  t.after(async () => {
    await tunnels.close();
    await new Promise((resolvePromise) => echo.close(resolvePromise));
  });
  const tunnel = await tunnels.open('alpha', { type: 'dynamic', bindHost: '127.0.0.1', bindPort: 0 });
  const socket = createConnection({ host: '127.0.0.1', port: tunnel.bindPort });
  await new Promise((resolvePromise) => socket.once('connect', resolvePromise));
  socket.write(Buffer.from([5, 1, 0]));
  assert.deepEqual(Buffer.from((await new Promise((resolvePromise) => socket.once('data', resolvePromise))).subarray(0, 2)), Buffer.from([5, 0]));
  const request = Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, echoPort >> 8, echoPort & 255]);
  socket.write(request);
  const connected = await new Promise((resolvePromise) => socket.once('data', resolvePromise));
  assert.equal(connected[1], 0);
  socket.write('socks-ok');
  const reply = await new Promise((resolvePromise) => socket.once('data', resolvePromise));
  assert.equal(reply.toString(), 'socks-ok');
  socket.end();
});
