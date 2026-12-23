#!/usr/bin/env python3
"""P09 slice 3 live proof: internal mail on private Stalwart + Mailpit.

Runs inside an ephemeral client on the private internal Docker network.
Covers five named synthetic mailboxes (admin, billing staff, two customer orgs,
one temporary staff leaver), local ares.test delivery, org isolation, Mailpit
sink trapping with no release path, no internet egress, and native leaver
disable (permissions suspension) with old credentials/sessions rejected.

Uses only synthetic identities and data from proof.env. Never prints or stores
secret values in receipts.
"""
from __future__ import annotations

import base64
import email
import email.policy
import imaplib
import json
import os
import secrets
import smtplib
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from email.message import EmailMessage
from pathlib import Path

HOST = os.environ.get("MAIL_HOST", "mail.ares.test")
SMTP_PORT = int(os.environ.get("MAIL_SMTP_PORT", "1587"))
IMAP_PORT = int(os.environ.get("MAIL_IMAP_PORT", "1143"))
HTTPS_PORT = int(os.environ.get("MAIL_HTTPS_PORT", "8443"))
MAILPIT_BASE = os.environ.get("MAILPIT_BASE", "http://mailpit:8025")
CERT_PATH = os.environ.get("TLS_CERT_PATH", "/tls/cert.pem")
RECEIPTS_DIR = Path(os.environ.get("RECEIPTS_DIR", "/receipts"))
RECEIPT_PATH = RECEIPTS_DIR / "mail-live-proof.json"

MGMT_USING = ["urn:ietf:params:jmap:core", "urn:stalwart:jmap"]
MAIL_USING = [
    "urn:ietf:params:jmap:core",
    "urn:ietf:params:jmap:mail",
    "urn:ietf:params:jmap:submission",
    "urn:stalwart:jmap",
]

CHECKS: list[dict] = []
EVIDENCE: dict = {}


class ProofFailure(Exception):
    pass


def now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def check(name: str, ok: bool, detail: str = "") -> bool:
    entry = {"name": name, "pass": bool(ok), "detail": detail}
    CHECKS.append(entry)
    line = ("PASS " if ok else "FAIL ") + name
    if detail:
        line += " :: " + detail
    print(line, flush=True)
    return bool(ok)


def require(ok: bool, name: str, detail: str = "") -> None:
    if not check(name, ok, detail):
        raise ProofFailure(f"{name} :: {detail}")


def tls_context() -> ssl.SSLContext:
    return ssl.create_default_context(cafile=CERT_PATH)


def basic_auth(user: str, password: str) -> str:
    return "Basic " + base64.b64encode(f"{user}:{password}".encode()).decode()


def https_request(path: str, user: str | None = None, password: str | None = None,
                  body: dict | None = None) -> tuple[int, bytes]:
    url = f"https://{HOST}:{HTTPS_PORT}{path}"
    headers = {"Accept": "application/json"}
    data = None
    method = "GET"
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
        method = "POST"
    if user is not None and password is not None:
        headers["Authorization"] = basic_auth(user, password)
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=tls_context()))
    try:
        with opener.open(req, timeout=20) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def mailpit_request(path: str, method: str = "GET", body: dict | None = None) -> tuple[int, str]:
    url = MAILPIT_BASE + path
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return resp.status, resp.read().decode()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode()


def jmap_call(user: str, password: str, method: str, args: dict) -> tuple[int, dict | str]:
    body = {"using": MAIL_USING, "methodCalls": [[method, args, "c1"]]}
    status, raw = https_request("/jmap/", user, password, body)
    try:
        return status, json.loads(raw.decode())
    except Exception:
        return status, raw.decode(errors="replace")


def jmap_result(user: str, password: str, method: str, args: dict) -> dict:
    status, payload = jmap_call(user, password, method, args)
    if status != 200 or not isinstance(payload, dict):
        raise ProofFailure(f"JMAP {method} HTTP {status}: {str(payload)[:300]}")
    item = payload["methodResponses"][0]
    if item[0].endswith("/error"):
        raise ProofFailure(f"JMAP {method} error {item[1]}")
    return item[1]


def jmap_session(user: str, password: str) -> tuple[int, dict | str]:
    status, raw = https_request("/jmap/session", user, password)
    try:
        return status, json.loads(raw.decode())
    except Exception:
        return status, raw.decode(errors="replace")


def mgmt_call(admin_email: str, admin_pw: str, method_calls: list) -> tuple[int, dict | str]:
    body = {"using": MGMT_USING, "methodCalls": method_calls}
    status, raw = https_request("/jmap/", admin_email, admin_pw, body)
    try:
        return status, json.loads(raw.decode())
    except Exception:
        return status, raw.decode(errors="replace")


def responses_by_id(payload: dict) -> dict:
    out = {}
    for item in payload.get("methodResponses", []):
        if isinstance(item, list) and len(item) >= 3:
            out[item[2]] = item
    return out


def account_info(session: dict) -> tuple[str, dict]:
    acct = session["primaryAccounts"]["urn:ietf:params:jmap:mail"]
    return acct, session["accounts"][acct]


def get_mailboxes(user: str, password: str, account_id: str) -> list[dict]:
    res = jmap_result(user, password, "Mailbox/get", {"accountId": account_id, "ids": None})
    return res.get("list", [])


def inbox_id_of(mailboxes: list[dict]) -> str:
    for box in mailboxes:
        if box.get("role") == "inbox":
            return box["id"]
    raise ProofFailure("no inbox mailbox found")


def jmap_find_in_mailbox(user: str, password: str, account_id: str, mailbox_id: str,
                         subject_fragment: str) -> dict | None:
    q = jmap_result(user, password, "Email/query", {
        "accountId": account_id,
        "filter": {"inMailbox": mailbox_id},
        "limit": 50,
    })
    ids = q.get("ids", q.get("query", []))
    if not ids:
        return None
    g = jmap_result(user, password, "Email/get", {
        "accountId": account_id,
        "ids": ids,
        "properties": [
            "id", "subject", "from", "to", "messageId", "mailboxIds",
            "preview", "textBody", "bodyValues",
        ],
        "fetchTextBodyValues": True,
        "bodyProperties": ["value", "isTruncated", "isEncodingProblem"],
    })
    for item in g.get("list", []):
        if subject_fragment in (item.get("subject") or ""):
            return item
    return None


def jmap_body_text(email_obj: dict) -> str:
    parts: list[str] = []
    for part in email_obj.get("textBody") or []:
        part_id = part.get("partId")
        body_value = (email_obj.get("bodyValues") or {}).get(part_id)
        if isinstance(body_value, dict) and isinstance(body_value.get("value"), str):
            parts.append(body_value["value"])
    if not parts:
        for body_value in (email_obj.get("bodyValues") or {}).values():
            if isinstance(body_value, dict) and isinstance(body_value.get("value"), str):
                parts.append(body_value["value"])
    return "".join(parts)


def jmap_query_total_subject(user: str, password: str, account_id: str, subject: str) -> int:
    res = jmap_result(user, password, "Email/query", {
        "accountId": account_id,
        "filter": {"subject": subject},
        "limit": 50,
        "calculateTotal": True,
    })
    return int(res.get("total", len(res.get("ids", []))))


def addrs_contain(addr_list: list[dict], address: str) -> bool:
    return any((a.get("email") or "").lower() == address.lower() for a in (addr_list or []))


def smtp_connect_login(user: str, password: str) -> smtplib.SMTP:
    s = smtplib.SMTP(HOST, SMTP_PORT, timeout=20)
    s.ehlo()
    s.starttls(context=tls_context())
    s.ehlo()
    s.login(user, password)
    return s


def smtp_send(user: str, password: str, from_addr: str, to_addr: str,
              subject: str, body: str, message_id: str) -> None:
    s = smtplib.SMTP(HOST, SMTP_PORT, timeout=20)
    try:
        s.ehlo()
        s.starttls(context=tls_context())
        s.ehlo()
        s.login(user, password)
        msg = EmailMessage()
        msg["From"] = from_addr
        msg["To"] = to_addr
        msg["Subject"] = subject
        msg["Message-ID"] = message_id
        msg.set_content(body)
        refused = s.send_message(msg, from_addr=from_addr, to_addrs=[to_addr])
        require(not refused, f"smtp_send_accepted_{message_id}", f"refused={refused}")
    finally:
        try:
            s.quit()
        except Exception:
            s.close()


def smtp_try_send(user: str, password: str, from_addr: str, to_addr: str,
                  subject: str, body: str, message_id: str) -> tuple[bool, str]:
    """Attempt a send; return (accepted, detail). Never raises for protocol refusal."""
    s = smtplib.SMTP(HOST, SMTP_PORT, timeout=20)
    try:
        s.ehlo()
        s.starttls(context=tls_context())
        s.ehlo()
        s.login(user, password)
        msg = EmailMessage()
        msg["From"] = from_addr
        msg["To"] = to_addr
        msg["Subject"] = subject
        msg["Message-ID"] = message_id
        msg.set_content(body)
        refused = s.send_message(msg, from_addr=from_addr, to_addrs=[to_addr])
        return (not refused), f"accepted={not refused} refused={refused}"
    except smtplib.SMTPRecipientsRefused as exc:
        return False, f"SMTPRecipientsRefused: {exc.recipients}"
    except smtplib.SMTPDataError as exc:
        return False, f"SMTPDataError: {exc.smtp_code} {exc.smtp_error}"
    except smtplib.SMTPException as exc:
        return False, f"{type(exc).__name__}: {exc}"
    finally:
        try:
            s.quit()
        except Exception:
            s.close()


def imap_connect_login(user: str, password: str) -> imaplib.IMAP4:
    im = imaplib.IMAP4(HOST, IMAP_PORT, timeout=20)
    typ, resp = im.starttls(ssl_context=tls_context())
    if typ != "OK":
        raise ProofFailure(f"IMAP STARTTLS failed: {typ} {resp}")
    im.login(user, password)
    return im


def parse_message(raw: bytes) -> dict:
    msg = email.message_from_bytes(raw, policy=email.policy.default)
    body = ""
    if msg.is_multipart():
        for part in msg.walk():
            if part.get_content_type() == "text/plain":
                try:
                    body += part.get_content()
                except Exception:
                    payload = part.get_payload(decode=True)
                    if payload:
                        body += payload.decode(errors="replace")
    else:
        try:
            body = msg.get_content()
        except Exception:
            payload = msg.get_payload(decode=True)
            body = (payload or b"").decode(errors="replace")
    return {
        "subject": str(msg.get("Subject", "")),
        "from": str(msg.get("From", "")),
        "to": str(msg.get("To", "")),
        "message_id": str(msg.get("Message-ID", "")),
        "body": body.strip(),
        "raw_bytes": len(raw),
    }


def imap_fetch_all(user: str, password: str, mailbox: str = "INBOX") -> list[dict]:
    im = imap_connect_login(user, password)
    try:
        typ, data = im.select(mailbox)
        if typ != "OK":
            raise ProofFailure(f"IMAP SELECT {mailbox} failed: {typ} {data}")
        typ, data = im.search(None, "ALL")
        if typ != "OK":
            raise ProofFailure(f"IMAP SEARCH failed: {typ} {data}")
        ids = data[0].split() if data and data[0] else []
        out = []
        for mid in ids:
            typ, fetched = im.fetch(mid, "(BODY.PEEK[])")
            if typ != "OK":
                continue
            for chunk in fetched:
                if isinstance(chunk, tuple) and len(chunk) >= 2 and isinstance(chunk[1], bytes):
                    out.append(parse_message(chunk[1]))
                    break
        return out
    finally:
        try:
            im.logout()
        except Exception:
            try:
                im.shutdown()
            except Exception:
                pass


def wait_imap_subject(user: str, password: str, subject: str, timeout: float = 25.0) -> dict:
    deadline = time.time() + timeout
    last_count = -1
    while time.time() < deadline:
        messages = imap_fetch_all(user, password)
        last_count = len(messages)
        for msg in messages:
            if msg["subject"] == subject:
                return msg
        time.sleep(0.5)
    raise ProofFailure(f"IMAP message not found subject={subject!r} mailbox_count={last_count}")


def imap_has_subject(user: str, password: str, subject: str) -> bool:
    return any(m["subject"] == subject for m in imap_fetch_all(user, password))


def mailpit_messages() -> dict:
    status, body = mailpit_request("/api/v1/messages")
    if status != 200:
        raise ProofFailure(f"Mailpit messages HTTP {status}: {body[:300]}")
    return json.loads(body)


def mailpit_message(message_id: str) -> dict:
    status, body = mailpit_request(f"/api/v1/message/{message_id}")
    if status != 200:
        raise ProofFailure(f"Mailpit message HTTP {status}: {body[:300]}")
    return json.loads(body)


def flatten_strings(value, out: list[str]) -> None:
    if isinstance(value, str):
        out.append(value)
    elif isinstance(value, dict):
        for v in value.values():
            flatten_strings(v, out)
    elif isinstance(value, list):
        for v in value:
            flatten_strings(v, out)
    elif value is not None:
        out.append(str(value))


def mailpit_text_blob(value) -> str:
    strings: list[str] = []
    flatten_strings(value, strings)
    return "\n".join(strings)


def timed_tcp_attempt(host: str, port: int, timeout: float = 4.0) -> tuple[bool, str]:
    try:
        sock = socket.create_connection((host, port), timeout=timeout)
        sock.close()
        return True, "connected"
    except OSError as exc:
        return False, f"{type(exc).__name__}: {exc}"


def dns_lookup(name: str, timeout: int = 5) -> tuple[bool, str]:
    code = (
        "import socket\n"
        f"infos = socket.getaddrinfo({name!r}, 25, type=socket.SOCK_STREAM)\n"
        "print(','.join(sorted({info[4][0] for info in infos})))\n"
    )
    try:
        proc = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return False, f"timeout after {timeout}s"
    if proc.returncode == 0 and proc.stdout.strip():
        return True, proc.stdout.strip()
    lines = [line for line in proc.stderr.splitlines() if line.strip()]
    return False, (lines[-1] if lines else f"rc={proc.returncode}")


def run() -> None:
    EVIDENCE["started_at"] = now()
    EVIDENCE["targets"] = {
        "host": HOST, "smtp_port": SMTP_PORT, "imap_port": IMAP_PORT,
        "https_port": HTTPS_PORT, "mailpit_base": MAILPIT_BASE,
    }

    admin_email = os.environ["MAIL_ADMIN"]
    admin_pw = os.environ["MAIL_ADMIN_PASSWORD"]
    billing_email = os.environ["MAIL_BILLING"]
    billing_pw = os.environ["MAIL_BILLING_PASSWORD"]
    cust_a_email = os.environ["MAIL_CUSTOMER_A"]
    cust_a_pw = os.environ["MAIL_CUSTOMER_A_PASSWORD"]
    cust_b_email = os.environ["MAIL_CUSTOMER_B"]
    cust_b_pw = os.environ["MAIL_CUSTOMER_B_PASSWORD"]
    temp_email = os.environ["MAIL_TEMP_STAFF"]
    temp_pw = os.environ["MAIL_TEMP_STAFF_PASSWORD"]

    nonce = secrets.token_hex(4)
    EVIDENCE["nonce"] = nonce
    identities = {
        "admin": admin_email,
        "billing": billing_email,
        "customer_a": cust_a_email,
        "customer_b": cust_b_email,
        "temp_staff": temp_email,
    }
    passwords = [admin_pw, billing_pw, cust_a_pw, cust_b_pw, temp_pw]
    expected = {
        "postmaster@ares.test", "billing.operator@ares.test",
        "customer.a1@ares.test", "customer.b1@ares.test", "temp.staff@ares.test",
    }
    require(set(identities.values()) == expected and len(set(passwords)) == 5,
            "identities_synthetic_ares_test_distinct_secrets",
            f"identities={list(identities.values())} distinct_secrets={len(set(passwords))}")
    EVIDENCE["identities"] = identities

    # Initial Mailpit state on fresh owned stack.
    status, body = mailpit_request("/api/v1/info")
    require(status == 200, "mailpit_info_http_200", body[:200])
    info = json.loads(body)
    check("mailpit_version_pinned", info.get("Version") == "v1.35.1",
          f"Version={info.get('Version')} LatestVersion={info.get('LatestVersion')}")
    runtime_stats = info.get("RuntimeStats") or {}
    check("mailpit_starts_empty",
          info.get("Messages") == 0 and runtime_stats.get("SMTPAccepted") == 0
          and runtime_stats.get("SMTPRejected") == 0,
          f"Messages={info.get('Messages')} SMTPAccepted={runtime_stats.get('SMTPAccepted')} "
          f"SMTPRejected={runtime_stats.get('SMTPRejected')}")
    mb = mailpit_messages()
    check("mailpit_messages_starts_empty", mb.get("total") == 0 and mb.get("messages") == [],
          f"total={mb.get('total')}")
    EVIDENCE["mailpit_info_initial"] = {
        k: info.get(k) for k in ("Version", "LatestVersion", "Messages", "Unread",
                                 "RuntimeStats", "Database", "DatabaseSize")
    }
    status, webui_body = mailpit_request("/api/v1/webui")
    try:
        webui = json.loads(webui_body)
    except Exception:
        webui = {}
    relay_cfg = webui.get("MessageRelay") or webui.get("messageRelay") or {}
    relay_enabled = bool(isinstance(relay_cfg, dict) and relay_cfg.get("Enabled"))
    check("mailpit_no_message_relay_enabled", status == 200 and not relay_enabled,
          f"webui_http={status} relay_enabled={relay_enabled}")
    EVIDENCE["mailpit_message_relay_config"] = relay_cfg

    cert_pem = Path(CERT_PATH).read_text()
    check("tls_cert_available_for_verification",
          "BEGIN CERTIFICATE" in cert_pem and len(cert_pem) > 500, f"pem_bytes={len(cert_pem)}")

    # JMAP sessions over verified HTTPS for all five named mailboxes.
    sessions: dict[str, tuple[str, str]] = {}
    account_ids: dict[str, str] = {}
    for label, (email_addr, pw) in {
        "admin": (admin_email, admin_pw),
        "billing": (billing_email, billing_pw),
        "customer_a": (cust_a_email, cust_a_pw),
        "customer_b": (cust_b_email, cust_b_pw),
        "temp_staff": (temp_email, temp_pw),
    }.items():
        status, session = jmap_session(email_addr, pw)
        ok = status == 200 and isinstance(session, dict) and session.get("username") == email_addr
        require(ok, f"jmap_{label}_session_https_200",
                f"email={email_addr} http={status}")
        acct_id, _ = account_info(session)
        sessions[label] = (email_addr, pw)
        account_ids[label] = acct_id
        if label == "temp_staff":
            admin_acct, _ = account_info(session)
            EVIDENCE["jmap_capabilities"] = sorted((session.get("capabilities") or {}).keys())
            check("jmap_mail_capability_advertised",
                  all(cap in (session.get("capabilities") or {}) for cap in (
                      "urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail",
                      "urn:ietf:params:jmap:submission")),
                  "core/mail/submission present")
    check("jmap_five_distinct_accounts", len(set(account_ids.values())) == 5,
          f"accounts={account_ids}")
    EVIDENCE["jmap_accounts"] = account_ids

    # Wrong passwords and swapped credentials rejected at JMAP.
    status, _ = jmap_session(billing_email, "wrong-" + billing_pw)
    check("jmap_wrong_password_rejected", status == 401, f"http={status}")
    status, _ = jmap_session(billing_email, cust_a_pw)
    check("jmap_swapped_credentials_rejected", status == 401, f"http={status}")
    status, _ = jmap_session(cust_a_email, cust_b_pw)
    check("jmap_cross_customer_swapped_credentials_rejected", status == 401, f"http={status}")

    # Management readback through the native admin JMAP capability.
    status, body = mgmt_call(admin_email, admin_pw, [
        ["x:Domain/get", {"ids": None}, "d1"],
        ["x:Account/get", {"ids": None}, "a1"],
        ["x:NetworkListener/get", {"ids": None}, "l1"],
        ["x:MtaRoute/get", {"ids": None}, "r1"],
        ["x:MtaOutboundStrategy/get", {"ids": ["singleton"]}, "s1"],
        ["x:SystemSettings/get", {"ids": ["singleton"]}, "t1"],
        ["x:Certificate/get", {"ids": None}, "c1"],
    ])
    require(status == 200 and isinstance(body, dict), "management_readback_http_200",
            f"http={status} body={str(body)[:200]}")
    mgmt = responses_by_id(body)
    for cid, name in (("d1", "domain"), ("a1", "accounts"), ("l1", "listeners"),
                      ("r1", "routes"), ("s1", "strategy"), ("t1", "system"), ("c1", "certificates")):
        check(f"management_readback_{name}_ok",
              cid in mgmt and not mgmt[cid][0].endswith("/error"),
              mgmt.get(cid, ["missing"])[0])

    domains = mgmt["d1"][1].get("list", [])
    domain = next((d for d in domains if d.get("name") == "ares.test"), None)
    check("domain_ares_test_configured_manual",
          bool(domain) and domain.get("allowRelaying") is False
          and (domain.get("dnsManagement") or {}).get("@type") == "Manual"
          and (domain.get("certificateManagement") or {}).get("@type") == "Manual",
          f"allowRelaying={domain and domain.get('allowRelaying')} "
          f"dns={(domain or {}).get('dnsManagement')} cert={(domain or {}).get('certificateManagement')}")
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
            "id": acct.get("id"), "name": acct.get("name"),
            "emailAddress": acct.get("emailAddress"),
            "description": acct.get("description"),
            "rolesType": (acct.get("roles") or {}).get("@type"),
            "permissionsType": (acct.get("permissions") or {}).get("@type"),
            "disabledPermissions": (acct.get("permissions") or {}).get("disabledPermissions"),
            "credentialKeys": sorted(creds.keys()),
            "credentialSecretsMasked": all(
                isinstance(v, dict) and v.get("secret") == "****" for v in creds.values()
            ),
        })
    by_email = {a["emailAddress"]: a for a in acct_summary if a.get("emailAddress")}
    check("five_named_accounts_present_with_roles",
          set(by_email.keys()) == expected
          and by_email.get("postmaster@ares.test", {}).get("rolesType") == "Admin"
          and all(by_email[e]["rolesType"] == "User" for e in expected if e != "postmaster@ares.test"),
          ",".join(sorted(by_email.keys())))
    check("management_readback_redacts_secrets",
          all(a["credentialSecretsMasked"] for a in acct_summary), "secret fields masked")
    EVIDENCE["accounts_initial"] = acct_summary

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
    check("system_hostname_internal",
          sys_settings.get("defaultHostname") == "mail.ares.test",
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

    # TLS enforcement checks on SMTP and IMAP clear-text ports.
    s = smtplib.SMTP(HOST, SMTP_PORT, timeout=20)
    try:
        s.ehlo()
        features_before = dict(s.esmtp_features)
        check("smtp_cleartext_no_auth_advertised", "auth" not in features_before,
              f"features={sorted(features_before)}")
        check("smtp_starttls_advertised", "starttls" in features_before,
              f"features={sorted(features_before)}")
        try:
            s.login(temp_email, temp_pw)
            cleartext_rejected = False
            cleartext_detail = "login unexpectedly succeeded"
        except smtplib.SMTPException as exc:
            cleartext_rejected = True
            cleartext_detail = f"{type(exc).__name__}: {exc}"
        check("smtp_cleartext_login_rejected", cleartext_rejected, cleartext_detail)
    finally:
        try:
            s.close()
        except Exception:
            pass

    im_plain = imaplib.IMAP4(HOST, IMAP_PORT, timeout=20)
    try:
        try:
            im_plain.login(temp_email, temp_pw)
            imap_plain_rejected = False
            imap_plain_detail = "login unexpectedly succeeded"
        except imaplib.IMAP4.error as exc:
            imap_plain_rejected = True
            imap_plain_detail = str(exc)
        check("imap_cleartext_login_rejected", imap_plain_rejected, imap_plain_detail)
    finally:
        try:
            im_plain.shutdown()
        except Exception:
            pass

    # SMTP STARTTLS AUTH advertising, wrong password, and swapped credential rejection.
    s = smtplib.SMTP(HOST, SMTP_PORT, timeout=20)
    try:
        s.ehlo()
        s.starttls(context=tls_context())
        s.ehlo()
        features_tls = dict(s.esmtp_features)
        check("smtp_tls_advertises_auth", "auth" in features_tls,
              f"features={sorted(features_tls)}")
        try:
            s.login(temp_email, "wrong-" + temp_pw)
            smtp_wrong_rejected = False
        except smtplib.SMTPException:
            smtp_wrong_rejected = True
        check("smtp_wrong_password_rejected", smtp_wrong_rejected, "auth failed as expected")
        s.close()
    finally:
        try:
            s.close()
        except Exception:
            pass

    for label, user, pw_attempt in (
        ("temp_staff_cross_identity", temp_email, cust_a_pw),
        ("billing_swapped_customer", billing_email, cust_a_pw),
    ):
        s = smtplib.SMTP(HOST, SMTP_PORT, timeout=20)
        try:
            s.ehlo()
            s.starttls(context=tls_context())
            s.ehlo()
            try:
                s.login(user, pw_attempt)
                rejected = False
            except smtplib.SMTPException:
                rejected = True
            check(f"smtp_swapped_credentials_rejected_{label}", rejected,
                  "cross-identity auth failed")
        finally:
            try:
                s.close()
            except Exception:
                pass

    im_bad = imaplib.IMAP4(HOST, IMAP_PORT, timeout=20)
    try:
        im_bad.starttls(ssl_context=tls_context())
        try:
            im_bad.login(temp_email, "wrong-" + temp_pw)
            imap_wrong_rejected = False
        except imaplib.IMAP4.error:
            imap_wrong_rejected = True
        check("imap_wrong_password_rejected", imap_wrong_rejected, "login failed as expected")
    finally:
        try:
            im_bad.shutdown()
        except Exception:
            pass

    # Cross-account JMAP access denied even with valid credentials.
    cross_cases = [
        ("customer_a", cust_a_email, cust_a_pw, "customer_b", account_ids["customer_b"]),
        ("customer_b", cust_b_email, cust_b_pw, "customer_a", account_ids["customer_a"]),
        ("billing", billing_email, billing_pw, "customer_a", account_ids["customer_a"]),
        ("temp_staff", temp_email, temp_pw, "customer_a", account_ids["customer_a"]),
    ]
    for reader_label, reader_email, reader_pw, target_label, target_acct in cross_cases:
        status, payload = jmap_call(reader_email, reader_pw, "Mailbox/get", {
            "accountId": target_acct, "ids": None,
        })
        method_name = None
        if isinstance(payload, dict) and payload.get("methodResponses"):
            item = payload["methodResponses"][0]
            method_name = item[0]
            error_type = (item[1] or {}).get("type") if method_name.endswith("/error") else None
        else:
            error_type = None
        denied = status in (403, 404) or (
            isinstance(payload, dict) and method_name == "error"
        )
        check(f"jmap_{reader_label}_cannot_read_{target_label}_account", denied,
              f"http={status} method={method_name} type={error_type}")
        EVIDENCE.setdefault("cross_account_denials", []).append({
            "reader": reader_email, "target": target_label,
            "http": status, "method": method_name, "error_type": error_type,
        })

    # Own-account mailboxes and empty initial inboxes.
    mailboxes_by: dict[str, list[dict]] = {}
    inbox_by: dict[str, str] = {}
    for label, (email_addr, pw) in sessions.items():
        boxes = get_mailboxes(email_addr, pw, account_ids[label])
        mailboxes_by[label] = boxes
        inbox_by[label] = inbox_id_of(boxes)
    empty_report = {}
    for label, (email_addr, pw) in sessions.items():
        msgs = imap_fetch_all(email_addr, pw)
        empty_report[label] = len(msgs)
    check("all_five_inboxes_initially_empty",
          all(count == 0 for count in empty_report.values()),
          f"inbox_counts={empty_report}")

    # Direction A: billing staff -> customer A (local ares.test).
    subj_a = f"P09 internal mail billing notice to customer A {nonce}"
    body_a = f"Synthetic Copperline billing notice for Org A. ref={nonce}"
    mid_a = f"<billing-to-customer-a-{nonce}@ares.test>"
    smtp_send(billing_email, billing_pw, billing_email, cust_a_email, subj_a, body_a, mid_a)

    received_a = wait_imap_subject(cust_a_email, cust_a_pw, subj_a)
    check("local_A_customer_a_reads_own_imap_inbox",
          received_a["subject"] == subj_a and billing_email in received_a["from"]
          and cust_a_email in received_a["to"] and body_a in received_a["body"]
          and mid_a in received_a["message_id"],
          json.dumps({k: received_a[k] for k in ("subject", "from", "to", "message_id", "raw_bytes")},
                     sort_keys=True))
    check("local_A_not_in_billing_inbox_imap",
          not imap_has_subject(billing_email, billing_pw, subj_a), "billing INBOX absent")
    jmap_a = jmap_find_in_mailbox(cust_a_email, cust_a_pw, account_ids["customer_a"],
                                  inbox_by["customer_a"], subj_a)
    require(jmap_a is not None, "local_A_customer_a_reads_own_jmap_inbox",
            "customer A JMAP inbox match present")
    jmap_a_body = jmap_body_text(jmap_a)
    check("local_A_jmap_fields_match",
          jmap_a.get("subject") == subj_a
          and addrs_contain(jmap_a.get("from", []), billing_email)
          and addrs_contain(jmap_a.get("to", []), cust_a_email)
          and body_a in (jmap_a_body + " " + (jmap_a.get("preview") or "")),
          f"messageId={jmap_a.get('messageId')}")
    check("local_A_not_in_billing_jmap_inbox",
          jmap_find_in_mailbox(billing_email, billing_pw, account_ids["billing"],
                               inbox_by["billing"], subj_a) is None,
          "billing JMAP inbox absent")
    check("local_A_not_in_customer_b_inbox_imap",
          not imap_has_subject(cust_b_email, cust_b_pw, subj_a), "customer B INBOX absent")
    check("local_A_not_in_customer_b_jmap_inbox",
          jmap_find_in_mailbox(cust_b_email, cust_b_pw, account_ids["customer_b"],
                               inbox_by["customer_b"], subj_a) is None,
          "customer B JMAP inbox absent")
    check("local_A_not_in_mailpit", mailpit_messages().get("total") == 0,
          f"mailpit_total={mailpit_messages().get('total')}")
    EVIDENCE["message_billing_to_customer_a"] = {
        "subject": subj_a, "message_id": mid_a,
        "imap_customer_a": received_a, "jmap_customer_a": {
            k: jmap_a.get(k) for k in ("id", "subject", "from", "to", "messageId", "mailboxIds")
        },
        "jmap_body_text": jmap_a_body[:300],
    }

    # Direction B: customer A -> billing staff (local reply).
    subj_b = f"P09 internal mail customer A reply to billing {nonce}"
    body_b = f"Synthetic Copperline customer A reply to billing. ref={nonce}"
    mid_b = f"<customer-a-to-billing-{nonce}@ares.test>"
    smtp_send(cust_a_email, cust_a_pw, cust_a_email, billing_email, subj_b, body_b, mid_b)

    received_b = wait_imap_subject(billing_email, billing_pw, subj_b)
    check("local_B_billing_reads_own_imap_inbox",
          received_b["subject"] == subj_b and cust_a_email in received_b["from"]
          and billing_email in received_b["to"] and body_b in received_b["body"]
          and mid_b in received_b["message_id"],
          json.dumps({k: received_b[k] for k in ("subject", "from", "to", "message_id", "raw_bytes")},
                     sort_keys=True))
    check("local_B_not_in_customer_a_inbox_imap",
          not imap_has_subject(cust_a_email, cust_a_pw, subj_b), "customer A INBOX absent")
    jmap_b = jmap_find_in_mailbox(billing_email, billing_pw, account_ids["billing"],
                                  inbox_by["billing"], subj_b)
    require(jmap_b is not None, "local_B_billing_reads_own_jmap_inbox",
            "billing JMAP inbox match present")
    jmap_b_body = jmap_body_text(jmap_b)
    check("local_B_jmap_fields_match",
          jmap_b.get("subject") == subj_b
          and addrs_contain(jmap_b.get("from", []), cust_a_email)
          and addrs_contain(jmap_b.get("to", []), billing_email)
          and body_b in (jmap_b_body + " " + (jmap_b.get("preview") or "")),
          f"messageId={jmap_b.get('messageId')}")
    check("local_B_not_in_customer_a_jmap_inbox",
          jmap_find_in_mailbox(cust_a_email, cust_a_pw, account_ids["customer_a"],
                               inbox_by["customer_a"], subj_b) is None,
          "customer A JMAP inbox absent")
    check("local_B_not_in_customer_b_inbox_imap",
          not imap_has_subject(cust_b_email, cust_b_pw, subj_b), "customer B INBOX absent")
    check("local_B_not_in_customer_b_jmap_inbox",
          jmap_find_in_mailbox(cust_b_email, cust_b_pw, account_ids["customer_b"],
                               inbox_by["customer_b"], subj_b) is None,
          "customer B JMAP inbox absent")
    check("local_AB_never_entered_mailpit", mailpit_messages().get("total") == 0,
          f"mailpit_total={mailpit_messages().get('total')}")
    EVIDENCE["message_customer_a_to_billing"] = {
        "subject": subj_b, "message_id": mid_b,
        "imap_billing": received_b, "jmap_billing": {
            k: jmap_b.get(k) for k in ("id", "subject", "from", "to", "messageId", "mailboxIds")
        },
        "jmap_body_text": jmap_b_body[:300],
    }

    # Direction C: temporary staff -> billing staff (staff mailbox exists before leaver disable).
    subj_c = f"P09 internal mail temp staff handover {nonce}"
    body_c = f"Synthetic Copperline temporary staff handover note. ref={nonce}"
    mid_c = f"<temp-staff-to-billing-{nonce}@ares.test>"
    smtp_send(temp_email, temp_pw, temp_email, billing_email, subj_c, body_c, mid_c)
    received_c = wait_imap_subject(billing_email, billing_pw, subj_c)
    check("local_C_billing_reads_temp_staff_message_imap",
          received_c["subject"] == subj_c and temp_email in received_c["from"]
          and billing_email in received_c["to"] and body_c in received_c["body"]
          and mid_c in received_c["message_id"],
          json.dumps({k: received_c[k] for k in ("subject", "from", "to", "message_id", "raw_bytes")},
                     sort_keys=True))
    jmap_c = jmap_find_in_mailbox(billing_email, billing_pw, account_ids["billing"],
                                  inbox_by["billing"], subj_c)
    check("local_C_billing_reads_temp_staff_message_jmap", jmap_c is not None,
          "billing JMAP inbox match present")
    check("local_C_not_in_customer_b_inbox",
          not imap_has_subject(cust_b_email, cust_b_pw, subj_c), "customer B INBOX absent")
    check("local_C_never_entered_mailpit", mailpit_messages().get("total") == 0,
          f"mailpit_total={mailpit_messages().get('total')}")
    EVIDENCE["message_temp_staff_to_billing"] = {
        "subject": subj_c, "message_id": mid_c,
        "imap_billing": received_c,
        "jmap_billing_present": jmap_c is not None,
    }

    # Direction D: billing staff -> reserved non-local address; trapped in Mailpit sink.
    external = "external.recipient@example.invalid"
    subj_d = f"P09 internal mail non-local trapped {nonce}"
    body_d = f"Synthetic non-local message that must stay trapped in Mailpit. ref={nonce}"
    mid_d = f"<billing-to-external-{nonce}@ares.test>"
    smtp_send(billing_email, billing_pw, billing_email, external, subj_d, body_d, mid_d)

    trapped = None
    trapped_detail = None
    deadline = time.time() + 30
    while time.time() < deadline:
        listing = mailpit_messages()
        if int(listing.get("total", 0)) >= 1:
            for summary in listing.get("messages", []):
                if summary.get("Subject") == subj_d:
                    trapped = summary
                    trapped_detail = mailpit_message(summary["ID"])
                    break
        if trapped is not None:
            break
        time.sleep(0.5)
    require(trapped is not None, "nonlocal_trapped_in_mailpit",
            f"mailpit_total={mailpit_messages().get('total')} subject={subj_d}")
    blob = mailpit_text_blob(trapped_detail)
    check("nonlocal_mailpit_fields_match",
          external in blob and billing_email in blob and subj_d in blob and body_d in blob,
          f"id={trapped.get('ID')} from={trapped_detail.get('From')} to={trapped_detail.get('To')}")
    check("nonlocal_only_one_mailpit_message", mailpit_messages().get("total") == 1,
          f"mailpit_total={mailpit_messages().get('total')}")
    absent_checks = []
    for label, (email_addr, pw) in sessions.items():
        has_imap = imap_has_subject(email_addr, pw, subj_d)
        total_jmap = jmap_query_total_subject(email_addr, pw, account_ids[label], subj_d)
        absent_checks.append((label, has_imap, total_jmap))
    check("nonlocal_absent_from_all_five_mailboxes",
          all(not has for _, has, _ in absent_checks) and all(t == 0 for _, _, t in absent_checks),
          json.dumps({label: {"imap": has, "jmap_total": total} for label, has, total in absent_checks},
                     sort_keys=True))
    EVIDENCE["message_nonlocal"] = {
        "recipient": external, "subject": subj_d, "message_id": mid_d,
        "mailpit_summary": {k: trapped.get(k) for k in ("ID", "Subject", "From", "To", "Size", "Created")},
        "mailpit_from": trapped_detail.get("From"),
        "mailpit_to": trapped_detail.get("To"),
        "mailpit_message_id": trapped_detail.get("MessageID"),
        "mailpit_text_matches_body": body_d in blob,
        "absent_from_mailboxes": {
            label: {"imap": has, "jmap_total": total} for label, has, total in absent_checks
        },
    }

    release_status, release_body = mailpit_request(
        f"/api/v1/message/{trapped['ID']}/release", method="POST", body={"To": [external]}
    )
    check("mailpit_release_attempt_refused_and_message_stays_trapped",
          release_status >= 400 and mailpit_messages().get("total") == 1,
          f"release_http={release_status} body={release_body[:160]!r} "
          f"mailpit_total={mailpit_messages().get('total')}")

    # Egress checks from the private network proof client.
    egress = {}
    for host, port in (("1.1.1.1", 443), ("1.1.1.1", 25), ("1.1.1.1", 53),
                       ("8.8.8.8", 25), ("8.8.8.8", 53)):
        connected, detail = timed_tcp_attempt(host, port)
        egress[f"{host}:{port}"] = {"connected": connected, "detail": detail}
        check(f"egress_blocked_{host}_{port}", not connected, detail)
    dns_ok, dns_detail = dns_lookup("smtp.gmail.com", timeout=5)
    egress["dns_smtp_gmail_com"] = {"resolved": dns_ok, "detail": dns_detail}
    if dns_ok:
        first_ip = dns_detail.split(",")[0]
        connected, detail = timed_tcp_attempt(first_ip, 25)
        egress["resolved_smtp_gmail_com_25"] = {
            "ip": first_ip, "connected": connected, "detail": detail,
        }
        check("egress_blocked_resolved_smtp_gmail_com_25", not connected,
              f"{first_ip}:25 {detail}")
    EVIDENCE["egress"] = egress

    # Leaver disable: temp staff works pre-disable, then native permissions suspension.
    im_existing = imap_connect_login(temp_email, temp_pw)
    sel_type, sel_data = im_existing.select("INBOX")
    pre_session_ok = sel_type == "OK"
    check("leaver_imap_login_works_before_disable", pre_session_ok,
          f"select={sel_type} {sel_data}")
    smtp_pre = smtp_connect_login(temp_email, temp_pw)
    try:
        check("leaver_smtp_auth_works_before_disable", True, "STARTTLS AUTH accepted")
        smtp_pre.noop()
    finally:
        try:
            smtp_pre.quit()
        except Exception:
            smtp_pre.close()

    temp_acct_id = account_ids["temp_staff"]
    disable_patch = {
        "permissions": {
            "@type": "Merge",
            "enabledPermissions": {},
            "disabledPermissions": {
                "authenticate": True,
                "emailReceive": True,
                "emailSend": True,
            },
        }
    }
    status, payload = mgmt_call(admin_email, admin_pw, [
        ["x:Account/set", {"update": {temp_acct_id: disable_patch}}, "u1"],
    ])
    update_item = responses_by_id(payload).get("u1") if isinstance(payload, dict) else None
    update_ok = (
        status == 200 and update_item is not None
        and not update_item[0].endswith("/error")
        and not (update_item[1].get("notUpdated") or {})
    )
    require(update_ok, "leaver_disable_permissions_update_applied",
            f"http={status} response={str(update_item)[:400]}")

    status, payload = mgmt_call(admin_email, admin_pw, [
        ["x:Account/get", {"ids": [temp_acct_id]}, "r1"],
        ["x:Account/get", {"ids": None}, "r2"],
    ])
    read_items = responses_by_id(payload) if isinstance(payload, dict) else {}
    temp_read = ((read_items.get("r1") or [None, {}])[1].get("list") or [{}])[0] if read_items.get("r1") else {}
    perms = temp_read.get("permissions") or {}
    disabled_perms = perms.get("disabledPermissions") or {}
    check("leaver_disable_readback_merge_permissions",
          perms.get("@type") == "Merge"
          and disabled_perms.get("authenticate") is True
          and disabled_perms.get("emailReceive") is True
          and disabled_perms.get("emailSend") is True,
          json.dumps(perms, sort_keys=True))
    all_accounts_after = ((read_items.get("r2") or [None, {}])[1].get("list") or []) if read_items.get("r2") else []
    temp_after = next((a for a in all_accounts_after if a.get("emailAddress") == temp_email), None)
    check("leaver_account_kept_not_deleted",
          temp_after is not None and temp_after.get("roles", {}).get("@type") == "User"
          and bool(temp_after.get("credentials")),
          f"account_present={temp_after is not None} email={temp_after and temp_after.get('emailAddress')}")
    EVIDENCE["leaver_disable"] = {
        "email": temp_email,
        "account_id": temp_acct_id,
        "patch": disable_patch,
        "permissions_readback": perms,
        "account_present_after": temp_after is not None,
        "credential_keys_after": sorted((temp_after or {}).get("credentials", {}).keys()),
    }

    # Old credentials rejected after disable on every protocol. Stalwart 1.3.1
    # answers with HTTP 403 Forbidden (insufficient permissions) rather than 401
    # once the account's authenticate permission is disabled.
    status, _ = jmap_session(temp_email, temp_pw)
    check("leaver_jmap_session_rejected_after_disable", status in (401, 403), f"http={status}")
    status, payload = jmap_call(temp_email, temp_pw, "Mailbox/get", {
        "accountId": temp_acct_id, "ids": None,
    })
    check("leaver_jmap_mail_call_rejected_after_disable", status in (401, 403),
          f"http={status} response={str(payload)[:160]}")

    im_post = imaplib.IMAP4(HOST, IMAP_PORT, timeout=20)
    try:
        im_post.starttls(ssl_context=tls_context())
        try:
            im_post.login(temp_email, temp_pw)
            imap_rejected = False
            imap_detail = "login unexpectedly succeeded"
        except imaplib.IMAP4.error as exc:
            imap_rejected = True
            imap_detail = str(exc)
        check("leaver_imap_login_rejected_after_disable", imap_rejected, imap_detail)
    finally:
        try:
            im_post.shutdown()
        except Exception:
            pass

    s_post = smtplib.SMTP(HOST, SMTP_PORT, timeout=20)
    try:
        s_post.ehlo()
        s_post.starttls(context=tls_context())
        s_post.ehlo()
        try:
            s_post.login(temp_email, temp_pw)
            smtp_rejected = False
            smtp_detail = "login unexpectedly succeeded"
        except smtplib.SMTPException as exc:
            smtp_rejected = True
            smtp_detail = f"{type(exc).__name__}: {exc}"
        check("leaver_smtp_auth_rejected_after_disable", smtp_rejected, smtp_detail)
    finally:
        try:
            s_post.close()
        except Exception:
            pass

    # Existing authenticated IMAP session opened before disable must no longer be usable.
    session_still_usable = False
    session_detail = ""
    try:
        noop_type, noop_data = im_existing.noop()
        session_detail = f"noop={noop_type} {noop_data}"
        if str(noop_type).upper() == "OK":
            try:
                sel_after_type, sel_after_data = im_existing.select("INBOX")
                session_detail += f" select={sel_after_type} {sel_after_data}"
                session_still_usable = str(sel_after_type).upper() == "OK"
            except Exception as exc:  # noqa: BLE001
                session_detail += f" select_error={type(exc).__name__}: {exc}"
                session_still_usable = False
        else:
            session_detail += " (NOOP not OK)"
    except Exception as exc:  # noqa: BLE001
        session_detail = f"connection rejected: {type(exc).__name__}: {exc}"
        session_still_usable = False
    finally:
        try:
            im_existing.logout()
        except Exception:
            try:
                im_existing.shutdown()
            except Exception:
                pass
    check("leaver_existing_imap_session_rejected_after_disable", not session_still_usable,
          session_detail)

    # Disabled mailbox must not receive local mail: either SMTP refuses recipient or sender gets a bounce.
    subj_e = f"P09 internal mail to disabled leaver {nonce}"
    body_e = f"Synthetic message to a disabled leaver mailbox. ref={nonce}"
    mid_e = f"<billing-to-disabled-leaver-{nonce}@ares.test>"
    accepted, send_detail = smtp_try_send(
        billing_email, billing_pw, billing_email, temp_email, subj_e, body_e, mid_e
    )
    bounce_found = None
    if accepted:
        deadline = time.time() + 20
        while time.time() < deadline and bounce_found is None:
            for msg in imap_fetch_all(billing_email, billing_pw):
                text = " ".join([msg["subject"], msg["from"], msg["to"], msg["body"]]).lower()
                if temp_email.lower() in text and (
                    "not authorized to receive email" in text
                    or "undelivered" in text
                    or "mail delivery" in text
                    or "delivery status" in text
                ):
                    bounce_found = {
                        "subject": msg["subject"], "from": msg["from"], "to": msg["to"],
                        "message_id": msg["message_id"],
                    }
                    break
            if bounce_found is None:
                time.sleep(0.5)
    check("leaver_mail_delivery_blocked_or_bounced",
          (not accepted) or (bounce_found is not None),
          f"{send_detail} bounce={json.dumps(bounce_found, sort_keys=True) if bounce_found else None}")
    EVIDENCE["leaver_delivery_attempt"] = {
        "accepted": accepted,
        "send_detail": send_detail,
        "bounce": bounce_found,
    }

    EVIDENCE["mailpit_final"] = {
        "info": json.loads(mailpit_request("/api/v1/info")[1]),
        "total": mailpit_messages().get("total"),
    }
    EVIDENCE["finished_at"] = now()


def main() -> int:
    result: dict = {"checks": CHECKS, "evidence": EVIDENCE}
    try:
        run()
        result["result"] = "PASS"
        result["passed"] = len([c for c in CHECKS if c["pass"]])
        result["failed"] = len([c for c in CHECKS if not c["pass"]])
        if result["failed"]:
            result["result"] = "FAIL"
            print(f"LIVE_PROOF_RESULT=FAIL passed={result['passed']} failed={result['failed']}", flush=True)
            code = 1
        else:
            print(f"LIVE_PROOF_RESULT=PASS passed={result['passed']} failed=0", flush=True)
            code = 0
    except Exception as exc:  # noqa: BLE001
        result["result"] = "FAIL"
        result["passed"] = len([c for c in CHECKS if c["pass"]])
        result["failed"] = len([c for c in CHECKS if not c["pass"]]) or 1
        result["error"] = f"{type(exc).__name__}: {str(exc)[:800]}"
        print("LIVE_PROOF_RESULT=FAIL passed=%d error=%s" % (result["passed"], result["error"]), flush=True)
        code = 1
    result["checks"] = CHECKS
    result["evidence"] = EVIDENCE
    result["finished_at"] = now()
    try:
        RECEIPTS_DIR.mkdir(parents=True, exist_ok=True)
        RECEIPT_PATH.write_text(json.dumps(result, indent=2, sort_keys=True) + "\n")
    except Exception as exc:  # noqa: BLE001
        print(f"failed to write receipt: {exc}", flush=True)
        return 1
    return code


if __name__ == "__main__":
    sys.exit(main())
