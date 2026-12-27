import { randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { sftpClient } from '../transfer/transfer-engine.js';
import { normalizeRemotePath } from '../ssh/remote-platform.js';
import { aliveScript, cancelScript, jobRoot, launchScript } from './job-scripts.js';

// SFTP status codes. Windows reports a sharing violation as one of the last two.
const NO_SUCH_FILE = 2;
const PERMISSION_DENIED = 3;
const GENERIC_FAILURE = 4;
const STARTUP_GRACE_MS = 60_000;
const MAX_SCRIPT_BYTES = 1024 * 1024;

export function helperFailure(message, result) {
  const detail = String(result.stderr || result.stdout || '').trim().split(/\r?\n/)[0]?.slice(0, 500);
  return new Error(detail ? `${message}: ${detail}` : message);
}

/**
 * Starts and inspects detached processes on a server. All state lives in a job
 * directory on that server, so neither the SSH connection nor this process has to
 * stay alive while a job runs.
 */
export class RemoteJobRunner {
  constructor({ connections }) {
    this.connections = connections;
  }

  async launch(server, { script, interpreter, workingDir, files = {} }) {
    if (typeof script !== 'string' || !script.trim()) throw new Error('script is required');
    if (Buffer.byteLength(script) > MAX_SCRIPT_BYTES) throw new Error('A job script must not exceed 1 MiB; upload it and start it from a short script instead');
    if (interpreter !== undefined && (typeof interpreter !== 'string' || !interpreter || /[\0\r\n]/.test(interpreter))) throw new Error('Interpreter contains unsupported characters');
    const context = await this.connections.getRemoteContext(server);
    const id = randomBytes(8).toString('hex');
    const dir = `${jobRoot(context)}/${id}`;
    const directory = workingDir ? normalizeRemotePath(workingDir, context) : context.tempDir || context.homeDir;
    const launcher = launchScript(context, { id, dir, script, interpreter, workingDir: directory, files });
    let result;
    if (context.platform === 'windows') {
      await this.connections.withSftp(server, '', async ({ sftp }) => {
        await this.connections.ensureRemoteParent(sftp, `${dir}/job.json`);
        await Promise.all(Object.entries(launcher.files).map(([name, content]) => new Promise((resolve, reject) => {
          sftp.writeFile(`${dir}/${name}`, Buffer.from(content, 'utf8'), (error) => error ? reject(error) : resolve());
        })));
      });
      result = await this.connections.runPowerShell(server, launcher.command);
      if (result.code !== 0) await this.remove({ server, dir }).catch(() => {});
    } else {
      result = await this.connections.runHelper(server, launcher);
    }
    if (result.code !== 0) throw helperFailure(`Unable to start the job on "${server}"`, result);
    return { id, server, dir, logPath: `${dir}/output.log`, createdAt: new Date().toISOString() };
  }

  async #read(server, path, options) {
    try {
      const page = await this.connections.readFile(server, path, { encoding: 'base64', ...options });
      return { size: page.size, data: Buffer.from(page.content, 'base64') };
    } catch (error) {
      if (error.sftpCode === NO_SUCH_FILE) return null;
      throw error;
    }
  }

  async result(job) {
    const file = await this.#read(job.server, posix.join(job.dir, 'result.json'), { maxBytes: 65_536 });
    return file ? JSON.parse(file.data.toString('utf8')) : null;
  }

  async #alive(job) {
    const context = await this.connections.getRemoteContext(job.server);
    if (context.platform !== 'windows') {
      const probe = await this.connections.runHelper(job.server, aliveScript(job));
      return probe.stdout.trim();
    }
    // The file must really be opened: only that hits the lock the runner holds on it.
    return this.connections.withSftp(job.server, '', async ({ sftp }) => {
      try {
        await (await sftpClient(sftp).open(posix.join(job.dir, 'alive.lock'), 'r')).close();
        return 'dead';
      } catch (error) {
        if (error.code === NO_SUCH_FILE) return 'missing';
        if (error.code === PERMISSION_DENIED || error.code === GENERIC_FAILURE) return 'alive';
        throw error;
      }
    });
  }

  /** state is starting, running, finished, or lost (killed or rebooted without recording a result). */
  async state(job) {
    let result = await this.result(job);
    if (result) return { state: 'finished', result };
    const alive = await this.#alive(job);
    if (alive === 'alive') return { state: 'running' };
    // It may have finished between the two checks.
    result = await this.result(job);
    if (result) return { state: 'finished', result };
    if (alive === 'missing' && Date.now() - Date.parse(job.createdAt) < STARTUP_GRACE_MS) return { state: 'starting' };
    return { state: 'lost' };
  }

  /** Raw log bytes from an offset; size is null while there is no log yet. */
  async log(job, { offset = 0, maxBytes = 1024 * 1024 } = {}) {
    const page = await this.#read(job.server, job.logPath, { offset, maxBytes });
    return page || { size: null, data: Buffer.alloc(0) };
  }

  async tail(job, { lines = 20, maxBytes = 16_384 } = {}) {
    const { size } = await this.log(job, { maxBytes: 1 });
    if (!size) return { size: size || 0, text: '' };
    const offset = Math.max(0, size - maxBytes);
    const { data } = await this.log(job, { offset, maxBytes });
    let text = data.toString('utf8');
    // The first line is usually cut in the middle, possibly inside a character.
    if (offset > 0) text = text.includes('\n') ? text.slice(text.indexOf('\n') + 1) : text.replace(/^\ufffd+/, '');
    const all = text.replace(/\r?\n$/, '').split(/\r?\n/);
    return { size, text: all.slice(-lines).join('\n') };
  }

  async cancel(job) {
    const context = await this.connections.getRemoteContext(job.server);
    const result = await this.connections.runHelper(job.server, cancelScript(context, job));
    if (result.code !== 0) throw helperFailure(`Unable to cancel the job on "${job.server}"`, result);
    const [outcome, count] = result.stdout.trim().split(' ');
    return { cancelled: outcome === 'cancelled', terminatedProcesses: Number(count) || 0 };
  }

  async remove(job) {
    await this.connections.removePath(job.server, job.dir, { recursive: true });
  }
}
