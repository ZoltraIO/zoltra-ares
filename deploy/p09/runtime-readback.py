import json
import sys
from importlib.metadata import version

import frappe

BASE = "/home/frappe/frappe-bench"
SITE = "copperline-operator"
COMPANY = "Copperline Financial Technologies"
ABBR = "CFT"
ROLE = "P09 Operator Finance"
BRIDGE_EMAIL = "p09.bridge@copperline-operator.ares.test"
CUSTOMER = "Org A Platform Customer"
ITEM_CODE = "COPPERLINE-SAAS"
UOM = "Nos"

with open(f"{BASE}/sites/{SITE}/site_config.json", encoding="utf-8") as fh:
    site_config = json.load(fh)

frappe.init(site=SITE, sites_path=f"{BASE}/sites", force=True)
frappe.connect()
frappe.set_user("Administrator")

company = frappe.get_doc("Company", COMPANY)
users = frappe.get_all(
    "User",
    filters={"name": ["not in", ["Guest", "Administrator"]]},
    fields=["name", "enabled", "user_type", "api_key"],
    order_by="name asc",
)
user_rows = []
for u in users:
    doc = frappe.get_doc("User", u["name"])
    user_rows.append({
        "name": u["name"],
        "enabled": bool(u["enabled"]),
        "user_type": u["user_type"],
        "roles": [r.role for r in doc.roles],
        "api_key_set": bool(u.get("api_key")),
        "has_administrator_role": "Administrator" in [r.role for r in doc.roles],
    })
admin_row = frappe.db.get_value("User", "Administrator", ["api_key", "api_secret"], as_dict=True) or {}
accounts = frappe.get_all(
    "Account",
    filters={"company": COMPANY},
    fields=["name", "account_name", "account_type", "root_type", "is_group", "parent_account"],
    order_by="name asc",
)
account_by_name = {a["name"]: a for a in accounts}
clearing = next((a for a in accounts if a["account_name"] == "Processor Clearing"), None)
bank = next((a for a in accounts if (a["account_name"] or "").startswith("Copperline Synthetic Bank")), None)
customer = frappe.db.get_value("Customer", {"customer_name": CUSTOMER}, "name")
item = frappe.db.get_value("Item", ITEM_CODE, ["name", "stock_uom", "is_sales_item"], as_dict=True)
role_perms = {}
for dt in ("Sales Invoice", "Payment Entry", "Journal Entry"):
    perms = frappe.get_all(
        "Custom DocPerm",
        filters={"parent": dt, "role": ROLE, "permlevel": 0},
        fields=["read", "write", "create", "submit", "cancel", "amend", "report"],
    )
    role_perms[dt] = perms[0] if perms else None
masters_read = {}
for dt in ("Company", "Account", "Customer", "Item", "Mode of Payment", "Bank Account", "Bank", "UOM", "Item Group", "Price List", "Cost Center"):
    perms = frappe.get_all(
        "Custom DocPerm",
        filters={"parent": dt, "role": ROLE, "permlevel": 0},
        fields=["read", "select", "write", "create"],
    )
    masters_read[dt] = perms[0] if perms else None
bank_accounts = frappe.get_all(
    "Bank Account", filters={"company": COMPANY}, fields=["name", "bank", "account"], order_by="name asc"
)
counts = {
    "Sales Invoice": frappe.db.count("Sales Invoice", {"company": COMPANY}),
    "Payment Entry": frappe.db.count("Payment Entry", {"company": COMPANY}),
    "Journal Entry": frappe.db.count("Journal Entry", {"company": COMPANY}),
    "GL Entry": frappe.db.count("GL Entry", {"company": COMPANY}),
    "Customer": frappe.db.count("Customer"),
    "Item": frappe.db.count("Item"),
}
bridge_user = next((u for u in user_rows if u["name"] == BRIDGE_EMAIL), None)

runtime = {
    "python_version": sys.version.split()[0],
    "frappe_version_runtime": frappe.__version__,
    "erpnext_version_runtime": frappe.get_attr("erpnext.__version__"),
    "frappe_version_metadata": version("frappe"),
    "erpnext_version_metadata": version("erpnext"),
    "app_revisions": json.load(open(f"{BASE}/app-revisions.json")),
    "apps_json": json.load(open(f"{BASE}/sites/apps.json")),
    "installed_apps": frappe.get_installed_apps(),
    "site_config_db": {
        k: site_config.get(k) for k in ("db_name", "db_user", "db_host", "db_port")
    },
    "time_zone": frappe.db.get_single_value("System Settings", "time_zone"),
}

checks = {
    "site_is_copperline_operator": site_config.get("db_name") == "copperline_operator" and site_config.get("db_host") == "ares-p09-erp-db",
    "frappe_pin_v16_66_0": str(runtime["frappe_version_runtime"]).lstrip("v") == "16.66.0" and str(runtime["frappe_version_metadata"]).lstrip("v") == "16.66.0",
    "erpnext_pin_v16_64_0": str(runtime["erpnext_version_runtime"]).lstrip("v") == "16.64.0" and str(runtime["erpnext_version_metadata"]).lstrip("v") == "16.64.0",
    "erpnext_installed": "erpnext" in runtime["installed_apps"] and "frappe" in runtime["installed_apps"],
    "time_zone_utc": runtime["time_zone"] == "UTC",
    "company_present": company.name == COMPANY and company.abbr == ABBR and company.default_currency == "USD",
    "receivable_and_income_accounts": bool(company.default_receivable_account) and bool(company.default_income_account),
    "processor_clearing_account_present": clearing is not None and clearing["is_group"] == 0 and clearing["root_type"] == "Asset",
    "synthetic_bank_account_present": bank is not None and bank["is_group"] == 0,
    "default_bank_account_links_to_bank_gl": any(b["account"] == (bank or {}).get("name") for b in bank_accounts) or company.default_bank_account in [b["name"] for b in bank_accounts],
    "cost_center_present": bool(company.cost_center),
    "customer_present": bool(customer),
    "item_present_sales_uom": bool(item) and item.get("stock_uom") == UOM and bool(item.get("is_sales_item")),
    "role_finance_perms": all(
        p and p["read"] == 1 and p["write"] == 1 and p["create"] == 1 and p["submit"] == 1
        for p in role_perms.values()
    ) and all(role_perms.get(dt) is not None for dt in ("Sales Invoice", "Payment Entry", "Journal Entry")),
    "role_masters_read": all(
        p and p["read"] == 1 for p in masters_read.values()
    ) and all(masters_read.get(dt) is not None for dt in ("Company", "Account", "Customer", "Item", "Mode of Payment", "Bank Account", "Bank", "UOM", "Item Group", "Price List", "Cost Center")),
    "bridge_user_present_without_admin_role": bool(bridge_user) and bridge_user["enabled"] and bridge_user["api_key_set"] and not bridge_user["has_administrator_role"] and ROLE in bridge_user["roles"],
    "administrator_has_no_api_key": not admin_row.get("api_key"),
    "no_duplicate_finance_docs_at_provision": counts["Sales Invoice"] == 0 and counts["Payment Entry"] == 0 and counts["Journal Entry"] == 0,
}

out = {
    "runtime": runtime,
    "company": {
        "name": company.name,
        "abbr": company.abbr,
        "default_currency": company.default_currency,
        "default_receivable_account": company.default_receivable_account,
        "default_income_account": company.default_income_account,
        "default_bank_account": company.default_bank_account,
        "cost_center": company.cost_center,
    },
    "accounts": {
        "clearing": clearing,
        "bank": bank,
        "all": accounts,
    },
    "bank_accounts": bank_accounts,
    "customer": customer,
    "item": item,
    "users": user_rows,
    "role": ROLE,
    "role_perms": role_perms,
    "masters_read": masters_read,
    "counts": counts,
    "checks": checks,
    "ok": all(checks.values()),
}
with open(f"{BASE}/p09/runtime-readback.json", "w", encoding="utf-8") as fh:
    json.dump(out, fh, indent=2)
    fh.write("\n")
print(json.dumps({"ok": out["ok"], "checks": checks}, indent=2))
frappe.destroy()
if not out["ok"]:
    raise SystemExit(1)
