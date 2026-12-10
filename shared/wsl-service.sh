# Run by bash inside the selected distribution. Keep stdout for service logs and status replies.
state=/tmp/servicedeck-$token
[[ $token =~ ^[0-9a-f]{32}$ ]] || exit 2

members() {
  ps -eo pid=,pgid=,stat=,rss= | awk -v group="$1" '$2 == group && $1 != group && $3 !~ /^Z/ { print $1, $4 }'
}

case $action in
  prepare)
    cd -- "$workdir" || exit 1
    for tool in bash setsid ps awk; do
      command -v "$tool" >/dev/null || { echo "WSL: missing $tool" >&2; exit 1; }
    done
    if [[ -n $port ]]; then
      command -v ss >/dev/null || { echo 'WSL: missing ss (iproute2)' >&2; exit 1; }
    fi
    mkdir -m 700 -- "$state"
    ;;
  start)
    [[ -d $state ]] || exit 1
    exec 3<&0
    # The anchor keeps the process group reserved while it signals its members.
    setsid --wait bash -c '
      state=$1 workdir=$2 command=$3
      trap ":" TERM INT HUP
      printf "%s\n" "$$" > "$state/group"
      if [[ -e $state/stop ]]; then printf "0\n" > "$state/exit"; exit 0; fi
      bash -lc '\''cd -- "$1" && source /dev/fd/4 && { exec 4<&-; eval -- "$2"; }'\'' \
        servicedeck "$workdir" "$command" <&3 3<&- &
      app=$!
      exec 3<&- 4<&-
      printf "%s\n" "$app" > "$state/app"
      while [[ ! -e $state/stop ]] && kill -0 "$app" 2>/dev/null; do sleep .1; done
      if [[ -e $state/stop ]]; then
        printf "0\n" > "$state/exit"
      else
        wait "$app"
        printf "%s\n" "$?" > "$state/exit"
      fi
      kill -TERM -- "-$$"
      for ((i=0; i<15; i++)); do
        live=0
        for stat in /proc/[0-9]*/stat; do
          pid=${stat#/proc/}; pid=${pid%/stat}
          [[ $pid == "$$" ]] && continue
          IFS= read -r line 2>/dev/null < "$stat" || continue
          read -r status ppid group rest <<< "${line##*) }"
          if [[ $group == "$$" && $status != Z ]]; then live=1; break; fi
        done
        ((live)) || exit 0
        sleep .1
      done
      kill -KILL -- "-$$"
    ' servicedeck "$state" "$workdir" "$service_command" 4<<<"$env_script" &
    anchor=$!
    exec 3<&-
    trap 'touch -- "$state/stop"' TERM INT HUP
    # A trapped signal can interrupt wait before the Linux group has exited.
    while kill -0 "$anchor" 2>/dev/null; do wait "$anchor"; done
    group=$(cat "$state/group" 2>/dev/null)
    if [[ $group =~ ^[0-9]+$ ]]; then
      for ((i=0; i<10; i++)); do
        [[ -z $(members "$group") ]] && break
        sleep .1
      done
      if ((i == 10)); then echo 'WSL: service process group still has live members' >&2; exit 1; fi
    fi
    result=$(cat "$state/exit" 2>/dev/null)
    rm -rf -- "$state"
    exit "${result:-1}"
    ;;
  status)
    group=$(cat "$state/group" 2>/dev/null)
    [[ $group =~ ^[0-9]+$ ]] || exit 0
    app=$(cat "$state/app" 2>/dev/null)
    live=$(members "$group")
    [[ -n $live ]] || exit 0
    rss=0 listening=0
    declare -A pids
    while read -r pid kb; do
      pids[$pid]=1
      ((rss += kb))
    done <<<"$live"
    if [[ -n $port ]]; then
      sockets=$(ss -H -ltnp "sport = :$port") || exit 1
      while [[ $sockets =~ pid=([0-9]+), ]]; do
        pid=${BASH_REMATCH[1]}
        if [[ ${pids[$pid]} ]]; then listening=1; break; fi
        sockets=${sockets#*"${BASH_REMATCH[0]}"}
      done
    fi
    printf '%s %s %s\n' "${app:-0}" "$rss" "$listening"
    ;;
  stop)
    [[ -d $state ]] || exit 0
    touch -- "$state/stop" || exit 1
    for ((i=0; i<45; i++)); do
      [[ -d $state ]] || exit 0
      sleep .1
    done
    echo 'WSL: timed out waiting for the service process group to exit' >&2
    exit 1
    ;;
  discard)
    # Used when the Windows launcher could not start. Never remove live tracking.
    if [[ ! -e $state/group ]]; then rm -rf -- "$state"; fi
    ;;
  *) exit 2 ;;
esac
