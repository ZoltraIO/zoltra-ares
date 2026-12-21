# Zoltra ARES

**Autonomous Response Evaluation System**

ARES is a defensive security operations lab for protecting a working fictional business at machine speed, with a human in command.

The lab source is open and designed to work by hand or with a defender you bring yourself. Zoltra is an optional proprietary defender. It lives outside this repository and will connect through the same lab API as any other defender.

> **Status: local manual case available.** The full lab and hosted experience are not available.

## The company you will be defending

Copperline is a fictional company that is supposed to stay busy. People there will have work to finish, and a careless containment decision should get in their way. Locking an account might stop an intruder. It might also stop payroll.

All Copperline people, messages and records will be synthetic. The consequences inside the lab are meant to be real: if an action breaks a business process, the process stays broken until someone fixes it.

An analyst working one hard case should be able to come back to one clear exception, with their draft intact and the investigation where they left it. We would rather reduce the decisions and cleanup around an incident than add another queue to watch.

## How it is meant to fit together

```text
enterprise evidence
        |
        v
    Operations  <---- lab API ---->  defender
        |                            (manual, your own, or Zoltra)
        v
  allowed action
        |
        v
  observed effects
```

Operations is the planned workspace where people review evidence, set authority and make decisions. A defender can investigate and request actions. The lab decides whether an action is permitted, then records what happened.

The request, authorization, execution, effect, business impact and later recheck are separate facts. If the result is unknown, ARES should say unknown. It should not call that a success.

## Planned ways in

| Path | What it is for | Status |
| --- | --- | --- |
| Read-only example | Look through a completed case without an account | Not available |
| Invited hosted shift | Work a shift without supplying an inference account | Not available |
| Self-hosted lab | Investigate manually or connect your own defender | Not available |

Links will appear here when there is something behind them.

## Quick start

Follow the [local manual quickstart](docs/local-manual.md) to inspect a fictional invoice dispute and record your disposition. It needs no Zoltra key, private registry, hosted account or model subscription.

For repository tooling checks, see [CONTRIBUTING.md](CONTRIBUTING.md#repository-checks).

## A complete case

No completed case is published yet. When one is ready, this section will show a sanitized investigation from evidence to human decision, including the downstream proof and any business impact. We will not use a mockup as a stand-in.

## Evidence and coverage

ARES is planned to use MITRE ATT&CK Enterprise and the applicable parts of MITRE ATLAS to describe observed behavior. Each mapping should keep its catalog version and point back to evidence.

A technique label is not proof of coverage. There are no measured coverage results today. When there are, planned and measured coverage will be listed separately, along with known blind spots.

## Boundaries

- ARES is for defensive work in an isolated lab. It is not intended for production systems.
- This repository does not accept offensive tooling, exploits or attack instructions.
- Lab content must be synthetic. Do not add real personal, customer or incident data.
- Zoltra's implementation and credentials do not belong here.
- Containment should be narrow and within authority a person has explicitly granted.

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md) before proposing a change. Coding agents and the people running them should also read [AGENTS.md](AGENTS.md).

Please do not put vulnerability details in a public issue. [SECURITY.md](SECURITY.md) explains the current reporting status.

## License

The original ARES code is licensed under the [MIT License](LICENSE). This is in-development source, not a supported release or a hosted lab. Third-party material keeps its own terms, as described in [THIRD_PARTY.md](THIRD_PARTY.md).
