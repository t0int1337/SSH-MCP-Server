# Same measurement and output records as speed-posix.sh. Sends zeros only.
# Uses .NET because curl.exe is missing on old builds and cannot discard output on some new ones.
$ErrorActionPreference = 'Stop'
$base = 'https://speed.cloudflare.com'
$tab = "`t"
$culture = [Globalization.CultureInfo]::InvariantCulture
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
[Net.ServicePointManager]::DefaultConnectionLimit = 8
[Net.ServicePointManager]::Expect100Continue = $false

function Measure-Transfer([string]$Kind, [int]$Bytes) {
  $clients = @(1..4 | ForEach-Object { New-Object Net.WebClient })
  $body = if ($Kind -eq 'UP') { New-Object byte[] $Bytes }
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $tasks = @(foreach ($client in $clients) {
    if ($Kind -eq 'DOWN') { $client.DownloadDataTaskAsync("$base/__down?bytes=$Bytes") } else { $client.UploadDataTaskAsync("$base/__up", $body) }
  })
  $done = [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]]$tasks, 20000)
  $seconds = $watch.Elapsed.TotalSeconds
  foreach ($client in $clients) { $client.Dispose() }
  if (-not $done) { throw "The $($Kind.ToLower())load did not finish in 20 seconds" }
  $seconds
}

foreach ($line in ((New-Object Net.WebClient).DownloadString("$base/cdn-cgi/trace") -split '\r?\n')) {
  if ($line -match '^(colo|loc)=(.+)$') { "META$tab$($Matches[1])$tab$($Matches[2])" }
}
$address = [Net.Dns]::GetHostAddresses('speed.cloudflare.com') | Where-Object { [string]$_.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1
foreach ($i in 1..5) {
  $socket = New-Object Net.Sockets.TcpClient
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $socket.Connect($address, 443)
  "LATENCY${tab}0$tab$($watch.Elapsed.TotalSeconds.ToString($culture))"
  $socket.Close()
}
foreach ($plan in @(@('DOWN', 25000000), @('UP', 10000000))) {
  # Grow until the transfer is long enough to be meaningful, so that a slow line is not
  # kept busy for minutes. The best step counts: one stalled stream or a refused request
  # must not decide the result.
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $best = $null; $failure = $null; $bytes = 250000
  try { $null = Measure-Transfer $plan[0] 1000 } catch { } # Opens the connections.
  while ($clock.Elapsed.TotalSeconds -lt 10) {
    try { $seconds = Measure-Transfer $plan[0] $bytes }
    catch {
      $failure = $_.Exception.GetBaseException().Message
      if ($best) { break }
      [Threading.Thread]::Sleep(3000); continue
    }
    if (-not $best -or $bytes / $seconds -gt $best.Bytes / $best.Seconds) { $best = @{ Bytes = $bytes; Seconds = $seconds } }
    if ($bytes -ge $plan[1]) { break }
    if ($seconds -lt 2) { $bytes = [int][Math]::Min($plan[1], $bytes * [Math]::Max(1.5, [Math]::Min(10, 3 / $seconds))) }
  }
  if ($best) { "$($plan[0])${tab}200$tab$($best.Bytes * 4)${tab}0$tab$($best.Seconds.ToString($culture))" } else { "ERROR$tab$failure" }
}
'END'
