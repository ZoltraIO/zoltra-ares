#!/usr/bin/env python3
"""Host-side isolation, listener, and no-egress checks for the P09 internal mail stack.

Read-only checks plus ephemeral python probes sharing each owned container's
network namespace. Never prints secrets and never starts long-lived processes.
Writes logs/isolation-checks.log and receipts/isolation-check.json under
.p09-private/mail (or P09_OUTPUT_DIR/mail).
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
P09_DIR = HERE.parent
OUT_DIR = Path(os.environ.get("P09_OUTPUT_DIR", str(P09_DIR / ".p09-private")))
MAIL_DIR = OUT_DIR / "mail"
LOG_PATH = MAIL_DIR / "logs" / "isolation-checks.log"
RECEIPT_PATH = MAIL_DIR / "receipts" / "isolation-check.json"

STALWART = "ares-p09-mail-stalwart"
MAILPIT = "ares-p09-mail-mailpit"
NETWORK = "ares-p09-mail-net"
VOLUME = "ares-p09-mail-data"
PASS_LABEL = "p09-mail"
STALWART_DIGEST = "da0483a0799aee8ceba5233e85c89ca7aff26ad07c4b14aeab4c56a2e37d402a"
MAILPIT_DIGEST = "1f1a10999bb1ff72519f4d2693b1e08d878dd90f3beeb6abb5ecf1889f960721"

REQUIRED_FREE_HOST_PORTS = [
    25, 110, 143, 465, 587, 993, 995, 1025, 1110, 1143, 1587, 4190, 8025, 8080, 8443, 3101, 3102,
]
FORBIDDEN_STALWART_LISTEN_PORTS = {25, 110, 143, 465, 587, 993, 995, 4190, 8080}
EXPECTED_STALWART_LISTEN_PORTS = {1143, 1587, 8443}
FORBIDDEN_MAILPIT_ENV_PREFIXES = (
    "MP_SMTP_RELAY", "MP_SMTP_FORWARD", "MP_SEND_API_AUTH", "MP_UI_AUTH", "MP_SMTP_AUTH",
)
LISTEN_PORTS_BASH = '''
for f in /proc/net/tcp /proc/net/tcp6; do
  [ -r "$f" ] || continue
  while read -r sl local rem st rest; do
    [ "$st" = "0A" ] || continue
    addr="${local%%:*}"
    phex="${local##*:}"
    printf "%s %s %d\\n" "$f" "$addr" "$((16#$phex))"
  done < <(tail -n +2 "$f")
done | sort -u -k3,3n
'''

# Docker's embedded DNS server listens on 127.0.0.11:<ephemeral TCP port>
# inside every user-defined network namespace. It is not a Stalwart listener.
DOCKER_EMBEDDED_DNS_ADDR = "127.0.0.11"


def decode_proc_addr(addr_hex: str) -> str:
    # IPv4 in /proc/net/tcp is little-endian hex, e.g. 0100007F -> 127.0.0.1.
    if len(addr_hex) == 8:
        try:
            raw = bytes.fromhex(addr_hex)[::-1]
            return ".".join(str(b) for b in raw)
        except ValueError:
            pass
    return addr_hex

LINES: list[str] = []
CHECKS: list[dict] = []
EVIDENCE: dict = {}


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def emit(line: str = "") -> None:
    LINES.append(line)
    print(line, flush=True)


def check(name: str, ok: bool, detail: str = "") -> None:
    CHECKS.append({"name": name, "pass": bool(ok), "detail": detail})
    emit(("PASS " if ok else "FAIL ") + name + (f" :: {detail}" if detail else ""))


def run(cmd: list[str], timeout: int = 60) -> tuple[int, str, str]:
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    return proc.returncode, proc.stdout, proc.stderr


def docker_json(*args: str):
    rc, out, err = run(["docker", *args])
    if rc != 0:
        raise RuntimeError(f"docker {' '.join(args)} failed: {err[:300]}")
    return json.loads(out)


def main() -> int:
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    RECEIPT_PATH.parent.mkdir(parents=True, exist_ok=True)
    emit(f"isolation_checks_at={now()}")

    rc, out, err = run([
        "docker", "ps", "-a", "--filter", f"label=ares.pass={PASS_LABEL}",
        "--format", "{{.ID}} {{.Names}} {{.Image}} {{.Status}} {{.Ports}}",
    ])
    emit("== owned containers ==")
    emit(out.rstrip())
    rows = [line for line in out.splitlines() if line.strip()]
    names = sorted(line.split()[1] for line in rows if len(line.split()) >= 2)
    check("exactly_two_owned_containers_running",
          names == sorted([STALWART, MAILPIT]) and all(" Up " in f" {line} " for line in rows),
          f"names={names}")
    check("docker_ps_ports_have_no_host_publishing",
          all("->" not in line for line in rows), "no arrow bindings in docker ps output")

    stalwart = docker_json("inspect", STALWART)[0]
    mailpit = docker_json("inspect", MAILPIT)[0]
    for name, info, digest in (
        (STALWART, stalwart, STALWART_DIGEST),
        (MAILPIT, mailpit, MAILPIT_DIGEST),
    ):
        emit(f"== {name} ==")
        emit(f"image_id={info['Image']}")
        emit(f"image_ref={info['Config']['Image']}")
        emit(f"labels={json.dumps(info['Config']['Labels'], sort_keys=True)}")
        emit(f"network_mode={info['HostConfig']['NetworkMode']}")
        emit(f"port_bindings={json.dumps(info['HostConfig'].get('PortBindings'))}")
        emit(f"networks={json.dumps(info['NetworkSettings']['Networks'], sort_keys=True)}")
        emit(f"mounts={json.dumps(info['Mounts'], sort_keys=True)}")
        check(f"{name}_pinned_image",
              info["Image"] == f"sha256:{digest}" and digest in info["Config"]["Image"],
              f"Image={info['Image']} Config.Image={info['Config']['Image']}")
        check(f"{name}_owned_labels",
              info["Config"]["Labels"].get("ares.pass") == PASS_LABEL
              and info["Config"]["Labels"].get("ares.task") == PASS_LABEL,
              json.dumps(info["Config"]["Labels"], sort_keys=True))
        check(f"{name}_no_published_ports",
              not (info["HostConfig"].get("PortBindings") or {}),
              f"PortBindings={info['HostConfig'].get('PortBindings')}")
        networks = info["NetworkSettings"]["Networks"]
        check(f"{name}_only_private_internal_network", list(networks.keys()) == [NETWORK],
              f"networks={list(networks.keys())}")
        env = list(info["Config"].get("Env") or [])
        env_keys = sorted(item.split("=", 1)[0] for item in env)
        forbidden_env = [k for k in env_keys if any(
            s in k.upper() for s in ("PASSWORD", "SECRET", "TOKEN", "RECOVERY_ADMIN"))]
        emit(f"env_keys={env_keys}")
        check(f"{name}_no_secret_or_recovery_env", not forbidden_env, f"forbidden={forbidden_env}")
        if name == STALWART:
            matches = info["Mounts"]
            has_volume = any(m.get("Type") == "volume" and m.get("Name") == VOLUME
                             and m.get("Destination") == "/var/lib/stalwart" for m in matches)
            has_config = any(m.get("Type") == "bind"
                             and m.get("Destination") == "/etc/stalwart/config.json"
                             and m.get("RW") is False for m in matches)
            check("stalwart_uses_owned_data_volume_and_ro_config", has_volume and has_config,
                  f"volume={has_volume} config_ro={has_config}")
            aliases = networks[NETWORK].get("Aliases") or []
            check("stalwart_mail_hostname_alias_present",
                  "stalwart" in aliases and "mail.ares.test" in aliases, f"aliases={aliases}")
        else:
            check("mailpit_has_no_persistent_inbox_volume", info["Mounts"] == [],
                  f"mounts={info['Mounts']}")
            forbidden = [k for k in env_keys
                         if any(k.startswith(p) for p in FORBIDDEN_MAILPIT_ENV_PREFIXES)]
            check("mailpit_no_relay_forward_or_send_auth_env", not forbidden,
                  f"forbidden={forbidden}")
            env_pairs = {item.split("=", 1)[0]: item.split("=", 1)[1] for item in env if "=" in item}
            EVIDENCE["mailpit_env"] = {k: v for k, v in env_pairs.items() if k.startswith("MP_")}
            emit("mailpit_mp_env=" + json.dumps(EVIDENCE["mailpit_env"], sort_keys=True))
            aliases = networks[NETWORK].get("Aliases") or []
            check("mailpit_sink_alias_present", "mailpit" in aliases, f"aliases={aliases}")

    net = docker_json("network", "inspect", NETWORK)[0]
    emit("== network ==")
    emit(f"id={net['Id']} internal={net['Internal']} labels={json.dumps(net.get('Labels'), sort_keys=True)}")
    emit(f"attached_containers={sorted((net.get('Containers') or {}).keys())}")
    check("network_is_internal", net.get("Internal") is True, f"Internal={net.get('Internal')}")
    check("network_owned_labels",
          (net.get("Labels") or {}).get("ares.pass") == PASS_LABEL,
          json.dumps(net.get("Labels"), sort_keys=True))
    check("network_attaches_only_owned_containers",
          sorted((net.get("Containers") or {}).keys()) == sorted([stalwart["Id"], mailpit["Id"]]),
          f"attached={sorted((net.get('Containers') or {}).keys())}")
    EVIDENCE["network"] = {
        "id": net["Id"], "internal": net.get("Internal"),
        "ipam": net.get("IPAM"), "labels": net.get("Labels"),
    }

    emit("== host listening sockets ==")
    host_ports = {}
    for port in REQUIRED_FREE_HOST_PORTS + [443]:
        rc, out, err = run(["lsof", "-nP", "-iTCP:" + str(port), "-sTCP:LISTEN"])
        rows_port = [line for line in out.splitlines()
                     if line.strip() and not line.startswith("COMMAND")]
        host_ports[str(port)] = rows_port
        emit(f"port {port}: " + ("NONE" if not rows_port else " | ".join(rows_port)))
    EVIDENCE["host_listeners"] = host_ports
    leaked = {p: host_ports[str(p)] for p in REQUIRED_FREE_HOST_PORTS if host_ports[str(p)]}
    check("no_host_listener_on_owned_or_stalwart_service_ports", not leaked,
          f"leaked_ports={sorted(leaked.keys())}")
    emit("port 443 informational: " + ("NONE" if not host_ports["443"] else " | ".join(host_ports["443"])))

    for name in (STALWART, MAILPIT):
        rc, out, err = run(["docker", "port", name])
        emitted = out.strip()
        check(f"docker_port_empty_{name}", rc != 0 or not emitted,
              f"output={emitted!r} rc={rc}")

    emit("== stalwart listening sockets ==")
    rc, out, err = run(["docker", "exec", STALWART, "bash", "-c", LISTEN_PORTS_BASH])
    emit(out.rstrip())
    listeners: list[tuple[str, int]] = []
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 3 and parts[0].startswith("/proc/net/tcp") and parts[2].isdigit():
            listeners.append((decode_proc_addr(parts[1]), int(parts[2])))
    listen_ports = {port for _addr, port in listeners}
    embedded_dns = sorted(port for addr, port in listeners if addr == DOCKER_EMBEDDED_DNS_ADDR)
    unexpected = sorted(
        (addr, port) for addr, port in listeners
        if not (addr == "0.0.0.0" and port in EXPECTED_STALWART_LISTEN_PORTS)
        and addr != DOCKER_EMBEDDED_DNS_ADDR
    )
    expected_bound = all(
        ("0.0.0.0", port) in listeners for port in sorted(EXPECTED_STALWART_LISTEN_PORTS)
    )
    emit(f"listeners={listeners} docker_embedded_dns_ports={embedded_dns}")
    check("stalwart_listens_configured_private_ports_and_no_public_mail_ports",
          rc == 0
          and expected_bound
          and not (listen_ports & FORBIDDEN_STALWART_LISTEN_PORTS)
          and not unexpected,
          f"listeners={listeners} embedded_dns_ports={embedded_dns} unexpected={unexpected}")

    emit("== stalwart data store files ==")
    rc, out, err = run([
        "docker", "exec", STALWART, "bash", "-c",
        "ls -la /var/lib/stalwart; echo '--- dirs ---'; find /var/lib/stalwart -maxdepth 2 -type d | sort | head -40",
    ])
    emit(out.rstrip())
    EVIDENCE["stalwart_storage_listing_head"] = "\n".join(out.splitlines()[:40])
    check("stalwart_datastore_initialized",
          rc == 0 and ("CURRENT" in out or "MANIFEST" in out or len(out.splitlines()) > 8),
          f"rc={rc} lines={len(out.splitlines())}")

    probe_code = r'''
import json, socket, time
routes = {}
for name in ("/proc/net/route", "/proc/net/ipv6_route"):
    try:
        with open(name) as fh:
            routes[name] = [line.strip() for line in fh.read().splitlines() if line.strip()]
    except OSError as e:
        routes[name] = [f"error: {e}"]
results = {}
for host, port in (("1.1.1.1", 25), ("1.1.1.1", 443), ("1.1.1.1", 53),
                   ("8.8.8.8", 25), ("8.8.8.8", 53)):
    try:
        t0 = time.monotonic()
        sock = socket.create_connection((host, port), timeout=3.0)
        sock.close()
        results[f"{host}:{port}"] = {"connected": True, "elapsed_ms": round((time.monotonic()-t0)*1000, 1)}
    except OSError as exc:
        results[f"{host}:{port}"] = {"connected": False, "error": f"{type(exc).__name__}: {exc}"}
print(json.dumps({"routes": routes, "tcp": results}, sort_keys=True))
'''
    for name in (STALWART, MAILPIT):
        emit(f"== egress probe in netns of {name} ==")
        rc, out, err = run([
            "docker", "run", "--rm",
            "--label", f"ares.task={PASS_LABEL}", "--label", f"ares.pass={PASS_LABEL}",
            "--network", f"container:{name}",
            "python:3.12-alpine", "python", "-c", probe_code,
        ], timeout=90)
        if rc != 0:
            check(f"egress_probe_executed_{name}", False, f"rc={rc} stderr={err[:300]}")
            continue
        result = json.loads(out)
        EVIDENCE[f"egress_netns_{name}"] = result
        ipv4 = result["routes"].get("/proc/net/route", [])
        default_routes = []
        for line in ipv4[1:]:
            cols = line.split()
            if len(cols) >= 2 and cols[1] == "00000000":
                default_routes.append(line)
        emit("routes_route=" + json.dumps(ipv4[:10]))
        emit("default_ipv4_routes=" + json.dumps(default_routes))
        emit("tcp=" + json.dumps(result["tcp"], sort_keys=True))
        check(f"no_default_ipv4_route_{name}", not default_routes,
              f"default_routes={default_routes}")
        all_blocked = all(not item["connected"] for item in result["tcp"].values())
        check(f"public_ip_egress_blocked_{name}", all_blocked,
              ", ".join(f"{k}={'connected' if v['connected'] else v['error']}"
                        for k, v in result["tcp"].items()))

    for name in (STALWART, MAILPIT):
        rc, out, err = run(["docker", "logs", "--tail", "40", name])
        emit(f"== docker logs tail {name} ==")
        snippet = (out + err).strip()
        emit(snippet if snippet else "(no container log output)")
        EVIDENCE.setdefault("docker_logs_tail", {})[name] = snippet[-2000:]

    result_obj = {
        "checked_at": now(),
        "checks": CHECKS,
        "evidence": EVIDENCE,
        "result": "PASS" if all(c["pass"] for c in CHECKS) else "FAIL",
    }
    RECEIPT_PATH.write_text(json.dumps(result_obj, indent=2, sort_keys=True) + "\n")
    LOG_PATH.write_text("\n".join(LINES) + "\n")
    emit(f"ISOLATION_RESULT={result_obj['result']} checks={len(CHECKS)} "
         f"failures={len([c for c in CHECKS if not c['pass']])}")
    return 0 if result_obj["result"] == "PASS" else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        emit(f"ISOLATION_RESULT=ERROR {type(exc).__name__}: {exc}")
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        LOG_PATH.write_text("\n".join(LINES) + "\n")
        sys.exit(1)
