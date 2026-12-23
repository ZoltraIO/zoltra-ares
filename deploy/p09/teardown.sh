#!/usr/bin/env bash
# Targeted teardown for only the Docker resources created by deploy/p09/provision.sh.
# Never prunes; never touches pre-existing containers, networks, volumes, or images.
# Images are removed only when provision.sh recorded them as newly pulled/built
# in $OUT_DIR/owned-images.txt and their current image ID still matches that record.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
OUT_DIR="${P09_OUTPUT_DIR:-$HERE/.p09-private}"
OWNED_IMAGES="$OUT_DIR/owned-images.txt"
LOG="$OUT_DIR/teardown.txt"
mkdir -p "$OUT_DIR"
chmod 700 "$OUT_DIR"
: > "$LOG"
exec > >(tee -a "$LOG") 2>&1
echo "teardown_start $(date -u +%FT%TZ)"

anon_volumes=()
owned_containers=$(docker ps -aq --filter 'label=ares.pass=p09-live')
if [ -n "$owned_containers" ]; then
  echo "== owned containers =="
  for id in $owned_containers; do
    name=$(docker inspect --format '{{.Name}}' "$id")
    labels=$(docker inspect --format '{{json .Config.Labels}}' "$id")
    echo "$id|$name|$labels"
    case "$name" in
      /ares-p09-*) ;;
      *) echo "REFUSING unexpected container $name"; exit 1 ;;
    esac
    case "$labels" in
      *'"ares.pass":"p09-live"'*) ;;
      *) echo "REFUSING label mismatch $name"; exit 1 ;;
    esac
    vols=$(docker inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{"\n"}}{{end}}{{end}}' "$id")
    for v in $vols; do
      if printf '%s\n' "$v" | grep -Eq '^[0-9a-f]{64}$'; then
        anon_volumes+=("$v")
      else
        echo "owned container $name uses named volume $v"
      fi
    done
  done
  echo "== removing owned containers =="
  for id in $owned_containers; do
    docker rm -f -v "$id" || { echo "FAILED removing container $id"; exit 1; }
  done
fi

for id in $(docker network ls -q --filter 'label=ares.pass=p09-live'); do
  name=$(docker network inspect --format '{{.Name}}' "$id")
  case "$name" in
    ares-p09-*) ;;
    *) echo "REFUSING unexpected network $name"; exit 1 ;;
  esac
  echo "remove network $id $name"
  docker network rm "$id" || { echo "FAILED removing network $name"; exit 1; }
done

for vol in $(docker volume ls -q --filter 'label=ares.pass=p09-live'); do
  name=$(docker volume inspect --format '{{.Name}}' "$vol")
  case "$name" in
    ares-p09-*) ;;
    *) echo "REFUSING unexpected volume $name"; exit 1 ;;
  esac
  echo "remove labeled volume $name"
  docker volume rm "$name" || { echo "FAILED removing volume $name"; exit 1; }
done

if [ "${#anon_volumes[@]}" -gt 0 ]; then
  for vol in "${anon_volumes[@]}"; do
    [ -n "$vol" ] || continue
    if docker volume inspect "$vol" >/dev/null 2>&1; then
      labels=$(docker volume inspect --format '{{json .Labels}}' "$vol")
      if ! printf '%s\n' "$vol" | grep -Eq '^[0-9a-f]{64}$'; then
        echo "REFUSING unexpected anonymous volume id $vol"; exit 1
      fi
      if [ "$labels" != "null" ] && [ "$labels" != "{}" ]; then
        echo "REFUSING labeled volume in anonymous cleanup $vol labels=$labels"; exit 1
      fi
      echo "remove remaining owned anonymous volume $vol"
      docker volume rm "$vol" || { echo "FAILED removing anonymous volume $vol"; exit 1; }
    fi
  done
fi

echo "== owned images recorded by provision.sh =="
if [ -f "$OWNED_IMAGES" ]; then
  owned_refs=()
  owned_ids=()
  while IFS='|' read -r ref recorded_id; do
    [ -n "$ref" ] || continue
    [ -n "$recorded_id" ] || { echo "REFUSING malformed image record for $ref"; exit 1; }
    owned_refs+=("$ref")
    owned_ids+=("$recorded_id")
  done < "$OWNED_IMAGES"
  # Reverse order removes derived images before their base images.
  i=$(( ${#owned_refs[@]} - 1 ))
  while [ "$i" -ge 0 ]; do
    ref="${owned_refs[$i]}"
    recorded_id="${owned_ids[$i]}"
    current_id=$(docker image inspect --format '{{.Id}}' "$ref" 2>/dev/null) || {
      echo "owned image already absent: $ref"
      i=$((i - 1))
      continue
    }
    if [ "$current_id" != "$recorded_id" ]; then
      echo "REFUSING image $ref current=$current_id recorded=$recorded_id"
      exit 1
    fi
    case "$ref" in
      ares-p09-killbill-pinned:*)
        kp=$(docker image inspect --format '{{index .Config.Labels "ares.pin.killbill"}}' "$ref")
        pp=$(docker image inspect --format '{{index .Config.Labels "ares.pin.payment-test-plugin"}}' "$ref")
        if [ "$kp" != "0.24.22" ] || [ "$pp" != "8.0.1" ]; then
          echo "REFUSING derived Kill Bill labels killbill=$kp plugin=$pp"
          exit 1
        fi
        ;;
      ares-p09-erpnext-pinned:*)
        fp=$(docker image inspect --format '{{index .Config.Labels "ares.pin.frappe"}}' "$ref")
        ep=$(docker image inspect --format '{{index .Config.Labels "ares.pin.erpnext"}}' "$ref")
        if [ "$fp" != "v16.66.0" ] || [ "$ep" != "v16.64.0" ]; then
          echo "REFUSING derived ERPNext labels frappe=$fp erpnext=$ep"
          exit 1
        fi
        ;;
    esac
    # Remove by the recorded reference, not the bare image ID: digest-pinned base
    # images can share an ID with an unrelated pre-existing tag (redis:7, postgres:16-alpine).
    echo "remove image ref $ref ($recorded_id)"
    docker image rm "$ref" || { echo "FAILED removing image $ref"; exit 1; }
    i=$((i - 1))
  done
else
  echo "owned-images.txt absent; leaving images untouched"
fi

echo "== verify =="
echo "owned_containers_remaining=$(docker ps -aq --filter 'label=ares.pass=p09-live' | wc -l | tr -d ' ')"
echo "containers_with_ares_p09_prefix=$(docker ps -aq --filter 'name=^ares-p09-' | wc -l | tr -d ' ')"
echo "owned_networks_remaining=$(docker network ls -q --filter 'label=ares.pass=p09-live' | wc -l | tr -d ' ')"
echo "owned_volumes_remaining=$(docker volume ls -q --filter 'label=ares.pass=p09-live' | wc -l | tr -d ' ')"
if [ -f "$OWNED_IMAGES" ]; then
  while IFS='|' read -r ref recorded_id; do
    [ -n "$ref" ] || continue
    if docker image inspect "$ref" >/dev/null 2>&1; then
      echo "recorded owned image still present: $ref"
    else
      echo "recorded owned image absent: $ref"
    fi
  done < "$OWNED_IMAGES"
fi
for p in 18080 18081 18082 18083 18084 18085 3101 3102; do
  line=$(lsof -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null | tail -n +2 || true)
  if [ -n "$line" ]; then echo "port $p busy: $line"; else echo "port $p free"; fi
done
echo "== containers after teardown =="
docker ps -a --format '{{.Names}} {{.Status}} {{.Image}}' | sort
echo "teardown_end $(date -u +%FT%TZ)"
