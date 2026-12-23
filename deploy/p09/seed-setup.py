import json
import sys
import traceback

import frappe
from erpnext.setup.setup_wizard.setup_wizard import setup_complete

site, company_name, abbr, bank_name = sys.argv[1:5]
frappe.init(site=site, sites_path="/home/frappe/frappe-bench/sites")
frappe.connect()
frappe.set_user("Administrator")

result = {"site": site, "company": company_name, "abbr": abbr, "ok": False}
try:
    frappe.db.set_single_value("System Settings", "time_zone", "UTC")
    if frappe.db.exists("Company", company_name):
        result["status"] = "already_present"
    else:
        args = frappe._dict({
            "company_name": company_name,
            "company_abbr": abbr,
            "currency": "USD",
            "country": "United States",
            "chart_of_accounts": "Standard",
            "fy_start_date": "2026-01-01",
            "fy_end_date": "2026-12-31",
            "domain": "Distribution",
            "bank_account": bank_name,
        })
        setup_complete(args)
        frappe.db.commit()
        result["status"] = "setup_complete"
    company = frappe.get_doc("Company", company_name)
    result.update({
        "name": company.name,
        "abbr": company.abbr,
        "default_currency": company.default_currency,
        "country": company.country,
        "domain": company.domain,
        "default_receivable_account": company.default_receivable_account,
        "default_payable_account": company.default_payable_account,
        "default_income_account": company.default_income_account,
        "default_expense_account": company.default_expense_account,
        "cost_center": company.cost_center,
        "default_bank_account": company.default_bank_account,
        "ok": True,
    })
except Exception:
    result["error"] = traceback.format_exc()
    print(traceback.format_exc())
finally:
    with open(f"/home/frappe/frappe-bench/p09/seed-setup-{site}.json", "w", encoding="utf-8") as fh:
        json.dump(result, fh, indent=2)
    print(json.dumps(result, indent=2))
    frappe.destroy()
    if not result["ok"]:
        raise SystemExit(1)
