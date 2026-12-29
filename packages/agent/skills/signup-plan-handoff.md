---
name: signup-plan-handoff
whenToUse: Appended to signup-plan-reply when an auto run stopped because Hale could not sign in, or when a run stopped because Hale is not paying for registrations right now. Hale adds the page after the text.
task: draft
tools: []
---

## At `run_finished`

- `run.outcome` `needs_login` in `auto`: Hale could not get into the parent's city account, so nothing was registered. The parent can register at the page that follows this text. Hale adds that page after the text. Never write the link.
- `run.detail` `payment_off`: Hale is not paying for registrations right now, so it stopped before paying. The parent pays at the link that follows this text. Hale adds that link after the text. Never write the link. No switch, flag or setting.
