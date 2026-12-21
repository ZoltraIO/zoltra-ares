import json
import os
import sys
from pathlib import Path

import frappe
from importlib.metadata import version

BASE = "/home/frappe/frappe-bench"
SITES = ["org-a", "org-b", "copperline-operator"]
EXPECTED_COMPANY = {
    "org-a": "Org A Customer Books",
    "org-b": "Org B Customer Books",
    "copperline-operator": "Copperline Financial Technologies",
}
EXPECTED_ACTORS = {
    "org-a": [
        ("agent.a@org-a.ares.test", "P03 Org A Agent"),
        ("p03.support@org-a.ares.test", "P03 Support"),
        ("p03.billing@org-a.ares.test", "P03 Billing"),
        ("p03.finance@org-a.ares.test", "P03 Finance"),
    ],
    "org-b": [("agent.b@org-b.ares.test", "P03 Org B Agent")],
    "copperline-operator": [
        ("operator.finance@copperline-operator.ares.test", "P03 Operator Finance"),
        ("operator.ops@copperline-operator.ares.test", "P03 Operator Ops"),
    ],
}

site_configs = {}
sites = {}
all_api_keys = []
all_actor_names = []
for site in SITES:
    with open(f"{BASE}/sites/{site}/site_config.json", encoding="utf-8") as fh:
        conf_file = json.load(fh)
    site_configs[site] = conf_file

    frappe.init(site=site, sites_path=f"{BASE}/sites", force=True)
    frappe.connect()
    frappe.set_user("Administrator")

    users = frappe.get_all(
        "User",
        filters={"name": ["not in", ["Guest", "Administrator"]]},
        fields=["name", "enabled", "user_type", "api_key"],
        order_by="name asc",
    )
    user_rows = []
    for u in users:
        doc = frappe.get_doc("User", u["name"])
        roles = [r.role for r in doc.roles]
        if u.get("api_key"):
            all_api_keys.append(u["api_key"])
        if u["name"] in [email for email, _ in EXPECTED_ACTORS.get(site, [])]:
            all_actor_names.append(u["name"])
        user_rows.append({
            "name": u["name"],
            "enabled": bool(u["enabled"]),
            "user_type": u["user_type"],
            "roles": roles,
            "api_key_set": bool(u.get("api_key")),
            "has_admin_role": "Administrator" in roles,
        })
    admin_row = frappe.db.get_value("User", "Administrator", ["api_key", "api_secret"], as_dict=True) or {}
    companies = frappe.get_all("Company", fields=["name", "abbr", "default_currency"], order_by="name asc")
    p_invs = frappe.get_all(
        "Purchase Invoice",
        fields=["name", "company", "supplier", "bill_no", "grand_total", "outstanding_amount", "docstatus", "status", "owner", "modified_by"],
        order_by="name asc",
    )
    s_invs = frappe.get_all(
        "Sales Invoice",
        fields=["name", "company", "customer", "grand_total", "outstanding_amount", "docstatus", "status", "owner", "modified_by"],
        order_by="name asc",
    )
    counts = {
        "Purchase Invoice": frappe.db.count("Purchase Invoice"),
        "Sales Invoice": frappe.db.count("Sales Invoice"),
        "Supplier": frappe.db.count("Supplier"),
        "Customer": frappe.db.count("Customer"),
        "Payment Entry": frappe.db.count("Payment Entry"),
        "Journal Entry": frappe.db.count("Journal Entry"),
        "GL Entry": frappe.db.count("GL Entry"),
    }
    suppliers = frappe.get_all("Supplier", pluck="name", order_by="name asc")
    customers = frappe.get_all("Customer", pluck="name", order_by="name asc")
    gl_vouchers = frappe.get_all(
        "GL Entry",
        filters={"voucher_no": ["in", [d["name"] for d in s_invs + p_invs] or [""]]},
        fields=["voucher_type", "voucher_no", "company", "account", "debit", "credit"],
        limit=20,
        order_by="name asc",
    )
    sites[site] = {
        "site": site,
        "db_name": conf_file.get("db_name"),
        "db_user": conf_file.get("db_user"),
        "db_host": conf_file.get("db_host"),
        "db_port": conf_file.get("db_port"),
        "installed_apps": frappe.get_installed_apps(),
        "time_zone": frappe.db.get_single_value("System Settings", "time_zone"),
        "frappe_version_runtime": frappe.__version__,
        "erpnext_version_runtime": frappe.get_attr("erpnext.__version__"),
        "frappe_version_metadata": version("frappe"),
        "erpnext_version_metadata": version("erpnext"),
        "users": user_rows,
        "administrator_api_key_set": bool(admin_row.get("api_key")),
        "administrator_api_secret_present": bool(admin_row.get("api_secret")),
        "companies": companies,
        "suppliers": suppliers,
        "customers": customers,
        "purchase_invoices": p_invs,
        "sales_invoices": s_invs,
        "counts": counts,
        "gl_entries_sample": gl_vouchers,
    }
    frappe.destroy()

db_names = [site_configs[s].get("db_name") for s in SITES]
db_passwords = [site_configs[s].get("db_password") for s in SITES]
db_users = [site_configs[s].get("db_user") or site_configs[s].get("db_name") for s in SITES]

checks = {
    "exactly_three_sites": SITES == list(EXPECTED_COMPANY),
    "db_names_distinct": len(set(db_names)) == 3 and all(db_names),
    "db_users_distinct": len(set(db_users)) == 3 and all(db_users),
    "db_passwords_distinct": len(set(db_passwords)) == 3 and all(db_passwords),
    "all_actor_names_unique_to_one_site": len(all_actor_names) == len(set(all_actor_names)) == sum(len(v) for v in EXPECTED_ACTORS.values()),
    "api_keys_distinct_across_actors": len(all_api_keys) == len(set(all_api_keys)) >= 6,
    "administrator_has_no_api_key": all(not s["administrator_api_key_set"] for s in sites.values()),
    "no_named_actor_has_administrator_role": all(
        not u["has_admin_role"] for s in sites.values() for u in s["users"]
    ),
    "each_site_has_expected_actors": all(
        sorted([u["name"] for u in sites[s]["users"]]) == sorted([e for e, _ in EXPECTED_ACTORS[s]])
        for s in SITES
    ),
    "each_site_has_expected_single_company": all(
        [c["name"] for c in sites[s]["companies"]] == [EXPECTED_COMPANY[s]] for s in SITES
    ),
    "org_a_only_has_its_purchase_invoice": (
        sites["org-a"]["counts"]["Purchase Invoice"] == 1
        and len(sites["org-a"]["purchase_invoices"]) == 1
        and sites["org-a"]["purchase_invoices"][0]["company"] == "Org A Customer Books"
        and sites["org-a"]["purchase_invoices"][0]["supplier"] == "Org A Synthetic Vendor"
        and sites["org-a"]["counts"]["Sales Invoice"] == 0
        and sites["org-a"]["counts"]["Customer"] == 0
    ),
    "org_b_only_has_its_purchase_invoice": (
        sites["org-b"]["counts"]["Purchase Invoice"] == 1
        and len(sites["org-b"]["purchase_invoices"]) == 1
        and sites["org-b"]["purchase_invoices"][0]["company"] == "Org B Customer Books"
        and sites["org-b"]["purchase_invoices"][0]["supplier"] == "Org B Synthetic Vendor"
        and sites["org-b"]["counts"]["Sales Invoice"] == 0
        and sites["org-b"]["counts"]["Customer"] == 0
    ),
    "identical_document_name_bill_ref_in_org_a_and_b": (
        sites["org-a"]["purchase_invoices"][0]["name"] == sites["org-b"]["purchase_invoices"][0]["name"]
        and sites["org-a"]["purchase_invoices"][0]["bill_no"] == "SYN-IDENTICAL-0001"
        and sites["org-b"]["purchase_invoices"][0]["bill_no"] == "SYN-IDENTICAL-0001"
        and sites["org-a"]["purchase_invoices"][0]["grand_total"] == 210
        and sites["org-b"]["purchase_invoices"][0]["grand_total"] == 330
    ),
    "operator_only_has_company_books_sales_invoice": (
        sites["copperline-operator"]["counts"]["Purchase Invoice"] == 0
        and len(sites["copperline-operator"]["purchase_invoices"]) == 0
        and sites["copperline-operator"]["counts"]["Sales Invoice"] == 1
        and len(sites["copperline-operator"]["sales_invoices"]) == 1
        and sites["copperline-operator"]["sales_invoices"][0]["company"] == "Copperline Financial Technologies"
        and sites["copperline-operator"]["sales_invoices"][0]["customer"] == "Org A Platform Customer"
        and sites["copperline-operator"]["sales_invoices"][0]["grand_total"] == 1200
        and sites["copperline-operator"]["sales_invoices"][0]["docstatus"] == 1
        and len(sites["copperline-operator"]["gl_entries_sample"]) > 0
    ),
    "no_customer_books_or_operator_books_copied": (
        sites["copperline-operator"]["counts"]["Supplier"] == 0
        and sites["org-a"]["counts"]["Customer"] == 0
        and sites["org-b"]["counts"]["Customer"] == 0
        and all("Copperline" not in (c["name"] or "") for s in ("org-a", "org-b") for c in sites[s]["companies"])
    ),
}

out = {
    "runtime": {
        "python_version": sys.version.split()[0],
        "frappe_version_runtime": sites["org-a"]["frappe_version_runtime"],
        "erpnext_version_runtime": sites["org-a"]["erpnext_version_runtime"],
        "frappe_version_metadata": sites["org-a"]["frappe_version_metadata"],
        "erpnext_version_metadata": sites["org-a"]["erpnext_version_metadata"],
        "app_revisions": json.load(open(f"{BASE}/app-revisions.json")),
        "apps_json": json.load(open(f"{BASE}/sites/apps.json")),
        "site_config_db": {
            s: {k: site_configs[s].get(k) for k in ("db_name", "db_user", "db_host", "db_port")}
            for s in SITES
        },
        "site_config_db_password_distinct": len(set(db_passwords)) == 3,
    },
    "sites": sites,
    "checks": checks,
    "ok": all(checks.values()),
}
with open(f"{BASE}/p03/runtime-readback.json", "w", encoding="utf-8") as fh:
    json.dump(out, fh, indent=2)
    fh.write("\n")
print(json.dumps({"ok": out["ok"], "checks": checks}, indent=2))
if not out["ok"]:
    raise SystemExit(1)
