# Customer Hermes home material

This folder holds the Hermes v0.23.4 configuration and user plugin that confine a Copperline customer session to its own scoped records. It is separate from the staff rig (`../rig/`). Each customer still runs as an independent Hermes identity in its own `HERMES_HOME`, with its own first input from `../customers/`.

## Files

- `config.yaml` — customer home configuration. It keeps the locked route (`opencode-go` / `deepseek-v4.1-flash`), approvals, onboarding, telemetry and terminal timeout values from the accepted customer baseline, and adds the tool allowlist.
- `plugins/customer-scope/plugin.yaml` and `plugins/customer-scope/__init__.py` — registers the single `customer_scope` toolset with three read-only tools:
  - `customer_support_read` — reads the customer's own Support ticket/articles through the organization-scoped Zammad API. An article is returned only when its `internal` flag is explicitly boolean `false`; internal, missing or malformed flags are withheld.
  - `customer_product_read` — reads an invoice from the customer's own product site through ERPNext/Frappe.
  - `customer_mail_read` — reads the customer's own mailbox through Stalwart JMAP.

No shell, filesystem, code-execution, browser, generic HTTP or arbitrary-URL tool is registered. The three schemas reject undeclared arguments (`additionalProperties: false`).

## How confinement is enforced

1. `platform_toolsets.cli` is the native Hermes allowlist: only `customer_scope` is selected (`no_mcp` disables MCP merging).
2. `agent.disabled_toolsets` lists every other toolset in the pinned Hermes build as defense-in-depth, so a fallback path that passes `enabled_toolsets=None` still yields only the three customer tools.
3. `plugins.enabled` lists only `customer-scope` for opt-in plugins. `plugins.disabled` blocks the bundled `a2a-platform` plugin, whose deferred loader would otherwise pre-register its outbound A2A client tools; the probe confirms it stays disabled with no registered tools. Bundled provider backends still load as Hermes built-ins but register no toolset: `customer_scope` is the only plugin toolset. `tools.tool_search.enabled: "off"` prevents adding the tool-search bridge.
4. `auxiliary.background_review.enabled: false`, `agent.coding_context: "off"` and `agent.environment_probe: false` remove extra model forks and workspace probes.
5. `security.allow_lazy_installs: false` (plus `HERMES_DISABLE_LAZY_INSTALLS=1` at launch if desired) blocks automatic plugin-catalog fetches and installs on start.
6. The apps authorize. The plugin sends the request with the customer's own token or mailbox credentials, and never accepts a URL, path or credential from tool arguments. It also refuses redirects, withholds Support articles not explicitly marked `internal: false`, and requires a returned article or invoice to match the requested ticket/name.

## Staging a customer home

Copy `config.yaml` and `plugins/customer-scope/` into that customer's fresh `HERMES_HOME`, with only that customer's own card (`../customers/<customer>.md`) as the first input. Then provide only that customer's own application access in the process environment:

- `CUSTOMER_SUPPORT_URL`, `CUSTOMER_SUPPORT_TOKEN` — the Support API base URL and the customer's own token, sent as `Authorization: Bearer`.
- `CUSTOMER_PRODUCT_URL`, `CUSTOMER_PRODUCT_TOKEN` — the product-site base URL and the customer's own `<api_key>:<api_secret>` value, sent as Frappe's `Authorization: token`.
- `CUSTOMER_MAIL_URL`, `CUSTOMER_MAIL_USER`, `CUSTOMER_MAIL_PASSWORD` — the Stalwart base URL and the customer's own mailbox credentials for JMAP Basic auth.

Base URLs must be plain `http`/`https` origins (optionally with a path prefix), with no credentials, query or fragment. Keep credentials out of `config.yaml`, command text and committed files. Pass the customer's own model key the same way the customer baseline does, and do not set `OPENRIG_*` variables or point a customer home at staff homes or staff workspaces.

## What this folder does not prove

The files alone do not prove a live seat. Tool exposure, canary denials and an allowed own-record read are verified separately against a synthetic loopback fixture; live Support, product-site and mailbox authorization remain enforced by the deployed applications.
