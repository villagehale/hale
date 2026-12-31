# Hale verification map

This directory is the maintained source for verifying Hale's parent-facing SMS behavior on Prod. Read this index, then the feature file for the journey you are proving.

## Baseline preconditions

- Prod `https://app.villagehale.com` is serving `main`.
- `verify-hale.mjs doctor --from +14375550191` prints `doctor: OK`.
- The driver number is fictional (`+1437555XXXX`). Default: `+14375550191` (family `b083fd27`, "Probe Dummy Family").
- Read the dummy family's recent thread (evidence.sql queries 2 and 3) before driving, because earlier runs leave context.
- Count turns in `/workspace/verify-hale-evidence/turns-ledger.jsonl` and stay inside the session's turn budget.

## Driving conventions

- Drive only through `scripts/verify-hale.mjs send`. One `send` call is one parent turn; several `--text` flags are a burst.
- Never retry a refused or unanswered send automatically. Record it and stop after 2 failed attempts.
- Never answer "yes" to a signup or payment offer unless the journey says so, and never go past the handoff.
- Do not change Prod flags, env, prompts, skills, or the eval cache to make a journey pass.

## Proof and skip reporting

- Proof is the Prod rows: inbound `channel_messages`, outbound rows, `messages.content`, and `agent_runs`.
- Record the feature ID, the number, and the family with every artifact.
- A journey whose precondition is missing (for example a fresh onboarding family) is reported as not driven, with the reason. It is not reported as verified through another path.

## Feature entry contract

Each feature file starts with an H1 and one paragraph, then exactly four H2 sections: `Sub-features`, `How to get to it (user POV)`, `Driving it with verify-hale`, `Gotchas`.

## Features

- [Onboarding](./onboarding.md) covers a new family's first texts, a multi-message burst, "east end" area handling, not asking the child's name before finding classes, and honoring stated constraints. VIL-977 items 2, 3, 4.
- [Kat-style coach reply](./kat-style-reply.md) covers an ordinary coach answer to an onboarded family: short, spoken bubbles, no list labels. VIL-977 item 9.
- [Email alert notice](./email-alert-notice.md) covers a family email producing a notice text to the parent. VIL-977 items 1 and 11.
- [Signup up to the handoff](./signup-handoff.md) covers a parent asking Hale to sign up, through to the handoff, stopping before any payment. VIL-977 item 10.
