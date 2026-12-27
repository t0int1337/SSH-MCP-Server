/**
 * Turns the raw output of the platform collectors into one normalized shape, so the
 * GUI and MCP clients read Linux and Windows machines the same way. Unknown values
 * are left out instead of being reported as zero.
 */
export const FACTS_VERSION = 2;

const PSEUDO_FILESYSTEMS = /^(?:tmpfs|devtmpfs|ramfs|squashfs|efivarfs|iso9660|overlay|nsfs|autofs|fuse\..*|cgroup.*|proc|sysfs|devpts|none|udev|shm|run|dev)$/;
const VIRTUAL_GPU = /basic (?:display|render)|remote display|hyper-v|virtual|vmware|qxl|virtio|cirrus|bochs|red hat|mirror|parsec|indirect|idd|aspeed|matrox|1234:1111/i;
const HYPERVISORS = [
  [/kvm|qemu|proxmox/i, 'KVM/QEMU'], [/vmware/i, 'VMware'], [/virtualbox|innotek/i, 'VirtualBox'], [/\bxen\b/i, 'Xen'],
  [/microsoft corporation.*virtual machine/i, 'Hyper-V'], [/openstack/i, 'OpenStack'], [/amazon ec2/i, 'Amazon EC2'],
  [/google compute/i, 'Google Cloud'], [/parallels/i, 'Parallels'],
];
const VIRTUALIZATION_NAMES = { kvm: 'KVM/QEMU', qemu: 'KVM/QEMU', vmware: 'VMware', oracle: 'VirtualBox', microsoft: 'Hyper-V', xen: 'Xen', amazon: 'Amazon EC2', lxc: 'LXC', openvz: 'OpenVZ', docker: 'Docker', wsl: 'WSL' };
const MEMORY_TYPES = { 20: 'DDR', 21: 'DDR2', 24: 'DDR3', 26: 'DDR4', 27: 'LPDDR', 28: 'LPDDR2', 29: 'LPDDR3', 30: 'LPDDR4', 34: 'DDR5', 35: 'LPDDR5' };
const ARM_CORES = { '0xb76': 'ARM1176', '0xc07': 'Cortex-A7', '0xd03': 'Cortex-A53', '0xd05': 'Cortex-A55', '0xd07': 'Cortex-A57', '0xd08': 'Cortex-A72', '0xd0b': 'Cortex-A76', '0xd0c': 'Neoverse-N1', '0xd40': 'Neoverse-V1', '0xd49': 'Neoverse-N2' };
const BUS_TYPES = { 1: 'SCSI', 3: 'ATA', 7: 'USB', 8: 'RAID', 9: 'iSCSI', 10: 'SAS', 11: 'SATA', 12: 'SD', 13: 'MMC', 14: 'Virtual', 15: 'Virtual', 16: 'Storage Spaces', 17: 'NVMe' };
const HEALTH = { 0: 'healthy', 1: 'warning', 2: 'unhealthy' };

function number(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function positive(value) {
  const parsed = number(value);
  return parsed > 0 ? parsed : undefined;
}

function text(value) {
  const trimmed = String(value ?? '').replace(/\s+/g, ' ').trim();
  // Placeholders that board vendors leave in the firmware tables.
  return /^(?:|none|unknown|-|n\/a|default string|to be filled by o\.?e\.?m\.?|system (?:manufacturer|product name)|not specified)$/i.test(trimmed) ? undefined : trimmed;
}

function round(value, digits = 1) {
  return Number.isFinite(value) ? Number(value.toFixed(digits)) : undefined;
}

function percent(part, whole) {
  return whole > 0 && Number.isFinite(part) ? round((100 * part) / whole) : undefined;
}

/** Drop undefined values and empty containers so stored facts only hold what was measured. */
function compact(value) {
  if (Array.isArray(value)) return value.map(compact);
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value)
    .filter(([, item]) => item !== undefined && item !== null && item !== '')
    .map(([key, item]) => [key, compact(item)])
    .filter(([, item]) => !(item && typeof item === 'object' && !Array.isArray(item) && !Object.keys(item).length));
  return Object.fromEntries(entries);
}

function cleanCpuName(name) {
  return text(String(name ?? '').replace(/\((?:R|TM|C)\)/gi, '').replace(/\s+CPU\b(?=\s+(?:@|[A-Z]?\d))|\s+with Radeon.*$/gi, ''));
}

/** "Advanced Micro Devices, Inc. [AMD/ATI] Cezanne [Radeon Vega Series / ...]" -> "AMD Radeon Vega Series" */
function pciGpuName(name) {
  const short = name.replace(/ \(rev .*\)$/, '').replace(/^Advanced Micro Devices, Inc\. \[AMD\/ATI\]/, 'AMD').replace(/^NVIDIA Corporation/, 'NVIDIA').replace(/^Intel Corporation/, 'Intel').replace(/^ASPEED Technology, Inc\. /, '');
  const product = short.match(/^(\S+) .*\[([^\]]+)\]$/);
  return product ? `${product[1]} ${product[2].split(' / ')[0]}` : short;
}

function nvidiaGpus(lines) {
  return lines.map((line) => line.split(',').map((field) => field.trim())).filter((fields) => fields.length >= 5).map(([name, memory, driver, load, temperature]) => ({
    name, memoryBytes: positive(memory) && Number(memory) * 1024 ** 2, driver, usagePercent: number(load), temperatureC: number(temperature),
  }));
}

/** nvidia-smi knows more about a card than the generic adapter list; keep one entry per card. */
function mergeGpus(generic, nvidia) {
  const rest = nvidia.length ? generic.filter((gpu) => !/nvidia/i.test(gpu.name)) : generic;
  return [...nvidia, ...rest].map((gpu) => ({ ...gpu, virtual: VIRTUAL_GPU.test(gpu.name) || undefined }));
}

function splitPort(address) {
  const match = String(address).match(/^(.*):(\d+)$/);
  return match && { address: match[1].replace(/^\[|\]$/g, '').replace(/%.*$/, ''), port: Number(match[2]) };
}

function uniquePorts(ports) {
  const seen = new Map();
  for (const item of ports) {
    if (!item?.port) continue;
    const key = `${item.protocol}/${item.port}/${item.process || ''}`;
    const entry = seen.get(key) || { protocol: item.protocol, port: item.port, process: item.process || undefined, addresses: [] };
    if (!entry.addresses.includes(item.address)) entry.addresses.push(item.address);
    seen.set(key, entry);
  }
  return [...seen.values()].sort((a, b) => a.port - b.port || a.protocol.localeCompare(b.protocol)).slice(0, 300);
}

function storageTotals(filesystems) {
  const totalBytes = filesystems.reduce((sum, item) => sum + item.totalBytes, 0);
  const usedBytes = filesystems.reduce((sum, item) => sum + item.usedBytes, 0);
  return { totalBytes: totalBytes || undefined, usedBytes: totalBytes ? usedBytes : undefined, usedPercent: percent(usedBytes, totalBytes) };
}

function softwareVersion(value) {
  return String(value ?? '').match(/\d+(?:\.\d+)+[\w.+-]*/)?.[0];
}

export function parseLinuxFacts(output) {
  const records = {};
  const facts = {};
  const lscpu = {};
  const memory = {};
  let complete = false;
  for (const line of String(output).split(/\r?\n/)) {
    const [kind, ...fields] = line.split('\t');
    if (kind === 'END') complete = true;
    else if (kind === 'FACT') facts[fields[0]] = fields.slice(1).join(' ');
    else if (kind === 'LSCPU') lscpu[fields[0]] ??= fields[1];
    else if (kind === 'MEM') memory[fields[0]] = number(fields[1]);
    else if (/^[A-Z]+$/.test(kind) && fields.length) (records[kind] ??= []).push(fields);
  }
  if (!complete || !facts.kernelName) throw new Error('The remote host returned incomplete system facts');
  const all = (kind) => records[kind] || [];

  const threads = positive(facts.cpuThreads);
  // ARM boards report clusters instead of sockets, and "-" for unknown counts.
  const sockets = positive(lscpu['Socket(s)']) || positive(lscpu['Cluster(s)']) || positive(facts.cpuPackages) || 1;
  const perSocket = positive(lscpu['Core(s) per socket']) || positive(lscpu['Core(s) per cluster']);
  const cores = perSocket ? sockets * perSocket : positive(facts.cpuCores);
  const [total1, idle1, steal1, total2, idle2, steal2] = String(facts.cpuTicks || '').split(/\s+/).map(Number);
  const elapsed = total2 - total1;

  const memoryTotal = positive(memory.MemTotal);
  const memoryAvailable = memory.MemAvailable ?? (memory.MemFree === undefined ? undefined : memory.MemFree + (memory.Buffers || 0) + (memory.Cached || 0));
  const swapTotal = memory.SwapTotal;

  const filesystems = new Map();
  for (const [source, type, size, used, available, mount] of all('FS')) {
    if (!positive(size) || !mount) continue;
    if (mount !== '/' && (PSEUDO_FILESYSTEMS.test(type) || (type === '-' && PSEUDO_FILESYSTEMS.test(source)) || /^\/(?:proc|sys|dev|run|snap|var\/lib\/docker|tmp$)/.test(mount))) continue;
    // Bind mounts and subvolumes repeat the same device; the shortest path is the real one.
    const key = mount === '/' || type === 'overlay' ? mount : source;
    const previous = filesystems.get(key);
    if (previous && previous.mount.length <= mount.length) continue;
    filesystems.set(key, { mount, source, filesystem: type === '-' ? undefined : type, totalBytes: Number(size), usedBytes: Number(used), availableBytes: Number(available), usedPercent: percent(Number(used), Number(used) + Number(available)) });
  }
  const rootSource = filesystems.get('/')?.source;
  const mounted = [...filesystems.entries()].filter(([key, item]) => key === '/' || item.source !== rootSource || item.filesystem === 'overlay').map(([, item]) => item)
    .sort((a, b) => a.mount.localeCompare(b.mount));

  const virtualMachine = VIRTUALIZATION_NAMES[facts.virtualization] || detectHypervisor(facts.manufacturer, facts.model) || text(facts.virtualization);
  const [gateway] = all('ROUTE').map(([via, device]) => ({ via, device }));
  const memoryModules = all('DIMM').map(([size, type, speed]) => {
    const [, amount, unit] = size.match(/^(\d+)\s*(MB|GB|TB)/i) || [];
    return { bytes: amount && Number(amount) * { MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 }[unit.toUpperCase()], type: type === 'RAM' ? undefined : text(type), mhz: positive(parseInt(speed, 10)) };
  });

  return compact({
    schemaVersion: FACTS_VERSION,
    platform: facts.kernelName.toLowerCase(),
    hostname: facts.hostname,
    os: {
      id: facts.osId, name: facts.osName || facts.kernelName, version: facts.osVersion, kernel: facts.kernel, architecture: facts.architecture,
      timezone: text(facts.timezone), init: facts.init, packageCount: positive(facts.packageCount), rebootRequired: facts.rebootRequired === 'true',
    },
    system: {
      manufacturer: text(facts.manufacturer), model: text(facts.model), board: text(facts.board), bios: text(facts.bios),
      virtual: Boolean(virtualMachine), virtualization: virtualMachine,
      uptimeSeconds: positive(facts.uptimeSeconds), processCount: positive(facts.processCount), loggedInUsers: number(facts.loggedInUsers),
      failedServices: number(facts.failedServices), containersRunning: number(facts.containersRunning),
    },
    cpu: {
      model: cleanCpuName(text(lscpu['Model name']) || facts.cpuModel) || ARM_CORES[facts.cpuPart] || text(lscpu['Vendor ID']), sockets, cores: cores || threads, threads,
      maxMhz: positive(round(number(lscpu['CPU max MHz']), 0)) || positive(facts.cpuMaxMhz), currentMhz: positive(facts.cpuCurrentMhz),
      l3Cache: text(lscpu['L3 cache'])?.replace(/\s*\(.*$/, ''),
      usagePercent: elapsed > 0 ? percent(elapsed - (idle2 - idle1), elapsed) : undefined,
      stealPercent: elapsed > 0 ? percent(steal2 - steal1, elapsed) : undefined,
      loadAverage: facts.loadAverage?.split(' ').map(Number),
      temperatureC: positive(facts.cpuTemperatureMilli) && round(Number(facts.cpuTemperatureMilli) / 1000),
    },
    memory: {
      totalBytes: memoryTotal, availableBytes: memoryAvailable, usedBytes: memoryTotal && memoryTotal - memoryAvailable,
      usedPercent: percent(memoryTotal - memoryAvailable, memoryTotal),
      swapTotalBytes: swapTotal, swapUsedBytes: swapTotal === undefined ? undefined : swapTotal - (memory.SwapFree || 0),
      modules: memoryModules.length ? memoryModules : undefined,
    },
    storage: {
      ...storageTotals(mounted),
      filesystems: mounted,
      disks: all('DISK').map(([name, sectors, rotational, vendor, model]) => ({ name, model: text([vendor, model].filter((part) => part && part !== 'ATA').join(' ')), bytes: Number(sectors) * 512, kind: linuxDiskKind(name, rotational, `${vendor} ${model}`) })),
    },
    gpus: mergeGpus(all('GPU').map(([name]) => ({ name: pciGpuName(name) })), nvidiaGpus(all('NVIDIA').map((fields) => fields.join(' ')))),
    network: {
      gateway: gateway?.via, defaultInterface: gateway?.device, dns: [...new Set(all('DNS').map(([server]) => server))],
      interfaces: all('NET').map(([name, state, speed, mtu, physical, wireless, rx, tx, driver]) => ({
        name, up: state === 'up' || (state === 'unknown' && all('ADDR').some(([device]) => device === name)),
        physical: physical === '1', wireless: wireless === '1' || undefined, linkMbps: positive(speed), mtu: positive(mtu), driver: text(driver),
        rxBytes: number(rx), txBytes: number(tx), addresses: all('ADDR').filter(([device]) => device === name).map(([, address]) => address),
      })).filter((item) => item.physical || item.addresses.length),
      listeningPorts: uniquePorts(all('PORT').map(([protocol, address, process]) => ({ protocol, process: process?.replace(/:$/, ''), ...splitPort(address) }))),
    },
    software: Object.fromEntries(all('SOFT').map(([name, version]) => [name, softwareVersion(version)]).filter(([, version]) => version)),
  });
}

function detectHypervisor(manufacturer, model) {
  const description = `${manufacturer || ''} ${model || ''}`;
  return HYPERVISORS.find(([pattern]) => pattern.test(description))?.[1];
}

function linuxDiskKind(name, rotational, description) {
  if (/^(?:vd|xvd)/.test(name) || /qemu|virtual|vmware|virtio|msft/i.test(description)) return 'Virtual';
  if (name.startsWith('nvme')) return 'NVMe SSD';
  if (name.startsWith('mmcblk')) return 'SD/eMMC';
  return rotational === '1' ? 'HDD' : rotational === '0' ? 'SSD' : undefined;
}

function windowsDiskKind(disk) {
  if (disk.bus === 14 || disk.bus === 15 || /qemu|virtual|vmware|virtio|red hat|msft/i.test(disk.name || '')) return 'Virtual';
  const media = { 3: 'HDD', 4: 'SSD', 5: 'SCM' }[disk.media];
  if (disk.bus === 17) return 'NVMe SSD';
  return media;
}

function prefixLength(mask) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(mask)) return mask;
  return mask.split('.').reduce((bits, octet) => bits + Number(octet).toString(2).replaceAll('0', '').length, 0);
}

export function parseWindowsFacts(output) {
  let raw;
  try {
    raw = JSON.parse(String(output).trim());
  } catch {
    throw new Error('The remote host returned incomplete system facts');
  }
  const list = (value) => (Array.isArray(value) ? value : value ? [value] : []).filter(Boolean);
  const processors = list(raw.processors);
  const sum = (items, key) => items.reduce((total, item) => total + (Number(item[key]) || 0), 0);
  const loads = processors.map((item) => number(item.load)).filter((value) => value !== undefined);
  const pageFiles = list(raw.pageFiles);
  const memoryTotal = positive(raw.memoryTotalBytes);
  const memoryUsed = memoryTotal && memoryTotal - raw.memoryAvailableBytes;
  const filesystems = list(raw.volumes).map((item) => {
    const usedBytes = item.totalBytes - item.availableBytes;
    return { mount: item.mount, label: text(item.label), filesystem: item.filesystem, totalBytes: item.totalBytes, usedBytes, availableBytes: item.availableBytes, usedPercent: percent(usedBytes, item.totalBytes) };
  });
  const virtualMachine = detectHypervisor(raw.manufacturer, raw.model);
  const interfaces = list(raw.adapters).map((item) => ({
    name: item.name, driver: item.description, up: Boolean(item.up), physical: Boolean(item.physical), wireless: item.wireless || undefined,
    // A disconnected adapter reports the largest 64-bit number.
    linkMbps: item.up && Number(item.bitsPerSecond) < 1e13 ? positive(round(Number(item.bitsPerSecond) / 1e6, 0)) : undefined,
    rxBytes: number(item.rxBytes), txBytes: number(item.txBytes),
    addresses: list(item.addresses).filter((address) => !/^fe80:/i.test(address)).map((address) => { const [ip, mask] = address.split('/'); return `${ip}/${prefixLength(mask)}`; }),
    gateway: item.gateway, dns: list(item.dns),
  }));
  const primary = interfaces.find((item) => item.up && item.gateway);

  return compact({
    schemaVersion: FACTS_VERSION,
    platform: 'windows',
    hostname: raw.hostname,
    os: {
      id: 'windows', name: text(raw.osName)?.replace(/^Microsoft /, ''), version: raw.osRelease,
      kernel: [raw.osVersion, raw.osRevision].filter((part) => part || part === 0).join('.'), architecture: raw.architecture,
      timezone: raw.timezone, installedAt: raw.installedAt, rebootRequired: Boolean(raw.rebootRequired), domain: raw.domain,
    },
    system: {
      manufacturer: text(raw.manufacturer), model: text(raw.model), board: text(raw.board), bios: text(raw.bios),
      virtual: Boolean(virtualMachine), virtualization: virtualMachine, uptimeSeconds: positive(raw.uptimeSeconds), processCount: positive(raw.processCount),
    },
    cpu: {
      model: cleanCpuName(processors[0]?.name), sockets: processors.length || undefined, cores: sum(processors, 'cores') || undefined, threads: sum(processors, 'threads') || undefined,
      maxMhz: positive(processors[0]?.maxMhz), currentMhz: positive(processors[0]?.currentMhz),
      l3Cache: positive(processors[0]?.l3Kb) && `${round(sum(processors, 'l3Kb') / 1024, 0)} MiB`,
      usagePercent: loads.length ? round(loads.reduce((total, value) => total + value, 0) / loads.length) : undefined,
    },
    memory: {
      totalBytes: memoryTotal, availableBytes: raw.memoryAvailableBytes, usedBytes: memoryUsed, usedPercent: percent(memoryUsed, memoryTotal),
      swapTotalBytes: sum(pageFiles, 'totalBytes'), swapUsedBytes: sum(pageFiles, 'usedBytes'),
      modules: list(raw.memoryModules).map((item) => ({ bytes: item.bytes, type: MEMORY_TYPES[item.type], mhz: positive(item.mhz) })),
    },
    storage: {
      ...storageTotals(filesystems),
      filesystems,
      disks: list(raw.disks).map((item) => ({ name: text(item.name), bytes: item.bytes, kind: windowsDiskKind(item), bus: BUS_TYPES[item.bus], health: HEALTH[item.health] })),
    },
    gpus: mergeGpus(list(raw.gpus).map((item) => ({ name: item.name, memoryBytes: positive(item.memoryBytes), driver: item.driver })), nvidiaGpus(list(raw.nvidia))),
    network: {
      gateway: primary?.gateway, defaultInterface: primary?.name, dns: primary?.dns,
      interfaces: interfaces.map(({ gateway, dns, ...item }) => item).filter((item) => item.up || item.physical),
      listeningPorts: uniquePorts(list(raw.ports).map((item) => ({ protocol: 'tcp', ...item }))),
    },
    software: { ...Object.fromEntries(list(raw.software).map((item) => [item.name, softwareVersion(item.version)]).filter(([, version]) => version)), powershell: raw.powershell },
  });
}

/** Speed over all parallel streams, from the first byte of the earliest to the end of the last. */
function throughputMbps(rows) {
  // 000 is an upload that reached the time limit before the server could answer.
  const finished = rows.filter(([status, bytes]) => /^(?:2..|000)$/.test(status) && Number(bytes) > 0);
  if (!finished.length) return undefined;
  const seconds = Math.max(...finished.map((row) => Number(row[3]))) - Math.min(...finished.map((row) => Number(row[2])));
  const bytes = finished.reduce((total, row) => total + Number(row[1]), 0);
  return seconds > 0 ? round((bytes * 8) / seconds / 1e6) : undefined;
}

export function parseSpeed(output, measuredAt = new Date().toISOString()) {
  const meta = {};
  const rows = { DOWN: [], UP: [], LATENCY: [] };
  const errors = [];
  for (const line of String(output).split(/\r?\n/)) {
    const [kind, ...fields] = line.split('\t');
    if (kind === 'META') meta[fields[0].toLowerCase()] = fields[1];
    else if (kind === 'ERROR') errors.push(fields[0]);
    else if (rows[kind]) rows[kind].push(fields);
  }
  // Time to open a TCP connection is one round trip; the lowest sample has the least queueing.
  const latencies = rows.LATENCY.map(([lookup, connect]) => (Number(connect) - Number(lookup)) * 1000).filter((value) => value > 0);
  const downloadMbps = throughputMbps(rows.DOWN);
  const uploadMbps = throughputMbps(rows.UP);
  if (!downloadMbps && !uploadMbps) errors.push(rows.DOWN.some(([status]) => status === '429' || status === '403') ? 'The speed test service refused the request; try again later' : 'No connection to speed.cloudflare.com');
  return compact({
    measuredAt, downloadMbps, uploadMbps, latencyMs: latencies.length ? round(Math.min(...latencies)) : undefined,
    provider: 'speed.cloudflare.com', testLocation: meta.colo, country: meta.loc,
    error: errors[0],
  });
}

/** Snapshots saved before FACTS_VERSION 2 were flat; show them until the next collection. */
export function upgradeFacts(facts) {
  if (!facts || facts.schemaVersion) return facts;
  const filesystems = (facts.disks || []).filter((item) => item.totalBytes > 0 && !/^\/(?:run|dev|sys|proc)(?:\/|$)/.test(item.mount))
    .map((item) => ({ ...item, usePercent: undefined, usedPercent: percent(item.usedBytes, item.totalBytes) }));
  const used = facts.memoryTotalBytes - facts.memoryAvailableBytes;
  const windows = facts.platform === 'windows';
  return compact({
    schemaVersion: 1,
    platform: windows ? 'windows' : 'linux',
    hostname: facts.hostname,
    os: { id: facts.osId, name: facts.osName, kernel: facts.kernel, architecture: facts.architecture },
    system: { virtualization: VIRTUALIZATION_NAMES[facts.virtualization] || text(String(facts.virtualization ?? '').split(/\s/)[0]), uptimeSeconds: positive(facts.uptimeSeconds) },
    cpu: { model: cleanCpuName(facts.cpuModel), threads: positive(facts.cpuCores) },
    memory: { totalBytes: positive(facts.memoryTotalBytes), availableBytes: facts.memoryAvailableBytes, usedBytes: used, usedPercent: percent(used, facts.memoryTotalBytes) },
    storage: { ...storageTotals(filesystems), filesystems },
    gpus: [],
    network: {
      interfaces: (facts.addresses || []).filter((item) => !/^(?:lo|Loopback)/.test(item.interface)).map((item) => ({ name: item.interface, up: true, addresses: [item.address] })),
      listeningPorts: uniquePorts((facts.listeningPorts || []).map((item) => ({ protocol: item.protocol, ...splitPort(item.address) }))),
    },
  });
}

/** One short record per server, for lists. */
export function summarizeFacts(facts) {
  const gigabytes = (bytes) => (bytes === undefined ? undefined : round(bytes / 1024 ** 3));
  return compact({
    platform: facts.platform, hostname: facts.hostname, os: facts.os?.name, architecture: facts.os?.architecture, virtualization: facts.system?.virtualization,
    uptimeSeconds: facts.system?.uptimeSeconds, rebootRequired: facts.os?.rebootRequired || undefined,
    cpu: facts.cpu?.model, cpuCores: facts.cpu?.cores, cpuThreads: facts.cpu?.threads, cpuUsagePercent: facts.cpu?.usagePercent,
    memoryTotalGB: gigabytes(facts.memory?.totalBytes), memoryUsedPercent: facts.memory?.usedPercent,
    storageTotalGB: gigabytes(facts.storage?.totalBytes), storageUsedPercent: facts.storage?.usedPercent,
    gpus: facts.gpus?.filter((gpu) => !gpu.virtual).map((gpu) => gpu.name),
    downloadMbps: facts.internet?.downloadMbps, uploadMbps: facts.internet?.uploadMbps, latencyMs: facts.internet?.latencyMs,
  });
}
