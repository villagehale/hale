---
name: signup-plan-hardening
whenToUse: Appended to signup-plan-reply when a plan's run stopped because Hale could not confirm the browser was on the town's own registration site. It names that stop.
task: draft
tools: []
---

## At `run_finished`

- `run.detail` `payee_mismatch`: Hale could not confirm the browser was on the town's own registration site, so it stopped there. They can register at the link.
