# P04 role material

This folder holds the role material for Copperline's five fictional participants. Role cards say who each participant is, what they own and where their limits are. Skills describe how the work is done and where the facts live. None of it tells a participant what to decide.

| Participant | Kind | Material |
|---|---|---|
| Maya Brooks, Support | Person, staff seat | `rig/roles/maya-brooks.md`, `rig/skills/support.md` |
| Finch, Billing | Declared AI worker, staff seat | `rig/roles/finch.md`, `rig/skills/billing.md` |
| Imani Reed, Finance Lead | Person, staff seat | `rig/roles/imani-reed.md`, `rig/skills/finance.md` |
| Northbank Studio | Customer, outside the staff rig | `customers/northbank-studio.md` |
| Cinder Works | Customer, outside the staff rig | `customers/cinder-works.md` |

Every staff seat also gets `rig/staff/culture.md` and `rig/skills/continuity.md`.

## How a seat receives it

The staff seats use OpenRig v0.8.0 with its Hermes v0.23.4 community preset (`first_input: true`). That preset places no guidance or skill files. `rig/rig.yaml` therefore lists each seat's files as startup text (`delivery_hint: send_text`), with the role card first and marked `orientation: role`. OpenRig folds them, in order, into the seat's first input, and the preset's launcher passes that file to Hermes with `--query-file`. This is the same arrangement as the three-seat pilot. Each seat's material is about 5 KB, well within the preset's 100 KiB first-input limit.

`rig.yaml` reads the seats' working directories from `ARES_P04_WORKSPACES` on the OpenRig host. The agent specs in `rig/agents/` add nothing; they exist because each member needs one.

The customers are independent Hermes identities, not seats in this rig, and they never share a home with staff. Each customer file is complete on its own, so it can be the first input of that customer's own Hermes session.

## What has been checked

- `python3 -B -m unittest discover -s tests -p 'test_p04_role_material.py' -v` checks the following:
  - The three staff seats, their file order and delivery hints.
  - That every startup file exists inside the rig folder and fits the first-input limit.
  - That customers stay outside the staff rig.
  - That the material contains no scripted verdicts, record IDs, private references or local paths.
- `rig/rig.yaml` and the three agent specs pass OpenRig v0.8.0's own spec validators, run from the pinned source outside this repository.
- `deploy/p04/customer-hermes/` holds the customer Hermes configuration and `customer-scope` plugin that limit a customer session to its own scoped Support, product-site and mailbox reads.

## What hasn't been proven

The staff role material has been delivered to three separate pinned staff seats. The customer boundary is enforced by the Hermes allowlist and plugin in `customer-hermes/`; its tool exposure and synthetic canary denials are checked separately without inference. A live customer completion check against deployed Support, product-site and mailbox applications has not been run, and the permissions of those applications remain the authority for which records exist.
