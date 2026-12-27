# Emits one JSON object that inventory/facts.js turns into normalized facts.
$ErrorActionPreference = 'Stop'
# Any single source can be missing (Server Core, old builds, restricted accounts).
function Get-Safe([scriptblock]$Block) { try { & $Block } catch { } }
function Get-Class([string]$Name, [string]$Namespace = 'root/cimv2', [string]$Filter) {
  try {
    if ($Filter) { Get-CimInstance -Namespace $Namespace -ClassName $Name -Filter $Filter -OperationTimeoutSec 25 }
    else { Get-CimInstance -Namespace $Namespace -ClassName $Name -OperationTimeoutSec 25 }
  } catch { }
}
function Format-Date($Value) { if ($Value) { $Value.ToUniversalTime().ToString('o') } }

$os = Get-Class Win32_OperatingSystem
$computer = Get-Class Win32_ComputerSystem
$bios = Get-Class Win32_BIOS
$board = Get-Class Win32_BaseBoard
$current = Get-Safe { Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' }
$processes = @{}
foreach ($process in [Diagnostics.Process]::GetProcesses()) { $processes[[int]$process.Id] = $process.ProcessName }

$facts = [ordered]@{
  hostname = $env:COMPUTERNAME
  osName = $os.Caption; osVersion = $os.Version; osRelease = $current.DisplayVersion; osRevision = $current.UBR
  architecture = $env:PROCESSOR_ARCHITECTURE
  installedAt = Format-Date $os.InstallDate; bootedAt = Format-Date $os.LastBootUpTime
  uptimeSeconds = $(if ($os) { [int64]([DateTime]::Now - $os.LastBootUpTime).TotalSeconds })
  timezone = [TimeZoneInfo]::Local.Id
  manufacturer = $computer.Manufacturer; model = $computer.Model; hypervisorPresent = $computer.HypervisorPresent
  board = $board.Product; bios = $bios.SMBIOSBIOSVersion
  domain = $(if ($computer.PartOfDomain) { $computer.Domain })
  processCount = $processes.Count
  rebootRequired = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') -or (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired')
  memoryTotalBytes = [int64]$os.TotalVisibleMemorySize * 1024; memoryAvailableBytes = [int64]$os.FreePhysicalMemory * 1024
}

$facts.processors = @(Get-Class Win32_Processor | ForEach-Object {
  @{ name = $_.Name; cores = $_.NumberOfCores; threads = $_.NumberOfLogicalProcessors; maxMhz = $_.MaxClockSpeed; currentMhz = $_.CurrentClockSpeed
     load = $_.LoadPercentage; l3Kb = $_.L3CacheSize; virtualization = $_.VirtualizationFirmwareEnabled }
})
$facts.memoryModules = @(Get-Class Win32_PhysicalMemory | ForEach-Object {
  @{ bytes = [int64]$_.Capacity; type = $_.SMBIOSMemoryType; mhz = $(if ($_.ConfiguredClockSpeed) { $_.ConfiguredClockSpeed } else { $_.Speed }) }
})
$facts.pageFiles = @(Get-Class Win32_PageFileUsage | ForEach-Object { @{ totalBytes = [int64]$_.AllocatedBaseSize * 1MB; usedBytes = [int64]$_.CurrentUsage * 1MB } })
$facts.volumes = @(Get-Class Win32_LogicalDisk -Filter 'DriveType=3' | Where-Object { $_.Size } | ForEach-Object {
  @{ mount = $_.DeviceID; label = $_.VolumeName; filesystem = $_.FileSystem; totalBytes = [int64]$_.Size; availableBytes = [int64]$_.FreeSpace }
})
$facts.disks = @(Get-Class MSFT_PhysicalDisk 'root/Microsoft/Windows/Storage' | ForEach-Object {
  @{ name = $_.FriendlyName; bytes = [int64]$_.Size; media = $_.MediaType; bus = $_.BusType; health = $_.HealthStatus }
})
if (-not $facts.disks.Count) {
  $facts.disks = @(Get-Class Win32_DiskDrive | ForEach-Object { @{ name = $_.Model; bytes = [int64]$_.Size } })
}

# AdapterRAM is a 32-bit value; the driver key holds the real amount.
$videoMemory = @{}
Get-Safe {
  Get-ChildItem 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | ForEach-Object {
    $size = $_.GetValue('HardwareInformation.qwMemorySize')
    if ($size) { $videoMemory[[string]$_.GetValue('DriverDesc')] = [int64]$size }
  }
}
$facts.gpus = @(Get-Class Win32_VideoController | ForEach-Object {
  $bytes = if ($videoMemory[[string]$_.Name]) { $videoMemory[[string]$_.Name] } else { [int64]$_.AdapterRAM }
  @{ name = $_.Name; memoryBytes = $bytes; driver = $_.DriverVersion }
})
$smi = Join-Path $env:SystemRoot 'System32\nvidia-smi.exe'
if (Test-Path $smi) {
  $facts.nvidia = @(Get-Safe { & $smi '--query-gpu=name,memory.total,driver_version,utilization.gpu,temperature.gpu' '--format=csv,noheader,nounits' })
}

$configs = @{}
Get-Class Win32_NetworkAdapterConfiguration -Filter 'IPEnabled=TRUE' | ForEach-Object { $configs[[int]$_.InterfaceIndex] = $_ }
$counters = @{}
Get-Safe {
  foreach ($nic in [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
    $stats = $nic.GetIPStatistics()
    $counters[$nic.Name] = @{ rx = $stats.BytesReceived; tx = $stats.BytesSent; wireless = ([string]$nic.NetworkInterfaceType -eq 'Wireless80211') }
  }
}
$facts.adapters = @(Get-Class Win32_NetworkAdapter -Filter 'NetConnectionID IS NOT NULL' | ForEach-Object {
  $config = $configs[[int]$_.InterfaceIndex]; $counter = $counters[[string]$_.NetConnectionID]
  $addresses = @(if ($config) { for ($i = 0; $i -lt $config.IPAddress.Count; $i++) { "$($config.IPAddress[$i])/$($config.IPSubnet[$i])" } })
  @{ name = $_.NetConnectionID; description = $_.Name; up = ($_.NetConnectionStatus -eq 2); bitsPerSecond = [string]$_.Speed; physical = $_.PhysicalAdapter
     wireless = $counter.wireless; rxBytes = $counter.rx; txBytes = $counter.tx; addresses = $addresses
     gateway = @($config.DefaultIPGateway)[0]; dns = @($config.DNSServerSearchOrder | Where-Object { $_ }) }
})
$facts.ports = @(Get-Safe { Get-NetTCPConnection -State Listen } | ForEach-Object {
  @{ address = $_.LocalAddress; port = $_.LocalPort; process = $processes[[int]$_.OwningProcess] }
})

# Read versions from the files: starting each program would be slow, and the Store's python.exe is only a stub.
$facts.software = @(foreach ($name in 'docker', 'git', 'python', 'node', 'java', 'go', 'dotnet', 'php', 'nginx', 'pwsh') {
  $command = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Where-Object { $_.Source -match '\.exe$' -and $_.Source -notmatch '\\WindowsApps\\' } | Select-Object -First 1
  if ($command) { @{ name = $name; version = [string][Diagnostics.FileVersionInfo]::GetVersionInfo($command.Source).ProductVersion } }
})
$facts.powershell = [string]$PSVersionTable.PSVersion
$global:LASTEXITCODE = 0 # nvidia-smi may have failed without a working driver
[Console]::Out.WriteLine(($facts | ConvertTo-Json -Depth 5 -Compress))
