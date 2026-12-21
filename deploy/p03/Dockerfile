# Pinned ERPNext/Frappe image for the P03 three-site bench.
#
# Base: frappe/erpnext:v16.64.0 (ERPNext v16.64.0, commit d22758970c61af330a666f1e2720eb8ed78750c4).
# Overlay: Frappe v16.66.0 source (commit e3c5247fffaa20697c84d6acbda7e3d493c01d21) placed
# in the build context under frappe/ (the pinned Frappe source tree, not committed here).
# The base image ships stale Frappe metadata; after first start, refresh the editable
# Frappe install and sites/apps.json as described in README.md.
FROM frappe/erpnext:v16.64.0
LABEL ares.pin.frappe="v16.66.0" ares.pin.erpnext="v16.64.0"
COPY --chown=frappe:frappe frappe/ /home/frappe/frappe-bench/apps/frappe/
RUN printf '{"frappe":"e3c5247fffaa20697c84d6acbda7e3d493c01d21","erpnext":"d22758970c61af330a666f1e2720eb8ed78750c4"}' > /home/frappe/frappe-bench/app-revisions.json
