import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeRemotePath, remoteParent, powershellCommand, windowsCommand } from '../src/ssh/remote-platform.js';

const windows = { platform: 'windows', homeDir: 'C:\\Users\\Administrator', tempDir: 'C:\\Users\\Administrator\\AppData\\Local\\Temp\\' };

test('Windows absolute paths retain their drives and relative writes use remote TEMP', () => {
  for (const path of ['C:\\temp_meb\\script.ps1', 'C:/temp_meb/script.ps1', '/C:/temp_meb/script.ps1']) {
    assert.equal(normalizeRemotePath(path, windows), 'C:/temp_meb/script.ps1');
  }
  for (const prefix of ['%TEMP%', '%tmp%', '$env:TEMP', '${env:TMP}']) {
    assert.equal(normalizeRemotePath(`${prefix}/Omega ω/ış.txt`, windows), 'C:/Users/Administrator/AppData/Local/Temp/Omega ω/ış.txt');
  }
  assert.equal(normalizeRemotePath('probe.txt', windows), 'C:/Users/Administrator/AppData/Local/Temp/probe.txt');
  assert.equal(normalizeRemotePath('~/probe.txt', windows), 'C:/Users/Administrator/probe.txt');
  assert.equal(normalizeRemotePath('D:\\data\\probe.txt', windows), 'D:/data/probe.txt');
  assert.equal(normalizeRemotePath('\\\\host\\share\\probe.txt', windows), '//host/share/probe.txt');
  assert.throws(() => normalizeRemotePath('C:probe.txt', windows), /Drive-relative/);
  assert.equal(remoteParent('C:/temp_meb'), 'C:/');
  assert.equal(remoteParent('C:/'), 'C:/');
});

test('POSIX remote path syntax is independent of the client operating system', () => {
  const context = { platform: 'posix', homeDir: '/home/test' };
  assert.equal(normalizeRemotePath('/tmp/ω/ış.txt', context), '/tmp/ω/ış.txt');
  assert.equal(normalizeRemotePath('literal\\backslash', context), 'literal\\backslash');
  assert.equal(remoteParent('/tmp/file.txt'), '/tmp');
});

test('Windows command envelope preserves literal Unicode, quotes, and both output pipes', () => {
  const command = `dir /b "C:\\temp_meb\\Omega ω private NN" & echo ığüşöç`;
  const wrapped = windowsCommand(command);
  const decoded = Buffer.from(wrapped.split(' -EncodedCommand ')[1], 'base64').toString('utf16le');
  assert.ok(decoded.includes(command));
  assert.ok(decoded.includes('chcp 65001>nul'));
  assert.ok(decoded.includes('StandardOutput.BaseStream.CopyToAsync'));
  assert.ok(decoded.includes('StandardError.BaseStream.CopyToAsync'));
  const source = `$x='ω'; Write-Output $x`;
  assert.equal(Buffer.from(powershellCommand(source).split(' -EncodedCommand ')[1], 'base64').toString('utf16le'), source);
});
