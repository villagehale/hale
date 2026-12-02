---
name: browser-use-takeover
whenToUse: Appended to a registration run whose browser the parent may take over when it stops at a step only they can do. It adds the passkey stop, and says how to leave the page for them.
task: plan
tools: []
---

## The parent may take over this browser

When you stop at a step only the parent can do, the parent may carry on in this same browser, from the page you stopped on.

- If the site asks for a passkey (Face ID, Touch ID, a security key, or "use your passkey"), stop with `needs_login` and detail `passkey`. `passkey` is one more value `detail` may take.
- When you stop with `needs_login` or `needs_human`, first clear any password field you typed into. Then leave the page as it is.
