import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLinuxFacts, parseSpeed, parseWindowsFacts, summarizeFacts, upgradeFacts } from '../src/inventory/facts.js';

const GB = 1024 ** 3;
const lines = (...rows) => rows.map((row) => row.join('\t')).join('\n');

const LINUX = lines(
  ['FACT', 'kernelName', 'Linux'], ['FACT', 'hostname', 'web'], ['FACT', 'osId', 'ubuntu'], ['FACT', 'osName', 'Ubuntu 24.04 LTS'], ['FACT', 'architecture', 'x86_64'],
  ['FACT', 'uptimeSeconds', '7200'], ['FACT', 'manufacturer', 'QEMU'], ['FACT', 'model', 'Standard PC'], ['FACT', 'board', 'Default string'], ['FACT', 'virtualization', 'kvm'], ['FACT', 'rebootRequired', 'true'],
  ['LSCPU', 'Model name', 'Intel(R) Xeon(R) CPU E5-2680 v4 @ 2.40GHz'], ['LSCPU', 'Socket(s)', '2'], ['LSCPU', 'Core(s) per socket', '4'],
  ['FACT', 'cpuThreads', '16'], ['FACT', 'cpuTicks', '1000 900 10 1200 1050 20'], ['FACT', 'loadAverage', '0.50 0.25 0.10'], ['FACT', 'cpuTemperatureMilli', '45500'],
  ['MEM', 'MemTotal', 16 * GB], ['MEM', 'MemAvailable', 12 * GB], ['MEM', 'SwapTotal', 2 * GB], ['MEM', 'SwapFree', GB], ['DIMM', '16 GB', 'DDR4', '3200 MT/s'],
  ['FS', '/dev/sda1', 'ext4', 100 * GB, 25 * GB, 75 * GB, '/'], ['FS', '/dev/sda1', 'ext4', 100 * GB, 25 * GB, 75 * GB, '/var/bind'], ['FS', 'tmpfs', 'tmpfs', GB, 0, GB, '/run'],
  ['FS', '/dev/sdb1', 'xfs', 300 * GB, 75 * GB, 225 * GB, '/mnt/my data'], ['FS', '/dev/loop1', 'squashfs', GB, GB, 0, '/snap/core/1'],
  ['DISK', 'nvme0n1', String(2 * GB / 512), '0', '', 'Fast Drive'], ['DISK', 'sdb', String(4 * GB / 512), '1', 'ATA', 'Slow Drive'], ['DISK', 'vda', '2048', '1', '', ''],
  ['GPU', 'Device 1234:1111 (rev 02)'], ['GPU', 'NVIDIA Corporation AD102 [GeForce RTX 4090] (rev a1)'], ['GPU', 'Advanced Micro Devices, Inc. [AMD/ATI] Cezanne [Radeon Vega Series / Radeon Vega Mobile Series]'], ['NVIDIA', 'NVIDIA RTX 4090, 24564, 550.54, 12, 41'],
  ['NET', 'eth0', 'up', '1000', '1500', '1', '0', '10', '20', 'virtio_net'], ['NET', 'veth1', 'up', '10000', '1500', '0', '0', '1', '1', ''], ['ADDR', 'eth0', '192.0.2.5/24'], ['ROUTE', '192.0.2.1', 'eth0'],
  ['PORT', 'tcp', '0.0.0.0:22', 'sshd'], ['PORT', 'tcp', '[::]:22', 'sshd'], ['PORT', 'udp', '127.0.0.53%lo:53', ''],
  ['SOFT', 'docker', 'Docker version 27.1.1, build 63125'], ['SOFT', 'git', 'command failed'], ['END'],
);

test('Linux facts are normalized', () => {
  const facts = parseLinuxFacts(LINUX);
  assert.deepEqual([facts.platform, facts.system.virtualization, facts.system.virtual, facts.system.board, facts.os.rebootRequired], ['linux', 'KVM/QEMU', true, undefined, true]);
  assert.equal(facts.cpu.model, 'Intel Xeon E5-2680 v4 @ 2.40GHz');
  assert.deepEqual([facts.cpu.sockets, facts.cpu.cores, facts.cpu.threads, facts.cpu.usagePercent, facts.cpu.stealPercent, facts.cpu.temperatureC], [2, 8, 16, 25, 5, 45.5]);
  assert.deepEqual([facts.memory.usedPercent, facts.memory.swapUsedBytes, facts.memory.modules[0]], [25, GB, { bytes: 16 * GB, type: 'DDR4', mhz: 3200 }]);
  assert.deepEqual(facts.storage.filesystems.map((item) => item.mount), ['/', '/mnt/my data']);
  assert.deepEqual([facts.storage.totalBytes, facts.storage.usedPercent], [400 * GB, 25]);
  assert.deepEqual(facts.storage.disks.map((disk) => [disk.kind, disk.model]), [['NVMe SSD', 'Fast Drive'], ['HDD', 'Slow Drive'], ['Virtual', undefined]]);
  assert.deepEqual(facts.gpus.map((gpu) => [gpu.name, gpu.virtual]), [['NVIDIA RTX 4090', undefined], ['Device 1234:1111', true], ['AMD Radeon Vega Series', undefined]]);
  assert.deepEqual(facts.network.interfaces.map((item) => [item.name, item.linkMbps, item.addresses]), [['eth0', 1000, ['192.0.2.5/24']]]);
  assert.deepEqual(facts.network.listeningPorts[0], { protocol: 'tcp', port: 22, process: 'sshd', addresses: ['0.0.0.0', '::'] });
  assert.deepEqual(facts.network.listeningPorts[1].addresses, ['127.0.0.53']);
  assert.deepEqual(facts.software, { docker: '27.1.1' });
  assert.deepEqual(summarizeFacts(facts).gpus, ['NVIDIA RTX 4090', 'AMD Radeon Vega Series']);
});

test('Linux facts cut off by a lost connection are rejected, and missing sources are left out', () => {
  assert.throws(() => parseLinuxFacts(LINUX.replace('\nEND', '')), /incomplete/);
  const facts = parseLinuxFacts(lines(['FACT', 'kernelName', 'Linux'], ['FACT', 'cpuPart', '0xd0b'], ['FACT', 'cpuThreads', '4'], ['LSCPU', 'Socket(s)', '-'], ['END']));
  assert.deepEqual(facts.cpu, { model: 'Cortex-A76', sockets: 1, cores: 4, threads: 4 });
  assert.equal('memory' in facts, false);
});

test('Windows facts are normalized', () => {
  const facts = parseWindowsFacts(JSON.stringify({
    hostname: 'BUILD', osName: 'Microsoft Windows Server 2025 Datacenter', osVersion: '10.0.26100', osRevision: 1742, osRelease: '24H2', manufacturer: 'Microsoft Corporation', model: 'Virtual Machine', rebootRequired: false,
    memoryTotalBytes: 32 * GB, memoryAvailableBytes: 8 * GB,
    processors: [{ name: 'AMD EPYC 7R13 48-Core Processor', cores: 8, threads: 16, maxMhz: 2650, load: 40, l3Kb: 32768 }, { name: 'AMD EPYC 7R13 48-Core Processor', cores: 8, threads: 16, maxMhz: 2650, load: 60, l3Kb: 32768 }],
    memoryModules: [{ bytes: 32 * GB, type: 26, mhz: 3200 }], pageFiles: [{ totalBytes: 4 * GB, usedBytes: GB }],
    volumes: { mount: 'C:', filesystem: 'NTFS', totalBytes: 100 * GB, availableBytes: 40 * GB }, disks: [{ name: 'Disk', bytes: 100 * GB, media: 4, bus: 17, health: 0 }],
    gpus: [{ name: 'Microsoft Basic Display Adapter', memoryBytes: 0 }],
    adapters: [{ name: 'Ethernet', up: true, physical: true, bitsPerSecond: '1000000000', addresses: ['192.0.2.6/255.255.255.224', 'fe80::1/64'], gateway: '192.0.2.1', dns: ['192.0.2.53'] }, { name: 'Spare', up: false, physical: true, bitsPerSecond: '9223372036854775807', addresses: [] }],
    ports: [{ address: '0.0.0.0', port: 3389, process: 'svchost' }], software: [{ name: 'git', version: '2.56.1.windows.2' }], powershell: '5.1.26100.1',
  }));
  assert.deepEqual([facts.os.name, facts.os.kernel, facts.system.virtualization], ['Windows Server 2025 Datacenter', '10.0.26100.1742', 'Hyper-V']);
  assert.deepEqual([facts.cpu.sockets, facts.cpu.cores, facts.cpu.threads, facts.cpu.usagePercent, facts.cpu.l3Cache], [2, 16, 32, 50, '64 MiB']);
  assert.deepEqual([facts.memory.usedPercent, facts.memory.modules[0].type, facts.storage.usedPercent, facts.storage.disks[0].kind, facts.gpus[0].virtual], [75, 'DDR4', 60, 'NVMe SSD', true]);
  assert.deepEqual(facts.network.interfaces.map((item) => [item.linkMbps, item.addresses]), [[1000, ['192.0.2.6/27']], [undefined, []]]);
  assert.deepEqual([facts.network.gateway, facts.network.dns], ['192.0.2.1', ['192.0.2.53']]);
  assert.throws(() => parseWindowsFacts('{"hostname":'), /incomplete/);
});

test('internet speed uses all streams, and refused or missing measurements are reported', () => {
  const speed = parseSpeed(lines(['META', 'colo', 'IST'], ['META', 'loc', 'TR'], ['LATENCY', '0.001', '0.021'], ['LATENCY', '0.001', '0.011'],
    ['DOWN', '200', '25000000', '0.5', '2.0'], ['DOWN', '200', '25000000', '0.6', '2.5'], ['DOWN', '403', '16', '0.1', '9'], ['UP', '000', '5000000', '0', '8'], ['END']));
  assert.deepEqual([speed.downloadMbps, speed.uploadMbps, speed.latencyMs, speed.testLocation, speed.country, speed.error], [200, 5, 10, 'IST', 'TR', undefined]);
  assert.match(parseSpeed('DOWN\t403\t16\t0.1\t0.2\nEND').error, /refused/);
  assert.match(parseSpeed('END').error, /No connection/);
});

test('snapshots in the old flat format stay readable', () => {
  const facts = upgradeFacts({ platform: 'unix', hostname: 'old', osName: 'Debian', virtualization: 'none none', cpuCores: 2, memoryTotalBytes: 4 * GB, memoryAvailableBytes: GB,
    disks: [{ mount: '/', totalBytes: 10 * GB, usedBytes: 5 * GB, availableBytes: 5 * GB, usePercent: '50%' }, { mount: '/run/lock', totalBytes: GB, usedBytes: 0, availableBytes: GB }],
    addresses: [{ interface: 'lo', address: '127.0.0.1/8' }, { interface: 'eth0', address: '192.0.2.7/24' }], listeningPorts: [{ protocol: 'tcp', address: '*:22' }] });
  assert.deepEqual([facts.cpu.threads, facts.memory.usedPercent, facts.storage.usedPercent, facts.network.interfaces.length, facts.network.listeningPorts[0].port], [2, 75, 50, 1, 22]);
  assert.equal(facts.system?.virtualization, undefined);
});
