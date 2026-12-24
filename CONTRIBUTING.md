# Contributing to ARES

The [local manual quickstart](docs/local-manual.md) covers the invoice dispute, build and database tests. The commands below check the repository tooling and staged files. The full lab is not available yet.

For now, small documentation fixes and focused design questions are the easiest changes to review. Please discuss a large change before spending a weekend on it.

## Repository checks

Run these from the repository root. They have been run with Python 3.9.6, Git 2.51.1 and Gitleaks 8.30.1. Other versions have not been checked.

Run the unit tests for the repository tooling:

```sh
python3 -B -m unittest discover -s tests -v
```

Check the staged candidate, meaning the content you are about to commit, against the public-tree rules:

```sh
python3 -B scripts/check-public-tree.py
```

Check staged changes for whitespace errors and leftover conflict markers:

```sh
git diff --cached --check
```

The last two look at what is staged, so stage your change before relying on them. A clean clone does not need anything staged first.

These local checks are the release gate, not a hosted workflow. Run all three against the exact proposed tree, along with applicable build and feature tests. Record the tree hash and actual results in the pull request for independent review. Do not merge if a required check failed or was skipped. No GitHub Actions account or billing setup is needed.

## What fits

The project is intended to have room for:

- safe defensive examples built from synthetic evidence
- improvements to manual investigation and human control
- support for alternate defenders through the public lab API
- accessibility, reliability and documentation work
- corrections to evidence mappings

Some of these depend on parts of the lab that do not exist yet. Check the repository before assuming an interface is ready.

## What we will not accept

- offensive tools, exploit code, malware or attack instructions
- real credentials, personal data, customer records or incident data
- private Zoltra code, prompts, methods or specifications
- content copied from a source whose terms do not allow it
- invented results, screenshots or coverage claims

Describe suspicious behavior through the evidence a defender would see. A contribution should not teach someone how to reproduce an attack.

## Synthetic data

Create records for Copperline from scratch. Changing a few names in a real log is not enough, since timestamps, identifiers and message text can still identify someone.

Use obviously fictional people and reserved example domains. Do not include working secrets, even expired ones.

## Evidence and mappings

When a contribution maps behavior to ATT&CK or ATLAS, include the catalog version, object ID and the observed evidence behind the choice. Use one primary technique per applicable catalog. If the evidence does not support a mapping, leave it unmapped and explain why.

## Human control

Changes that affect containment need extra care. Explain:

- what authority the action needs
- what it could interrupt at Copperline
- how a person can stop or reverse it, where reversal is possible
- how the actual effect will be checked
- what happens when the result is unknown

An accepted request is not evidence that the action worked.

## Pull requests

Keep each pull request to one purpose. Say what changed, why it is needed and how you checked it. If you could not test something, write that down. Mark planned behavior as planned.

Call out new dependencies, copied material and generated content so their terms and origin can be reviewed. Add relevant notices to [THIRD_PARTY.md](THIRD_PARTY.md).

You are responsible for work you submit with help from an AI tool. Read it, check its claims and make sure you have the right to contribute it. Agent-specific guidance is in [AGENTS.md](AGENTS.md).

## Security issues

Do not open a public issue with vulnerability details. See [SECURITY.md](SECURITY.md) for the current reporting status.

## Licensing

Original ARES code is licensed under the [MIT License](LICENSE). Public source is in development; no supported release is available.
