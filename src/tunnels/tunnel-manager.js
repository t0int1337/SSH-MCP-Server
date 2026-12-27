import { randomUUID } from 'crypto';
import { createConnection, createServer } from 'net';

function port(value, fallback = 0) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) throw new Error('Port must be between 0 and 65535');
  return parsed;
}

function host(value, fallback) {
  const result = String(value || fallback || '').trim();
  if (!result || result.length > 255) throw new Error('Host is required');
  return result;
}

function milliseconds(value, fallback) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 3_600_000) throw new Error('Timeout must be between 0 and 3600000 milliseconds');
  return parsed;
}

function listen(server, bindPort, bindHost) {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(bindPort, bindHost, () => {
      server.off('error', rejectPromise);
      resolvePromise(server.address());
    });
  });
}

function createReader(socket) {
  let buffered = Buffer.alloc(0);
  const waiters = [];
  const drain = () => {
    while (waiters.length && buffered.length >= waiters[0].length) {
      const { length, resolve } = waiters.shift();
      const result = buffered.subarray(0, length);
      buffered = buffered.subarray(length);
      resolve(result);
    }
  };
  const onData = (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    drain();
  };
  socket.on('data', onData);
  socket.once('close', () => {
    while (waiters.length) waiters.shift().reject(new Error('SOCKS client disconnected'));
  });
  const read = (length) => new Promise((resolve, reject) => {
    waiters.push({ length, resolve, reject });
    drain();
  });
  read.detach = () => {
    socket.off('data', onData);
    const remainder = buffered;
    buffered = Buffer.alloc(0);
    return remainder;
  };
  return read;
}

async function socksDestination(socket) {
  const read = createReader(socket);
  const hello = await read(2);
  if (hello[0] !== 5) throw new Error('Only SOCKS5 is supported');
  await read(hello[1]);
  socket.write(Buffer.from([5, 0]));
  const request = await read(4);
  if (request[0] !== 5 || request[1] !== 1) throw new Error('Only SOCKS5 CONNECT is supported');
  let destinationHost;
  if (request[3] === 1) destinationHost = Array.from(await read(4)).join('.');
  else if (request[3] === 3) destinationHost = (await read((await read(1))[0])).toString('utf8');
  else if (request[3] === 4) {
    const raw = await read(16);
    destinationHost = Array.from({ length: 8 }, (_, index) => raw.readUInt16BE(index * 2).toString(16)).join(':');
  } else throw new Error('Unsupported SOCKS5 address type');
  const destinationPort = (await read(2)).readUInt16BE(0);
  return { destinationHost, destinationPort, remainder: read.detach() };
}

export class TunnelManager {
  constructor({ connections }) {
    this.connections = connections;
    this.tunnels = new Map();
  }

  async open(server, options = {}) {
    const type = String(options.type || 'local');
    if (!['local', 'remote', 'dynamic'].includes(type)) throw new Error('Tunnel type must be local, remote, or dynamic');
    const id = randomUUID();
    const bindHost = host(options.bindHost, type === 'remote' ? '127.0.0.1' : '127.0.0.1');
    const bindPort = port(options.bindPort, 0);
    const tunnel = {
      id,
      server,
      type,
      bindHost,
      bindPort,
      destinationHost: options.destinationHost ? host(options.destinationHost) : undefined,
      destinationPort: options.destinationPort === undefined ? undefined : port(options.destinationPort),
      idleTimeoutMs: milliseconds(options.idleTimeoutMs, 0),
      keepAliveDelayMs: milliseconds(options.keepAliveDelayMs, 30000),
      createdAt: new Date().toISOString(),
      connections: 0,
      errors: 0,
      close: null,
    };
    if (type !== 'dynamic' && (!tunnel.destinationHost || !tunnel.destinationPort)) {
      throw new Error('destinationHost and destinationPort are required for local and remote tunnels');
    }

    if (type === 'remote') await this.#openRemote(tunnel);
    else await this.#openLocal(tunnel);
    this.tunnels.set(id, tunnel);
    return this.#summary(tunnel);
  }

  async #openLocal(tunnel) {
    const sockets = new Set();
    const listener = createServer(async (socket) => {
      tunnel.connections += 1;
      sockets.add(socket);
      socket.setNoDelay(true);
      socket.setKeepAlive(true, tunnel.keepAliveDelayMs);
      let remote;
      const cleanup = () => {
        sockets.delete(socket);
        socket.destroy();
        remote?.destroy();
      };
      socket.once('close', cleanup);
      socket.once('error', cleanup);
      if (tunnel.idleTimeoutMs > 0) socket.setTimeout(tunnel.idleTimeoutMs, cleanup);
      try {
        let destinationHost = tunnel.destinationHost;
        let destinationPort = tunnel.destinationPort;
        let remainder = Buffer.alloc(0);
        if (tunnel.type === 'dynamic') ({ destinationHost, destinationPort, remainder } = await socksDestination(socket));
        remote = await this.connections.forwardOut(tunnel.server, destinationHost, destinationPort, {
          sourceHost: socket.localAddress || '127.0.0.1',
          sourcePort: socket.localPort || 0,
        });
        remote.once('close', cleanup);
        remote.once('error', cleanup);
        if (socket.destroyed) {
          remote.destroy();
          return;
        }
        if (tunnel.type === 'dynamic') socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        if (remainder.length) remote.write(remainder);
        socket.pipe(remote).pipe(socket);
      } catch {
        tunnel.errors += 1;
        if (tunnel.type === 'dynamic' && !socket.destroyed) socket.write(Buffer.from([5, 1, 0, 1, 0, 0, 0, 0, 0, 0]));
        cleanup();
      }
    });
    const address = await listen(listener, tunnel.bindPort, tunnel.bindHost);
    tunnel.bindPort = address.port;
    tunnel.close = () => new Promise((resolvePromise) => {
      listener.close(() => resolvePromise());
      for (const socket of sockets) socket.destroy();
    });
  }

  async #openRemote(tunnel) {
    const remote = await this.connections.requestRemoteForward(
      tunnel.server,
      tunnel.bindHost,
      tunnel.bindPort,
      ({ accept, reject }) => {
        const local = createConnection({ host: tunnel.destinationHost, port: tunnel.destinationPort });
        local.once('connect', () => {
          tunnel.connections += 1;
          const channel = accept();
          local.pipe(channel).pipe(local);
        });
        local.once('error', () => {
          tunnel.errors += 1;
          reject();
        });
      },
    );
    tunnel.bindPort = remote.port;
    tunnel.close = remote.close;
  }

  #summary(tunnel) {
    return {
      id: tunnel.id,
      server: tunnel.server,
      type: tunnel.type,
      bindHost: tunnel.bindHost,
      bindPort: tunnel.bindPort,
      destinationHost: tunnel.destinationHost,
      destinationPort: tunnel.destinationPort,
      createdAt: tunnel.createdAt,
      connections: tunnel.connections,
      errors: tunnel.errors,
      idleTimeoutMs: tunnel.idleTimeoutMs,
      keepAliveDelayMs: tunnel.keepAliveDelayMs,
    };
  }

  list() {
    return Array.from(this.tunnels.values(), (tunnel) => this.#summary(tunnel));
  }

  async closeTunnel(id) {
    const tunnel = this.tunnels.get(id);
    if (!tunnel) throw new Error(`Unknown tunnel: ${id}`);
    this.tunnels.delete(id);
    await tunnel.close?.();
    return { ...this.#summary(tunnel), closed: true };
  }

  async close() {
    await Promise.allSettled(Array.from(this.tunnels.values(), (tunnel) => tunnel.close?.()));
    this.tunnels.clear();
  }
}
