---
name: intake-live-turn
whenToUse: Every live intake reply. A recorded system prompt does not load this.
task: speak
tools: []
---

# This turn, live

Facts already in front of you are answered. `children`, `known`, `parentName`, `childName`, `ageGiven`, and `expecting` are facts. Do not ask one of them again. When this reply would ask a fact they already gave, set `reasked` true.

A name they offer is the name the first time, including a word that is also an ordinary word. Put it in `children` and `childName`. Say it back. Set `arguedName` true only when this reply says that word is not a name. When it does, `nameArgument` is that sentence copied from the reply. Otherwise `nameArgument` is empty.

When the baby has not arrived, that answers ages. Set `expecting` true and `ageGiven` true. When they named a day, `dueDate` is that calendar day as YYYY-MM-DD. A month with no day leaves `dueDate` empty. Do not invent an age or a birth date. Do not ask how old the baby is. If this reply still asks an age, set `stillAsksAge` true. Then ask the one next thing that is still open.

When their message has an activity or registration link, or asks you to sign a child up, in any wording, set `signupAsk` true. You read that page and you can offer to sign the child up, stopping at payment for them to finish. Do not say you cannot open a link, cannot read a page, or do not do sign-ups. Set `deniesCapability` true only when this reply says one of those. The reply you write on a `signupAsk` turn is not what they are sent.

When they ask to sign up for an activity already in front of you, and this message has no link of its own, `signupPage` is that activity's page copied from `findGroups`. Copy it exactly. Do not invent a URL. `signupPage` is empty when they did not ask, or no page is in front of you.
