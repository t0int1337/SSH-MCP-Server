import { lstat, readdir, rm } from 'fs/promises';
import { join, relative, resolve, sep } from 'path';
import { posix } from 'path';

function globRegex(pattern) {
  const escaped = String(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('**', '\u0000').replaceAll('*', '[^/]*').replaceAll('?', '[^/]').replaceAll('\u0000', '.*');
  return new RegExp(`^${escaped}$`);
}

function matcher(patterns = []) {
  const regexes = patterns.map(globRegex);
  return (path) => regexes.some((regex) => regex.test(path));
}

function remoteJoin(root, child) {
  return root === '/' ? `/${child}` : posix.join(root, child);
}

async function localManifest(root, excluded) {
  const result = new Map();
  const walk = async (directory, prefix = '') => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (excluded(rel)) continue;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute, rel);
      else if (entry.isFile()) {
        const details = await lstat(absolute);
        result.set(rel, { path: absolute, size: details.size, mtimeMs: details.mtimeMs });
      }
    }
  };
  await walk(root);
  return result;
}

async function remoteManifest(connections, server, root, excluded, timeout) {
  const result = new Map();
  const walk = async (directory, prefix = '') => {
    const entries = await connections.listFiles(server, directory, { timeout });
    for (const entry of entries) {
      if (entry.filename === '.' || entry.filename === '..') continue;
      const rel = prefix ? `${prefix}/${entry.filename}` : entry.filename;
      if (excluded(rel)) continue;
      const attrs = entry.attrs;
      if (attrs.isDirectory()) await walk(remoteJoin(directory, entry.filename), rel);
      else if (attrs.isFile()) result.set(rel, {
        path: remoteJoin(directory, entry.filename),
        size: attrs.size,
        mtimeMs: (attrs.mtime || 0) * 1000,
      });
    }
  };
  await walk(root);
  return result;
}

function changed(source, destination) {
  if (!destination || source.size !== destination.size) return true;
  return Math.abs(source.mtimeMs - destination.mtimeMs) > 2_000;
}

function plan(source, destination, deleteExtra) {
  const transfer = [];
  const unchanged = [];
  for (const [path, details] of source) {
    if (changed(details, destination.get(path))) transfer.push(path);
    else unchanged.push(path);
  }
  const remove = deleteExtra ? [...destination.keys()].filter((path) => !source.has(path)) : [];
  return { transfer, remove, unchanged };
}

// Checking a hash starts a process on the server, which is not worth it for small files.
const VERIFY_BYTES = 8 * 1024 * 1024;
const PARALLEL_FILES = 4;

async function forEachParallel(items, operation) {
  let next = 0;
  let failure;
  await Promise.all(Array.from({ length: Math.min(PARALLEL_FILES, items.length) }, async () => {
    while (!failure && next < items.length) {
      try {
        await operation(items[next++]);
      } catch (error) {
        failure ||= error;
      }
    }
  }));
  if (failure) throw failure;
}

export class SyncManager {
  constructor({ connections, transfers = connections }) {
    this.connections = connections;
    this.transfers = transfers;
  }

  async push(server, localPath, remotePath, options = {}) {
    const root = resolve(localPath);
    const details = await lstat(root).catch(() => null);
    if (!details?.isDirectory()) throw new Error('localPath must be an existing directory');
    const excluded = matcher(options.exclude || []);
    const timeout = options.timeout || 300_000;
    const transferOptions = { createDirs: true, timeout: options.timeout, preserveTime: true };
    const local = await localManifest(root, excluded);
    let remote;
    try {
      const details = await this.connections.statFile(server, remotePath, { timeout });
      if (details.type !== 'directory') throw new Error('remotePath must be a directory');
      remote = await remoteManifest(this.connections, server, remotePath, excluded, timeout);
    } catch (error) {
      if (/must be a directory/.test(error.message)) throw error;
      remote = new Map();
      if (!options.dryRun) await this.connections.makeDirectory(server, remotePath, { recursive: true, timeout });
    }
    const changes = plan(local, remote, Boolean(options.delete));
    if (!options.dryRun) {
      await forEachParallel(changes.transfer, (path) => this.transfers.upload(server, local.get(path).path, remoteJoin(remotePath, path), {
        ...transferOptions, verify: local.get(path).size >= VERIFY_BYTES,
      }));
      for (const path of changes.remove.sort((a, b) => b.length - a.length)) {
        await this.connections.removePath(server, remoteJoin(remotePath, path), { recursive: false, timeout });
      }
    }
    return { direction: 'push', server, localPath: root, remotePath, dryRun: Boolean(options.dryRun), ...changes };
  }

  async pull(server, remotePath, localPath, options = {}) {
    const root = resolve(localPath);
    const excluded = matcher(options.exclude || []);
    const timeout = options.timeout || 300_000;
    const transferOptions = { createDirs: true, timeout: options.timeout, preserveTime: true };
    const remoteDetails = await this.connections.statFile(server, remotePath, { timeout });
    if (remoteDetails.type !== 'directory') throw new Error('remotePath must be a directory');
    const remote = await remoteManifest(this.connections, server, remotePath, excluded, timeout);
    let local = new Map();
    const existing = await lstat(root).catch(() => null);
    if (existing) {
      if (!existing.isDirectory()) throw new Error('localPath must be a directory');
      local = await localManifest(root, excluded);
    }
    const changes = plan(remote, local, Boolean(options.delete));
    if (!options.dryRun) {
      await forEachParallel(changes.transfer, (path) => this.transfers.download(server, remote.get(path).path, join(root, ...path.split('/')), {
        ...transferOptions, verify: remote.get(path).size >= VERIFY_BYTES,
      }));
      for (const path of changes.remove.sort((a, b) => b.length - a.length)) {
        const target = resolve(root, ...path.split('/'));
        if (relative(root, target).startsWith(`..${sep}`)) throw new Error('Refusing to delete outside sync root');
        await rm(target, { force: true });
      }
    }
    return { direction: 'pull', server, remotePath, localPath: root, dryRun: Boolean(options.dryRun), ...changes };
  }
}
