import { posix, win32 } from 'node:path';

export function quotePosix(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

export function quotePowerShell(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

// No cmdlets here or in windowsCommand: the first one, even New-Object, makes PowerShell
// load a module, which adds about a second to every command on a busy server.
export const WINDOWS_UTF8_SETUP = `$ProgressPreference='SilentlyContinue'; $utf8=[Activator]::CreateInstance([Text.UTF8Encoding],[object[]]@($false)); [Console]::InputEncoding=$utf8; [Console]::OutputEncoding=$utf8; $OutputEncoding=$utf8;`;

export function powershellCommand(script, interpreter = 'powershell.exe') {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  if (/^(?:powershell|pwsh)(?:\.exe)?$/i.test(interpreter)) {
    return `${interpreter} -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
  }
  // The OpenSSH default shell may itself be PowerShell. Use a literal-path
  // invocation rather than shell-specific quoting for an executable with spaces.
  return powershellCommand(`& ${quotePowerShell(interpreter)} -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}; exit $LASTEXITCODE`);
}

export function isWindowsPath(value) {
  return /^\/?[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value);
}

export function normalizeRemotePath(value, context) {
  value = String(value);
  if (!value || value.includes('\0')) throw new Error('Remote path must be nonempty and contain no NUL bytes');
  if (context.platform !== 'windows') {
    if (value === '~') return context.homeDir || '.';
    if (value.startsWith('~/') && context.homeDir) return posix.join(context.homeDir, value.slice(2));
    return value;
  }
  const home = context.homeDir.replace(/^\/([A-Za-z]:)/, '$1');
  const temp = context.tempDir.replace(/^\/([A-Za-z]:)/, '$1');
  value = value.replace(/^(?:%(TEMP|TMP|USERPROFILE)%|\$env:(TEMP|TMP|USERPROFILE)|\$\{env:(TEMP|TMP|USERPROFILE)\})(?=$|[\\/])/i,
    (_, a, b, c) => (a || b || c).toUpperCase() === 'USERPROFILE' ? home : temp);
  if (value === '~') value = home;
  else if (/^~[\\/]/.test(value)) value = win32.join(home, value.slice(2));
  value = value.replace(/^\/([A-Za-z]:)/, '$1');
  if (/^[A-Za-z]:(?![\\/])/.test(value)) throw new Error('Drive-relative paths are ambiguous; use an absolute path such as C:/Temp/file.txt');
  if (value === '/') return '/'; // Windows OpenSSH's virtual drive-list root.
  return win32.resolve(temp, value).replaceAll('\\', '/');
}

export function remoteParent(value) {
  if (/^\/\/[^/]+(?:\/[^/]+)?\/?$/.test(value)) return value;
  if (/^[A-Za-z]:\/$/.test(value) || /^\/+$/.test(value)) return value;
  const parent = posix.dirname(value);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}/` : parent;
}

export function windowsCommand(command) {
  // CreateProcess receives the original Unicode command, not a command string
  // re-parsed by PowerShell's legacy native-argument binder. Copy both pipes
  // asynchronously so stderr cannot deadlock a long stdout-producing command.
  return powershellCommand(`${WINDOWS_UTF8_SETUP}
$p=[Activator]::CreateInstance([Diagnostics.Process]);
$p.StartInfo.FileName=$env:ComSpec;
$p.StartInfo.Arguments=${quotePowerShell(`/d /s /c "chcp 65001>nul & ${command}"`)};
$p.StartInfo.UseShellExecute=$false;
$p.StartInfo.RedirectStandardOutput=$true;
$p.StartInfo.RedirectStandardError=$true;
$null=$p.Start();
$outTask=$p.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput());
$errTask=$p.StandardError.BaseStream.CopyToAsync([Console]::OpenStandardError());
$p.WaitForExit();
[Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]@($outTask,$errTask));
$code=$p.ExitCode; $p.Dispose(); exit $code`);
}
