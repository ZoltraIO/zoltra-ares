#!/usr/bin/env bash
# Owned-only teardown for the P09 internal-mail lab.
# Removes only resources labeled ares.pass=p09-mail (containers, network, volume,
# pass-created anonymous volumes) and the pinned image references recorded as
# newly pulled in .p09-private/mail/owned-images.txt. Never prunes, never uses
# pattern kills, never touches pre-existing Docker resources.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
P09_DIR=$(cd "$HERE/.." && pwd)
OUT_DIR="${P09_OUTPUT_DIR:-$P09_DIR/.p09-private}"
MAIL_DIR="$OUT_DIR/mail"
LOG="$MAIL_DIR/teardown.txt"
OWNED_IMAGES="$MAIL_DIR/owned-images.txt"
VOLUME_BASELINE="$MAIL_DIR/volume-baseline.txt"
mkdir -p "$MAIL_DIR"
chmod 700 "$OUT_DIR" "$MAIL_DIR" 2>/dev/null || true
: > "$LOG"
exec > >(tee -a "$LOG") 2>&1
echo "teardown_start $(date -u +%FT%TZ)"
echo "scope=Only Docker resources labeled ares.pass=p09-mail and pinned image refs recorded as newly pulled by this pass."
echo "rm_used=no"
echo "broad_prune_or_pattern_kill_used=no"

anon_volumes=()
owned_containers=$(docker ps -aq --filter 'label=ares.pass=p09-mail')
if [ -n "$owned_containers" ]; then
  echo "== owned containers =="
  for id in $owned_containers; do
    name=$(docker inspect --format '{{.Name}}' "$id")
    labels=$(docker inspect --format '{{json .Config.Labels}}' "$id")
    echo "$id|$name|$labels"
    case "$name" in
      /ares-p09-mail-*) ;;
      *) echo "REFUSING unexpected container $name"; exit 1 ;;
    esac
    case "$labels" in
      *'"ares.pass":"p09-mail"'*) ;;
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
    docker rm -f -v "$id" >/dev/null || { echo "FAILED removing container $id"; exit 1; }
  done
else
  echo "owned_containers_absent"
fi

for id in $(docker network ls -q --filter 'label=ares.pass=p09-mail'); do
  name=$(docker network inspect --format '{{.Name}}' "$id")
  case "$name" in
    ares-p09-mail-*) ;;
    *) echo "REFUSING unexpected network $name"; exit 1 ;;
  esac
  echo "remove network $id $name"
  docker network rm "$id" >/dev/null || { echo "FAILED removing network $name"; exit 1; }
done

for vol in $(docker volume ls -q --filter 'label=ares.pass=p09-mail'); do
  name=$(docker volume inspect --format '{{.Name}}' "$vol")
  case "$name" in
    ares-p09-mail-*) ;;
    *) echo "REFUSING unexpected volume $name"; exit 1 ;;
  esac
  echo "remove labeled volume $name"
  docker volume rm "$name" >/dev/null || { echo "FAILED removing volume $name"; exit 1; }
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
      docker volume rm "$vol" >/dev/null || { echo "FAILED removing anonymous volume $vol"; exit 1; }
    fi
  done
fi

# Any other pass-created orphan anonymous volume (for example from an earlier
# container replaced during bring-up): a new volume that is not in the recorded
# pre-pass baseline, carries the anonymous label, and is unused by any container.
if [ -f "$VOLUME_BASELINE" ]; then
  echo "== pass-created orphan anonymous volumes (new since baseline) =="
  for vol in $(docker volume ls -q); do
    if grep -qx "$vol" "$VOLUME_BASELINE"; then continue; fi
    vlabels=$(docker volume inspect --format '{{json .Labels}}' "$vol" 2>/dev/null || true)
    case "$vlabels" in
      *'"com.docker.volume.anonymous"'*)
        consumers=$(docker ps -aq --filter volume="$vol")
        if [ -n "$consumers" ]; then
          echo "new anonymous volume $vol still used by containers: $consumers (leaving)"
          continue
        fi
        echo "remove new orphan anonymous volume $vol created=$(docker volume inspect -f '{{.CreatedAt}}' "$vol")"
        docker volume rm "$vol" >/dev/null || { echo "FAILED removing orphan anonymous volume $vol"; exit 1; }
        ;;
      *)
        echo "new non-anonymous volume left untouched: $vol labels=$vlabels"
        ;;
    esac
  done
fi

echo "== owned pinned images recorded as newly pulled =="
if [ -f "$OWNED_IMAGES" ]; then
  owned_refs=()
  owned_ids=()
  while IFS='|' read -r ref recorded_id; do
    [ -n "$ref" ] || continue
    [ -n "$recorded_id" ] || { echo "REFUSING malformed image record for $ref"; exit 1; }
    owned_refs+=("$ref")
    owned_ids+=("$recorded_id")
  done < "$OWNED_IMAGES"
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
    echo "remove image ref $ref ($recorded_id)"
    docker image rm "$ref" >/dev/null || { echo "FAILED removing image $ref"; exit 1; }
    i=$((i - 1))
  done
else
  echo "owned-images.txt absent; leaving images untouched"
fi

echo "== verify =="
echo "owned_containers_remaining=$(docker ps -aq --filter 'label=ares.pass=p09-mail' | wc -l | tr -d ' ')"
echo "containers_with_ares_p09_mail_prefix=$(docker ps -aq --filter 'name=^ares-p09-mail-' | wc -l | tr -d ' ')"
echo "owned_networks_remaining=$(docker network ls -q --filter 'label=ares.pass=p09-mail' | wc -l | tr -d ' ')"
echo "owned_volumes_remaining=$(docker volume ls -q --filter 'label=ares.pass=p09-mail' | wc -l | tr -d ' ')"
if [ -f "$VOLUME_BASELINE" ]; then
  new_vols=0
  for vol in $(docker volume ls -q); do
    if ! grep -qx "$vol" "$VOLUME_BASELINE"; then echo "new_volume_remaining=$vol"; new_vols=$((new_vols + 1)); fi
  done
  echo "new_volumes_remaining_vs_baseline=$new_vols"
fi
for image_id in 'sha256:da0483a0799aee8ceba5233e85c89ca7aff26ad07c4b14aeab4c56a2e37d402a' 'sha256:1f1a10999bb1ff72519f4d2693b1e08d878dd90f3beeb6abb5ecf1889f960721'; do
  if docker image inspect "$image_id" >/dev/null 2>&1; then
    echo "pinned_image_still_present=$image_id"
  else
    echo "pinned_image_absent=$image_id"
  fi
done
for p in 25 1025 1143 1587 8025 8443 3101 3102; do
  line=$(lsof -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null | tail -n +2 || true)
  if [ -n "$line" ]; then echo "port $p busy: $line"; else echo "port $p free"; fi
done
echo "== containers after teardown =="
docker ps -a --format '{{.Names}} {{.Status}} {{.Image}}' | sort
echo "== remaining image refs matching mailpit/stalwart =="
docker images --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep -E 'mailpit|stalwart' || true
echo "teardown_end $(date -u +%FT%TZ)"
