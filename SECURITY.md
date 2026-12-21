# Security

## Current status

ARES is in development. The local manual case is runnable; there is no supported release or full hosted lab.

## Reporting a vulnerability

The private reporting channel has not been confirmed. It will be listed here before the first release.

Until then, please do not post vulnerability details, proof-of-concept code, credentials or sensitive logs in a public issue, discussion or pull request. We know that leaves a gap. We would rather say so than send a report to an address nobody has verified.

Once the channel is available, a useful report will include:

- the affected revision and component
- what you observed and what you expected
- the likely impact
- the smallest safe description that helps a maintainer understand the problem
- whether the issue may affect anything outside the lab

Remove secrets and personal data before sending anything. Response times and supported versions will be documented when the project can commit to them.

## What belongs in a private report

Examples include:

- a way around an authorization or human approval boundary
- access that crosses from the lab into another environment
- exposure of credentials or private data
- a defender gaining more authority than it was granted
- an audit record that can be changed or that misstates an action's result

Synthetic suspicious activity inside Copperline is expected lab content. If that activity can escape the lab or bypass its controls, treat it as a vulnerability.

## Testing boundaries

Only test systems and data you own or have explicit permission to use. This policy does not authorize testing of hosted services, third-party systems or other people's deployments.

## If you find a secret

Do not use it, test it or repeat it in a public thread. Keep the details for the private channel. If the secret is yours, revoke or rotate it right away. Deleting it from the latest commit does not remove it from Git history.

## The separate Zoltra defender

Zoltra is proprietary and is not part of this repository. Problems in the public lab API or its permission checks are in scope here. The reporting route for Zoltra itself will be clarified before release.
