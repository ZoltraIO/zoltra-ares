#!/bin/sh
# Permanent Docker-aware outbound policy for the ARES Copperline connector network.
# Local implementation only: this file does not apply itself to any host.
# Run as root: /bin/sh connector-egress.sh apply|clear
set -eu

CONF=/etc/ares/p02/egress.conf
LOCK=/run/ares-p02-egress.lock
UNIT=copperline-p02.service
NETWORK=ares-p02-egress
BRIDGE=ares-egress
FWD_DISPATCH=ARES-P02-EGRESS
FWD_A=ARES-P02-EGRESS-A
FWD_B=ARES-P02-EGRESS-B
HOST_DISPATCH=ARES-P02-HOST
HOST_A=ARES-P02-HOST-A
HOST_B=ARES-P02-HOST-B
HOST6_DISPATCH=ARES-P02-HOST6
HOST6_A=ARES-P02-HOST6-A
HOST6_B=ARES-P02-HOST6-B

fail() { printf 'egress %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || fail 'root required'
[ "$#" = 1 ] || fail 'usage: connector-egress.sh apply|clear'
action=$1
case "$action" in
  apply|clear) ;;
  *) fail 'usage: connector-egress.sh apply|clear' ;;
esac

read_table() {
  if ! T=$("$1" -w -S 2>/dev/null); then
    fail "$1 ruleset read failed"
  fi
}

snapshot() {
  if ! T4=$(iptables -w -S 2>/dev/null); then fail 'iptables ruleset read failed'; fi
  if ! T6=$(ip6tables -w -S 2>/dev/null); then fail 'ip6tables ruleset read failed'; fi
}

has_chain() {
  printf '%s\n' "$1" | awk -v c="$2" '
    ($1 == "-N" || $1 == "-P" || $1 == "-A") && $2 == c { found = 1; exit }
    END { exit(found ? 0 : 1) }'
}

chain_rules() {
  printf '%s\n' "$1" | awk -v c="$2" '
    $1 == "-A" && $2 == c {
      s = ""
      for (i = 3; i <= NF; i++) s = s (i == 3 ? "" : " ") $i
      print s
    }'
}

first_rule() {
  printf '%s\n' "$1" | awk -v c="$2" '
    $1 == "-A" && $2 == c {
      s = ""
      for (i = 3; i <= NF; i++) s = s (i == 3 ? "" : " ") $i
      print s
      exit
    }'
}

rule_indexes() {
  printf '%s\n' "$1" | awk -v c="$2" -v w="$3" '
    $1 == "-A" && $2 == c {
      n++
      s = ""
      for (i = 3; i <= NF; i++) s = s (i == 3 ? "" : " ") $i
      if (s == w) print n
    }'
}

rule_count() {
  printf '%s\n' "$1" | awk -v c="$2" -v w="$3" '
    $1 == "-A" && $2 == c {
      s = ""
      for (i = 3; i <= NF; i++) s = s (i == 3 ? "" : " ") $i
      if (s == w) n++
    }
    END { print n + 0 }'
}

chain_referenced() {
  printf '%s\n' "$1" | awk -v c="$2" '
    $1 == "-A" {
      for (i = 3; i < NF; i++)
        if (($i == "-j" || $i == "-g") && $(i + 1) == c) n++
    }
    END { print n + 0 }'
}

validate_meta() {
  path=$1
  want=$2
  if ! meta=$(stat -c '%F|%u|%a' -- "$path" 2>/dev/null); then
    fail "cannot stat trusted path $path"
  fi
  if ! printf '%s\n' "$meta" | awk -v want="$want" '
    BEGIN { ok = 1; lines = 0 }
    {
      lines++
      if (split($0, f, "|") != 3) { ok = 0; exit }
      if (f[1] != want || f[2] != "0" || f[3] !~ /^[0-7]+$/) { ok = 0; exit }
      m = f[3]
      while (length(m) < 3) m = "0" m
      g = substr(m, length(m) - 1, 1)
      o = substr(m, length(m), 1)
      if (g ~ /[2367]/ || o ~ /[2367]/) ok = 0
    }
    END { exit((ok && lines == 1) ? 0 : 1) }'; then
    fail "untrusted metadata for $path"
  fi
}

read_config() {
  validate_meta /etc/ares directory
  validate_meta /etc/ares/p02 directory
  validate_meta "$CONF" 'regular file'
  if ! conf=$(cat -- "$CONF" 2>/dev/null); then
    fail "cannot read config $CONF"
  fi
  host=$(printf '%s\n' "$conf" | awk '
    /^[[:space:]]*#/ { next }
    /^[[:space:]]*$/ { next }
    /^ARES_EDGE_HOST=[^[:space:]]+$/ {
      count++
      value = substr($0, 16)
      next
    }
    { bad = 1 }
    END {
      if (bad || count != 1) exit 1
      print value
    }') || fail 'config must contain exactly one ARES_EDGE_HOST line'
  printf '%s\n' "$host" |
    grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' ||
    fail 'invalid ARES_EDGE_HOST'
}

resolve_edge() {
  if ! raw=$(getent ahostsv4 "$host" 2>/dev/null); then
    fail 'cannot resolve ARES_EDGE_HOST'
  fi
  ips=$(printf '%s\n' "$raw" | awk 'NF { print $1 }' | sort -u)
  [ -n "$ips" ] || fail 'ARES_EDGE_HOST has no IPv4 address'
  count=0
  for ip in $ips; do
    printf '%s\n' "$ip" |
      grep -Eq '^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])$' ||
      fail 'ARES_EDGE_HOST resolved to an invalid address'
    count=$((count + 1))
  done
  [ "$count" -ge 1 ] && [ "$count" -le 16 ] || fail "edge address count out of range: $count"
}

check_network() {
  if ! net=$(docker network inspect --format '{{.Name}} {{.Driver}} {{.EnableIPv6}} {{index .Options "com.docker.network.bridge.name"}}' "$NETWORK" 2>/dev/null); then
    fail "cannot inspect Docker network $NETWORK"
  fi
  [ "$net" = "$NETWORK bridge false $BRIDGE" ] ||
    fail "network $NETWORK must be an IPv4-only bridge named $BRIDGE"
}

require_stopped() {
  if ! load_state=$(systemctl show -p LoadState --value "$UNIT" 2>/dev/null); then
    fail "cannot query $UNIT"
  fi
  [ "$load_state" = loaded ] || fail "$UNIT is not loaded"
  if ! active_state=$(systemctl show -p ActiveState --value "$UNIT" 2>/dev/null); then
    fail "cannot query $UNIT"
  fi
  case "$active_state" in
    inactive|failed) ;;
    *) fail "$UNIT must be stopped" ;;
  esac
  if ! running=$(docker ps --filter "network=$NETWORK" --format '{{.ID}}' 2>/dev/null); then
    fail "cannot list running containers on $NETWORK"
  fi
  [ -z "$running" ] || fail "a connector container is running on $NETWORK"
}

expected_fwd() {
  for ip in $ips; do
    printf '%s\n' "-d $ip/32 -p tcp -m tcp --dport 443 -j RETURN"
  done
  printf '%s\n' '-j DROP'
}

expected_host() {
  # iptables -S prints this state set in canonical RELATED,ESTABLISHED order.
  printf '%s\n%s\n' '-m conntrack --ctstate RELATED,ESTABLISHED -j RETURN' '-j DROP'
}

check_chain_equals() {
  has_chain "$1" "$2" || fail "$4 missing"
  actual=$(chain_rules "$1" "$2")
  [ "$actual" = "$3" ] || fail "$4 unexpected contents"
}

remove_chain() {
  tool=$1
  chain=$2
  read_table "$tool"
  if ! has_chain "$T" "$chain"; then return 0; fi
  refs=$(chain_referenced "$T" "$chain")
  [ "$refs" = 0 ] || fail "chain $chain still referenced"
  "$tool" -w -F "$chain" || fail "cannot flush chain $chain"
  "$tool" -w -X "$chain" || fail "cannot delete chain $chain"
}

prepare_gen() {
  tool=$1
  chain=$2
  kind=$3
  if ! "$tool" -w -N "$chain" 2>/dev/null; then
    read_table "$tool"
    if ! has_chain "$T" "$chain"; then fail "cannot create chain $chain"; fi
    refs=$(chain_referenced "$T" "$chain")
    [ "$refs" = 0 ] || fail "chain $chain still referenced"
    "$tool" -w -F "$chain" || fail "cannot flush chain $chain"
    "$tool" -w -X "$chain" || fail "cannot delete chain $chain"
    "$tool" -w -N "$chain" || fail "cannot create chain $chain"
  fi
  case "$kind" in
    fwd)
      for ip in $ips; do
        "$tool" -w -A "$chain" -d "$ip/32" -p tcp -m tcp --dport 443 -j RETURN ||
          fail "cannot populate chain $chain"
      done
      "$tool" -w -A "$chain" -j DROP || fail "cannot populate chain $chain"
      expected=$(expected_fwd)
      ;;
    host)
      "$tool" -w -A "$chain" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN ||
        fail "cannot populate chain $chain"
      "$tool" -w -A "$chain" -j DROP || fail "cannot populate chain $chain"
      expected=$(expected_host)
      ;;
    host6)
      "$tool" -w -A "$chain" -j DROP || fail "cannot populate chain $chain"
      expected='-j DROP'
      ;;
  esac
  read_table "$tool"
  check_chain_equals "$T" "$chain" "$expected" "generation chain $chain"
}

normalize_dispatch() {
  tool=$1
  chain=$2
  target=$3
  read_table "$tool"
  if ! has_chain "$T" "$chain"; then
    "$tool" -w -N "$chain" || fail "cannot create chain $chain"
    "$tool" -w -A "$chain" -g "$target" || fail "cannot install chain $chain"
    "$tool" -w -A "$chain" -j DROP || fail "cannot guard chain $chain"
    read_table "$tool"
    check_chain_equals "$T" "$chain" "$(printf '%s\n%s\n' "-g $target" '-j DROP')" "dispatch chain $chain"
    return 0
  fi
  first=$(first_rule "$T" "$chain")
  info=$(printf '%s\n' "$T" | awk -v c="$chain" '
    $1 == "-A" && $2 == c {
      n++
      s = ""
      for (i = 3; i <= NF; i++) s = s (i == 3 ? "" : " ") $i
      if (s == "-j DROP") last = n
    }
    END { print n + 0, last + 0 }')
  set -- $info
  n=$1
  lastdrop=$2
  if [ "$first" = "-g $target" ]; then
    if [ "$lastdrop" = 0 ]; then
      "$tool" -w -A "$chain" -j DROP || fail "cannot guard chain $chain"
    fi
    i=$n
    while [ "$i" -ge 2 ]; do
      if [ "$i" != "$lastdrop" ]; then
        "$tool" -w -D "$chain" "$i" || fail "cannot clean chain $chain"
      fi
      i=$((i - 1))
    done
  else
    "$tool" -w -I "$chain" 1 -g "$target" || fail "cannot activate chain $chain"
    if [ "$lastdrop" = 0 ]; then
      "$tool" -w -A "$chain" -j DROP || fail "cannot guard chain $chain"
    fi
    i=$n
    while [ "$i" -ge 1 ]; do
      if [ "$i" != "$lastdrop" ]; then
        "$tool" -w -D "$chain" "$((i + 1))" || fail "cannot clean chain $chain"
      fi
      i=$((i - 1))
    done
  fi
  read_table "$tool"
  check_chain_equals "$T" "$chain" "$(printf '%s\n%s\n' "-g $target" '-j DROP')" "dispatch chain $chain"
}

ensure_top_jump() {
  tool=$1
  parent=$2
  target=$3
  spec="-i $BRIDGE -j $target"
  read_table "$tool"
  has_chain "$T" "$parent" || fail "required chain $parent missing"
  first=$(first_rule "$T" "$parent")
  if [ "$first" = "$spec" ] && [ "$(rule_count "$T" "$parent" "$spec")" = 1 ]; then
    return 0
  fi
  if [ "$first" != "$spec" ]; then
    "$tool" -w -I "$parent" 1 -i "$BRIDGE" -j "$target" ||
      fail "cannot place owned jump in $parent"
  fi
  while :; do
    read_table "$tool"
    info=$(rule_indexes "$T" "$parent" "$spec" | awk '{ n++; last = $1 } END { print n + 0, last + 0 }')
    set -- $info
    jcount=$1
    jlast=$2
    [ "$jcount" -ge 1 ] || fail "owned jump missing from $parent"
    if [ "$jcount" = 1 ]; then
      [ "$(first_rule "$T" "$parent")" = "$spec" ] ||
        fail "owned jump is not first in $parent"
      break
    fi
    [ "$jlast" -gt 1 ] || fail "cannot clean duplicate jump in $parent"
    "$tool" -w -D "$parent" "$jlast" || fail "cannot clean duplicate jump in $parent"
  done
}

delete_exact_jumps() {
  tool=$1
  parent=$2
  target=$3
  spec="-i $BRIDGE -j $target"
  while :; do
    read_table "$tool"
    if ! has_chain "$T" "$parent"; then break; fi
    idx=$(rule_indexes "$T" "$parent" "$spec" | tail -n 1)
    [ -n "$idx" ] || break
    "$tool" -w -D "$parent" "$idx" || fail "cannot remove owned jump from $parent"
  done
}

forward_path_ok() {
  t=$1
  has_chain "$t" FORWARD || return 1
  [ "$(first_rule "$t" FORWARD)" = "-j DOCKER-USER" ] || return 1
  return 0
}

verify_forward_path() {
  forward_path_ok "$1" || fail 'IPv4 FORWARD must reach DOCKER-USER first for the supported Docker profile'
}

healthy_forward_rules() {
  printf '%s\n' "$1" | awk '
    # Avoid nested counted repetitions, which Ubuntu mawk cannot compile.
    function ipv4(cidr, octets, i) {
      sub(/\/32$/, "", cidr)
      if (split(cidr, octets, /[.]/) != 4) return 0
      for (i = 1; i <= 4; i++)
        if (octets[i] !~ /^(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$/) return 0
      return 1
    }
    BEGIN { bad = 0; allows = 0; drop = 0 }
    {
      if (drop) bad = 1
      if ($0 == "-j DROP") { drop = 1; next }
      if ($0 ~ /^-d [0-9.]+\/32 -p tcp -m tcp --dport 443 -j RETURN$/ && ipv4($2)) {
        allows++
        next
      }
      bad = 1
    }
    END { exit((bad || !drop || allows < 1 || allows > 16) ? 1 : 0) }'
}

healthy_forward() {
  t=$1
  forward_path_ok "$t" || return 1
  has_chain "$t" DOCKER-USER || return 1
  [ "$(first_rule "$t" DOCKER-USER)" = "-i $BRIDGE -j $FWD_DISPATCH" ] || return 1
  [ "$(rule_count "$t" DOCKER-USER "-i $BRIDGE -j $FWD_DISPATCH")" = 1 ] || return 1
  has_chain "$t" "$FWD_DISPATCH" || return 1
  first=$(first_rule "$t" "$FWD_DISPATCH")
  case "$first" in
    "-g $FWD_A") gen=$FWD_A ;;
    "-g $FWD_B") gen=$FWD_B ;;
    *) return 1 ;;
  esac
  [ "$(chain_rules "$t" "$FWD_DISPATCH")" = "$(printf '%s\n%s\n' "-g $gen" '-j DROP')" ] || return 1
  has_chain "$t" "$gen" || return 1
  healthy_forward_rules "$(chain_rules "$t" "$gen")"
}

healthy_host() {
  t=$1
  has_chain "$t" INPUT || return 1
  [ "$(first_rule "$t" INPUT)" = "-i $BRIDGE -j $HOST_DISPATCH" ] || return 1
  [ "$(rule_count "$t" INPUT "-i $BRIDGE -j $HOST_DISPATCH")" = 1 ] || return 1
  has_chain "$t" "$HOST_DISPATCH" || return 1
  first=$(first_rule "$t" "$HOST_DISPATCH")
  case "$first" in
    "-g $HOST_A") gen=$HOST_A ;;
    "-g $HOST_B") gen=$HOST_B ;;
    *) return 1 ;;
  esac
  [ "$(chain_rules "$t" "$HOST_DISPATCH")" = "$(printf '%s\n%s\n' "-g $gen" '-j DROP')" ] || return 1
  has_chain "$t" "$gen" || return 1
  [ "$(chain_rules "$t" "$gen")" = "$(expected_host)" ]
}

healthy_host6() {
  t=$1
  has_chain "$t" INPUT || return 1
  [ "$(first_rule "$t" INPUT)" = "-i $BRIDGE -j $HOST6_DISPATCH" ] || return 1
  [ "$(rule_count "$t" INPUT "-i $BRIDGE -j $HOST6_DISPATCH")" = 1 ] || return 1
  has_chain "$t" "$HOST6_DISPATCH" || return 1
  first=$(first_rule "$t" "$HOST6_DISPATCH")
  case "$first" in
    "-g $HOST6_A") gen=$HOST6_A ;;
    "-g $HOST6_B") gen=$HOST6_B ;;
    *) return 1 ;;
  esac
  [ "$(chain_rules "$t" "$HOST6_DISPATCH")" = "$(printf '%s\n%s\n' "-g $gen" '-j DROP')" ] || return 1
  has_chain "$t" "$gen" || return 1
  [ "$(chain_rules "$t" "$gen")" = '-j DROP' ]
}

verify_parent() {
  t=$1
  parent=$2
  target=$3
  spec="-i $BRIDGE -j $target"
  has_chain "$t" "$parent" || fail "required chain $parent missing"
  [ "$(first_rule "$t" "$parent")" = "$spec" ] || fail "owned jump is not first in $parent"
  [ "$(rule_count "$t" "$parent" "$spec")" = 1 ] || fail "owned jump is not unique in $parent"
}

verify_apply() {
  snapshot
  verify_forward_path "$T4"
  verify_parent "$T4" DOCKER-USER "$FWD_DISPATCH"
  verify_parent "$T4" INPUT "$HOST_DISPATCH"
  verify_parent "$T6" INPUT "$HOST6_DISPATCH"
  check_chain_equals "$T4" "$FWD_DISPATCH" "$(printf '%s\n%s\n' "-g $FWD_TARGET" '-j DROP')" 'forward dispatch'
  check_chain_equals "$T4" "$HOST_DISPATCH" "$(printf '%s\n%s\n' "-g $HOST_TARGET" '-j DROP')" 'host dispatch'
  check_chain_equals "$T6" "$HOST6_DISPATCH" "$(printf '%s\n%s\n' "-g $HOST6_TARGET" '-j DROP')" 'IPv6 host dispatch'
  check_chain_equals "$T4" "$FWD_TARGET" "$(expected_fwd)" 'forward generation'
  check_chain_equals "$T4" "$HOST_TARGET" "$(expected_host)" 'host generation'
  check_chain_equals "$T6" "$HOST6_TARGET" '-j DROP' 'IPv6 host generation'
  for chain in "$FWD_A" "$FWD_B" "$HOST_A" "$HOST_B"; do
    if [ "$chain" = "$FWD_TARGET" ] || [ "$chain" = "$HOST_TARGET" ]; then continue; fi
    if has_chain "$T4" "$chain"; then fail "stale chain $chain remains"; fi
  done
  for chain in "$HOST6_A" "$HOST6_B"; do
    if [ "$chain" = "$HOST6_TARGET" ]; then continue; fi
    if has_chain "$T6" "$chain"; then fail "stale chain $chain remains"; fi
  done
}

verify_clear() {
  snapshot
  if has_chain "$T4" DOCKER-USER &&
     [ "$(rule_count "$T4" DOCKER-USER "-i $BRIDGE -j $FWD_DISPATCH")" != 0 ]; then
    fail 'clear incomplete: forward jump remains'
  fi
  if has_chain "$T4" INPUT &&
     [ "$(rule_count "$T4" INPUT "-i $BRIDGE -j $HOST_DISPATCH")" != 0 ]; then
    fail 'clear incomplete: host jump remains'
  fi
  if has_chain "$T6" INPUT &&
     [ "$(rule_count "$T6" INPUT "-i $BRIDGE -j $HOST6_DISPATCH")" != 0 ]; then
    fail 'clear incomplete: IPv6 host jump remains'
  fi
  for chain in "$FWD_DISPATCH" "$FWD_A" "$FWD_B" "$HOST_DISPATCH" "$HOST_A" "$HOST_B"; do
    if has_chain "$T4" "$chain"; then fail "clear incomplete: $chain remains"; fi
  done
  for chain in "$HOST6_DISPATCH" "$HOST6_A" "$HOST6_B"; do
    if has_chain "$T6" "$chain"; then fail "clear incomplete: $chain remains"; fi
  done
}

# Keep the opened file description alive in this shell through final verification.
# No re-exec or inherited flag is needed to prove lock ownership.
validate_meta /run directory
command -v flock >/dev/null 2>&1 || fail 'flock required for host lock'
umask 077
exec 9>>"$LOCK"
flock -n 9 || fail 'cannot acquire host lock'

if [ "$action" = clear ]; then
  require_stopped
  snapshot
  delete_exact_jumps iptables DOCKER-USER "$FWD_DISPATCH"
  delete_exact_jumps iptables INPUT "$HOST_DISPATCH"
  delete_exact_jumps ip6tables INPUT "$HOST6_DISPATCH"
  remove_chain iptables "$FWD_DISPATCH"
  remove_chain iptables "$FWD_A"
  remove_chain iptables "$FWD_B"
  remove_chain iptables "$HOST_DISPATCH"
  remove_chain iptables "$HOST_A"
  remove_chain iptables "$HOST_B"
  remove_chain ip6tables "$HOST6_DISPATCH"
  remove_chain ip6tables "$HOST6_A"
  remove_chain ip6tables "$HOST6_B"
  verify_clear
  require_stopped
  echo egress-clear-ok
  exit 0
fi

read_config
resolve_edge
check_network
snapshot
verify_forward_path "$T4"

healthy=1
healthy_forward "$T4" || healthy=0
healthy_host "$T4" || healthy=0
healthy_host6 "$T6" || healthy=0
[ "$healthy" = 1 ] || require_stopped

first=$(first_rule "$T4" "$FWD_DISPATCH")
case "$first" in
  "-g $FWD_A") FWD_ACTIVE=$FWD_A; FWD_TARGET=$FWD_B ;;
  "-g $FWD_B") FWD_ACTIVE=$FWD_B; FWD_TARGET=$FWD_A ;;
  *) FWD_ACTIVE=; FWD_TARGET=$FWD_A ;;
esac
first=$(first_rule "$T4" "$HOST_DISPATCH")
case "$first" in
  "-g $HOST_A") HOST_ACTIVE=$HOST_A; HOST_TARGET=$HOST_B ;;
  "-g $HOST_B") HOST_ACTIVE=$HOST_B; HOST_TARGET=$HOST_A ;;
  *) HOST_ACTIVE=; HOST_TARGET=$HOST_A ;;
esac
first=$(first_rule "$T6" "$HOST6_DISPATCH")
case "$first" in
  "-g $HOST6_A") HOST6_ACTIVE=$HOST6_A; HOST6_TARGET=$HOST6_B ;;
  "-g $HOST6_B") HOST6_ACTIVE=$HOST6_B; HOST6_TARGET=$HOST6_A ;;
  *) HOST6_ACTIVE=; HOST6_TARGET=$HOST6_A ;;
esac

if [ "$healthy" != 1 ]; then
  if [ -n "$FWD_ACTIVE" ]; then normalize_dispatch iptables "$FWD_DISPATCH" "$FWD_ACTIVE"; fi
  if [ -n "$HOST_ACTIVE" ]; then normalize_dispatch iptables "$HOST_DISPATCH" "$HOST_ACTIVE"; fi
  if [ -n "$HOST6_ACTIVE" ]; then normalize_dispatch ip6tables "$HOST6_DISPATCH" "$HOST6_ACTIVE"; fi
fi

prepare_gen iptables "$FWD_TARGET" fwd
prepare_gen iptables "$HOST_TARGET" host
prepare_gen ip6tables "$HOST6_TARGET" host6

normalize_dispatch iptables "$FWD_DISPATCH" "$FWD_TARGET"
normalize_dispatch iptables "$HOST_DISPATCH" "$HOST_TARGET"
normalize_dispatch ip6tables "$HOST6_DISPATCH" "$HOST6_TARGET"

for chain in "$FWD_A" "$FWD_B"; do
  [ "$chain" != "$FWD_TARGET" ] || continue
  remove_chain iptables "$chain"
done
for chain in "$HOST_A" "$HOST_B"; do
  [ "$chain" != "$HOST_TARGET" ] || continue
  remove_chain iptables "$chain"
done
for chain in "$HOST6_A" "$HOST6_B"; do
  [ "$chain" != "$HOST6_TARGET" ] || continue
  remove_chain ip6tables "$chain"
done

[ "$healthy" = 1 ] || require_stopped

if [ "$healthy" != 1 ]; then
  ensure_top_jump iptables DOCKER-USER "$FWD_DISPATCH"
  ensure_top_jump iptables INPUT "$HOST_DISPATCH"
  ensure_top_jump ip6tables INPUT "$HOST6_DISPATCH"
fi

verify_apply
[ "$healthy" = 1 ] || require_stopped
echo "egress-apply-ok addresses=$count"
