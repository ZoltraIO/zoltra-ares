# Instructions for coding agents

These instructions apply to the whole repository. Read [README.md](README.md) and [CONTRIBUTING.md](CONTRIBUTING.md) before making changes.

## Start with what exists

The local manual case is runnable; the full lab is not available yet. Inspect the repository before describing its structure or behavior.

- Do not invent commands, endpoints, files, features, captures, links or test results.
- Mark future behavior as planned.
- Add a command to the documentation only after running it successfully from the documented starting state.
- If a check was skipped or failed, say so.

The [local manual quickstart](docs/local-manual.md) lists build and test commands for the manual case. The repository tooling checks, run from the root, are:

- `python3 -B -m unittest discover -s tests -v` runs the repository tooling tests.
- `python3 -B scripts/check-public-tree.py` checks the staged candidate against the public-tree rules.
- `git diff --cached --check` looks for whitespace errors and conflict markers in staged changes.

Tested versions and staging notes are in [CONTRIBUTING.md](CONTRIBUTING.md#repository-checks). Passing these checks says nothing about lab behavior. Record the local check results for the exact candidate and obtain independent review before merge. Hosted CI is not required.

## Keep the public boundary intact

- Never commit secrets, personal data, private messages, local machine paths or internal platform identifiers.
- Do not add private Zoltra code, prompts, methods or specifications.
- The public lab must not require Zoltra. Manual use and alternate defenders are intended paths.
- Keep defender integrations behind the lab API. Do not give Zoltra a hidden shortcut.
- Tests and CI must not depend on private credentials or registries.

If you find sensitive material, stop and tell the person directing your work without repeating the value.

## Stay defensive

Do not add offensive tooling, exploits or attack instructions. Express scenarios through synthetic evidence, defensive decisions and observed effects.

Copperline is fictional. Its records must be created for the lab, not lightly edited from real data. Do not leave labels in defender-visible evidence that give away the answer.

## Preserve human control

- Enforce permissions in code. A prompt is not an authorization boundary.
- Keep containment narrow and within explicitly granted authority.
- Record request, authorization, execution, effect, business impact and later recheck separately.
- Treat unknown, timed-out and partial results as what they are. Never turn them into success.
- Protect legitimate business activity as well as the system under investigation.
- Preserve an analyst's draft and case context when work is interrupted.

## Handle evidence carefully

Map observed behavior, not guessed intent. Keep the ATT&CK or ATLAS version and object ID with each mapping. Use one primary technique per applicable catalog, and do not present a label as measured coverage.

## Make reviewable changes

Keep the diff within the assigned task and preserve unrelated work. Explain new dependencies and update [THIRD_PARTY.md](THIRD_PARTY.md) when outside material is added.

Publishing, deploying, purchasing, changing a production system and destructive resets need approval from the person directing your work. A standing approval covers everything it names, including repeats and changed methods for the same task; do not ask again. If something needs a new approval, record it, tell them, and keep building.

When handing work back, state what changed, what you verified and what remains uncertain.

## Commit and push as you go

- At each normal review handoff, stage only the files for that slice and make a small local commit. Keep unrelated work and private evidence out of the commit.
- Once Dev Echo accepts a slice, push its reviewed, public-safe commits to GitHub at the next handoff. Run the repository public-tree check and the normal checks for that slice. Never push secrets, private lab evidence, or proprietary Zoltra code, including in commit history.
- Base public updates on GitHub's current `main`. If the working branch includes private history, carry over only the reviewed changes onto public `main` in a separate checkout; never merge or push the private branch itself.
- Use a regular fast-forward push; never force-push. If a push is blocked, keep the local commits, note the blocker, and start the next eligible task. An ordinary source push is not a deployment or a release announcement.

## Write plainly

Use direct language and specific facts. Avoid sales copy, inflated claims and filler. Public documentation should help someone use or review ARES, including when the honest answer is that a feature is not ready.

For vulnerability details, follow [SECURITY.md](SECURITY.md). Do not create or guess a reporting contact.
