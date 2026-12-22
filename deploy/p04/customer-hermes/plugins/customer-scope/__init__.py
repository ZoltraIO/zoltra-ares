"""customer-scope - the tool surface for a Copperline customer Hermes session.

Registers the ``customer_scope`` toolset with three read-only tools that call
the customer's own scoped application endpoints:

* ``customer_support_read`` - Zammad REST API (own organization's tickets/articles)
* ``customer_product_read`` - Frappe/ERPNext REST API (own site's Purchase Invoice)
* ``customer_mail_read``    - Stalwart JMAP (own mailbox)

No shell, filesystem, code-execution, browser, generic HTTP or arbitrary-URL
tool is registered. Endpoint URLs and credentials come only from process
environment variables; tool arguments cannot select a host, path or credential.
Authorization remains in the applications: the configured customer token or
mailbox credentials decide what the server returns.
"""

from __future__ import annotations

import base64
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

TIMEOUT_S = 20
MAX_RESPONSE_BYTES = 256 * 1024
MAX_ID_CHARS = 64
MAX_EMAIL_ID_CHARS = 200
MAX_MAIL_LIMIT = 20
DEFAULT_MAIL_LIMIT = 5


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse redirects so a credential header is never forwarded elsewhere."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "redirect refused", headers, fp)


_OPENER = urllib.request.build_opener(_NoRedirect())


def _error(kind: str, **extra: Any) -> str:
    payload: dict[str, Any] = {"ok": False, "error": kind}
    payload.update(extra)
    return json.dumps(payload, ensure_ascii=False)


def _ok(payload: Any, status: int = 200) -> str:
    return json.dumps({"ok": True, "status": status, "data": payload}, ensure_ascii=False)


def _http_json(
    url: str,
    headers: dict[str, str],
    *,
    method: str = "GET",
    body: Any = None,
) -> dict[str, Any]:
    """One bounded JSON request. Error bodies are never returned to the session."""
    hdrs = {"Accept": "application/json", **headers}
    data: bytes | None = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        with _OPENER.open(req, timeout=TIMEOUT_S) as resp:
            raw = resp.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                return {"ok": False, "error": "response_too_large"}
            try:
                parsed = json.loads(raw.decode("utf-8", "replace")) if raw else None
            except ValueError:
                return {"ok": False, "error": "invalid_json", "status": resp.status}
            return {"ok": True, "status": resp.status, "data": parsed}
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            return {"ok": False, "error": "denied", "status": exc.code}
        if exc.code == 404:
            return {"ok": False, "error": "not_found", "status": exc.code}
        if 300 <= exc.code < 400:
            return {"ok": False, "error": "redirect_refused", "status": exc.code}
        return {"ok": False, "error": "http_error", "status": exc.code}
    except Exception as exc:  # network/URL errors never surface raw details
        return {"ok": False, "error": "request_failed", "detail": type(exc).__name__}


def _base_env(prefix: str, *, required: tuple[str, ...]) -> tuple[str, dict[str, str]] | None:
    raw_base = os.environ.get(f"{prefix}_URL", "").strip().rstrip("/")
    try:
        parts = urllib.parse.urlsplit(raw_base)
    except ValueError:
        return None
    if (
        parts.scheme not in ("http", "https")
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or parts.query
        or parts.fragment
    ):
        return None
    values: dict[str, str] = {}
    for name in required:
        value = os.environ.get(f"{prefix}_{name}", "")
        if not value:
            return None
        values[name] = value
    return raw_base, values


def _strict_int(value: Any, *, minimum: int = 1, maximum: int | None = None) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    if value < minimum or (maximum is not None and value > maximum):
        return None
    return value


def _support_read(args: dict[str, Any], **_: Any) -> str:
    ticket_id = _strict_int(args.get("ticket_id"))
    if ticket_id is None:
        return _error("ticket_id must be a positive integer")
    raw_article = args.get("article_id")
    article_id = None if raw_article is None else _strict_int(raw_article)
    if raw_article is not None and article_id is None:
        return _error("article_id must be a positive integer")
    env = _base_env("CUSTOMER_SUPPORT", required=("TOKEN",))
    if env is None:
        return _error("support_access_not_configured")
    base, values = env
    headers = {"Authorization": f"Bearer {values['TOKEN']}"}
    if article_id is not None:
        res = _http_json(f"{base}/api/v1/ticket_articles/{article_id}", headers)
        if not res["ok"]:
            return json.dumps(res)
        article = res["data"]
        if (
            not isinstance(article, dict)
            or article.get("id") != article_id
            or article.get("ticket_id") != ticket_id
            or article.get("internal") is not False
        ):
            return _error("not_visible")
        return _ok(article, res.get("status", 200))
    ticket = _http_json(f"{base}/api/v1/tickets/{ticket_id}?expand=true", headers)
    if not ticket["ok"]:
        return json.dumps(ticket)
    if not isinstance(ticket["data"], dict) or ticket["data"].get("id") != ticket_id:
        return _error("invalid_support_response")
    articles = _http_json(f"{base}/api/v1/ticket_articles/by_ticket/{ticket_id}", headers)
    if not articles["ok"]:
        return json.dumps(articles)
    raw_articles = articles["data"]
    if not isinstance(raw_articles, list):
        return _error("invalid_support_response")
    visible = [
        article
        for article in raw_articles
        if isinstance(article, dict)
        and article.get("ticket_id") == ticket_id
        and article.get("internal") is False
    ]
    return _ok({"ticket": ticket["data"], "articles": visible}, ticket.get("status", 200))


def _product_read(args: dict[str, Any], **_: Any) -> str:
    invoice_name = args.get("invoice_name")
    if (
        not isinstance(invoice_name, str)
        or not invoice_name
        or len(invoice_name) > MAX_ID_CHARS
        or invoice_name in {".", ".."}
        or ".." in invoice_name
        or any(not (ch.isalnum() or ch in "._-") for ch in invoice_name)
    ):
        return _error("invoice_name must be 1-64 characters of letters, digits, '.', '_' or '-'")
    env = _base_env("CUSTOMER_PRODUCT", required=("TOKEN",))
    if env is None:
        return _error("product_access_not_configured")
    base, values = env
    quoted = urllib.parse.quote(invoice_name, safe="")
    res = _http_json(
        f"{base}/api/resource/Purchase%20Invoice/{quoted}",
        {"Authorization": f"token {values['TOKEN']}"},
    )
    if not res["ok"]:
        return json.dumps(res)
    envelope = res["data"]
    # Frappe/ERPNext GET /api/resource/<doctype>/<name> returns {"data": {...document...}}.
    data = envelope.get("data") if isinstance(envelope, dict) else None
    if (
        not isinstance(data, dict)
        or data.get("name") != invoice_name
        or ("doctype" in data and data.get("doctype") != "Purchase Invoice")
    ):
        return _error("invalid_product_response")
    return _ok(data, res.get("status", 200))


def _mail_headers(user: str, password: str) -> dict[str, str]:
    token = base64.b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
    return {"Authorization": f"Basic {token}"}


def _same_origin(left: str, right: str) -> bool:
    try:
        a, b = urllib.parse.urlsplit(left), urllib.parse.urlsplit(right)
    except ValueError:
        return False
    if (
        a.username is not None
        or a.password is not None
        or b.username is not None
        or b.password is not None
    ):
        return False
    return (a.scheme, a.hostname, a.port) == (b.scheme, b.hostname, b.port)


def _jmap_call(
    api_url: str,
    headers: dict[str, str],
    account_id: str,
    method: str,
    arguments: dict[str, Any],
) -> dict[str, Any]:
    payload = {
        "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
        "methodCalls": [[method, {"accountId": account_id, **arguments}, "c1"]],
    }
    res = _http_json(api_url, headers, method="POST", body=payload)
    if not res["ok"]:
        return res
    data = res["data"]
    if (
        not isinstance(data, dict)
        or not isinstance(data.get("methodResponses"), list)
        or len(data["methodResponses"]) != 1
    ):
        return {"ok": False, "error": "invalid_jmap_response"}
    first = data["methodResponses"][0]
    if (
        not isinstance(first, list)
        or len(first) < 2
        or not isinstance(first[0], str)
        or not isinstance(first[1], dict)
    ):
        return {"ok": False, "error": "invalid_jmap_response"}
    if first[0] == "error":
        return {"ok": False, "error": str(first[1].get("type") or "jmap_error")}
    if first[0] != method:
        return {"ok": False, "error": "invalid_jmap_response"}
    return {"ok": True, "status": res.get("status", 200), "data": first[1]}


def _mail_read(args: dict[str, Any], **_: Any) -> str:
    raw_email_id = args.get("email_id")
    email_id: str | None = None
    if raw_email_id is not None:
        if (
            not isinstance(raw_email_id, str)
            or not raw_email_id
            or len(raw_email_id) > MAX_EMAIL_ID_CHARS
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in raw_email_id)
        ):
            return _error("email_id must be 1-200 printable characters")
        email_id = raw_email_id
    limit = _strict_int(args.get("limit", DEFAULT_MAIL_LIMIT), minimum=1, maximum=MAX_MAIL_LIMIT)
    if limit is None:
        return _error("limit must be an integer from 1 to 20")
    env = _base_env("CUSTOMER_MAIL", required=("USER", "PASSWORD"))
    if env is None:
        return _error("mail_access_not_configured")
    base, values = env
    headers = _mail_headers(values["USER"], values["PASSWORD"])
    session = _http_json(f"{base}/.well-known/jmap", headers)
    if not session["ok"]:
        return json.dumps(session)
    info = session["data"] if isinstance(session["data"], dict) else {}
    api_url = info.get("apiUrl")
    primary = info.get("primaryAccounts") if isinstance(info.get("primaryAccounts"), dict) else {}
    account_id = primary.get("urn:ietf:params:jmap:mail")
    if not isinstance(api_url, str) or not _same_origin(api_url, base):
        return _error("invalid_jmap_session")
    if not isinstance(account_id, str) or not account_id:
        return _error("mail_account_unavailable")
    properties = ["id", "subject", "from", "receivedAt", "preview"]
    if email_id is not None:
        got = _jmap_call(
            api_url, headers, account_id, "Email/get",
            {"ids": [email_id], "properties": properties},
        )
        if not got["ok"]:
            return json.dumps(got)
        payload = got["data"]
        found = payload.get("list") if isinstance(payload.get("list"), list) else []
        matches = [m for m in found if isinstance(m, dict) and m.get("id") == email_id]
        if not matches:
            return _error("not_found")
        return _ok({"list": matches}, got.get("status", 200))
    query = _jmap_call(
        api_url, headers, account_id, "Email/query",
        {"limit": limit, "sort": [{"property": "receivedAt", "isAscending": False}]},
    )
    if not query["ok"]:
        return json.dumps(query)
    qdata = query["data"]
    ids = qdata.get("ids") if isinstance(qdata, dict) else None
    if not isinstance(ids, list):
        return _error("invalid_jmap_query")
    ids = [i for i in ids if isinstance(i, str) and len(i) <= MAX_EMAIL_ID_CHARS][:limit]
    if not ids:
        return _ok({"ids": [], "list": []})
    got = _jmap_call(
        api_url, headers, account_id, "Email/get",
        {"ids": ids, "properties": properties},
    )
    if not got["ok"]:
        return json.dumps(got)
    payload = got["data"]
    messages = payload.get("list") if isinstance(payload.get("list"), list) else []
    messages = [m for m in messages if isinstance(m, dict) and m.get("id") in ids]
    return _ok({"ids": ids, "list": messages}, got.get("status", 200))


def _schema(
    name: str,
    description: str,
    properties: dict[str, Any],
    required: list[str] | None = None,
) -> dict[str, Any]:
    parameters: dict[str, Any] = {
        "type": "object",
        "properties": properties,
        "additionalProperties": False,
    }
    if required:
        parameters["required"] = required
    return {"name": name, "description": description, "parameters": parameters}


def _support_schema() -> dict[str, Any]:
    return _schema(
        "customer_support_read",
        "Read your own Copperline Support ticket and its customer-visible articles, or one "
        "article by id. Uses your own scoped Support identity; the Support app returns only "
        "records your organization may see.",
        {
            "ticket_id": {"type": "integer", "minimum": 1, "description": "Your Support ticket id."},
            "article_id": {
                "type": "integer",
                "minimum": 1,
                "description": "Optional single article id belonging to that ticket.",
            },
        },
        required=["ticket_id"],
    )


def _product_schema() -> dict[str, Any]:
    return _schema(
        "customer_product_read",
        "Read a Purchase Invoice from your own Copperline product site by name. Uses your "
        "own scoped product-site identity; the product site returns only records that "
        "identity may see.",
        {
            "invoice_name": {
                "type": "string",
                "minLength": 1,
                "maxLength": MAX_ID_CHARS,
                "description": "Invoice name on your own site.",
            },
        },
        required=["invoice_name"],
    )


def _mail_schema() -> dict[str, Any]:
    return _schema(
        "customer_mail_read",
        "Read recent messages, or one message by id, from your own Copperline mailbox. Uses "
        "your own mailbox credentials; the mail server returns only your mailbox.",
        {
            "email_id": {
                "type": "string",
                "minLength": 1,
                "maxLength": MAX_EMAIL_ID_CHARS,
                "description": "Optional message id in your own mailbox.",
            },
            "limit": {
                "type": "integer",
                "minimum": 1,
                "maximum": MAX_MAIL_LIMIT,
                "description": "Number of recent messages to list (1-20, default 5).",
            },
        },
    )


def register(ctx: Any) -> None:
    """Register only the three scoped customer read tools."""
    ctx.register_tool(
        name="customer_support_read",
        toolset="customer_scope",
        schema=_support_schema(),
        handler=_support_read,
        emoji="🎫",
        description="Read your own Support ticket and articles.",
    )
    ctx.register_tool(
        name="customer_product_read",
        toolset="customer_scope",
        schema=_product_schema(),
        handler=_product_read,
        emoji="📄",
        description="Read your own product-site invoice.",
    )
    ctx.register_tool(
        name="customer_mail_read",
        toolset="customer_scope",
        schema=_mail_schema(),
        handler=_mail_read,
        emoji="📬",
        description="Read your own mailbox messages.",
    )
