import json
import sys
import traceback

import frappe

SITE = "copperline-operator"
SITES_PATH = "/home/frappe/frappe-bench/sites"
COMPANY = "Copperline Financial Technologies"
ABBR = "CFT"
CUSTOMER = "Org A Platform Customer"
ITEM_CODE = "COPPERLINE-SAAS"
ITEM_NAME = "Copperline Platform Subscription"
ROLE = "P09 Operator Finance"
BRIDGE_EMAIL = "p09.bridge@copperline-operator.ares.test"
BRIDGE_FIRST_NAME = "P09 Bridge"
TOKEN_FILE = "/home/frappe/frappe-bench/p09/tokens-erp.json"
RESULT_FILE = "/home/frappe/frappe-bench/p09/seed-erp.json"

frappe.init(site=SITE, sites_path=SITES_PATH)
frappe.connect()
frappe.set_user("Administrator")

result = {"ok": False, "site": SITE, "steps": [], "users": {}}
tokens = {}


def step(name, fn):
    value = fn()
    result["steps"].append({"step": name, "result": value})
    print("STEP", name, value)
    return value


def set_system_timezone():
    frappe.db.set_single_value("System Settings", "time_zone", "UTC")
    frappe.db.commit()
    frappe.clear_cache()
    from frappe.utils import get_system_timezone, now
    return {"time_zone": get_system_timezone(), "now": now()}


def ensure_role(role_name):
    if not frappe.db.exists("Role", role_name):
        frappe.get_doc(
            {"doctype": "Role", "role_name": role_name, "desk_access": 1, "is_custom": 1}
        ).insert(ignore_permissions=True)
    return role_name


def ensure_custom_perm(doctype, role, **flags):
    from frappe.permissions import setup_custom_perms

    setup_custom_perms(doctype)
    existing = frappe.db.get_value(
        "Custom DocPerm",
        {"parent": doctype, "role": role, "permlevel": 0, "if_owner": 0},
        "name",
    )
    if existing:
        doc = frappe.get_doc("Custom DocPerm", existing)
        doc.update(flags)
        doc.save(ignore_permissions=True)
        return existing
    doc = frappe.get_doc(
        {
            "doctype": "Custom DocPerm",
            "__islocal": 1,
            "parent": doctype,
            "parenttype": "DocType",
            "parentfield": "permissions",
            "role": role,
            "permlevel": 0,
            "if_owner": 0,
            **flags,
        }
    )
    doc.save(ignore_permissions=True)
    return doc.name


def ensure_user(email, first_name, role):
    if frappe.db.exists("User", email):
        user = frappe.get_doc("User", email)
    else:
        user = frappe.get_doc(
            {
                "doctype": "User",
                "email": email,
                "first_name": first_name,
                "last_name": "Synthetic",
                "enabled": 1,
                "user_type": "System User",
                "send_welcome_email": 0,
                "roles": [{"role": role}],
            }
        )
        user.insert(ignore_permissions=True)
    if role not in [r.role for r in user.roles]:
        user.append("roles", {"role": role})
        user.save(ignore_permissions=True)
    from frappe.core.doctype.user.user import generate_keys

    keys = generate_keys(email)
    tokens[email] = {
        "api_key": keys["api_key"],
        "api_secret": keys["api_secret"],
        "user": email,
        "role": role,
        "site": SITE,
    }
    return {"name": user.name, "roles": [r.role for r in user.roles], "api_key_generated": True}


def ensure_customer(customer_name):
    existing = frappe.db.get_value("Customer", {"customer_name": customer_name}, "name")
    if existing:
        return existing
    group = "Commercial" if frappe.db.exists("Customer Group", "Commercial") else frappe.db.get_value(
        "Customer Group", {"is_group": 0}, "name", order_by="name asc"
    )
    territory = "All Territories" if frappe.db.exists("Territory", "All Territories") else frappe.db.get_value(
        "Territory", {"is_group": 0}, "name", order_by="name asc"
    )
    cust = frappe.get_doc(
        {
            "doctype": "Customer",
            "customer_name": customer_name,
            "customer_group": group,
            "territory": territory,
            "default_currency": "USD",
        }
    )
    cust.insert(ignore_permissions=True)
    return cust.name


def ensure_item(item_code, item_name):
    if frappe.db.exists("Item", item_code):
        return item_code
    uom = "Nos" if frappe.db.exists("UOM", "Nos") else frappe.db.get_value("UOM", {}, "name", order_by="name asc")
    if not frappe.db.exists("UOM", uom):
        frappe.get_doc({"doctype": "UOM", "uom_name": uom}).insert(ignore_permissions=True)
    item_group = "Services" if frappe.db.exists("Item Group", "Services") else frappe.db.get_value(
        "Item Group", {"is_group": 0}, "name", order_by="name asc"
    )
    item = frappe.get_doc(
        {
            "doctype": "Item",
            "item_code": item_code,
            "item_name": item_name,
            "item_group": item_group,
            "stock_uom": uom,
            "is_stock_item": 0,
            "is_purchase_item": 0,
            "is_sales_item": 1,
        }
    )
    item.insert(ignore_permissions=True)
    return item.name


def ensure_bank_and_bank_account(bank_gl):
    bank_name = frappe.db.get_value("Bank", {"bank_name": "Copperline Synthetic Bank"}, "name")
    if not bank_name:
        bank_doc = frappe.get_doc({"doctype": "Bank", "bank_name": "Copperline Synthetic Bank"})
        bank_doc.insert(ignore_permissions=True)
        bank_name = bank_doc.name
    existing = frappe.db.get_value(
        "Bank Account", {"company": COMPANY, "account": bank_gl}, "name"
    )
    if existing:
        return existing
    ba = frappe.get_doc(
        {
            "doctype": "Bank Account",
            "account_name": "Copperline Synthetic Bank",
            "bank": bank_name,
            "account": bank_gl,
            "company": COMPANY,
            "is_default": 1,
        }
    )
    ba.insert(ignore_permissions=True)
    return ba.name


def ensure_account(account_name, parent_account, account_type):
    existing = frappe.db.get_value(
        "Account", {"account_name": account_name, "company": COMPANY}, "name"
    )
    if existing:
        return existing
    doc = frappe.get_doc(
        {
            "doctype": "Account",
            "account_name": account_name,
            "company": COMPANY,
            "parent_account": parent_account,
            "is_group": 0,
            "account_type": account_type,
        }
    )
    doc.insert(ignore_permissions=True)
    return doc.name


def operator_seed():
    company = frappe.get_doc("Company", COMPANY)
    step("roles", lambda: [ensure_role(ROLE)])
    finance = dict(read=1, write=1, create=1, submit=1, cancel=0, amend=0, report=1, export=1, print=1, email=1, share=1)
    masters = dict(read=1, select=1, write=0, create=0, submit=0)
    perms = {}
    for dt in ("Sales Invoice", "Payment Entry", "Journal Entry"):
        perms[dt] = ensure_custom_perm(dt, ROLE, **finance)
    for dt in (
        "Company", "Account", "Customer", "Item", "Mode of Payment", "Bank Account", "Bank",
        "UOM", "Item Group", "Price List", "Cost Center", "Currency",
    ):
        perms[dt] = ensure_custom_perm(dt, ROLE, **masters)
    step("permissions", lambda: perms)
    step("user_bridge", lambda: ensure_user(BRIDGE_EMAIL, BRIDGE_FIRST_NAME, ROLE))
    customer = step("customer", lambda: ensure_customer(CUSTOMER))
    item = step("item", lambda: ensure_item(ITEM_CODE, ITEM_NAME))
    uom = frappe.db.get_value("Item", item, "stock_uom")

    asset_groups = frappe.get_all(
        "Account",
        filters={"company": COMPANY, "is_group": 1, "root_type": "Asset"},
        fields=["name"],
        order_by="name asc",
    )
    asset_group_names = [row["name"] for row in asset_groups]
    clearing_parent = next(
        (n for n in asset_group_names if n.startswith("Current Assets")),
        next((n for n in asset_group_names if n != "Application of Funds (Assets) - " + ABBR), asset_group_names[0] if asset_group_names else None),
    )
    bank_parent = next(
        (n for n in asset_group_names if n.startswith("Bank Accounts")),
        clearing_parent,
    )
    clearing = step(
        "clearing_account",
        lambda: ensure_account("Processor Clearing", clearing_parent, "Current Asset"),
    )
    bank = frappe.db.get_value(
        "Account",
        {"account_name": "Copperline Synthetic Bank", "company": COMPANY},
        "name",
    ) or frappe.db.get_value(
        "Account",
        {"company": COMPANY, "name": ("like", "Copperline Synthetic Bank%")},
        "name",
    ) or frappe.db.get_value(
        "Account",
        {"company": COMPANY, "name": company.default_bank_account},
        "name",
    )
    if not bank:
        bank = step(
            "bank_account_gl",
            lambda: ensure_account("Copperline Synthetic Bank", bank_parent, "Bank"),
        )
    else:
        step("bank_account_gl", lambda: bank)
    accounts = {
        "receivable": company.default_receivable_account,
        "clearing": clearing,
        "bank": bank,
        "income": company.default_income_account,
    }
    bank_account_doc = step(
        "bank_account_doc",
        lambda: ensure_bank_and_bank_account(bank),
    )
    result["company"] = COMPANY
    result["cost_center"] = company.cost_center
    result["customer"] = customer
    result["item_code"] = item
    result["uom"] = uom
    result["accounts"] = accounts
    result["bank_account_doc"] = bank_account_doc
    result["role"] = ROLE
    result["bridge_user"] = BRIDGE_EMAIL
    result["masters"] = {"asset_groups": asset_group_names}
    step("accounts", lambda: accounts)


try:
    step("system_timezone", set_system_timezone)
    operator_seed()
    frappe.db.commit()
    with open(TOKEN_FILE, "w", encoding="utf-8") as fh:
        json.dump(tokens, fh, indent=2)
    result["ok"] = True
except Exception:
    result["error"] = traceback.format_exc()
    print(traceback.format_exc())
finally:
    with open(RESULT_FILE, "w", encoding="utf-8") as fh:
        json.dump(result, fh, indent=2)
    frappe.destroy()
    if not result["ok"]:
        raise SystemExit(1)
