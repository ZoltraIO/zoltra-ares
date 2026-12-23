#!/usr/bin/env python3
"""Independent readback of the P09 internal-mail lab through native interfaces.

Runs inside an ephemeral client on the private internal Docker network. Uses the
Stalwart management JMAP API as the synthetic admin identity and the Mailpit
HTTP API. Writes a receipt to /receipts/mail-readback.json; never prints or
stores secret values.
"""
from __future__ import annotations

import base64
import json
import os
import ssl
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

HOST = os.environ.get("MAIL_HOST", "mail.ares.test")
HTTPS_PORT = int(os.environ.get("MAIL_HTTPS_PORT", "8443"))
MAILPIT_BASE = os.environ.get("MAILPIT_BASE", "http://mailpit:8025")
CERT_PATH = os.environ.get("TLS_CERT_PATH", "/tls/cert.pem")
RECEIPTS_DIR = Path(os.environ.get("RECEIPTS_DIR", "/receipts"))
RECEIPT_PATH = RECEIPTS_DIR / "mail-readback.json"

EXPECTED_ACCOUNTS = {
    "postmaster@ares.test": "Admin",
    "billing.operator@ares.test": "User",
    "customer.a1@ares.test": "User",
    "customer.b1@ares.test": "User",
    "temp.staff@ares.test": "User",
}

CHECKS: list[dict] = []
EVIDENCE: dict = {}


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def check(name: str, ok: bool, detail: str = "") -> None:
    CHECKS.append({"name": name, "pass": bool(ok), "detail": detail})
    print(("PASS " if ok else "FAIL ") + name + ((" :: " + detail) if detail else ""), flush=True)


def tls_context() -> ssl.SSLContext:
    return ssl.create_default_context(cafile=CERT_PATH)


def https_request(path: str, user: str, password: str, body: dict | None = None) -> tuple[int, bytes]:
    url = f"https://{HOST}:{HTTPS_PORT}{path}"
    headers = {"Accept": "application/json"}
    data = None
    method = "GET"
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
        method = "POST"
    headers["Authorization"] = "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=tls_context()))
    try:
        with opener.open(req, timeout=20) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def get_json(url: str) -> tuple[int, str]:
    try:
        with urllib.request.urlopen(url, timeout=20) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode()


def redact(value):
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if k.lower() in {"secret", "password", "otpurl", "token"}:
                out[k] = "<redacted>"
            elif k == "privateKey":
                out[k] = "<redacted>"
            elif k == "certificate" and isinstance(v, dict):
                out[k] = {"@type": "Text", "value": "<public PEM omitted>"}
            else:
                out[k] = redact(v)
        return out
    if isinstance(value, list):
        return [redact(v) for v in value]
    return value


def main() -> int:
    EVIDENCE["started_at"] = now()
    admin_email = os.environ["MAIL_ADMIN"]
    admin_pw = os.environ["MAIL_ADMIN_PASSWORD"]

    status, raw = https_request("/jmap/", admin_email, admin_pw, {
        "using": ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"],
        "methodCalls": [
            ["x:Domain/get", {"ids": None}, "d1"],
            ["x:Account/get", {"ids": None}, "a1"],
            ["x:NetworkListener/get", {"ids": None}, "l1"],
            ["x:MtaRoute/get", {"ids": None}, "r1"],
            ["x:MtaOutboundStrategy/get", {"ids": ["singleton"]}, "s1"],
            ["x:SystemSettings/get", {"ids": ["singleton"]}, "t1"],
            ["x:Certificate/get", {"ids": None}, "c1"],
        ],
    })
    check("management_readback_http_200", status == 200, f"http={status}")
    payload = json.loads(raw.decode()) if status == 200 else {"methodResponses": []}
    mgmt = {item[2]: item for item in payload.get("methodResponses", [])}
    for cid, name in (("d1", "domain"), ("a1", "accounts"), ("l1", "listeners"),
                      ("r1", "routes"), ("s1", "strategy"), ("t1", "system"), ("c1", "certificates")):
        ok = cid in mgmt and not mgmt[cid][0].endswith("/error")
        check(f"management_readback_{name}_ok", ok, mgmt.get(cid, ["missing"])[0])
    if not all(c["pass"] for c in CHECKS):
        return finish()

    domains = mgmt["d1"][1].get("list", [])
    domain = next((d for d in domains if d.get("name") == "ares.test"), None)
    check("domain_ares_test_manual_no_relaying",
          bool(domain) and domain.get("allowRelaying") is False
          and (domain.get("dnsManagement") or {}).get("@type") == "Manual"
          and (domain.get("certificateManagement") or {}).get("@type") == "Manual",
          f"allowRelaying={domain and domain.get('allowRelaying')}")
    EVIDENCE["domain"] = {
        "id": (domain or {}).get("id"), "name": (domain or {}).get("name"),
        "allowRelaying": (domain or {}).get("allowRelaying"),
        "dnsManagement": (domain or {}).get("dnsManagement"),
        "certificateManagement": (domain or {}).get("certificateManagement"),
    }

    accounts = mgmt["a1"][1].get("list", [])
    acct_summary = []
    for acct in accounts:
        creds = acct.get("credentials") or {}
        acct_summary.append({
            "id": acct.get("id"),
            "name": acct.get("name"),
            "emailAddress": acct.get("emailAddress"),
            "description": acct.get("description"),
            "roles": (acct.get("roles") or {}).get("@type"),
            "permissionsType": (acct.get("permissions") or {}).get("@type"),
            "credentialKeys": sorted(creds.keys()),
            "credentialSecretsMasked": all(
                isinstance(v, dict) and v.get("secret") == "****" for v in creds.values()
            ),
        })
    by_email = {a["emailAddress"]: a for a in acct_summary if a.get("emailAddress")}
    check("named_accounts_present_with_roles",
          set(by_email.keys()) == set(EXPECTED_ACCOUNTS.keys())
          and all(by_email[email]["roles"] == role for email, role in EXPECTED_ACCOUNTS.items()),
          ",".join(sorted(by_email.keys())))
    check("management_readback_redacts_secrets",
          all(a["credentialSecretsMasked"] for a in acct_summary), "secret fields masked")
    EVIDENCE["accounts"] = acct_summary

    listeners = mgmt["l1"][1].get("list", [])
    listener_summary = [
        {
            "name": item.get("name"), "protocol": item.get("protocol"),
            "bind": item.get("bind"), "useTls": item.get("useTls"),
            "implicitTls": item.get("implicitTls"),
        }
        for item in listeners
    ]
    expected_listeners = {
        ("smtp-private", "smtp", json.dumps({"0.0.0.0:1587": True}, sort_keys=True), True, False),
        ("imap-private", "imap", json.dumps({"0.0.0.0:1143": True}, sort_keys=True), True, False),
        ("https-private", "http", json.dumps({"0.0.0.0:8443": True}, sort_keys=True), True, True),
    }
    actual_listeners = {
        (x["name"], x["protocol"], json.dumps(x["bind"], sort_keys=True),
         x["useTls"], x["implicitTls"]) for x in listener_summary
    }
    check("only_three_private_tls_listeners", actual_listeners == expected_listeners,
          json.dumps(listener_summary, sort_keys=True))
    EVIDENCE["listeners"] = listener_summary

    routes = mgmt["r1"][1].get("list", [])
    route_summary = [
        {k: r.get(k) for k in ("@type", "name", "host", "port", "protocol", "implicitTls", "auth")}
        for r in routes
    ]
    check("only_mailpit_sink_route",
          len(routes) == 1 and route_summary[0].get("@type") == "Relay"
          and route_summary[0].get("name") == "mailpit" and route_summary[0].get("host") == "mailpit"
          and route_summary[0].get("port") == 1025 and route_summary[0].get("protocol") == "smtp"
          and (route_summary[0].get("auth") or {}).get("@type") == "None",
          json.dumps(route_summary, sort_keys=True))
    EVIDENCE["routes"] = route_summary

    strategy = (mgmt["s1"][1].get("list") or [{}])[0]
    route_expr = strategy.get("route") or {}
    check("outbound_strategy_nonlocal_to_mailpit_only",
          route_expr.get("else") == "'mailpit'"
          and (route_expr.get("match") or {}).get("0", {}).get("then") == "'local'",
          json.dumps(route_expr, sort_keys=True))
    EVIDENCE["strategy_route"] = route_expr

    sys_settings = (mgmt["t1"][1].get("list") or [{}])[0]
    check("system_hostname_internal", sys_settings.get("defaultHostname") == "mail.ares.test",
          f"defaultHostname={sys_settings.get('defaultHostname')}")
    EVIDENCE["system_settings"] = {
        k: sys_settings.get(k) for k in ("defaultHostname", "defaultDomainId", "defaultCertificateId")
    }

    certs = mgmt["c1"][1].get("list", [])
    cert_summary = [
        {
            "id": cert.get("id"),
            "subjectAlternativeNames": cert.get("subjectAlternativeNames"),
            "issuer": cert.get("issuer"),
            "notValidBefore": cert.get("notValidBefore"),
            "notValidAfter": cert.get("notValidAfter"),
        }
        for cert in certs
    ]
    check("manual_tls_certificate_loaded",
          len(cert_summary) == 1
          and "mail.ares.test" in (cert_summary[0].get("subjectAlternativeNames") or []),
          json.dumps(cert_summary, sort_keys=True))
    EVIDENCE["certificates"] = cert_summary

    # Mailpit sink readback: pinned version, no relay, message state.
    status, body = get_json(MAILPIT_BASE + "/api/v1/info")
    info = json.loads(body) if status == 200 else {}
    check("mailpit_version_pinned", status == 200 and info.get("Version") == "v1.35.1",
          f"http={status} Version={info.get('Version')} LatestVersion={info.get('LatestVersion')}")
    status_w, webui_body = get_json(MAILPIT_BASE + "/api/v1/webui")
    try:
        webui = json.loads(webui_body) if status_w == 200 else {}
    except Exception:
        webui = {}
    relay_cfg = webui.get("MessageRelay") or webui.get("messageRelay") or {}
    check("mailpit_no_message_relay_enabled",
          status_w == 200 and not bool(isinstance(relay_cfg, dict) and relay_cfg.get("Enabled")),
          f"http={status_w} relay_enabled={bool(isinstance(relay_cfg, dict) and relay_cfg.get('Enabled'))}")
    status_m, messages_body = get_json(MAILPIT_BASE + "/api/v1/messages")
    try:
        messages = json.loads(messages_body) if status_m == 200 else {}
    except Exception:
        messages = {}
    EVIDENCE["mailpit"] = {
        "info": {k: info.get(k) for k in ("Version", "LatestVersion", "Database", "Messages", "RuntimeStats")},
        "messages_total": messages.get("total"),
        "message_relay_config": relay_cfg,
    }
    return finish()


def finish() -> int:
    EVIDENCE["finished_at"] = now()
    result = {
        "checked_at": now(),
        "checks": CHECKS,
        "evidence": EVIDENCE,
        "result": "PASS" if all(c["pass"] for c in CHECKS) else "FAIL",
    }
    RECEIPTS_DIR.mkdir(parents=True, exist_ok=True)
    RECEIPT_PATH.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
    passed = len([c for c in CHECKS if c["pass"]])
    failed = len([c for c in CHECKS if not c["pass"]])
    print(f"READBACK_{result['result']} checks={len(CHECKS)} passed={passed} failures={failed}")
    return 0 if failed == 0 else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print(f"READBACK_ERROR {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
