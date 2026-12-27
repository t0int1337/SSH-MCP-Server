const state = {
  token: '',
  servers: [],
  originalName: null,
};

const elements = Object.fromEntries([
  'registryPath', 'status', 'newServer', 'serverCount', 'serverRows', 'emptyState',
  'editorHeading', 'editorSubtitle', 'serverForm', 'enabled', 'name', 'description',
  'tags', 'host', 'port', 'username', 'authType', 'passwordField', 'password',
  'jumpHost', 'jumpHostProfiles',
  'keyPathField', 'privateKeyPath', 'passphraseField', 'passphrase', 'hostFingerprint',
  'clearFingerprint', 'readyTimeout', 'commandTimeout', 'keepaliveInterval', 'keepaliveCountMax',
  'idleTimeout', 'maxOutputBytes', 'maxConcurrentOperations', 'compression',
  'deleteServer', 'testServer',
].map((id) => [id, document.getElementById(id)]));

function setStatus(message, type = '') {
  elements.status.textContent = message;
  elements.status.className = `status ${type}`.trim();
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      Authorization: `Bearer ${state.token}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Request failed');
  return result;
}

function authenticationLabel(type) {
  if (type === 'privateKey') return 'Private key';
  if (type === 'password') return 'Password';
  return 'SSH agent';
}

function createText(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = text;
  return element;
}

function renderServers() {
  elements.serverRows.replaceChildren();
  elements.serverCount.textContent = String(state.servers.length);
  elements.emptyState.hidden = state.servers.length > 0;
  elements.jumpHostProfiles.replaceChildren(...state.servers.map((server) => {
    const option = document.createElement('option');
    option.value = server.name;
    return option;
  }));

  for (const server of state.servers) {
    const row = document.createElement('tr');
    if (server.name === state.originalName) row.classList.add('selected');
    if (!server.enabled) row.classList.add('disabled');

    const nameCell = document.createElement('td');
    nameCell.append(createText('span', 'server-name', server.name));
    if (server.description) nameCell.append(createText('span', 'server-description', server.description));
    row.append(nameCell);
    row.append(createText('td', '', `${server.host}:${server.port}${server.jumpHost ? ` via ${server.jumpHost}` : ''}`));
    row.append(createText('td', '', authenticationLabel(server.authType)));
    row.append(createText('td', `trust ${server.hostFingerprint ? 'trusted' : 'untrusted'}`, server.hostFingerprint ? 'Trusted' : 'Not trusted'));

    const actions = document.createElement('td');
    const actionRow = document.createElement('div');
    actionRow.className = 'row-actions';
    const edit = createText('button', 'table-button', 'Edit');
    edit.type = 'button';
    edit.addEventListener('click', () => selectServer(server.name));
    const test = createText('button', 'table-button', 'Test');
    test.type = 'button';
    test.addEventListener('click', () => testSavedServer(server.name));
    actionRow.append(edit, test);
    actions.append(actionRow);
    row.append(actions);
    elements.serverRows.append(row);
  }
}

function updateAuthFields() {
  const type = elements.authType.value;
  elements.passwordField.hidden = type !== 'password';
  elements.keyPathField.hidden = type !== 'privateKey';
  elements.passphraseField.hidden = type !== 'privateKey';
}

function resetForm() {
  state.originalName = null;
  elements.serverForm.reset();
  elements.port.value = 22;
  elements.enabled.checked = true;
  elements.authType.value = 'agent';
  elements.readyTimeout.value = 20000;
  elements.commandTimeout.value = 120000;
  elements.keepaliveInterval.value = 10000;
  elements.keepaliveCountMax.value = 3;
  elements.idleTimeout.value = 300000;
  elements.maxOutputBytes.value = 8388608;
  elements.maxConcurrentOperations.value = 4;
  elements.editorHeading.textContent = 'Add server';
  elements.editorSubtitle.textContent = 'New profile';
  elements.deleteServer.hidden = true;
  elements.clearFingerprint.disabled = true;
  updateAuthFields();
  renderServers();
  renderInventory();
  elements.name.focus();
}

function selectServer(name) {
  const server = state.servers.find((item) => item.name === name);
  if (!server) return;
  state.originalName = name;
  elements.name.value = server.name;
  elements.description.value = server.description;
  elements.tags.value = server.tags.join(', ');
  elements.host.value = server.host;
  elements.port.value = server.port;
  elements.username.value = server.username;
  elements.jumpHost.value = server.jumpHost || '';
  elements.enabled.checked = server.enabled;
  elements.authType.value = server.authType;
  elements.password.value = '';
  elements.password.placeholder = server.hasPassword ? 'Stored; leave blank to keep' : '';
  elements.privateKeyPath.value = server.privateKeyPath;
  elements.passphrase.value = '';
  elements.passphrase.placeholder = server.hasPassphrase ? 'Stored; leave blank to keep' : 'Optional';
  elements.hostFingerprint.value = server.hostFingerprint || '';
  elements.readyTimeout.value = server.settings.readyTimeout;
  elements.commandTimeout.value = server.settings.commandTimeout ?? 120000;
  elements.keepaliveInterval.value = server.settings.keepaliveInterval;
  elements.keepaliveCountMax.value = server.settings.keepaliveCountMax;
  elements.idleTimeout.value = server.settings.idleTimeout;
  elements.maxOutputBytes.value = server.settings.maxOutputBytes;
  elements.maxConcurrentOperations.value = server.settings.maxConcurrentOperations;
  elements.compression.checked = server.settings.compression;
  elements.editorHeading.textContent = server.name;
  elements.editorSubtitle.textContent = server.enabled ? 'Enabled profile' : 'Disabled profile';
  elements.deleteServer.hidden = false;
  elements.clearFingerprint.disabled = !server.hostFingerprint;
  updateAuthFields();
  renderServers();
  renderEditorInventory();
}

function formPayload() {
  return {
    originalName: state.originalName,
    name: elements.name.value.trim(),
    description: elements.description.value.trim(),
    tags: elements.tags.value,
    host: elements.host.value.trim(),
    port: Number(elements.port.value),
    username: elements.username.value.trim(),
    jumpHost: elements.jumpHost.value.trim() || undefined,
    enabled: elements.enabled.checked,
    authType: elements.authType.value,
    password: elements.password.value || undefined,
    privateKeyPath: elements.privateKeyPath.value.trim(),
    passphrase: elements.passphrase.value || undefined,
    hostFingerprint: elements.hostFingerprint.value || null,
    settings: {
      readyTimeout: Number(elements.readyTimeout.value),
      commandTimeout: Number(elements.commandTimeout.value),
      keepaliveInterval: Number(elements.keepaliveInterval.value),
      keepaliveCountMax: Number(elements.keepaliveCountMax.value),
      idleTimeout: Number(elements.idleTimeout.value),
      maxOutputBytes: Number(elements.maxOutputBytes.value),
      maxConcurrentOperations: Number(elements.maxConcurrentOperations.value),
      compression: elements.compression.checked,
    },
  };
}

async function loadServers(selectedName = state.originalName) {
  const result = await api('/api/servers');
  state.servers = result.servers;
  elements.registryPath.textContent = result.dataDir;
  if (selectedName && state.servers.some((server) => server.name === selectedName)) selectServer(selectedName);
  else renderServers();
  await loadInventory();
}

async function saveServer() {
  if (!elements.serverForm.reportValidity()) return null;
  setStatus('Saving');
  const result = await api('/api/servers', { method: 'POST', body: JSON.stringify(formPayload()) });
  state.originalName = result.name;
  await loadServers(result.name);
  setStatus(result.collecting ? 'Saved; collecting system facts' : 'Saved', 'success');
  return result.name;
}

async function testSavedServer(name) {
  try {
    setStatus(`Testing ${name}`);
    const result = await api(`/api/servers/${encodeURIComponent(name)}/test`, { method: 'POST' });
    await loadServers(name);
    setStatus(`Connected; ${result.fingerprint}`, 'success');
  } catch (error) {
    setStatus(error.message, 'error');
  }
}

elements.serverForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    await saveServer();
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

elements.testServer.addEventListener('click', async () => {
  try {
    const name = await saveServer();
    if (name) await testSavedServer(name);
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

elements.deleteServer.addEventListener('click', async () => {
  if (!state.originalName || !window.confirm(`Delete ${state.originalName}?`)) return;
  try {
    await api(`/api/servers/${encodeURIComponent(state.originalName)}`, { method: 'DELETE' });
    setStatus('Deleted', 'success');
    await loadServers(null);
    resetForm();
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

elements.clearFingerprint.addEventListener('click', async () => {
  if (!state.originalName) return;
  try {
    await api(`/api/servers/${encodeURIComponent(state.originalName)}/fingerprint`, { method: 'DELETE' });
    await loadServers(state.originalName);
    setStatus('Trust cleared', 'success');
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

elements.newServer.addEventListener('click', () => { showView('servers'); resetForm(); });
elements.authType.addEventListener('change', updateAuthFields);

async function initialize() {
  const hash = new URLSearchParams(window.location.hash.slice(1));
  state.token = hash.get('token') || sessionStorage.getItem('sshMcpToken') || '';
  if (state.token) sessionStorage.setItem('sshMcpToken', state.token);
  history.replaceState(null, '', window.location.pathname);
  if (!state.token) {
    setStatus('Missing GUI session token', 'error');
    return;
  }
  try {
    await loadServers();
    resetForm();
    setStatus('Ready', 'success');
  } catch (error) {
    setStatus(error.message, 'error');
  }
}

initialize();
