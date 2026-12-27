import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { constants } from 'fs';
import {
  access,
  chmod,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from 'fs/promises';
import { homedir, platform } from 'os';
import { dirname, join, resolve } from 'path';

const REGISTRY_VERSION = 1;
const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;
const DEFAULT_SETTINGS = Object.freeze({
  readyTimeout: 20_000,
  commandTimeout: 120_000,
  keepaliveInterval: 10_000,
  keepaliveCountMax: 3,
  idleTimeout: 300_000,
  maxOutputBytes: 8 * 1024 * 1024,
  maxConcurrentOperations: 4,
  compression: false,
});

export function getDefaultDataDir() {
  if (process.env.SSH_MCP_DATA_DIR) {
    return resolve(process.env.SSH_MCP_DATA_DIR);
  }

  if (platform() === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'ssh-mcp-server');
  }

  if (platform() === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'ssh-mcp-server');
  }

  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'ssh-mcp-server');
}

function integerSetting(value, fallback, minimum, maximum) {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`Expected an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function normalizeFingerprint(value) {
  const fingerprint = String(value || '').trim();
  if (!fingerprint) return null;
  if (!/^SHA256:[A-Za-z0-9+/]{20,}$/.test(fingerprint)) {
    throw new Error('Host fingerprint must use the SHA256:base64 format');
  }
  return fingerprint.replace(/=+$/, '');
}

function normalizeProfileInput(input) {
  const name = String(input.name || '').trim();
  if (!NAME_PATTERN.test(name)) {
    throw new Error('Server name must start with a lowercase letter and use only lowercase letters, numbers, _ or -');
  }

  const host = String(input.host || '').trim();
  const username = String(input.username || '').trim();
  if (!host) throw new Error('Host is required');
  if (!username) throw new Error('Username is required');

  const port = integerSetting(input.port, 22, 1, 65_535);
  const authType = String(input.authType || input.auth?.type || 'agent');
  if (!['agent', 'password', 'privateKey'].includes(authType)) {
    throw new Error('Authentication type must be agent, password, or privateKey');
  }

  const privateKeyPath = String(input.privateKeyPath || input.auth?.privateKeyPath || '').trim();
  if (authType === 'privateKey' && !privateKeyPath) {
    throw new Error('Private key path is required for private-key authentication');
  }

  const tags = Array.isArray(input.tags)
    ? input.tags.map((tag) => String(tag).trim()).filter(Boolean).slice(0, 20)
    : String(input.tags || '').split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 20);

  const jumpHost = String(input.jumpHost || '').trim() || null;
  if (jumpHost && !NAME_PATTERN.test(jumpHost)) {
    throw new Error('Jump host must be the name of a configured server profile');
  }
  if (jumpHost === name) throw new Error('A server cannot use itself as its jump host');

  const settingsInput = input.settings || {};
  const settings = {
    readyTimeout: integerSetting(settingsInput.readyTimeout, DEFAULT_SETTINGS.readyTimeout, 5_000, 120_000),
    commandTimeout: integerSetting(settingsInput.commandTimeout, DEFAULT_SETTINGS.commandTimeout, 1_000, 3_600_000),
    keepaliveInterval: integerSetting(settingsInput.keepaliveInterval, DEFAULT_SETTINGS.keepaliveInterval, 0, 60_000),
    keepaliveCountMax: integerSetting(settingsInput.keepaliveCountMax, DEFAULT_SETTINGS.keepaliveCountMax, 1, 10),
    idleTimeout: integerSetting(settingsInput.idleTimeout, DEFAULT_SETTINGS.idleTimeout, 0, 3_600_000),
    maxOutputBytes: integerSetting(settingsInput.maxOutputBytes, DEFAULT_SETTINGS.maxOutputBytes, 65_536, 20 * 1024 * 1024),
    maxConcurrentOperations: integerSetting(settingsInput.maxConcurrentOperations, DEFAULT_SETTINGS.maxConcurrentOperations, 1, 16),
    compression: Boolean(settingsInput.compression),
  };

  return {
    name,
    description: String(input.description || '').trim().slice(0, 500),
    tags,
    host,
    port,
    username,
    enabled: input.enabled !== false,
    jumpHost,
    hostFingerprint: normalizeFingerprint(input.hostFingerprint),
    authType,
    privateKeyPath,
    password: input.password,
    passphrase: input.passphrase,
    settings,
  };
}

export class ServerRegistry {
  constructor({ dataDir = getDefaultDataDir() } = {}) {
    this.dataDir = resolve(dataDir);
    this.registryPath = join(this.dataDir, 'servers.json');
    this.keyPath = join(this.dataDir, 'master.key');
    this.key = null;
    this.initializing = null;
    this.writeQueue = Promise.resolve();
  }

  async initialize() {
    if (!this.initializing) {
      this.initializing = this.#initialize();
    }
    return this.initializing;
  }

  async #initialize() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    try {
      await chmod(this.dataDir, 0o700);
    } catch {
      // Windows does not apply POSIX modes.
    }

    try {
      const keyText = await readFile(this.keyPath, 'utf8');
      const key = Buffer.from(keyText.trim(), 'base64');
      if (key.length !== 32) throw new Error('Invalid key length');
      this.key = key;
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') {
        throw new Error(`Unable to read the credential key: ${error.message}`);
      }
      await this.#createKey();
    }

    try {
      await access(this.registryPath, constants.F_OK);
    } catch {
      await this.#writeRaw({ version: REGISTRY_VERSION, servers: [] });
    }
  }

  async #createKey() {
    const key = randomBytes(32);
    try {
      const handle = await open(this.keyPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${key.toString('base64')}\n`, 'utf8');
      } finally {
        await handle.close();
      }
      this.key = key;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = Buffer.from((await readFile(this.keyPath, 'utf8')).trim(), 'base64');
      if (existing.length !== 32) throw new Error('Credential key is invalid');
      this.key = existing;
    }
  }

  async #readRaw() {
    await this.initialize();
    let parsed;
    try {
      parsed = JSON.parse(await readFile(this.registryPath, 'utf8'));
    } catch (error) {
      throw new Error(`Unable to read the server registry: ${error.message}`);
    }
    if (parsed.version !== REGISTRY_VERSION || !Array.isArray(parsed.servers)) {
      throw new Error('Unsupported or invalid server registry format');
    }
    return parsed;
  }

  async #writeRaw(data) {
    await mkdir(dirname(this.registryPath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.registryPath}.${process.pid}.${Date.now()}.tmp`;
    const handle = await open(temporaryPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
    } finally {
      await handle.close();
    }
    try {
      await rename(temporaryPath, this.registryPath);
    } catch (error) {
      await unlink(temporaryPath).catch(() => {});
      throw error;
    }
  }

  #encrypt(value) {
    if (value === undefined || value === null || value === '') return null;
    if (!this.key) throw new Error('Credential key is not initialized');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
  }

  #decrypt(value) {
    if (!value) return undefined;
    if (!this.key) throw new Error('Credential key is not initialized');
    const [version, ivText, tagText, encryptedText] = String(value).split(':');
    if (version !== 'v1' || !ivText || !tagText || encryptedText === undefined) {
      throw new Error('Encrypted credential has an invalid format');
    }
    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(ivText, 'base64'));
    decipher.setAuthTag(Buffer.from(tagText, 'base64'));
    return Buffer.concat([
      decipher.update(Buffer.from(encryptedText, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  }

  async listPublic() {
    const data = await this.#readRaw();
    return data.servers
      .filter((profile) => profile.enabled)
      .map((profile) => ({
        name: profile.name,
        description: profile.description,
        tags: profile.tags,
        ...(profile.jumpHost ? { jumpHost: profile.jumpHost } : {}),
      }));
  }

  async listForAdmin() {
    const data = await this.#readRaw();
    return data.servers.map((profile) => ({
      name: profile.name,
      description: profile.description,
      tags: profile.tags,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      enabled: profile.enabled,
      jumpHost: profile.jumpHost || '',
      hostFingerprint: profile.hostFingerprint,
      authType: profile.auth.type,
      privateKeyPath: profile.auth.privateKeyPath || '',
      hasPassword: Boolean(profile.auth.password),
      hasPassphrase: Boolean(profile.auth.passphrase),
      settings: { ...DEFAULT_SETTINGS, ...profile.settings },
    }));
  }

  async get(name) {
    const data = await this.#readRaw();
    const profile = data.servers.find((item) => item.name === name);
    if (!profile) throw new Error(`Unknown server: ${name}`);
    return {
      ...profile,
      settings: { ...DEFAULT_SETTINGS, ...profile.settings },
      auth: {
        type: profile.auth.type,
        privateKeyPath: profile.auth.privateKeyPath,
        password: this.#decrypt(profile.auth.password),
        passphrase: this.#decrypt(profile.auth.passphrase),
      },
    };
  }

  async save(input, { originalName } = {}) {
    const normalized = normalizeProfileInput(input);
    const operation = async () => {
      const data = await this.#readRaw();
      const lookupName = originalName || normalized.name;
      const existingIndex = data.servers.findIndex((profile) => profile.name === lookupName);
      const duplicate = data.servers.some((profile, index) => profile.name === normalized.name && index !== existingIndex);
      if (duplicate) throw new Error(`A server named "${normalized.name}" already exists`);

      const existing = existingIndex >= 0 ? data.servers[existingIndex] : null;
      const sameAuthType = existing?.auth?.type === normalized.authType;
      let password = normalized.password
        ? this.#encrypt(normalized.password)
        : sameAuthType ? existing.auth.password : null;
      let passphrase = normalized.passphrase
        ? this.#encrypt(normalized.passphrase)
        : sameAuthType ? existing.auth.passphrase : null;

      if (normalized.authType === 'password') {
        if (!password) throw new Error('A password is required for password authentication');
        passphrase = null;
      } else if (normalized.authType === 'privateKey') {
        password = null;
      } else {
        password = null;
        passphrase = null;
      }

      const now = new Date().toISOString();
      const stored = {
        name: normalized.name,
        description: normalized.description,
        tags: normalized.tags,
        host: normalized.host,
        port: normalized.port,
        username: normalized.username,
        enabled: normalized.enabled,
        jumpHost: normalized.jumpHost,
        hostFingerprint: normalized.hostFingerprint,
        auth: {
          type: normalized.authType,
          privateKeyPath: normalized.authType === 'privateKey' ? normalized.privateKeyPath : null,
          password,
          passphrase,
        },
        settings: normalized.settings,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };

      if (existingIndex >= 0) data.servers[existingIndex] = stored;
      else data.servers.push(stored);
      if (originalName && originalName !== stored.name) {
        for (const profile of data.servers) if (profile.jumpHost === originalName) profile.jumpHost = stored.name;
      }
      for (const profile of data.servers) {
        if (profile.jumpHost && !data.servers.some((candidate) => candidate.name === profile.jumpHost && candidate.enabled !== false)) {
          throw new Error(`Unknown or disabled jump host: ${profile.jumpHost}`);
        }
      }
      for (const profile of data.servers) {
        const seen = new Set([profile.name]);
        let cursor = profile;
        while (cursor.jumpHost) {
          if (seen.has(cursor.jumpHost)) throw new Error(`Jump-host cycle detected at ${cursor.jumpHost}`);
          seen.add(cursor.jumpHost);
          cursor = data.servers.find((candidate) => candidate.name === cursor.jumpHost);
          if (!cursor) break;
        }
      }
      data.servers.sort((left, right) => left.name.localeCompare(right.name));
      await this.#writeRaw(data);
      return normalized.name;
    };

    const result = this.writeQueue.then(operation, operation);
    this.writeQueue = result.catch(() => {});
    return result;
  }

  async remove(name) {
    const operation = async () => {
      const data = await this.#readRaw();
      const dependent = data.servers.find((profile) => profile.jumpHost === name);
      if (dependent) throw new Error(`Server "${name}" is the jump host for "${dependent.name}"`);
      const next = data.servers.filter((profile) => profile.name !== name);
      if (next.length === data.servers.length) throw new Error(`Unknown server: ${name}`);
      data.servers = next;
      await this.#writeRaw(data);
    };
    const result = this.writeQueue.then(operation, operation);
    this.writeQueue = result.catch(() => {});
    return result;
  }

  async setHostFingerprint(name, fingerprint) {
    const normalized = normalizeFingerprint(fingerprint);
    const operation = async () => {
      const data = await this.#readRaw();
      const profile = data.servers.find((item) => item.name === name);
      if (!profile) throw new Error(`Unknown server: ${name}`);
      profile.hostFingerprint = normalized;
      profile.updatedAt = new Date().toISOString();
      await this.#writeRaw(data);
    };
    const result = this.writeQueue.then(operation, operation);
    this.writeQueue = result.catch(() => {});
    return result;
  }
}

export { DEFAULT_SETTINGS, normalizeFingerprint };
