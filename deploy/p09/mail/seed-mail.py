#!/usr/bin/env python3
"""Seed the disposable P09 internal-mail Stalwart stack through its native
management JMAP API while the container is in recovery mode.

Runs inside an ephemeral client on the private internal Docker network.
Reads synthetic credentials from environment variables and disposable TLS
material from mounted files; never prints or persists secret values outside
the owner-private output directory.
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BASE = os.environ.get("STALWART_URL", "http://stalwart:8080")
RECEIPTS = Path("/receipts")
CERT_PATH = Path(os.environ.get("TLS_CERT_PATH", "/tls/cert.pem"))
KEY_PATH = Path(os.environ.get("TLS_KEY_PATH", "/tls/key.pem"))
DOMAIN = "ares.test"
HOSTNAME = "mail.ares.test"

USING = ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"]


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def auth_header() -> str:
    cred = os.environ["STALWART_RECOVERY_ADMIN"]
    return "Basic " + base64.b64encode(cred.encode()).decode()


def jmap_call(method_calls: list, timeout: int = 20) -> dict:
    body = {"using": USING, "methodCalls": method_calls}
    req = urllib.request.Request(
        BASE.rstrip("/") + "/jmap/",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "Authorization": auth_header()},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"HTTP {exc.code} from management API: {exc.read().decode()[:500]}")
    if "methodResponses" not in payload:
        raise RuntimeError(f"unexpected JMAP response: {str(payload)[:500]}")
    return payload


def responses_by_id(payload: dict) -> dict:
    out = {}
    for item in payload["methodResponses"]:
        if not isinstance(item, list) or len(item) < 3:
            continue
        out[item[2]] = item
    return out


def require_ok(item: list, label: str) -> dict:
    if item[0].endswith("/error"):
        raise RuntimeError(f"{label} method error: {item[1]}")
    result = item[1]
    errors = {}
    for key in ("notCreated", "notUpdated", "notDestroyed", "failed"):
        if result.get(key):
            errors[key] = result[key]
    if errors:
        raise RuntimeError(f"{label} failed: {json.dumps(errors, sort_keys=True)}")
    return result


def redact(value):
    if isinstance(value, dict):
        out = {}
        for k, v in value.items():
            if k.lower() in {"secret", "password", "otpurl", "token"}:
                out[k] = "<redacted>"
            elif k in {"privateKey"}:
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
    started = now()
    admin_pw = os.environ["MAIL_ADMIN_PASSWORD"]
    billing_pw = os.environ["MAIL_BILLING_PASSWORD"]
    customer_a_pw = os.environ["MAIL_CUSTOMER_A_PASSWORD"]
    customer_b_pw = os.environ["MAIL_CUSTOMER_B_PASSWORD"]
    temp_staff_pw = os.environ["MAIL_TEMP_STAFF_PASSWORD"]
    cert_pem = CERT_PATH.read_text()
    key_pem = KEY_PATH.read_text()
    cert_sha256 = hashlib.sha256(cert_pem.encode()).hexdigest()

    summary: dict = {
        "started_at": started,
        "domain": DOMAIN,
        "hostname": HOSTNAME,
        "tls_cert_file_sha256": cert_sha256,
    }

    # 1. Reserved .test mail domain. Manual certificate + manual DNS: no ACME, no DNS publishing.
    dom_payload = jmap_call([
        ["x:Domain/set", {"create": {"dom1": {
            "name": DOMAIN,
            "description": "Copperline isolated lab reserved .test mail domain (P09 internal mail)",
            "certificateManagement": {"@type": "Manual"},
            "dnsManagement": {"@type": "Manual"},
            "allowRelaying": False,
        }}}, "c1"]
    ])
    dom_res = require_ok(responses_by_id(dom_payload)["c1"], "Domain create")
    domain_id = dom_res["created"]["dom1"]["id"]
    summary["domain_id"] = domain_id

    # 2. Disposable self-signed TLS certificate for the private-only listeners.
    cert_payload = jmap_call([
        ["x:Certificate/set", {"create": {"cert1": {
            "certificate": {"@type": "Text", "value": cert_pem},
            "privateKey": {"@type": "Text", "secret": key_pem},
        }}}, "c2"]
    ])
    cert_res = require_ok(responses_by_id(cert_payload)["c2"], "Certificate create")
    cert_id = cert_res["created"]["cert1"]["id"]
    summary["certificate_id"] = cert_id

    # 3. System settings: internal hostname, default domain, default certificate.
    sys_upd = jmap_call([
        ["x:SystemSettings/set", {"update": {"singleton": {
            "defaultHostname": HOSTNAME,
            "defaultDomainId": domain_id,
            "defaultCertificateId": cert_id,
            "includeSecrets": False,
        }}}, "c3"]
    ])
    require_ok(responses_by_id(sys_upd)["c3"], "SystemSettings update")

    # 4. Only one outbound route: the Mailpit SMTP sink on the private network.
    route_payload = jmap_call([
        ["x:MtaRoute/set", {"create": {"mailpit": {
            "@type": "Relay",
            "name": "mailpit",
            "description": "Isolated Mailpit SMTP sink for non-local mail; never leaves private network",
            "host": "mailpit",
            "port": 1025,
            "protocol": "smtp",
            "auth": {"@type": "None"},
            "implicitTls": False,
            "allowInvalidCerts": False,
        }}}, "c4"]
    ])
    route_res = require_ok(responses_by_id(route_payload)["c4"], "MtaRoute create")
    summary["route_id"] = route_res["created"]["mailpit"]["id"]

    # 5. Named mailboxes: operator admin, one billing staff seat, two synthetic
    #    customer identities (Org A and Org B), and one temporary staff seat used
    #    for the leaver-disable proof. One mailbox per named identity.
    accounts_create = {
        "admin": {
            "@type": "User", "name": "postmaster", "domainId": domain_id,
            "description": "Synthetic mail operations administrator",
            "credentials": {"0": {"@type": "Password", "secret": admin_pw}},
            "aliases": {}, "memberGroupIds": {}, "roles": {"@type": "Admin"},
            "permissions": {"@type": "Inherit"}, "quotas": {},
            "encryptionAtRest": {"@type": "Disabled"},
        },
        "billing": {
            "@type": "User", "name": "billing.operator", "domainId": domain_id,
            "description": "Synthetic Copperline billing staff seat",
            "credentials": {"0": {"@type": "Password", "secret": billing_pw}},
            "aliases": {}, "memberGroupIds": {}, "roles": {"@type": "User"},
            "permissions": {"@type": "Inherit"}, "quotas": {},
            "encryptionAtRest": {"@type": "Disabled"},
        },
        "customer_a": {
            "@type": "User", "name": "customer.a1", "domainId": domain_id,
            "description": "Synthetic Org A customer identity",
            "credentials": {"0": {"@type": "Password", "secret": customer_a_pw}},
            "aliases": {}, "memberGroupIds": {}, "roles": {"@type": "User"},
            "permissions": {"@type": "Inherit"}, "quotas": {},
            "encryptionAtRest": {"@type": "Disabled"},
        },
        "customer_b": {
            "@type": "User", "name": "customer.b1", "domainId": domain_id,
            "description": "Synthetic Org B customer identity",
            "credentials": {"0": {"@type": "Password", "secret": customer_b_pw}},
            "aliases": {}, "memberGroupIds": {}, "roles": {"@type": "User"},
            "permissions": {"@type": "Inherit"}, "quotas": {},
            "encryptionAtRest": {"@type": "Disabled"},
        },
        "temp_staff": {
            "@type": "User", "name": "temp.staff", "domainId": domain_id,
            "description": "Synthetic temporary Copperline staff seat (leaver-disable proof)",
            "credentials": {"0": {"@type": "Password", "secret": temp_staff_pw}},
            "aliases": {}, "memberGroupIds": {}, "roles": {"@type": "User"},
            "permissions": {"@type": "Inherit"}, "quotas": {},
            "encryptionAtRest": {"@type": "Disabled"},
        },
    }
    acct_payload = jmap_call([["x:Account/set", {"create": accounts_create}, "c5"]])
    acct_res = require_ok(responses_by_id(acct_payload)["c5"], "Account create")
    summary["account_ids"] = {k: v["id"] for k, v in acct_res["created"].items()}

    # 6. Minimal private listeners only: SMTP submission and IMAP with STARTTLS,
    #    and HTTPS for JMAP. All bound inside the container on the internal network.
    listeners_create = {
        "l_smtp": {
            "name": "smtp-private", "protocol": "smtp",
            "bind": {"0.0.0.0:1587": True},
            "useTls": True, "implicitTls": False, "maxConnections": 64,
        },
        "l_imap": {
            "name": "imap-private", "protocol": "imap",
            "bind": {"0.0.0.0:1143": True},
            "useTls": True, "implicitTls": False, "maxConnections": 64,
        },
        "l_http": {
            "name": "https-private", "protocol": "http",
            "bind": {"0.0.0.0:8443": True},
            "useTls": True, "implicitTls": True, "maxConnections": 64,
        },
    }
    listener_payload = jmap_call([["x:NetworkListener/set", {"create": listeners_create}, "c6"]])
    listener_res = require_ok(responses_by_id(listener_payload)["c6"], "NetworkListener create")
    summary["listener_ids"] = {k: v["id"] for k, v in listener_res["created"].items()}

    # 7. Outbound strategy: every non-local recipient goes only to 'mailpit'; never MX.
    strategy_expr = {
        "match": {"0": {"if": "is_local_domain(rcpt_domain)", "then": "'local'"}},
        "else": "'mailpit'",
    }
    strat_payload = jmap_call([
        ["x:MtaOutboundStrategy/set", {"update": {"singleton": {
            "route": strategy_expr,
        }}}, "c7"]
    ])
    require_ok(responses_by_id(strat_payload)["c7"], "MtaOutboundStrategy update")
    summary["route_expression"] = strategy_expr

    # 8. Read back all seeded configuration for the receipt (secrets redacted).
    read_payload = jmap_call([
        ["x:Domain/get", {"ids": None}, "r1"],
        ["x:Certificate/get", {"ids": None}, "r2"],
        ["x:Account/get", {"ids": None}, "r3"],
        ["x:NetworkListener/get", {"ids": None}, "r4"],
        ["x:MtaRoute/get", {"ids": None}, "r5"],
        ["x:SystemSettings/get", {"ids": ["singleton"]}, "r6"],
        ["x:MtaOutboundStrategy/get", {"ids": ["singleton"]}, "r7"],
    ])
    r = responses_by_id(read_payload)
    readback = {}
    for cid in ("r1", "r2", "r3", "r4", "r5", "r6", "r7"):
        item = r[cid]
        if item[0].endswith("/error"):
            raise RuntimeError(f"readback {cid} error: {item[1]}")
        readback[item[0]] = redact(item[1])
    # Keep the read-back receipt compact: drop generated DNS zone text but keep names/enables.
    for dom in readback.get("x:Domain/get", {}).get("list", []):
        if "dnsZoneFile" in dom:
            dom["dnsZoneFile_sha256"] = hashlib.sha256(dom.pop("dnsZoneFile").encode()).hexdigest()
    summary["finished_at"] = now()
    summary["readback"] = readback
    RECEIPTS.mkdir(parents=True, exist_ok=True)
    (RECEIPTS / "seed-config-readback.json").write_text(
        json.dumps(summary, indent=2, sort_keys=True) + "\n"
    )
    print("seed_result=ok")
    print(f"domain_id={domain_id}")
    print(f"certificate_id={cert_id}")
    print("account_ids=" + json.dumps(summary["account_ids"], sort_keys=True))
    print("listener_ids=" + json.dumps(summary["listener_ids"], sort_keys=True))
    print("route_id=" + summary["route_id"])
    print(f"finished_at={summary['finished_at']}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print(f"seed_result=error error={exc}", file=sys.stderr)
        sys.exit(1)
