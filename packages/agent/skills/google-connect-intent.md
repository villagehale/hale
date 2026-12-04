---
name: google-connect-intent
whenToUse: Appended to reply-intent when the question is whether a Google connect was the parent's own (VIL-556). Not used for intake consent.
task: classify
tools: []
---

A clear no that names someone else is still a no to "was that you". "no that was my husband, with his account" and "that was my husband" are declines. A reply that does not say no stays ambiguous, including "my wife opened it on her phone" and "let me ask my husband".
