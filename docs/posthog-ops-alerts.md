# PostHog launch alerts and dashboard

Server-side product analytics and error tracking (`apps/web`, `apps/worker`, `posthog-node`). Dark until the flags below are exactly `true` in Prod. Telemetry is fire-and-forget and never blocks a parent reply. Distinct ids are HMAC-SHA256 of the family (or intake session) id with `POSTHOG_ID_SALT`. Group type `family` uses that hash; Linq group chats also set group type `group_chat` to the hashed chat id. No phone numbers, names, or message text.

The listing script is `scripts/posthog-ops-alerts.sh`. Create the alerts in PostHog Insights → Alerts, destination Slack `#ops`.

## Env vars

| Variable | Purpose | Default |
| --- | --- | --- |
| `NEXT_PUBLIC_POSTHOG_KEY` | Product-events project (same key as the browser) | unset → no product events |
| `POSTHOG_PROJECT_API_KEY` | `$exception` + `$ai_generation` project (may be the same project) | unset → no error tracking / LLM trace |
| `POSTHOG_HOST` / `NEXT_PUBLIC_POSTHOG_HOST` | Region host | `https://us.i.posthog.com` |
| `POSTHOG_PERSONAL_API_KEY` | Daily #ops Errors section (HogQL over `$exception`). Same key flag sync uses | unset → the line reads `Errors: not_configured` |
| `POSTHOG_PROJECT_ID` | PostHog project for that query and the issue links | `486181` |
| `POSTHOG_API_HOST` | API origin for the Errors query, when it differs from the ingest host | derived from `POSTHOG_HOST` |
| `POSTHOG_ID_SALT` | HMAC key for family / group-chat ids | unset → launch events skipped |
| `POSTHOG_PRODUCT_EVENTS_ENABLED` | Launch product events | off (must be exactly `true`) |
| `POSTHOG_ERROR_TRACKING_ENABLED` | `$exception` + `send_failed` / `message_unanswered` / `turn_failed` / `registration_run_failed` | off (must be exactly `true`) |
| `POSTHOG_OPS_ALERTS_ENABLED` | PostHog insight alerts are the paging path; the daily `#ops` Slack post still runs until Barton retires it | off (must be exactly `true`) |
| `POSTHOG_UNANSWERED_AFTER_MINUTES` | Inbound with no `sms_turn_answered` after this many minutes | `15` |

## Product events

Keyed on HMAC(family id). Pre-family intake steps use HMAC(session id) until a family exists.

The inbound canary household (the family that holds the configured probe number) is tagged `canary: true` on the event. When the distinct id is that family's hash, the same capture sets the person property `canary` to boolean `true`. The tag is decided from that number's blind index, never from message text. Door-level `inbound_routed` events for the probe (`outcome` `handed_off_canary`) carry the event property only — their distinct id is the shared door, so they do not set a person property.

In PostHog, Settings → Project → Filter out internal and test users. Each entry describes traffic to **keep**, so add both of these with operator **is not** (`is_not`), value boolean `true`:

- Person property `canary`
- Event property `canary`

Do not use `equals true`. That keeps only the probe and hides everyone else. Turn the filter on for existing insights after adding it. SQL insights do not read this list.

### `message_inbound` / `message_outbound`

Fired at the `channel_messages` insert (inbound hand-off, intake ledger, conversation reply, loop dispatch, claimed-group send). Not from parsing text.

| Property | Values |
| --- | --- |
| `channel` | `imessage` / `sms` / `group` / `email` |
| `is_group` | boolean |
| `family_count` | families currently in that Linq group (`1` on 1:1) |
| `media_type` | `none` / `image` / `video` / `audio` / `file` / `mixed` |
| `reply_ms` | outbound: ms since the inbound this reply answers. inbound: omitted. unanswered error: age of the inbound. Named `reply_ms` because `buildEvent` drops keys containing `lat` (latitude). |

### `task_completed`

Fired when the state change is committed (DB write).

| Property | Values |
| --- | --- |
| `type` | `registration` / `carpool` / `calendar_change` / `rsvp` / `reminder` / `email_action` |
| `source` | `parent_report` / `browser_use` / `plan` / `assisted` / `group` / `cron` / `email` / `worker` |

### `group_chat_created` / `group_chat_member_added`

| Property | Values |
| --- | --- |
| `family_count` | live families in the chat after the write |

### `onboarding_step`

Each intake `saveSession` that commits a new state (`awaiting_details`, `awaiting_place`, `awaiting_ages`, `awaiting_follow_up`, `awaiting_watch_reply`, `awaiting_clarify`, `awaiting_ladder`, `awaiting_cold_start`, `complete`, `stopped`, `superseded`).

| Property | Values |
| --- | --- |
| `step` | the committed intake state |

### `onboarding_completed`

Intake session state becomes `complete`.

### `family_signed_up`

`provisionFromIntake` committed a families row.

### `signup_run_finished`

VIL-871. Gated by `SIGNUP_RUN_RECORD_ENABLED` (env-only, exact `true`). One event per signup run of either lane, sent by the minute `/api/cron/signup-plans` cron once the run has ended: from its end row, or 15 minutes after its last row with nothing still running. A run handed to the parent waits an hour for a booking email first. The event is built from the run's `authorized_signup_step` audit rows, never from a model's words. It carries a uuid made from the run, and the time the run ended, so a send repeated after a process died is one event in PostHog. Every value is a code, a host, a number or a boolean: no name, email, phone, date of birth, card number, link or live view.

| Property | Values |
| --- | --- |
| `lane` | `one_shot` / `plan` |
| `mode` | plan: `auto` / `assisted` / `parent`, as the run recorded it. One-shot: `sandbox` / `browser_use` / `connector`, or `unknown` when no row says |
| `provider_host` | the registration site's host. `redacted` when it is not a plain host name |
| `provider_hint` | the platform the host names (`activenet`, `perfectmind`, ...); absent when it names none |
| `vendor` | `activenet` / `xplor_perfectmind` / `other` |
| `city` | the municipality slug the site is for, or `other` |
| `outcome` | the run's own ending code (`completed`, `reached_checkout`, `needs_human`, `error`, `sweep_died`, ...) |
| `stop_reason` | the run's detail code (`none`, `payment_off`, `page_error`, ...) |
| `last_stage` | `claimed` / `started` / `queued` / `filled` / `checkout` / `cart_check` / `spending_cap` / `final_total` / `payment` / `confirmed` |
| `result` | `confirmed` / `waitlisted` / `full` / `handed_to_parent` / `finished_by_parent` / `failed` / `cancelled` |
| `failure_reason` | for a handed, finished-by-parent or failed result: `sign_in` / `captcha_handoff` / `payment` / `timeout` / `page_changed` / `other` |
| `minutes` | from the run's first row to its end, to 0.1 |
| `browser_cost_usd` | Browser Use cost from the run's own rows; absent when none was recorded |
| `payment_path` | `link` / `saved_card` / `takeover` / `free` / `none` |
| `parent_told` | whether the parent got a text about how the run ended |
| `open_to_submit_seconds` | plan lane: from the registration open to the payment submit; absent otherwise |

A value that is not a code arrives as `unclassified`. The same flag posts a weekly line to Slack `#ops` from `/api/cron/ops-daily`, once per week (Monday 00:00 UTC to Monday 00:00 UTC): attempts to confirmed overall, then by platform (`provider_hint`), city, vendor and mode, plus runs the parent finished and cancelled runs. Ids and codes only.

## Error events

Gated by `POSTHOG_ERROR_TRACKING_ENABLED`. Each also records a redacted `$exception` (class + frames, no message). An agent failure's type and fingerprint are `AgentError_<lane>_<reason>` and its value is `<lane>/<reason>` (`coach/apology_sent`), so a Slack issue title names the cause. Generic exceptions stay `type: redacted`.

| Event | When | Properties |
| --- | --- | --- |
| `send_failed` | Linq send error committed on the ledger | `channel`, `is_group`, `reason` (Linq code) |
| `message_unanswered` | inbound `reply` with no `sms_turn_answered` after N minutes (`/api/cron/unanswered`) | `channel`, `is_group`, `reply_ms` |
| `turn_failed` | agent turn threw or the model could not write, so nothing was sent | `reason` |
| `registration_run_failed` | Browser Use signup / plan / assisted run ended `error` | `provider_domain`, `stage`, `source` (`signup` / `plan` / `assisted`) |

`$exception` is also captured from `captureSafeException` (API / cron / webhook / worker / agent) when the same flag is on.

## Slack `#ops` alerts to create

Destination: Slack `#ops`. Create these as PostHog insight alerts (Trends, unique event count unless noted). Keep the existing daily `#ops` post (`/api/cron/ops-daily`); `POSTHOG_OPS_ALERTS_ENABLED` does not skip it.

1. **send_failed > 0 in 15m** — event `send_failed`, last 15 minutes, total count > 0.
2. **message_unanswered > 0** — event `message_unanswered`, last 15 minutes, total count > 0.
3. **turn_failed spike** — event `turn_failed`, last 15 minutes vs the prior 15 minutes, alert when the current window is ≥ 3 and ≥ 3× the previous window.
4. **registration_run_failed > 0** — event `registration_run_failed`, last 15 minutes, total count > 0.

## Dashboard definitions

Exact recipes for the launch dashboard. Use the **product** project (`NEXT_PUBLIC_POSTHOG_KEY`). Breakdowns and counts use the hashed `distinct_id` (the family). Filter test families out in PostHog if a hashed exclusion list is maintained there; this repo never sends phone numbers.

### Weekly active families

Any family with `message_inbound` in the week.

- Insight: **Trends**
- Series: unique users (`distinct_id`) who performed `message_inbound`
- Interval: **week**
- Formula: none — the unique-user count **is** weekly active families

### 4-week retention

Of families with `message_inbound` in week 0, the share who also had `message_inbound` in week 4.

- Insight: **Retention**
- Start event: `message_inbound`
- Return event: `message_inbound`
- Period: **week**
- Look at column **Week 4**

### 8-week retention

Same as 4-week retention; read column **Week 8**.

### Things done per family per week

- Insight: **Trends**, interval **week**
- Series A: total count of `task_completed`
- Series B: unique users who performed `message_inbound` (weekly active families)
- Formula: `A / B`
- This is things done per weekly-active family per week. `task_completed.type` can be a breakdown (`registration`, `carpool`, `calendar_change`, `rsvp`, `reminder`, `email_action`).

### Count of multi-family groups

Linq chats with more than one Hale family.

- Insight: **Trends**
- Series: unique groups, group type **`group_chat`**
- Events: `group_chat_created` **or** `group_chat_member_added`
- Filter: `family_count >= 2`
- Interval: **all time** (or week, for new multi-family groups that week)

The unique `group_chat` group count under that filter is the count of multi-family groups.
