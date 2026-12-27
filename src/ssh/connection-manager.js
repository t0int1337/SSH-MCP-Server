import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { mkdir, readFile, realpath, rename, stat, unlink } from 'fs/promises';
import { homedir } from 'os';
import { delimiter, dirname, isAbsolute, relative, resolve, sep } from 'path';
import { Client } from 'ssh2';
import { StringDecoder } from 'node:string_decoder';
import { posix, win32 } from 'node:path';
import { isWindowsPath, normalizeRemotePath, powershellCommand, quotePowerShell, remoteParent, windowsCommand, WINDOWS_UTF8_SETUP } from './remote-platform.js';

function fingerprintForKey(key) {
  const digest = createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

function fingerprintsMatch(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function expandHome(path) {
  if (path === '~') return homedir();
  if (path.startsWith(`~${sep}`) || path.startsWith('~/') || path.startsWith('~\\')) {
    return resolve(homedir(), path.slice(2));
  }
  return resolve(path);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function getAllowedRoots() {
  const configured = process.env.SSH_MCP_ALLOWED_LOCAL_ROOTS;
  const roots = configured ? configured.split(delimiter).filter(Boolean) : [process.cwd()];
  return roots.map((root) => resolve(root));
}

function pathIsWithin(candidate, root) {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === '' || (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== '..' && !isAbsolute(pathFromRoot));
}

async function resolveUploadPath(path, allowedRoots) {
  const actualPath = await realpath(resolve(path));
  const actualRoots = await Promise.all(allowedRoots.map((root) => realpath(root).catch(() => null)));
  if (!actualRoots.some((root) => root && pathIsWithin(actualPath, root))) {
    throw new Error('Local path is outside SSH_MCP_ALLOWED_LOCAL_ROOTS');
  }
  const details = await stat(actualPath);
  if (!details.isFile()) throw new Error('Local upload path must be a regular file');
  return actualPath;
}

async function resolveDownloadPath(path, allowedRoots) {
  const target = resolve(path);
  for (const root of allowedRoots) {
    if (!pathIsWithin(target, root)) continue;
    let actualRoot;
    try {
      actualRoot = await realpath(root);
    } catch {
      continue;
    }
    let ancestor = dirname(target);
    while (pathIsWithin(ancestor, root)) {
      try {
        const actualAncestor = await realpath(ancestor);
        if (pathIsWithin(actualAncestor, actualRoot)) return target;
        break;
      } catch (error) {
        if (error.code !== 'ENOENT') break;
      }
      if (ancestor === root) break;
      ancestor = dirname(ancestor);
    }
  }
  throw new Error('Local path is outside SSH_MCP_ALLOWED_LOCAL_ROOTS or traverses a link outside it');
}

function profileSignature(profile) {
  return createHash('sha256').update(JSON.stringify({
    host: profile.host,
    port: profile.port,
    username: profile.username,
    jumpHost: profile.jumpHost || null,
    hostFingerprint: profile.hostFingerprint,
    auth: profile.auth,
    settings: profile.settings,
  })).digest('hex');
}

function operationTimeout(value, fallback) {
  const timeout = Number(value ?? fallback);
  if (!Number.isInteger(timeout) || timeout < 1_000 || timeout > 3_600_000) {
    throw new Error('Operation timeout must be an integer between 1000 and 3600000 milliseconds');
  }
  return timeout;
}

function sshFailure(name, error) {
  const suffix = error?.code ? ` (${error.code})` : '';
  const wrapped = new Error(`SSH connection failed for "${name}"${suffix}`);
  wrapped.cause = error;
  return wrapped;
}

function sftpFailure(operation, path, error) {
  return Object.assign(new Error(`${operation} failed for ${JSON.stringify(path)}: ${error.message || 'SFTP error'}${error.code ? ` (SFTP ${error.code})` : ''}`), { cause: error });
}

// Large transfers use their own connections ("lanes") so they never compete with
// interactive commands for channel slots, and a stalled transfer can be torn
// down without killing an unrelated command on the shared connection.
const LANES = new Set(['', 'bulk', 'bulk-zlib']);

function sessionKey(name, lane) {
  return lane ? `${name}\0${lane}` : name;
}

export class ConnectionManager {
  constructor(registry, { allowedRoots = getAllowedRoots() } = {}) {
    this.registry = registry;
    this.allowedRoots = allowedRoots.map((root) => resolve(root));
    this.sessions = new Map();
    this.pendingConnections = new Map();
    this.remoteContexts = new Map();
    this.cleanupTimer = setInterval(() => this.#closeIdleConnections(), 30_000);
    this.cleanupTimer.unref?.();
  }

  async connect(name) {
    return this.#ensureConnection(name);
  }

  async #ensureConnection(name, lane = '') {
    if (!LANES.has(lane)) throw new Error(`Unknown connection lane: ${lane}`);
    const key = sessionKey(name, lane);
    const profile = await this.registry.get(name);
    if (!profile.enabled) throw new Error(`Server "${name}" is disabled`);
    if (!profile.hostFingerprint) {
      throw new Error(`Server "${name}" is not trusted yet. Test it in the GUI first.`);
    }

    const signature = profileSignature(profile);
    const current = this.sessions.get(key);
    if (current?.ready && current.signature === signature) {
      current.lastUsed = Date.now();
      return current;
    }
    if (current) this.#destroySession(current);

    const pending = this.pendingConnections.get(key);
    if (pending) return pending;

    const connection = this.#createSession(profile, { trustOnFirstUse: false, lane })
      .then((session) => {
        this.sessions.set(key, session);
        return session;
      })
      .finally(() => this.pendingConnections.delete(key));
    this.pendingConnections.set(key, connection);
    return connection;
  }

  async #createSession(profile, { trustOnFirstUse, lane = '' }) {
    const compress = lane === 'bulk-zlib' || (lane === '' && profile.settings.compression);
    const config = {
      host: profile.host,
      port: profile.port,
      username: profile.username,
      readyTimeout: profile.settings.readyTimeout,
      keepaliveInterval: profile.settings.keepaliveInterval,
      keepaliveCountMax: profile.settings.keepaliveCountMax,
      // ssh2 ignores a top-level `compress` option; only the algorithm list works.
      algorithms: { compress: compress ? ['zlib@openssh.com', 'zlib', 'none'] : ['none', 'zlib@openssh.com', 'zlib'] },
    };
    let jumpSession;
    let jumpChannel;
    let jumpReleased = false;
    const releaseJump = () => {
      if (jumpReleased) return;
      jumpReleased = true;
      jumpChannel?.destroy?.();
      if (jumpSession) this.#release(jumpSession);
    };
    if (profile.jumpHost) {
      jumpSession = await this.#acquire(profile.jumpHost);
      try {
        jumpChannel = await new Promise((resolvePromise, rejectPromise) => {
          jumpSession.client.forwardOut('127.0.0.1', 0, profile.host, profile.port, (error, stream) => {
            if (error) rejectPromise(new Error(`Jump host "${profile.jumpHost}" could not reach "${profile.name}"`));
            else resolvePromise(stream);
          });
        });
        config.sock = jumpChannel;
      } catch (error) {
        releaseJump();
        throw error;
      }
    }

    if (profile.auth.type === 'privateKey') {
      const keyPath = expandHome(profile.auth.privateKeyPath);
      try {
        config.privateKey = await readFile(keyPath);
      } catch (error) {
        throw sshFailure(profile.name, error);
      }
      if (profile.auth.passphrase) config.passphrase = profile.auth.passphrase;
    } else if (profile.auth.type === 'password') {
      config.password = profile.auth.password;
    } else {
      if (!process.env.SSH_AUTH_SOCK) throw new Error('SSH agent is not available in SSH_AUTH_SOCK');
      config.agent = process.env.SSH_AUTH_SOCK;
    }

    let observedFingerprint;
    let hostKey;
    config.hostVerifier = (key) => {
      hostKey = Buffer.from(key);
      observedFingerprint = fingerprintForKey(key);
      if (!profile.hostFingerprint) return Boolean(trustOnFirstUse);
      return fingerprintsMatch(profile.hostFingerprint, observedFingerprint);
    };

    return new Promise((resolvePromise, rejectPromise) => {
      const client = new Client();
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        client.end();
        releaseJump();
        rejectPromise(sshFailure(profile.name, error));
      };

      client.once('ready', () => {
        if (settled) return;
        settled = true;
        const session = {
          name: profile.name,
          key: sessionKey(profile.name, lane),
          client,
          ready: true,
          signature: profileSignature(profile),
          fingerprint: observedFingerprint,
          hostKey,
          sftp: null,
          sftpPromise: null,
          lastUsed: Date.now(),
          idleTimeout: profile.settings.idleTimeout,
          maxOutputBytes: profile.settings.maxOutputBytes,
          maxConcurrentOperations: profile.settings.maxConcurrentOperations,
          commandTimeout: profile.settings.commandTimeout ?? 120_000,
          activeOperations: 0,
          waiters: [],
        };
        const closed = () => {
          session.ready = false;
          if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
          while (session.waiters.length) session.waiters.shift().reject(new Error(`Connection to "${profile.name}" closed`));
          releaseJump();
        };
        client.once('close', closed);
        client.once('end', closed);
        resolvePromise(session);
      });
      client.once('error', fail);
      try {
        client.connect(config);
      } catch (error) {
        fail(error);
      }
    });
  }

  async testConnection(name, { trustOnFirstUse = true } = {}) {
    const profile = await this.registry.get(name);
    const session = await this.#createSession(profile, { trustOnFirstUse });
    session.client.end();
    if (!profile.hostFingerprint && session.fingerprint) {
      await this.registry.setHostFingerprint(name, session.fingerprint);
    }
    return session.fingerprint;
  }

  async #acquire(name, lane) {
    const session = await this.#ensureConnection(name, lane);
    if (session.activeOperations < session.maxConcurrentOperations) {
      session.activeOperations += 1;
      session.lastUsed = Date.now();
      return session;
    }
    await new Promise((resolvePromise, reject) => session.waiters.push({ resolve: resolvePromise, reject }));
    session.activeOperations += 1;
    session.lastUsed = Date.now();
    return session;
  }

  #release(session) {
    session.activeOperations = Math.max(0, session.activeOperations - 1);
    session.lastUsed = Date.now();
    session.waiters.shift()?.resolve();
  }

  async #remoteContext(session) {
    // The platform probe spawns PowerShell on Windows. Its answer is a property of
    // the pinned host and account, so reuse it across reconnects and lanes.
    if (!session.remoteContext && this.remoteContexts.has(session.signature)) {
      session.remoteContext = Promise.resolve(this.remoteContexts.get(session.signature));
    }
    if (!session.remoteContext) {
      session.remoteContext = (async () => {
        let homeDir;
        try {
          const sftp = await this.#getSftp(session);
          homeDir = await new Promise((res, rej) => sftp.realpath('.', (error, path) => error ? rej(error) : res(path)));
        } catch {
          // A shell-only account may prohibit SFTP. Probe Windows without making
          // SFTP a requirement for executing commands on that account.
        }
        if (homeDir && !isWindowsPath(homeDir)) return { platform: 'posix', homeDir };
        const probe = await this.#executeOnSession(session, powershellCommand(`${WINDOWS_UTF8_SETUP}
if($env:OS -ne 'Windows_NT'){exit 125};
[Console]::Write("windows\`n$env:USERPROFILE\`n$([IO.Path]::GetTempPath())")`), { timeout: 20_000 });
        if (probe.code === 0) {
          // A non-Windows shell may echo an unknown command, so check every line.
          const [platform, home = '', tempDir = ''] = probe.stdout.trim().split(/\r?\n/);
          if (platform === 'windows' && isWindowsPath(home) && isWindowsPath(tempDir)) return { platform, homeDir: home, tempDir };
        }
        if (homeDir && isWindowsPath(homeDir)) throw new Error(`Unable to resolve the Windows TEMP directory on "${session.name}"`);
        return { platform: 'posix', homeDir };
      })().then((context) => {
        // Without SFTP the platform was only inferred; ask again next time.
        if (context.homeDir) this.remoteContexts.set(session.signature, context);
        return context;
      }).catch((error) => { session.remoteContext = null; throw error; });
    }
    return session.remoteContext;
  }

  /** Platform, home and temp directory of a server. */
  async getRemoteContext(name) {
    const session = await this.#acquire(name);
    try {
      return await this.#remoteContext(session);
    } finally {
      this.#release(session);
    }
  }

  /** Verified address and host key, for building a server-to-server connection. Never expose through MCP. */
  async getPeerDetails(name) {
    const session = await this.#ensureConnection(name);
    const profile = await this.registry.get(name);
    return { host: profile.host, port: profile.port, username: profile.username, jumpHost: profile.jumpHost || null, hostKey: session.hostKey };
  }

  /**
   * Run an internal helper script. Windows goes through a temporary file, because
   * Windows OpenSSH intermittently fails to deliver stdin to PowerShell.
   */
  async runHelper(name, script, { timeout = 60_000, signal } = {}) {
    const { platform } = await this.getRemoteContext(name);
    if (platform !== 'windows') return this.executeScript(name, script, { interpreter: 'sh', timeout, signal });
    // Report errors as plain text; PowerShell would serialize them as CLIXML.
    return this.executeScript(name, `try {\n${script}\n} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`, { timeout, signal });
  }

  /** Run a short PowerShell script straight from the command line, without a temporary file. */
  async runPowerShell(name, script, { timeout = 60_000 } = {}) {
    const command = powershellCommand(script);
    if (command.length > 8_000) throw new Error('The PowerShell command exceeds the Windows command-line limit');
    const session = await this.#acquire(name);
    try {
      return await this.#executeOnSession(session, command, { timeout: operationTimeout(timeout, 60_000) });
    } finally {
      this.#release(session);
    }
  }

  /** Lease an SFTP session. `invalidate` drops the connection when a transfer stalls. */
  async withSftp(name, lane, operation) {
    const session = await this.#acquire(name, lane);
    try {
      const context = await this.#remoteContext(session);
      const sftp = await this.#getSftp(session);
      return await operation({
        sftp,
        context,
        isAlive: () => session.ready && session.sftp === sftp,
        invalidate: () => this.#destroySession(session),
      });
    } finally {
      this.#release(session);
    }
  }

  /** Create the parent directory of an already normalized remote path. */
  async ensureRemoteParent(sftp, remotePath) {
    await this.#mkdirRemote(sftp, remotePath);
  }

  async execute(name, command, { timeout, input, signal, onOutput } = {}) {
    const session = await this.#acquire(name);
    try {
      timeout = operationTimeout(timeout, session.commandTimeout);
      const context = await this.#remoteContext(session);
      const actualCommand = context.platform === 'windows' ? windowsCommand(command) : command;
      return await this.#executeOnSession(session, actualCommand, { timeout, input, signal, onOutput });
    } finally {
      this.#release(session);
    }
  }

  #executeOnSession(session, command, { timeout, input, signal, onOutput }) {
    return new Promise((resolvePromise, rejectPromise) => {
      let stdout = '';
      let stderr = '';
      let outputBytes = 0;
      let truncated = false;
      const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
      let stream;
      let settled = false;

      let timer;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        callback(value);
      };
      const failure = (message, extra = {}) => Object.assign(new Error(message), {
        execution: { code: null, stdout, stderr, truncated, ...extra },
      });
      const abort = () => {
        stream?.signal?.('KILL');
        stream?.close?.();
        finish(rejectPromise, failure(`Command cancelled on "${session.name}"`, { cancelled: true }));
      };
      const append = (kind, chunk) => {
        if (truncated) return;
        const remaining = session.maxOutputBytes - outputBytes;
        if (remaining <= 0) {
          truncated = true;
          return;
        }
        const buffer = Buffer.from(chunk);
        const accepted = buffer.subarray(0, remaining);
        outputBytes += accepted.length;
        if (accepted.length < buffer.length) truncated = true;
        const decoded = decoders[kind].write(accepted);
        if (kind === 'stdout') stdout += decoded;
        else stderr += decoded;
        if (decoded) onOutput?.({ stream: kind, data: decoded });
      };
      timer = setTimeout(() => {
        stream?.signal?.('KILL');
        stream?.close?.();
        this.#destroySession(session);
        finish(rejectPromise, failure(`Command timed out after ${timeout}ms on "${session.name}"`, { timedOut: true, timeout }));
      }, timeout);

      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });

      session.client.exec(command, (error, channel) => {
        if (settled) {
          channel?.close?.();
          return;
        }
        if (error) {
          finish(rejectPromise, new Error(`Unable to start command on "${session.name}"`));
          return;
        }
        stream = channel;
        channel.on('data', (data) => {
          append('stdout', data);
        });
        channel.stderr.on('data', (data) => {
          append('stderr', data);
        });
        channel.once('error', () => finish(rejectPromise, failure(`Command channel failed on "${session.name}"`)));
        channel.once('close', (code, signal) => {
          if (!truncated) { stdout += decoders.stdout.end(); stderr += decoders.stderr.end(); }
          finish(resolvePromise, { code, signal, stdout, stderr, truncated });
        });
        if (input !== undefined) channel.end(input);
      });
    });
  }

  async executeScript(name, script, { interpreter, workingDir, timeout, signal, onOutput } = {}) {
    const session = await this.#acquire(name);
    let temporaryPath;
    try {
      timeout = operationTimeout(timeout, session.commandTimeout);
      const context = await this.#remoteContext(session);
      interpreter ||= context.platform === 'windows' ? 'powershell.exe' : 'bash';
      if (typeof interpreter !== 'string' || !interpreter || /[\0\r\n]/.test(interpreter)) throw new Error('Interpreter contains unsupported characters');
      if (context.platform !== 'windows') {
        const prefix = workingDir ? `cd -- ${shellQuote(workingDir)} && ` : '';
        return await this.#executeOnSession(session, `${prefix}exec ${shellQuote(interpreter)} -`, { timeout, input: script, signal, onOutput });
      }
      const leaf = win32.basename(interpreter).replace(/\.exe$/i, '').toLowerCase();
      const isPowerShell = ['powershell', 'pwsh'].includes(leaf);
      const extension = isPowerShell ? '.ps1' : leaf === 'cmd' ? '.cmd' : /^python[\d.]*$/.test(leaf) ? '.py' : '.script';
      temporaryPath = normalizeRemotePath(`ssh-mcp-${randomUUID()}${extension}`, context);
      const sftp = await this.#getSftp(session);
      const data = Buffer.from(`${isPowerShell ? '\ufeff' : ''}${script}`, 'utf8');
      if (data.length > 20 * 1024 * 1024) throw new Error('Script exceeds 20 MiB');
      await this.#withTransferTimeout(session, this.#writeSftp(sftp, temporaryPath, data), timeout, 'Script upload');
      const directory = workingDir ? normalizeRemotePath(workingDir, context) : context.tempDir;
      let command;
      if (isPowerShell) {
        command = powershellCommand(`${WINDOWS_UTF8_SETUP}
$ErrorActionPreference='Stop'; Set-Location -LiteralPath ${quotePowerShell(directory)};
$global:LASTEXITCODE=0; & ${quotePowerShell(temporaryPath)}; $ok=$?;
if($LASTEXITCODE -ne 0){exit $LASTEXITCODE}; if(-not $ok){exit 1}; exit 0`, interpreter);
      } else {
        if (/["\r\n\0]/.test(interpreter)) throw new Error('Interpreter contains unsupported characters');
        const invoke = leaf === 'cmd' ? `cmd.exe /d /s /c "${temporaryPath}"` : `"${interpreter}" "${temporaryPath}"`;
        command = windowsCommand(`cd /d "${directory}" && ${invoke}`);
      }
      return await this.#executeOnSession(session, command, { timeout, signal, onOutput });
    } finally {
      if (temporaryPath && session.ready) {
        try {
          const sftp = await this.#getSftp(session);
          await this.#withTransferTimeout(session, new Promise((res) => sftp.unlink(temporaryPath, () => res())), 5_000, 'Script cleanup');
        } catch { /* Best-effort cleanup if the connection was lost. */ }
      }
      this.#release(session);
    }
  }

  async #getSftp(session) {
    if (session.sftp) return session.sftp;
    if (session.sftpPromise) return session.sftpPromise;
    session.sftpPromise = new Promise((resolvePromise, rejectPromise) => {
      session.client.sftp((error, sftp) => {
        session.sftpPromise = null;
        if (error) {
          rejectPromise(new Error(`Unable to start SFTP on "${session.name}"`));
          return;
        }
        session.sftp = sftp;
        const invalidate = () => {
          if (session.sftp === sftp) session.sftp = null;
        };
        sftp.once('end', invalidate);
        sftp.once('close', invalidate);
        sftp.once('error', invalidate);
        resolvePromise(sftp);
      });
    });
    return session.sftpPromise;
  }

  async #mkdirRemote(sftp, remotePath) {
    return this.#mkdirRemoteDirectory(sftp, remoteParent(remotePath));
  }

  async #mkdirRemoteDirectory(sftp, directory) {
    if (!directory || directory === '.' || directory === '/') return;
    const statDirectory = () => new Promise((res, rej) => sftp.stat(directory, (error, attrs) => error ? rej(error) : res(attrs)));
    try {
      const attrs = await statDirectory();
      if (!attrs.isDirectory()) throw new Error(`Remote parent is not a directory: ${directory}`);
      return;
    } catch (error) {
      if (error.code !== 2) throw sftpFailure('Directory lookup', directory, error);
    }
    const parent = remoteParent(directory);
    if (parent === directory) throw new Error(`Remote filesystem root is unavailable: ${directory}`);
    await this.#mkdirRemoteDirectory(sftp, parent);
    await new Promise((res, rej) => sftp.mkdir(directory, (error) => error ? rej(error) : res())).catch(async (error) => {
      // Another request may have created it after stat. Never hide permission
      // failures or generic SFTP errors unless the directory now really exists.
      try { if ((await statDirectory()).isDirectory()) return; } catch { /* Report the original mkdir error. */ }
      throw sftpFailure('Directory creation', directory, error);
    });
  }

  #writeSftp(sftp, path, data) {
    return new Promise((res, rej) => {
      const stream = sftp.createWriteStream(path, { flags: 'w', mode: 0o600 });
      stream.once('error', (error) => rej(sftpFailure('Write', path, error)));
      stream.once('close', res);
      stream.end(data);
    });
  }

  async #withTransferTimeout(session, operation, timeout, label) {
    let timer;
    try {
      return await Promise.race([
        operation,
        new Promise((resolvePromise, rejectPromise) => {
          timer = setTimeout(() => {
            session.sftp = null;
            this.#destroySession(session);
            rejectPromise(new Error(`${label} timed out after ${timeout}ms on "${session.name}"`));
          }, timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async upload(name, localPath, remotePath, { createDirs = true, timeout = 300_000 } = {}) {
    timeout = operationTimeout(timeout, 300_000);
    const safeLocalPath = await resolveUploadPath(localPath, this.allowedRoots);
    const session = await this.#acquire(name);
    try {
      remotePath = normalizeRemotePath(remotePath, await this.#remoteContext(session));
      const operation = (async () => {
        const sftp = await this.#getSftp(session);
        if (createDirs) await this.#mkdirRemote(sftp, remotePath);
        await new Promise((resolvePromise, rejectPromise) => {
          sftp.fastPut(safeLocalPath, remotePath, { concurrency: 32, chunkSize: 32 * 1024 }, (error) => {
            if (error) {
              sftp.end();
              session.sftp = null;
              rejectPromise(sftpFailure('Upload', remotePath, error));
            } else resolvePromise();
          });
        });
      })();
      await this.#withTransferTimeout(session, operation, timeout, 'Upload');
      return safeLocalPath;
    } finally {
      this.#release(session);
    }
  }

  async download(name, remotePath, localPath, { createDirs = true, timeout = 300_000 } = {}) {
    timeout = operationTimeout(timeout, 300_000);
    let safeLocalPath = await resolveDownloadPath(localPath, this.allowedRoots);
    if (createDirs) await mkdir(dirname(safeLocalPath), { recursive: true });
    safeLocalPath = await resolveDownloadPath(safeLocalPath, this.allowedRoots);
    const temporaryPath = `${safeLocalPath}.ssh-mcp-${process.pid}-${Date.now()}.part`;
    const session = await this.#acquire(name);
    try {
      remotePath = normalizeRemotePath(remotePath, await this.#remoteContext(session));
      const operation = (async () => {
        const sftp = await this.#getSftp(session);
        await new Promise((resolvePromise, rejectPromise) => {
          sftp.fastGet(remotePath, temporaryPath, { concurrency: 32, chunkSize: 32 * 1024 }, (error) => {
            if (error) {
              sftp.end();
              session.sftp = null;
              rejectPromise(sftpFailure('Download', remotePath, error));
            } else resolvePromise();
          });
        });
      })();
      await this.#withTransferTimeout(session, operation, timeout, 'Download');
      await rename(temporaryPath, safeLocalPath);
      return safeLocalPath;
    } catch (error) {
      await unlink(temporaryPath).catch(() => {});
      throw error;
    } finally {
      this.#release(session);
    }
  }

  async listFiles(name, remotePath = '.', { timeout = 30_000 } = {}) {
    timeout = operationTimeout(timeout, 30_000);
    const session = await this.#acquire(name);
    try {
      remotePath = normalizeRemotePath(remotePath, await this.#remoteContext(session));
      const operation = (async () => {
        const sftp = await this.#getSftp(session);
        return new Promise((resolvePromise, rejectPromise) => {
          sftp.readdir(remotePath, (error, list) => {
            if (error) {
              sftp.end();
              session.sftp = null;
              rejectPromise(new Error(`Unable to list files on "${name}"`));
            } else resolvePromise(list);
          });
        });
      })();
      return await this.#withTransferTimeout(session, operation, timeout, 'Directory listing');
    } finally {
      this.#release(session);
    }
  }

  async statFile(name, remotePath, { timeout = 30_000 } = {}) {
    timeout = operationTimeout(timeout, 30_000);
    const session = await this.#acquire(name);
    try {
      remotePath = normalizeRemotePath(remotePath, await this.#remoteContext(session));
      const operation = (async () => {
        const sftp = await this.#getSftp(session);
        return new Promise((resolvePromise, rejectPromise) => {
          sftp.stat(remotePath, (error, attrs) => {
            if (error) rejectPromise(Object.assign(new Error(`Unable to stat path on "${name}"`), { sftpCode: error.code }));
            else resolvePromise(attrs);
          });
        });
      })();
      const attrs = await this.#withTransferTimeout(session, operation, timeout, 'Stat');
      return {
        path: remotePath,
        type: attrs.isDirectory() ? 'directory' : attrs.isSymbolicLink() ? 'symlink' : attrs.isFile() ? 'file' : 'other',
        mode: attrs.mode ? (attrs.mode & 0o777).toString(8).padStart(3, '0') : null,
        size: attrs.size,
        accessed: attrs.atime ? new Date(attrs.atime * 1000).toISOString() : null,
        modified: attrs.mtime ? new Date(attrs.mtime * 1000).toISOString() : null,
      };
    } finally {
      this.#release(session);
    }
  }

  async readFile(name, remotePath, { offset = 0, maxBytes = 1024 * 1024, encoding = 'utf8', timeout = 30_000 } = {}) {
    timeout = operationTimeout(timeout, 30_000);
    offset = Number(offset);
    maxBytes = Number(maxBytes);
    if (!Number.isInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer');
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 20 * 1024 * 1024) {
      throw new Error('maxBytes must be an integer between 1 and 20971520');
    }
    if (!['utf8', 'base64'].includes(encoding)) throw new Error('encoding must be utf8 or base64');
    const session = await this.#acquire(name);
    try {
      remotePath = normalizeRemotePath(remotePath, await this.#remoteContext(session));
      const operation = (async () => {
        const sftp = await this.#getSftp(session);
        const attrs = await new Promise((resolvePromise, rejectPromise) => {
          sftp.stat(remotePath, (error, value) => error ? rejectPromise(Object.assign(new Error(`Unable to read file on "${name}"`), { sftpCode: error.code })) : resolvePromise(value));
        });
        if (!attrs.isFile()) throw new Error('Remote path must be a regular file');
        if (offset >= attrs.size) return { data: Buffer.alloc(0), size: attrs.size };
        const end = Math.min(attrs.size - 1, offset + maxBytes - 1);
        const data = await new Promise((resolvePromise, rejectPromise) => {
          const chunks = [];
          const stream = sftp.createReadStream(remotePath, { start: offset, end });
          stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          stream.once('error', (error) => rejectPromise(Object.assign(new Error(`Unable to read file on "${name}"`), { sftpCode: error.code })));
          stream.once('end', () => resolvePromise(Buffer.concat(chunks)));
        });
        return { data, size: attrs.size };
      })();
      const result = await this.#withTransferTimeout(session, operation, timeout, 'Read');
      return {
        path: remotePath,
        offset,
        nextOffset: offset + result.data.length,
        size: result.size,
        eof: offset + result.data.length >= result.size,
        encoding,
        content: result.data.toString(encoding),
      };
    } finally {
      this.#release(session);
    }
  }

  async writeFile(name, remotePath, content, { encoding = 'utf8', createDirs = true, atomic = true, timeout = 60_000 } = {}) {
    timeout = operationTimeout(timeout, 60_000);
    if (!['utf8', 'base64'].includes(encoding)) throw new Error('encoding must be utf8 or base64');
    const data = Buffer.from(String(content), encoding);
    if (data.length > 20 * 1024 * 1024) throw new Error('Remote write content exceeds 20 MiB');
    const session = await this.#acquire(name);
    let temporaryPath;
    try {
      remotePath = normalizeRemotePath(remotePath, await this.#remoteContext(session));
      temporaryPath = `${remotePath}.ssh-mcp-${randomUUID()}.part`;
      const destination = atomic ? temporaryPath : remotePath;
      const operation = (async () => {
        const sftp = await this.#getSftp(session);
        if (createDirs) await this.#mkdirRemote(sftp, remotePath);
        await this.#writeSftp(sftp, destination, data);
        if (atomic) {
          await new Promise((resolvePromise, rejectPromise) => {
            const standardRename = () => sftp.rename(temporaryPath, remotePath, (error) => error
              ? rejectPromise(new Error(`Unable to replace file on "${name}"`))
              : resolvePromise());
            if (typeof sftp.ext_openssh_rename === 'function') {
              sftp.ext_openssh_rename(temporaryPath, remotePath, (error) => {
                if (error) standardRename();
                else resolvePromise();
              });
            } else standardRename();
          });
        }
      })();
      await this.#withTransferTimeout(session, operation, timeout, 'Write');
      return { path: remotePath, bytes: data.length };
    } catch (error) {
      if (atomic && temporaryPath && session.ready) {
        try {
          const sftp = await this.#getSftp(session);
          await new Promise((resolvePromise) => sftp.unlink(temporaryPath, () => resolvePromise()));
        } catch {
          // Best-effort cleanup after a failed atomic write.
        }
      }
      throw error;
    } finally {
      this.#release(session);
    }
  }

  async makeDirectory(name, remotePath, { recursive = true, timeout = 30_000 } = {}) {
    timeout = operationTimeout(timeout, 30_000);
    const session = await this.#acquire(name);
    try {
      remotePath = normalizeRemotePath(remotePath, await this.#remoteContext(session));
      const operation = (async () => {
        const sftp = await this.#getSftp(session);
        if (recursive) return this.#mkdirRemoteDirectory(sftp, remotePath);
        return new Promise((resolvePromise, rejectPromise) => {
          sftp.mkdir(remotePath, (error) => error ? rejectPromise(new Error(`Unable to create directory on "${name}"`)) : resolvePromise());
        });
      })();
      await this.#withTransferTimeout(session, operation, timeout, 'Mkdir');
      return remotePath;
    } finally {
      this.#release(session);
    }
  }

  async renamePath(name, sourcePath, destinationPath, { createDirs = false, timeout = 30_000 } = {}) {
    timeout = operationTimeout(timeout, 30_000);
    const session = await this.#acquire(name);
    try {
      const context = await this.#remoteContext(session);
      sourcePath = normalizeRemotePath(sourcePath, context);
      destinationPath = normalizeRemotePath(destinationPath, context);
      const operation = (async () => {
        const sftp = await this.#getSftp(session);
        if (createDirs) await this.#mkdirRemote(sftp, destinationPath);
        await new Promise((resolvePromise, rejectPromise) => {
          sftp.rename(sourcePath, destinationPath, (error) => error
            ? rejectPromise(new Error(`Unable to rename path on "${name}"`))
            : resolvePromise());
        });
      })();
      await this.#withTransferTimeout(session, operation, timeout, 'Rename');
    } finally {
      this.#release(session);
    }
  }

  async #removeRemote(sftp, remotePath, recursive) {
    const attrs = await new Promise((resolvePromise, rejectPromise) => {
      sftp.lstat(remotePath, (error, value) => error ? rejectPromise(error) : resolvePromise(value));
    });
    if (!attrs.isDirectory()) {
      return new Promise((resolvePromise, rejectPromise) => {
        sftp.unlink(remotePath, (error) => error ? rejectPromise(error) : resolvePromise());
      });
    }
    if (recursive) {
      const entries = await new Promise((resolvePromise, rejectPromise) => {
        sftp.readdir(remotePath, (error, value) => error ? rejectPromise(error) : resolvePromise(value));
      });
      const names = entries.map((entry) => entry.filename).filter((name) => name !== '.' && name !== '..');
      while (names.length) {
        await Promise.all(names.splice(0, 16).map((name) => this.#removeRemote(sftp, `${remotePath.replace(/\/$/, '')}/${name}`, true)));
      }
    }
    return new Promise((resolvePromise, rejectPromise) => {
      sftp.rmdir(remotePath, (error) => error ? rejectPromise(error) : resolvePromise());
    });
  }

  async removePath(name, remotePath, { recursive = false, timeout = 60_000 } = {}) {
    timeout = operationTimeout(timeout, 60_000);
    const session = await this.#acquire(name);
    try {
      remotePath = normalizeRemotePath(remotePath, await this.#remoteContext(session));
      const operation = (async () => {
        const sftp = await this.#getSftp(session);
        try {
          await this.#removeRemote(sftp, remotePath, recursive);
        } catch {
          throw new Error(`Unable to remove path on "${name}"`);
        }
      })();
      await this.#withTransferTimeout(session, operation, timeout, 'Remove');
    } finally {
      this.#release(session);
    }
  }

  async openTerminal(name, { term = 'xterm-256color', cols = 120, rows = 30 } = {}) {
    const session = await this.#acquire(name);
    try {
      const stream = await new Promise((resolvePromise, rejectPromise) => {
        session.client.shell({ term, cols, rows }, (error, channel) => {
          if (error) rejectPromise(new Error(`Unable to open terminal on "${name}"`));
          else resolvePromise(channel);
        });
      });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.#release(session);
      };
      stream.once('close', release);
      stream.once('error', release);
      return { stream, release, maxOutputBytes: session.maxOutputBytes };
    } catch (error) {
      this.#release(session);
      throw error;
    }
  }

  async openCommandStream(name, command) {
    const session = await this.#acquire(name);
    try {
      if ((await this.#remoteContext(session)).platform === 'windows') command = windowsCommand(command);
      const stream = await new Promise((resolvePromise, rejectPromise) => {
        session.client.exec(String(command), (error, channel) => {
          if (error) rejectPromise(new Error(`Unable to open command stream on "${name}"`));
          else resolvePromise(channel);
        });
      });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.#release(session);
      };
      stream.once('close', release);
      stream.once('error', release);
      return { stream, release, maxOutputBytes: session.maxOutputBytes };
    } catch (error) {
      this.#release(session);
      throw error;
    }
  }

  async forwardOut(name, destinationHost, destinationPort, { sourceHost = '127.0.0.1', sourcePort = 0 } = {}) {
    const session = await this.#acquire(name);
    try {
      const stream = await new Promise((resolvePromise, rejectPromise) => {
        session.client.forwardOut(sourceHost, sourcePort, destinationHost, destinationPort, (error, channel) => {
          if (error) rejectPromise(new Error(`Unable to forward through "${name}"`));
          else resolvePromise(channel);
        });
      });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.#release(session);
      };
      stream.once('close', release);
      stream.once('error', release);
      // ssh2's destroy() closes the SSH channel but is not Node's stream destroy().
      // A paused readable can defer its close event indefinitely. Release our slot
      // on explicit destruction and drain discarded data so ssh2 can finish closing.
      const destroy = stream.destroy.bind(stream);
      stream.destroy = (...args) => {
        release();
        try {
          return destroy(...args);
        } finally {
          stream.resume();
        }
      };
      return stream;
    } catch (error) {
      this.#release(session);
      throw error;
    }
  }

  async requestRemoteForward(name, bindHost, bindPort, onConnection) {
    const session = await this.#acquire(name);
    try {
      const actualPort = await new Promise((resolvePromise, rejectPromise) => {
        session.client.forwardIn(bindHost, bindPort, (error, port) => {
          if (error) rejectPromise(new Error(`Unable to create remote forward on "${name}"`));
          else resolvePromise(port || bindPort);
        });
      });
      const handler = (details, accept, reject) => {
        const destinationMatches = details.destPort === actualPort
          && (bindHost === '0.0.0.0' || bindHost === '::' || details.destIP === bindHost);
        if (!destinationMatches) return;
        onConnection({ details, accept, reject });
      };
      session.client.on('tcp connection', handler);
      let closed = false;
      return {
        port: actualPort,
        close: async () => {
          if (closed) return;
          closed = true;
          session.client.off('tcp connection', handler);
          await new Promise((resolvePromise) => session.client.unforwardIn(bindHost, actualPort, () => resolvePromise()));
          this.#release(session);
        },
      };
    } catch (error) {
      this.#release(session);
      throw error;
    }
  }

  disconnect(name) {
    const sessions = [...LANES].map((lane) => this.sessions.get(sessionKey(name, lane))).filter(Boolean);
    for (const session of sessions) this.#destroySession(session);
    return sessions.length > 0;
  }

  listActive() {
    return [...new Set(Array.from(this.sessions.values()).filter((session) => session.ready).map((session) => session.name))];
  }

  #destroySession(session) {
    session.ready = false;
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    while (session.waiters.length) session.waiters.shift().reject(new Error(`Connection to "${session.name}" closed`));
    session.sftp?.end?.();
    session.client.end();
  }

  #closeIdleConnections() {
    const now = Date.now();
    for (const session of this.sessions.values()) {
      if (session.idleTimeout > 0 && session.activeOperations === 0 && now - session.lastUsed >= session.idleTimeout) {
        this.#destroySession(session);
      }
    }
  }

  close() {
    clearInterval(this.cleanupTimer);
    for (const session of this.sessions.values()) this.#destroySession(session);
  }
}

export { fingerprintForKey, getAllowedRoots, pathIsWithin, resolveDownloadPath, resolveUploadPath };
