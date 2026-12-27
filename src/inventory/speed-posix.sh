# Measures the internet connection against speed.cloudflare.com. Sends zeros only.
# At most 4 x 25 MB down and 4 x 10 MB up, each direction capped at 8 seconds.
LC_ALL=C; export LC_ALL
base=https://speed.cloudflare.com
has() { command -v "$1" >/dev/null 2>&1; }
tab=$(printf '\t')

with_curl() {
  curl -s --max-time 10 "$base/cdn-cgi/trace" | awk -F= '$1=="colo"||$1=="loc"{printf "META\t%s\t%s\n",$1,$2}'
  for i in 1 2 3 4; do
    curl -s -o /dev/null --max-time 5 -w 'LATENCY\t%{time_namelookup}\t%{time_connect}\n' "$base/__down?bytes=0"
  done
  for i in 1 2 3 4; do
    curl -s -o /dev/null --max-time 8 -w 'DOWN\t%{http_code}\t%{size_download}\t%{time_starttransfer}\t%{time_total}\n' "$base/__down?bytes=25000000" &
  done
  wait
  for i in 1 2 3 4; do
    head -c 10000000 /dev/zero | curl -s -o /dev/null --max-time 8 -X POST -H 'Expect:' -H 'Content-Type: application/octet-stream' -T - \
      -w 'UP\t%{http_code}\t%{size_upload}\t%{time_pretransfer}\t%{time_total}\n' "$base/__up" &
  done
  wait
}

# wget cannot time an upload, so only the download is measured.
with_wget() {
  start=$(cut -d' ' -f1 /proc/uptime)
  bytes=$( (if has timeout; then timeout 10 wget -q -O - "$base/__down?bytes=25000000"; else wget -q -O - "$base/__down?bytes=10000000"; fi) 2>/dev/null | wc -c | tr -d ' ')
  end=$(cut -d' ' -f1 /proc/uptime)
  if [ "$bytes" -gt 0 ]; then printf 'DOWN\t200\t%s\t0\t%s\n' "$bytes" "$(awk "BEGIN{print $end-$start}")"; fi
}

measure() {
  if has curl; then with_curl; elif has wget; then with_wget; else printf 'ERROR\tcurl or wget is required\n'; fi
  printf 'END\n'
}
measure </dev/null
exit 0
