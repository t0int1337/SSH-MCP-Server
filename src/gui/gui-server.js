import { randomBytes, timingSafeEqual } from 'crypto';
import { readFile } from 'fs/promises';
import { createServer } from 'http';
import { spawn } from 'child_process';
import { dirname, extname, resolve } from 'path';
import { fileURLToPath } from 'url';

const UI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../ui');
const CONTENT_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

function json(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

function tokenMatches(header, token) {
  if (!header?.startsWith('Bearer ')) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Request body is too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Request body must be valid JSON');
  }
}

function openBrowser(url) {
  const options = { detached: true, stdio: 'ignore', windowsHide: true };
  let child;
  if (process.platform === 'win32') {
    child = spawn('cmd', ['/c', 'start', '', url], options);
  } else if (process.platform === 'darwin') {
    child = spawn('open', [url], options);
  } else {
    child = spawn('xdg-open', [url], options);
  }
  child.on('error', () => {});
  child.unref();
}

function localHostHeaderIsValid(hostHeader) {
  const hostname = String(hostHeader || '').split(':')[0].toLowerCase();
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

function detailedError(error) {
  const cause = error?.cause?.message;
  return cause ? `${error.message}: ${cause}` : error.message;
}

export async function startGuiServer({ registry, connections, inventory, port = 0, launchBrowser = true } = {}) {
  await registry.initialize();
  // Only trusted, enabled profiles can be reached without the user's confirmation.
  const collectInBackground = async (name) => {
    if (!inventory) return false;
    const profile = (await registry.listForAdmin()).find((item) => item.name === name);
    if (!profile?.enabled || !profile.hostFingerprint) return false;
    inventory.start([name]);
    return true;
  };

  const token = randomBytes(32).toString('base64url');

  const server = createServer(async (request, response) => {
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Frame-Options', 'DENY');

    if (!localHostHeaderIsValid(request.headers.host)) {
      response.writeHead(403).end('Forbidden');
      return;
    }

    const url = new URL(request.url || '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/api/')) {
      if (!tokenMatches(request.headers.authorization, token)) {
        json(response, 401, { error: 'Unauthorized' });
        return;
      }

      try {
        if (request.method === 'GET' && url.pathname === '/api/servers') {
          json(response, 200, { servers: await registry.listForAdmin(), dataDir: registry.dataDir });
          return;
        }

        if (request.method === 'POST' && url.pathname === '/api/servers') {
          const body = await readJson(request);
          const name = await registry.save(body, { originalName: body.originalName });
          connections.disconnect(body.originalName || name);
          if (inventory && body.originalName && body.originalName !== name) inventory.rename(body.originalName, name);
          json(response, 200, { name, collecting: await collectInBackground(name) });
          return;
        }

        if (inventory && request.method === 'GET' && url.pathname === '/api/inventory') {
          json(response, 200, { records: inventory.list(), activity: inventory.status() });
          return;
        }

        if (inventory && request.method === 'POST' && url.pathname === '/api/inventory/collect') {
          const body = await readJson(request);
          if (body.speedTest !== undefined && typeof body.speedTest !== 'boolean') throw new Error('speedTest must be a boolean');
          const enabled = (await registry.listForAdmin()).filter((item) => item.enabled).map((item) => item.name);
          const servers = body.servers ?? enabled;
          if (!Array.isArray(servers) || servers.some((name) => !enabled.includes(name))) throw new Error('servers must list enabled profiles');
          inventory.start(servers, { speedTest: body.speedTest });
          json(response, 202, { servers });
          return;
        }

        const match = url.pathname.match(/^\/api\/servers\/([^/]+)(?:\/(test|fingerprint))?$/);
        if (match) {
          const name = decodeURIComponent(match[1]);
          const action = match[2];
          if (request.method === 'DELETE' && !action) {
            connections.disconnect(name);
            await registry.remove(name);
            inventory?.forget(name);
            json(response, 200, { ok: true });
            return;
          }
          if (request.method === 'POST' && action === 'test') {
            connections.disconnect(name);
            const fingerprint = await connections.testConnection(name, { trustOnFirstUse: true });
            json(response, 200, { ok: true, fingerprint, collecting: await collectInBackground(name) });
            return;
          }
          if (request.method === 'DELETE' && action === 'fingerprint') {
            connections.disconnect(name);
            await registry.setHostFingerprint(name, null);
            json(response, 200, { ok: true });
            return;
          }
        }

        json(response, 404, { error: 'Not found' });
      } catch (error) {
        json(response, 400, { error: detailedError(error) });
      }
      return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405).end('Method not allowed');
      return;
    }

    const staticFiles = {
      '/': 'index.html',
      '/app.js': 'app.js',
      '/inventory.js': 'inventory.js',
      '/styles.css': 'styles.css',
    };
    const filename = staticFiles[url.pathname];
    if (!filename) {
      response.writeHead(404).end('Not found');
      return;
    }
    try {
      const content = await readFile(resolve(UI_DIR, filename));
      response.writeHead(200, {
        'Content-Type': CONTENT_TYPES[extname(filename)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      if (request.method === 'HEAD') response.end();
      else response.end(content);
    } catch {
      response.writeHead(500).end('GUI asset unavailable');
    }
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, '127.0.0.1', resolvePromise);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const launchUrl = `${baseUrl}/#token=${encodeURIComponent(token)}`;
  console.log(`SSH MCP Server GUI: ${launchUrl}`);
  console.log(`Registry: ${registry.dataDir}`);
  if (launchBrowser) openBrowser(launchUrl);

  server.on('close', () => connections.close());
  return { server, url: launchUrl };
}
