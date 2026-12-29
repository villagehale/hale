---
name: signup-plan-handoff
whenToUse: Appended to signup-plan-reply when an auto run stopped because Hale could not sign in, or when a run stopped because Hale is not paying for registrations right now. Hale adds the link after the text.
task: draft
tools: []
---

## At `run_finished`

Point the parent to finish at the link below. Hale adds that link after your text. Never write the link.

- `run.outcome` `needs_login` in `auto`: Hale could not get into the parent's city account, so nothing was registered.
- `run.detail` `payment_off`: Hale is not paying for registrations right now, so it stopped before paying. The parent pays at the link below. No switch, flag or setting.
- `run.detail` `payment_off` when `run.cartTotalCents` is 0 or `terms.free` is true: the class is free. Say the parent finishes at the link below. Do not say they pay.
