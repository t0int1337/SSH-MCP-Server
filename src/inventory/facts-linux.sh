# Emits tab-separated records that inventory/facts.js turns into normalized facts.
# Plain POSIX sh: this also has to run on BusyBox systems such as OpenWrt.
LC_ALL=C; export LC_ALL
PATH="$PATH:/usr/local/bin:/usr/sbin:/sbin"

clean() { tr -d '\000\r' | tr '\t\n' '  ' | sed 's/^ *//;s/ *$//'; }
fact() { if [ -n "$2" ]; then printf 'FACT\t%s\t%s\n' "$1" "$(printf %s "$2" | clean)"; fi; }
file() { if [ -r "$1" ]; then head -n 1 "$1" 2>/dev/null | clean; fi; }
has() { command -v "$1" >/dev/null 2>&1; }
# A dead network mount or a stuck daemon must not hang the whole collection.
limit() { if has timeout; then timeout 8 "$@"; else "$@"; fi; }
count() { wc -l | tr -d ' '; }

system() {
  fact kernelName "$(uname -s)"
  fact kernel "$(uname -r)"
  fact architecture "$(uname -m)"
  fact hostname "$(hostname 2>/dev/null || uname -n)"
  if [ -r /etc/os-release ]; then
    fact osId "$(. /etc/os-release; printf %s "$ID")"
    fact osName "$(. /etc/os-release; printf %s "$PRETTY_NAME")"
    fact osVersion "$(. /etc/os-release; printf %s "$VERSION_ID")"
  fi
  fact uptimeSeconds "$(cut -d. -f1 /proc/uptime 2>/dev/null)"
  zone=$(file /etc/timezone)
  [ -n "$zone" ] || zone=$(readlink /etc/localtime 2>/dev/null | sed 's|.*zoneinfo/||')
  case "$zone" in ''|/*) zone=$(date +%Z) ;; esac
  fact timezone "$zone"
  fact manufacturer "$(file /sys/class/dmi/id/sys_vendor)"
  fact model "$(file /sys/class/dmi/id/product_name)"
  [ -r /proc/device-tree/model ] && fact model "$(clean < /proc/device-tree/model)"
  fact board "$(file /sys/class/dmi/id/board_name)"
  fact bios "$(file /sys/class/dmi/id/bios_version)"
  if has systemd-detect-virt; then fact virtualization "$(systemd-detect-virt 2>/dev/null)"; fi
  fact init "$(file /proc/1/comm)"
  fact processCount "$(ls -d /proc/[0-9]* 2>/dev/null | count)"
  has who && fact loggedInUsers "$(who 2>/dev/null | count)"
  if [ -e /var/run/reboot-required ]; then fact rebootRequired true; else fact rebootRequired false; fi
  has systemctl && fact failedServices "$(limit systemctl --failed --no-legend --plain 2>/dev/null | count)"
  if has dpkg-query; then fact packageCount "$(dpkg-query -f '.\n' -W 2>/dev/null | count)"
  elif has rpm; then fact packageCount "$(limit rpm -qa 2>/dev/null | count)"
  elif has apk; then fact packageCount "$(apk info 2>/dev/null | count)"
  elif has opkg; then fact packageCount "$(opkg list-installed 2>/dev/null | count)"
  elif has pacman; then fact packageCount "$(pacman -Qq 2>/dev/null | count)"
  fi
}

ticks() { awk '/^cpu /{total=0; for(i=2;i<=9;i++) total+=$i; print total, $5+$6, $9+0; exit}' /proc/stat 2>/dev/null; }

cpu() {
  has lscpu && lscpu 2>/dev/null | awk -F: '{key=$1; sub(/^[^:]*:/,""); gsub(/^[ \t]+|[ \t]+$/,""); gsub(/^[ \t]+/,"",key); printf "LSCPU\t%s\t%s\n",key,$0}'
  fact cpuModel "$(awk -F: '/^(model name|Hardware|cpu model|system type)/{print $2; exit}' /proc/cpuinfo 2>/dev/null)"
  fact cpuPart "$(awk -F': *' '/^CPU part/{print $2; exit}' /proc/cpuinfo 2>/dev/null)"
  fact cpuThreads "$(getconf _NPROCESSORS_ONLN 2>/dev/null || grep -c '^processor' /proc/cpuinfo)"
  fact cpuPackages "$(awk -F: '/^physical id/{if(!($2 in s)){s[$2]=1;n++}} END{print n+0}' /proc/cpuinfo 2>/dev/null)"
  fact cpuCores "$(awk -F: '/^physical id/{p=$2} /^core id/{k=p "/" $2; if(!(k in s)){s[k]=1;n++}} END{print n+0}' /proc/cpuinfo 2>/dev/null)"
  fact cpuCurrentMhz "$(awk -F: '/^cpu MHz/{if($2+0>m)m=$2+0} END{if(m)printf "%d",m}' /proc/cpuinfo 2>/dev/null)"
  khz=$(file /sys/devices/system/cpu/cpu0/cpufreq/cpuinfo_max_freq)
  [ -n "$khz" ] && fact cpuMaxMhz "$((khz / 1000))"
  fact loadAverage "$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
  fact cpuTicks "$(ticks; sleep 1; ticks)"
  for sensor in /sys/class/hwmon/hwmon*; do
    case "$(file "$sensor/name")" in
      coretemp|k10temp|zenpower|cpu_thermal|cpu-thermal) fact cpuTemperatureMilli "$(file "$sensor/temp1_input")"; return 0 ;;
    esac
  done
  for zone in /sys/class/thermal/thermal_zone*; do
    case "$(file "$zone/type")" in
      x86_pkg_temp|cpu*|soc*) fact cpuTemperatureMilli "$(file "$zone/temp")"; return 0 ;;
    esac
  done
}

memory() {
  awk '/^(MemTotal|MemFree|MemAvailable|Buffers|Cached|SwapTotal|SwapFree):/{sub(":","",$1); printf "MEM\t%s\t%.0f\n",$1,$2*1024}' /proc/meminfo 2>/dev/null
  # Module type and speed are readable by root only.
  has dmidecode && dmidecode -t 17 2>/dev/null | awk -F': *' '
    /^Memory Device/{if(size)print "DIMM\t" size "\t" type "\t" speed; size="";type="";speed=""}
    /^[ \t]+Size: [0-9]/{size=$2} /^[ \t]+Type: /{type=$2} /^[ \t]+Speed: [0-9]/{speed=$2}
    END{if(size)print "DIMM\t" size "\t" type "\t" speed}'
  return 0
}

storage() {
  { limit df -PkT 2>/dev/null || limit df -Pk 2>/dev/null | awk '{$1=$1 " -"; print}'; } | awk 'NR>1{mount=$7; for(i=8;i<=NF;i++) mount=mount " " $i; printf "FS\t%s\t%s\t%.0f\t%.0f\t%.0f\t%s\n",$1,$2,$3*1024,$4*1024,$5*1024,mount}'
  for disk in /sys/block/*; do
    name=$(basename "$disk")
    case "$name" in loop*|ram*|zram*|dm-*|sr*|md*|fd*|nbd*|mtdblock*|mmcblk*boot*|'*') continue ;; esac
    sectors=$(file "$disk/size")
    [ "$sectors" -gt 0 ] 2>/dev/null || continue
    printf 'DISK\t%s\t%s\t%s\t%s\t%s\n' "$name" "$sectors" "$(file "$disk/queue/rotational")" \
      "$(file "$disk/device/vendor")" "$(file "$disk/device/model")$(file "$disk/device/name")"
  done
}

graphics() {
  has lspci && lspci 2>/dev/null | grep -Ei 'vga compatible|3d controller|display controller' | sed 's/^[^ ]* [^:]*: //' | while read -r name; do printf 'GPU\t%s\n' "$name"; done
  has nvidia-smi && limit nvidia-smi --query-gpu=name,memory.total,driver_version,utilization.gpu,temperature.gpu --format=csv,noheader,nounits 2>/dev/null | sed 's/^/NVIDIA	/'
  return 0
}

network() {
  for link in /sys/class/net/*; do
    name=$(basename "$link")
    [ "$name" = lo ] && continue
    [ -d "$link" ] || continue
    physical=0; [ -e "$link/device" ] && physical=1
    wireless=0; { [ -d "$link/wireless" ] || [ -d "$link/phy80211" ]; } && wireless=1
    printf 'NET\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$(file "$link/operstate")" "$(file "$link/speed")" "$(file "$link/mtu")" \
      "$physical" "$wireless" "$(file "$link/statistics/rx_bytes")" "$(file "$link/statistics/tx_bytes")" \
      "$(basename "$(readlink "$link/device/driver" 2>/dev/null)" 2>/dev/null)"
  done
  if has ip; then
    ip -o addr show 2>/dev/null | awk '($3=="inet"||$3=="inet6") && $2!="lo" && !/scope link/ && !/temporary|deprecated/{printf "ADDR\t%s\t%s\n",$2,$4}'
    ip route show default 2>/dev/null | awk '{for(i=1;i<NF;i++){if($i=="via")g=$(i+1); if($i=="dev")d=$(i+1)}; printf "ROUTE\t%s\t%s\n",g,d; exit}'
  fi
  resolver=/etc/resolv.conf; [ -r /run/systemd/resolve/resolv.conf ] && resolver=/run/systemd/resolve/resolv.conf
  awk '/^nameserver/{printf "DNS\t%s\n",$2}' "$resolver" 2>/dev/null
  if has ss; then
    ss -lntup 2>/dev/null | awk 'NR>1{p=""; if(match($0,/\(\("[^"]+"/)) p=substr($0,RSTART+3,RLENGTH-4); printf "PORT\t%s\t%s\t%s\n",$1,$5,p}'
  elif has netstat; then
    netstat -lntup 2>/dev/null | awk '/^(tcp|udp)/{p=""; if($NF ~ /^[0-9]+\//){p=$NF; sub(/^[0-9]+\//,"",p)}; printf "PORT\t%s\t%s\t%s\n",$1,$4,p}'
  fi
}

version() { if has "$1"; then printf 'SOFT\t%s\t%s\n' "$1" "$(limit "$@" 2>&1 | head -n 1 | clean)"; fi; }

software() {
  version docker --version; version podman --version; version git --version; version python3 --version
  version node --version; version java -version; version go version; version dotnet --version
  version php --version; version nginx -v; version psql --version; version mysql --version
  if has docker; then
    running=$(limit docker ps -q 2>/dev/null) && fact containersRunning "$(printf %s "$running" | grep -c .)"
  fi
}

collect() { system; cpu; memory; storage; graphics; network; software; printf 'END\n'; }
# The script itself may arrive on stdin, so nothing below may read from it.
collect </dev/null
exit 0
