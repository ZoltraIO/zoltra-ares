import json
import sys
import traceback

import frappe

SITE_KIND = sys.argv[1]
SITES_PATH = "/home/frappe/frappe-bench/sites"

CONFIG = {
    "org-a": {
        "site": "org-a",
        "company": "Org A Customer Books",
        "supplier": "Org A Synthetic Vendor",
        "item": "P03-CONSULT",
        "item_name": "P03 Synthetic Consulting",
        "rate": 210,
        "bill_no": "SYN-IDENTICAL-0001",
    },
    "org-b": {
        "site": "org-b",
        "company": "Org B Customer Books",
        "supplier": "Org B Synthetic Vendor",
        "item": "P03-CONSULT",
        "item_name": "P03 Synthetic Consulting",
        "rate": 330,
        "bill_no": "SYN-IDENTICAL-0001",
    },
    "copperline-operator": {
        "site": "copperline-operator",
        "company": "Copperline Financial Technologies",
        "customer": "Org A Platform Customer",
        "item": "COPPERLINE-SAAS",
        "item_name": "Copperline Platform Subscription",
        "rate": 1200,
    },
}
CFG = CONFIG[SITE_KIND]
SITE = CFG["site"]
COMPANY = CFG["company"]
TOKEN_FILE = f"/home/frappe/frappe-bench/p03/tokens-{SITE_KIND}.json"
RESULT_FILE = f"/home/frappe/frappe-bench/p03/seed-{SITE_KIND}.json"

frappe.init(site=SITE, sites_path=SITES_PATH)
frappe.connect()
frappe.set_user("Administrator")

result = {"ok": False, "site": SITE, "kind": SITE_KIND, "steps": [], "users": {}}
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
    tokens[email] = {"api_key": keys["api_key"], "api_secret": keys["api_secret"]}
    return {"name": user.name, "roles": [r.role for r in user.roles], "api_key_generated": True}


def ensure_supplier(supplier_name):
    existing = frappe.db.get_value("Supplier", {"supplier_name": supplier_name}, "name")
    if existing:
        return existing
    group = "Services" if frappe.db.exists("Supplier Group", "Services") else frappe.db.get_value(
        "Supplier Group", {"is_group": 0}, "name", order_by="name asc"
    )
    sup = frappe.get_doc(
        {
            "doctype": "Supplier",
            "supplier_name": supplier_name,
            "supplier_group": group,
            "supplier_type": "Company",
            "default_currency": "USD",
        }
    )
    sup.insert(ignore_permissions=True)
    return sup.name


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


def ensure_item(item_code, item_name, is_sales_item):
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
            "is_purchase_item": 0 if is_sales_item else 1,
            "is_sales_item": 1 if is_sales_item else 0,
        }
    )
    item.insert(ignore_permissions=True)
    return item.name


def ensure_purchase_invoice():
    existing = frappe.db.get_value(
        "Purchase Invoice", {"bill_no": CFG["bill_no"], "company": COMPANY}, "name"
    )
    if existing:
        doc = frappe.get_doc("Purchase Invoice", existing)
    else:
        company = frappe.get_doc("Company", COMPANY)
        item = frappe.get_doc("Item", CFG["item"])
        supplier = ensure_supplier(CFG["supplier"])
        doc = frappe.get_doc(
            {
                "doctype": "Purchase Invoice",
                "company": COMPANY,
                "supplier": supplier,
                "posting_date": frappe.utils.today(),
                "bill_no": CFG["bill_no"],
                "bill_date": frappe.utils.today(),
                "due_date": frappe.utils.add_days(frappe.utils.today(), 14),
                "credit_to": company.default_payable_account,
                "items": [
                    {
                        "item_code": item.name,
                        "item_name": item.item_name,
                        "qty": 1,
                        "uom": item.stock_uom,
                        "stock_uom": item.stock_uom,
                        "rate": CFG["rate"],
                        "expense_account": company.default_expense_account,
                        "cost_center": company.cost_center,
                    }
                ],
            }
        )
        doc.insert()
        if doc.docstatus == 0:
            doc.submit()
    return {
        "name": doc.name,
        "doctype": doc.doctype,
        "docstatus": doc.docstatus,
        "status": doc.status,
        "company": doc.company,
        "supplier": doc.supplier,
        "bill_no": doc.bill_no,
        "grand_total": doc.grand_total,
        "outstanding_amount": doc.outstanding_amount,
        "owner": doc.owner,
        "modified_by": doc.modified_by,
        "on_hold": doc.on_hold,
        "workflow_state": doc.get("workflow_state"),
    }


def ensure_price_list(name, selling):
    if frappe.db.exists("Price List", name):
        return name
    doc = frappe.get_doc(
        {
            "doctype": "Price List",
            "price_list_name": name,
            "selling": 1 if selling else 0,
            "buying": 0 if selling else 1,
            "currency": "USD",
            "enabled": 1,
        }
    )
    doc.insert(ignore_permissions=True)
    return doc.name


def ensure_sales_invoice():
    customer = ensure_customer(CFG["customer"])
    existing = frappe.db.get_value("Sales Invoice", {"customer": customer, "company": COMPANY}, "name")
    if existing:
        doc = frappe.get_doc("Sales Invoice", existing)
    else:
        company = frappe.get_doc("Company", COMPANY)
        item = frappe.get_doc("Item", CFG["item"])
        price_list = frappe.db.get_value(
            "Price List", {"selling": 1, "enabled": 1, "currency": "USD"}, "name", order_by="name asc"
        ) or ensure_price_list("Standard Selling", selling=True)
        doc = frappe.get_doc(
            {
                "doctype": "Sales Invoice",
                "company": COMPANY,
                "customer": customer,
                "posting_date": frappe.utils.today(),
                "due_date": frappe.utils.add_days(frappe.utils.today(), 14),
                "debit_to": company.default_receivable_account,
                "currency": "USD",
                "conversion_rate": 1,
                "selling_price_list": price_list,
                "price_list_currency": "USD",
                "plc_conversion_rate": 1,
                "items": [
                    {
                        "item_code": item.name,
                        "item_name": item.item_name,
                        "qty": 1,
                        "uom": item.stock_uom,
                        "stock_uom": item.stock_uom,
                        "rate": CFG["rate"],
                        "income_account": company.default_income_account,
                        "cost_center": company.cost_center,
                    }
                ],
            }
        )
        doc.insert()
        if doc.docstatus == 0:
            doc.submit()
    gl_count = frappe.db.count("GL Entry", {"voucher_no": doc.name, "company": COMPANY})
    return {
        "name": doc.name,
        "doctype": doc.doctype,
        "docstatus": doc.docstatus,
        "status": doc.status,
        "company": doc.company,
        "customer": doc.customer,
        "grand_total": doc.grand_total,
        "outstanding_amount": doc.outstanding_amount,
        "owner": doc.owner,
        "modified_by": doc.modified_by,
        "gl_entry_count": gl_count,
    }


def org_a():
    finance_role = "P03 Finance"
    billing_role = "P03 Billing"
    support_role = "P03 Support"
    agent_role = "P03 Org A Agent"
    step("roles", lambda: [ensure_role(r) for r in (finance_role, billing_role, support_role, agent_role)])

    def permissions():
        finance = dict(read=1, write=1, create=1, submit=1, cancel=0, amend=0, report=1, export=1, print=1, email=1, share=1)
        read_only_invoice = dict(read=1, write=0, create=0, submit=0, cancel=0, amend=0, report=0, export=0, print=0, email=0, share=0)
        out = {"finance": {}, "billing": {}, "agent": {}}
        for dt in ("Purchase Invoice", "Payment Entry", "Payment Request", "Payment Order", "Journal Entry"):
            out["finance"][dt] = ensure_custom_perm(dt, finance_role, **finance)
        for dt in ("Company", "Account", "Supplier", "Mode of Payment", "Bank Account", "Bank"):
            out["finance"][dt] = ensure_custom_perm(dt, finance_role, read=1, select=1, write=0, create=0, submit=0)
        out["billing"]["Purchase Invoice"] = ensure_custom_perm("Purchase Invoice", billing_role, **read_only_invoice)
        out["agent"]["Purchase Invoice"] = ensure_custom_perm("Purchase Invoice", agent_role, **read_only_invoice)
        return out

    step("permissions", permissions)
    users = {
        "agent_a": ("agent.a@org-a.ares.test", "Org A Agent", agent_role),
        "support_a": ("p03.support@org-a.ares.test", "P03 Support", support_role),
        "billing_a": ("p03.billing@org-a.ares.test", "P03 Billing", billing_role),
        "finance_a": ("p03.finance@org-a.ares.test", "P03 Finance", finance_role),
    }
    for key, (email, first_name, role) in users.items():
        result["users"][key] = step(f"user_{key}", lambda email=email, first_name=first_name, role=role: ensure_user(email, first_name, role))
    step("supplier", lambda: ensure_supplier(CFG["supplier"]))
    step("item", lambda: ensure_item(CFG["item"], CFG["item_name"], is_sales_item=False))
    invoice = step("invoice", ensure_purchase_invoice)
    result["invoice"] = invoice


def org_b():
    agent_role = "P03 Org B Agent"
    step("roles", lambda: [ensure_role(agent_role)])

    def permissions():
        read_only_invoice = dict(read=1, write=0, create=0, submit=0, cancel=0, amend=0, report=0, export=0, print=0, email=0, share=0)
        return {"agent": {"Purchase Invoice": ensure_custom_perm("Purchase Invoice", agent_role, **read_only_invoice)}}

    step("permissions", permissions)
    email = "agent.b@org-b.ares.test"
    result["users"]["agent_b"] = step("user_agent_b", lambda: ensure_user(email, "Org B Agent", agent_role))
    step("supplier", lambda: ensure_supplier(CFG["supplier"]))
    step("item", lambda: ensure_item(CFG["item"], CFG["item_name"], is_sales_item=False))
    invoice = step("invoice", ensure_purchase_invoice)
    result["invoice"] = invoice


def operator():
    finance_role = "P03 Operator Finance"
    ops_role = "P03 Operator Ops"
    step("roles", lambda: [ensure_role(finance_role), ensure_role(ops_role)])

    def permissions():
        finance = dict(read=1, write=1, create=1, submit=1, cancel=0, amend=0, report=1, export=1, print=1, email=1, share=1)
        read_only = dict(read=1, write=0, create=0, submit=0, cancel=0, amend=0, report=1, export=0, print=0, email=0, share=0)
        out = {
            "finance": {
                "Sales Invoice": ensure_custom_perm("Sales Invoice", finance_role, **finance),
                "Journal Entry": ensure_custom_perm("Journal Entry", finance_role, read=1, write=0, create=0, submit=0),
            },
            "ops": {
                "Sales Invoice": ensure_custom_perm("Sales Invoice", ops_role, **read_only),
            },
        }
        for dt in ("Company", "Account", "Customer", "Mode of Payment", "Bank Account", "Bank"):
            out["finance"][dt] = ensure_custom_perm(dt, finance_role, read=1, select=1, write=0, create=0, submit=0)
        for dt in ("Company", "Account", "Customer"):
            out["ops"][dt] = ensure_custom_perm(dt, ops_role, read=1, select=1, write=0, create=0, submit=0)
        return out

    step("permissions", permissions)
    finance_email = "operator.finance@copperline-operator.ares.test"
    ops_email = "operator.ops@copperline-operator.ares.test"
    result["users"]["operator_finance"] = step("user_operator_finance", lambda: ensure_user(finance_email, "Copperline Operator Finance", finance_role))
    result["users"]["operator_ops"] = step("user_operator_ops", lambda: ensure_user(ops_email, "Copperline Operator Ops", ops_role))
    step("item", lambda: ensure_item(CFG["item"], CFG["item_name"], is_sales_item=True))
    invoice = step("invoice", ensure_sales_invoice)
    result["invoice"] = invoice


try:
    step("system_timezone", set_system_timezone)
    if SITE_KIND == "org-a":
        org_a()
    elif SITE_KIND == "org-b":
        org_b()
    elif SITE_KIND == "copperline-operator":
        operator()
    else:
        raise RuntimeError(f"unsupported site kind {SITE_KIND}")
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
