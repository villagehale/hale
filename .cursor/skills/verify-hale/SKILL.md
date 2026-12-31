---
name: verify-hale
description: Drive Hale production the way a parent does, by SMS through the Prod probe door on a fictional +1 437-555 number, and capture Prod DB evidence (inbound and outbound text, agent_runs provider and cache). Use to prove a Hale fix on live Prod for onboarding, Kat-style coach replies, email alert notices, or signup up to the handoff, without waiting for a real parent turn.
---

# Verify Hale on Prod

Hale talks to parents by SMS over Linq. This skill sends a parent-shaped text into the **production** inbound path and reads back what Hale answered, from the Prod database. It is the proof for VIL-977 items: a fix is proven only when a Prod turn driven this way shows the right reply.

Principles applied: principle-prove-it-works (evidence is the Prod rows, not a local replay), principle-test-behavior-not-implementation (judge the text the parent receives and the rows written, not internal calls).

## What the parent surface is

- Parents text Hale's Linq number. The inbound webhook stores a `linq_inbound_events` row and the inbound drain runs the turn.
- The **Prod probe door** `POST /api/channels/probe/inbound` with header `PROD_PROBE_SECRET` and body `{"from": "+1437555XXXX", "text": "..."}` stores that same Linq event for a fictional number. The turn then runs on the same Prod drain, same router, same coach.
- Replies to a fictional +1 437-555 number are **captured** in `prod_probe_captured_sends` and never handed to Linq. No phone receives them. Read them with `GET /api/channels/probe/captured?to=+1437555XXXX`.
- The door is a 404 unless `PROD_PROBE_DOOR_ENABLED` is exactly `true`.

## Which number to drive

| Number | Family | Use |
|---|---|---|
| `+14375550191` | `b083fd27-39d1-4b19-9225-0340b0a03b3b` "Probe Dummy Family", Toronto, `sms_active`, child Ada | Default. Listed in `PROD_PROBE_FAMILIES`, so every turn is accepted. Already onboarded, so it proves coach replies and finds, not first-text onboarding. |
| `+14375550100` | `6af24974-255d-47c9-9a0d-b09f498d4b3c` "Hale inbound canary" | The hourly inbound canary. **Not listed in `PROD_PROBE_FAMILIES` as of Dec 28 2026**, so the probe door answers `400 family_not_probe`. Its replies are held (coach-path canary), so it writes no `direction='out'` row; the reply is in `messages.content` and in `audit_log` action `sms_canary_coach_reply`. Driving it also needs the Linq webhook secret, which is not on the agent box. Do not add it to the allowlist without Barton's OK. |
| a fresh `+1437555XXXX` | none yet | First texts are accepted and start onboarding, but once the family row exists later texts are refused `400 family_not_probe` unless the family is listed. Not usable for a multi-turn journey. |

Never send to a real parent's number. The helper refuses anything outside `+1437555XXXX`. Never drive `2bdfc7d1` even though it is listed: it is a real household.

Budget: each accepted text is one model turn on Prod and spends Gemini credit. Keep a verification session to a few turns (the Dec 28 2026 cap was 4). No eval re-record, no bulk replay.

## Launch

Prod is always running; there is nothing to start. "Launch" means confirming the target and the door:

```bash
.cursor/skills/verify-hale/scripts/verify-hale.mjs doctor --from +14375550191
```

Ready means `health` answers and the captured read returns HTTP 200. Record the Prod build separately if the proof must name it (Vercel deployment for `app.villagehale.com`, or the latest `main` commit).

## Doctor

`doctor` is read-only. It checks `/api/health`, then reads captured sends for the number, which exercises the door flag and the secret without sending a text. Output is also saved to `/workspace/verify-hale-evidence/doctor.txt`.

- HTTP 404 on captured: door is dark. Stop.
- HTTP 401: secret rejected. Stop.
- HTTP 200: door is open. This does **not** prove the family is listed; only a send shows `family_not_probe`.

Secret: `PROD_PROBE_SECRET` env var, else `PROD_PROBE_SECRET_FILE` (default `/workspace/secrets/prod-probe-secret.env`). Never print it.

## Drive

```bash
# one parent text
.cursor/skills/verify-hale/scripts/verify-hale.mjs send --from +14375550191 --feature kat-style-reply --text "Any fun indoor ideas for Ada this weekend?"

# a multi-message burst: several --text flags are posted back to back on the same chat
.cursor/skills/verify-hale/scripts/verify-hale.mjs send --from +14375550191 --feature onboarding-burst --text "east end" --text "she's 15 months"

# read captured replies later
.cursor/skills/verify-hale/scripts/verify-hale.mjs captured --from +14375550191 --since 2026-12-28T23:00:00Z
```

`send` reads captured sends before posting, posts each text, then polls captured sends until 15 s pass after the newest new bubble, or `--wait` seconds (default 120). It prints every inbound and outbound line with UTC and HST, and exits 0 only when every inbound was accepted and at least one reply was captured (`REPLIED`). `NO_REPLY` and `REFUSED` exit 1. It never retries a refused inbound.

Each send is appended to `/workspace/verify-hale-evidence/turns-ledger.jsonl` so the turn budget can be counted.

Then pull the DB evidence with `scripts/evidence.sql` (read-only) for the family and the window starting at the send time.

## Evidence

Save under `/workspace/verify-hale-evidence/` (override with `VERIFY_HALE_EVIDENCE`). Each `send` writes `<feature>-<run id>/drive.log` and `drive.json`.

A proof of one feature contains:

1. `drive.log`: the inbound text(s) with the door's HTTP status and provider id, and each captured reply bubble with its timestamp.
2. `channel_messages` rows in the window: the inbound row (`direction='in'`, `body` = the parent text) and outbound rows (`direction='out'`; `body` is usually null, which is normal).
3. `messages.content` for both roles in the window: the assistant text the parent saw.
4. `agent_runs` rows in the window: `agent_name`, `served_provider`, `prompt_tokens`, `cache_read_tokens`, `prompt_cache_hit`.
5. For signup journeys: `authorized_signup_offers` for the family and `payment_attempts` count, which must not grow.
6. A short `verdict.md` stating pass or fail against the feature file's observable end state, quoting the reply.

Proof standard: the text goes in through the inbound door a parent's SMS uses. Do not call internal functions, write rows, or replay locally and call it Prod proof. Judge the reply text against the feature's end state. A reply that arrives is not by itself a pass.

## Cleanup

```bash
.cursor/skills/verify-hale/scripts/verify-hale.mjs cleanup
```

Removes only the scratch dir (`VERIFY_HALE_SCRATCH`, default `/workspace/verify-hale-scratch`). The helper starts no long-lived process. Evidence stays in `/workspace/verify-hale-evidence/`. Do not write to or delete anything in `/tmp`.

Do not reset the dummy family's conversation: its history is shared by every later run, so read the thread before driving and pick texts that make sense after it.

## Helpers

- `scripts/verify-hale.mjs` (executable): `doctor`, `send`, `captured`, `cleanup`, as shown above.
- `scripts/evidence.sql`: read-only Prod queries for channel_messages, messages.content, agent_runs, canary audit replies, captured sends, signup offers, payment attempts, and email alert offers.

## Features

See [features/README.md](features/README.md).
