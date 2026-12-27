/* Inventory view: one comparable row per server; a row opens into its full record. */
const inventory = { records: new Map(), activity: {}, open: null, timer: null, received: '', sort: 'name', filter: '' };

const view = Object.fromEntries([
  'serversTab', 'inventoryTab', 'serversView', 'inventoryView', 'inventoryRows', 'inventoryEmpty', 'inventoryNote',
  'inventoryFilter', 'inventorySort', 'collectAll', 'editorInventory', 'editorInventoryText', 'editorInventoryOpen',
].map((id) => [id, document.getElementById(id)]));

function node(tag, className, ...children) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children.filter((child) => child !== undefined && child !== null && child !== ''));
  return element;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return undefined;
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))} ${units[unit]}`;
}

function formatSpeed(mbps) {
  if (!Number.isFinite(mbps)) return undefined;
  return mbps >= 1000 ? `${(mbps / 1000).toFixed(1)} Gbps` : `${mbps >= 10 ? Math.round(mbps) : mbps} Mbps`;
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds)) return undefined;
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  return days ? `${days}d ${hours}h` : `${hours}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function formatTime(iso) {
  return iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : undefined;
}

function percentText(value) {
  return Number.isFinite(value) ? `${Math.round(value)}%` : undefined;
}

function joined(...parts) {
  return parts.filter((part) => part !== undefined && part !== null && part !== '').join(', ');
}

function usage(percent, label) {
  const cell = node('div', 'usage', node('span', '', label || 'Unknown'));
  if (Number.isFinite(percent)) {
    const bar = node('div', `meter${percent >= 90 ? ' full' : ''}`, node('span'));
    // Set through CSSOM: the content security policy blocks style attributes.
    bar.firstChild.style.width = `${Math.min(100, Math.max(1, percent))}%`;
    bar.title = `${Math.round(percent)}% used`;
    cell.append(bar);
  }
  return cell;
}

function twoLines(first, second) {
  return node('div', '', node('span', 'primary-line', first || 'Unknown'), second ? node('span', 'secondary-line', second) : undefined);
}

function realGpus(facts) {
  return (facts.gpus || []).filter((gpu) => !gpu.virtual);
}

function coreText(cpu = {}) {
  if (!cpu.threads) return undefined;
  return cpu.cores && cpu.cores !== cpu.threads ? `${cpu.cores} cores, ${cpu.threads} threads` : `${cpu.threads} cores`;
}

function activityText(name) {
  const activity = inventory.activity[name];
  if (activity?.state === 'queued') return 'Waiting';
  if (activity?.state === 'facts') return 'Reading system';
  if (activity?.state === 'speed') return 'Testing internet speed';
  return undefined;
}

function definition(entries) {
  const list = node('dl', 'facts');
  for (const [label, value] of entries) {
    if (value === undefined || value === null || value === '') continue;
    list.append(node('dt', '', label), node('dd', '', value));
  }
  return list;
}

function block(title, className, ...content) {
  return node('section', `fact-block ${className}`.trim(), node('h3', '', title), ...content);
}

function smallTable(headings, rows) {
  if (!rows.length) return undefined;
  const head = node('tr', '', ...headings.map((heading) => node('th', '', heading)));
  return node('div', 'table-scroll', node('table', 'fact-table', node('thead', '', head),
    node('tbody', '', ...rows.map((cells) => node('tr', '', ...cells.map((cell) => node('td', '', cell ?? '')))))));
}

function memoryModules(modules = []) {
  const groups = new Map();
  for (const item of modules) {
    const label = joined(formatBytes(item.bytes), item.type, item.mhz && `${item.mhz} MT/s`);
    groups.set(label, (groups.get(label) || 0) + 1);
  }
  return [...groups].map(([label, count]) => `${count} × ${label}`).join('; ');
}

function renderDetails(server, record) {
  const { facts } = record;
  const { os = {}, system = {}, cpu = {}, memory = {}, storage = {}, network = {}, internet, software = {} } = facts;
  const windows = facts.platform === 'windows';

  const refresh = createText('button', 'secondary', 'Collect again');
  refresh.type = 'button';
  refresh.disabled = !server.enabled || Boolean(activityText(server.name));
  refresh.addEventListener('click', () => collect([server.name]));
  const speed = createText('button', 'secondary', 'Test internet speed');
  speed.type = 'button';
  speed.disabled = refresh.disabled;
  speed.addEventListener('click', () => collect([server.name], true));

  const interfaces = (network.interfaces || []).map((item) => [
    item.name, item.up ? 'Up' : 'Down', item.linkMbps ? formatSpeed(item.linkMbps) : item.wireless ? 'Wireless' : '',
    (item.addresses || []).join(', '), formatBytes(item.rxBytes), formatBytes(item.txBytes),
  ]);
  const ports = (network.listeningPorts || []).map((item) => node('li', '', node('span', 'port', `${item.port}/${item.protocol}`), ` ${item.process || ''}`));

  return node('div', 'details-panel',
    node('div', 'details-bar', node('span', 'muted', `Collected ${formatTime(record.collectedAt)}`), refresh, speed),
    node('div', 'fact-grid',
      block('System', '', definition([
        ['Operating system', joined(os.name, os.id === 'windows' ? os.version : undefined)], [windows ? 'Build' : 'Kernel', os.kernel], ['Architecture', os.architecture],
        ['Hostname', facts.hostname], ['Hardware', [system.manufacturer, system.model].filter(Boolean).join(' ')], ['Mainboard', system.board], ['Firmware', system.bios],
        ['Virtualization', system.virtualization || (system.virtual === false ? 'None, physical machine' : undefined)],
        ['Uptime', formatDuration(system.uptimeSeconds)], ['Installed', formatTime(os.installedAt)], ['Time zone', os.timezone], ['Domain', os.domain],
        ['Processes', system.processCount], ['Signed-in users', system.loggedInUsers], ['Packages', os.packageCount], ['Failed services', system.failedServices || undefined],
        ['Running containers', system.containersRunning], ['Restart needed', os.rebootRequired ? 'Yes' : os.rebootRequired === false ? 'No' : undefined],
      ])),
      block('Processor', '', definition([
        ['Model', cpu.model], ['Sockets', cpu.sockets], ['Cores', cpu.cores], ['Threads', cpu.threads],
        ['Clock', joined(cpu.maxMhz && `${(cpu.maxMhz / 1000).toFixed(2)} GHz max`, cpu.currentMhz && `${(cpu.currentMhz / 1000).toFixed(2)} GHz now`)],
        ['L3 cache', cpu.l3Cache], ['Usage', percentText(cpu.usagePercent)], ['Load average', cpu.loadAverage?.join(', ')],
        ['Taken by host', system.virtual && cpu.stealPercent ? `${cpu.stealPercent}%` : undefined], ['Temperature', cpu.temperatureC && `${cpu.temperatureC} °C`],
      ])),
      block('Memory', '', definition([
        ['Installed', memoryModules(memory.modules)], ['Usable', formatBytes(memory.totalBytes)], ['In use', joined(formatBytes(memory.usedBytes), percentText(memory.usedPercent))],
        ['Available', formatBytes(memory.availableBytes)],
        [windows ? 'Page file' : 'Swap', memory.swapTotalBytes === undefined ? undefined : memory.swapTotalBytes ? `${formatBytes(memory.swapUsedBytes)} of ${formatBytes(memory.swapTotalBytes)}` : 'None'],
      ])),
      block('Internet', '', definition(internet ? [
        ['Download', formatSpeed(internet.downloadMbps)], ['Upload', formatSpeed(internet.uploadMbps)], ['Latency', internet.latencyMs && `${internet.latencyMs} ms`],
        ['Test location', joined(internet.testLocation, internet.country)], ['Measured', formatTime(internet.measuredAt)], ['Last problem', internet.error],
      ] : [['Speed', 'Not measured yet']]), definition([['Gateway', network.gateway], ['DNS', (network.dns || []).join(', ')], ['Main adapter', network.defaultInterface]])),
      block('Graphics', '', definition((facts.gpus?.length ? facts.gpus : [{ name: 'No adapter found' }]).map((gpu, index) => [
        `Adapter ${index + 1}`, joined(gpu.name, gpu.virtual ? undefined : formatBytes(gpu.memoryBytes), gpu.driver && `driver ${gpu.driver}`, gpu.temperatureC && `${gpu.temperatureC} °C`, gpu.usagePercent !== undefined ? `${gpu.usagePercent}% busy` : undefined),
      ]))),
      block('Software', '', Object.keys(software).length ? definition(Object.entries(software)) : createText('p', 'muted', 'No known runtimes found')),
      block('Storage', 'wide', smallTable(['Volume', 'Type', 'Used', 'Size', 'Free'], (storage.filesystems || []).map((item) => [
        joined(item.mount, item.label), item.filesystem, usage(item.usedPercent, percentText(item.usedPercent)), formatBytes(item.totalBytes), formatBytes(item.availableBytes),
      ])), smallTable(['Disk', 'Kind', 'Connection', 'Size', 'Health'], (storage.disks || []).map((item) => [
        item.model ? `${item.model} (${item.name})` : item.name, item.kind, item.bus, formatBytes(item.bytes), item.health,
      ]))),
      block('Network adapters', 'wide', smallTable(['Name', 'State', 'Link', 'Addresses', 'Received', 'Sent'], interfaces)),
      block('Listening ports', 'wide', ports.length ? node('ul', 'ports', ...ports) : createText('p', 'muted', 'None found')),
    ));
}

function sortedServers() {
  const facts = (server) => inventory.records.get(server.name)?.facts;
  const measure = {
    cpu: (item) => item?.cpu?.threads, memory: (item) => item?.memory?.totalBytes, storage: (item) => item?.storage?.totalBytes,
    download: (item) => item?.internet?.downloadMbps, memoryUse: (item) => item?.memory?.usedPercent, storageUse: (item) => item?.storage?.usedPercent,
  }[inventory.sort];
  const query = inventory.filter.trim().toLowerCase();
  const matches = state.servers.filter((server) => {
    if (!query) return true;
    const item = facts(server);
    return [server.name, server.description, ...(server.tags || []), item?.hostname, item?.os?.name, item?.cpu?.model, item?.platform, ...(item?.gpus || []).map((gpu) => gpu.name)]
      .some((value) => String(value || '').toLowerCase().includes(query));
  });
  return matches.sort((a, b) => (measure ? (measure(facts(b)) ?? -1) - (measure(facts(a)) ?? -1) : 0) || a.name.localeCompare(b.name));
}

function renderInventory() {
  const scroll = view.inventoryView.scrollTop;
  const focused = document.activeElement?.dataset?.server;
  const servers = sortedServers();
  view.inventoryRows.replaceChildren();
  view.inventoryEmpty.hidden = servers.length > 0;
  view.inventoryEmpty.textContent = state.servers.length ? 'No server matches this filter' : 'Add a server to see its hardware here';

  for (const server of servers) {
    const record = inventory.records.get(server.name);
    const activity = inventory.activity[server.name];
    const working = activityText(server.name);
    const open = inventory.open === server.name && record;
    const row = node('tr', `${server.enabled ? '' : 'disabled'} ${open ? 'selected' : ''}`.trim());

    const name = createText('button', 'row-toggle', server.name);
    name.type = 'button';
    name.dataset.server = server.name;
    name.disabled = !record;
    name.setAttribute('aria-expanded', String(Boolean(open)));
    name.addEventListener('click', () => { inventory.open = open ? null : server.name; renderInventory(); });
    const note = working || (activity?.state === 'failed' ? 'Last collection failed' : record ? formatTime(record.collectedAt) : server.enabled ? 'Not collected' : 'Disabled');
    const status = createText('span', `secondary-line${working ? ' working' : activity?.state === 'failed' ? ' failed' : ''}`, note);
    if (activity?.error) status.title = activity.error;
    row.append(node('td', '', name, status));

    if (!record) {
      const reason = node('td', 'muted-cell', activity?.error || (!server.enabled ? 'This profile is disabled.' : server.hostFingerprint ? 'No facts saved yet.' : 'Test this server once to trust its host key. Its facts are collected right after.'));
      reason.colSpan = 6;
      const action = createText('button', 'table-button', server.hostFingerprint ? 'Collect' : 'Test');
      action.type = 'button';
      action.disabled = !server.enabled || Boolean(working);
      action.addEventListener('click', () => (server.hostFingerprint ? collect([server.name]) : testSavedServer(server.name)));
      row.append(reason, node('td', '', action));
    } else {
      const { facts } = record;
      const { os = {}, cpu = {}, memory = {}, storage = {}, system = {}, internet = {} } = facts;
      row.append(
        node('td', '', twoLines(os.name, joined(system.virtualization || (system.virtual === false ? 'Physical' : undefined), os.architecture))),
        node('td', '', twoLines(cpu.model, joined(coreText(cpu), realGpus(facts).map((gpu) => gpu.name).join(', ')))),
        node('td', 'number', usage(memory.usedPercent, joined(formatBytes(memory.totalBytes), percentText(memory.usedPercent)))),
        node('td', 'number', usage(storage.usedPercent, joined(formatBytes(storage.totalBytes), percentText(storage.usedPercent)))),
        node('td', 'number', internet.downloadMbps || internet.uploadMbps
          ? twoLines(`${formatSpeed(internet.downloadMbps) || 'Unknown'} down`, joined(internet.uploadMbps && `${formatSpeed(internet.uploadMbps)} up`, internet.latencyMs && `${Math.round(internet.latencyMs)} ms`))
          : createText('span', 'muted-cell', internet.error ? 'Test failed' : 'Not measured')),
        node('td', 'number', formatDuration(system.uptimeSeconds) || ''),
      );
      const action = createText('button', 'table-button', 'Collect');
      action.type = 'button';
      action.disabled = !server.enabled || Boolean(working);
      action.addEventListener('click', () => collect([server.name]));
      row.append(node('td', '', action));
    }
    view.inventoryRows.append(row);

    if (open) {
      const cell = node('td', 'details-cell');
      cell.colSpan = 8;
      if (activity?.error) cell.append(createText('p', 'problem', `Last collection failed: ${activity.error}`));
      cell.append(renderDetails(server, record));
      view.inventoryRows.append(node('tr', 'details-row', cell));
    }
  }

  const busy = state.servers.filter((server) => activityText(server.name)).length;
  const saved = state.servers.filter((server) => inventory.records.has(server.name)).length;
  view.inventoryNote.textContent = busy ? `Collecting from ${busy} ${busy === 1 ? 'server' : 'servers'}` : `${saved} of ${state.servers.length} servers collected`;
  view.collectAll.disabled = busy > 0 || !state.servers.length;
  renderEditorInventory();
  view.inventoryView.scrollTop = scroll;
  if (focused) view.inventoryRows.querySelector(`[data-server="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
}

function renderEditorInventory() {
  const name = state.originalName;
  const record = inventory.records.get(name);
  view.editorInventory.hidden = !name;
  view.editorInventoryOpen.hidden = !record;
  if (!name) return;
  const facts = record?.facts;
  view.editorInventoryText.textContent = activityText(name) || (facts
    ? joined(facts.os?.name, facts.cpu?.threads && `${facts.cpu.threads} threads`, facts.memory?.totalBytes && `${formatBytes(facts.memory.totalBytes)} memory`, facts.storage?.totalBytes && `${formatBytes(facts.storage.totalBytes)} storage`, facts.internet?.downloadMbps && `${formatSpeed(facts.internet.downloadMbps)} download`)
    : inventory.activity[name]?.error || 'No facts yet. They are collected when a trusted server is saved or tested.');
}

async function loadInventory() {
  clearTimeout(inventory.timer);
  const result = await api('/api/inventory');
  inventory.records = new Map(result.records.map((record) => [record.server, record]));
  inventory.activity = result.activity;
  // Rebuilding the table while polling would drop the reader's text selection for nothing.
  const received = JSON.stringify([result, state.servers]);
  if (received !== inventory.received) renderInventory();
  inventory.received = received;
  if (Object.values(result.activity).some((item) => item.state !== 'failed')) {
    inventory.timer = setTimeout(() => loadInventory().catch((error) => setStatus(error.message, 'error')), 1500);
  }
}

async function collect(servers, speedTest) {
  try {
    await api('/api/inventory/collect', { method: 'POST', body: JSON.stringify({ servers, speedTest }) });
    await loadInventory();
  } catch (error) {
    setStatus(error.message, 'error');
  }
}

function showView(name) {
  const isInventory = name === 'inventory';
  view.serversView.hidden = isInventory;
  view.inventoryView.hidden = !isInventory;
  view.serversTab.setAttribute('aria-pressed', String(!isInventory));
  view.inventoryTab.setAttribute('aria-pressed', String(isInventory));
}

view.serversTab.addEventListener('click', () => showView('servers'));
view.inventoryTab.addEventListener('click', () => showView('inventory'));
view.collectAll.addEventListener('click', () => collect(undefined));
view.inventoryFilter.addEventListener('input', () => { inventory.filter = view.inventoryFilter.value; renderInventory(); });
view.inventorySort.addEventListener('change', () => { inventory.sort = view.inventorySort.value; renderInventory(); });
view.editorInventoryOpen.addEventListener('click', () => { inventory.open = state.originalName; inventory.filter = view.inventoryFilter.value = ''; showView('inventory'); renderInventory(); view.inventoryRows.querySelector('.selected')?.scrollIntoView({ block: 'start' }); });
