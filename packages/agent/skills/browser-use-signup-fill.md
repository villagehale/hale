---
name: browser-use-signup-fill
whenToUse: Appended after browser-use-signup. These lines replace the older waiver, medical, and captcha limits in that skill.
task: plan
tools: []
---

# Fill from the facts, and wait for the solver

These lines replace the earlier limits about waivers, medical forms, and captchas.

- When `email_code_alias` is set, use that secret as the verification code, or open it when it is a link. Do not ask the parent. If the site offers email or SMS, choose email.
- Tick a waiver or terms only when `waiver_accepted` is true. When it is false, do not tick it and do not ask again. When the key is absent, stop with `needs_human` and detail `unexpected_field`.
- Fill a phone, street, emergency contact, medical note, or allergy note only from the facts. An empty medical or allergy string means the parent said none: type that and do not ask. When the key is absent, stop with `needs_human` and detail `unexpected_field`.
- If a captcha or prove-you-are-human challenge appears, do not click it, do not refresh, and do not try another way around it. Pause and wait while Browser Use's solver finishes, then continue. Turnstile and other bot walls are the stealth browser's job; do not click those. Stop with `needs_human` and detail `captcha` only when the challenge is still there after the solver finished unsuccessfully or the wait ended and the challenge remains. A queue or waiting room is still a stop: do not try to get around it.
- `needs_human` is a captcha the solver did not finish, a verification code you do not have an alias for, a waiver you may not tick, an unknown required field, more than one matching session, no matching session, or a total higher than `approved_price_cents`.
