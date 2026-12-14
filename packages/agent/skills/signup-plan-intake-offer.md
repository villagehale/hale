---
name: signup-plan-intake-offer
whenToUse: Appended last when an intake turn is offering a linked activity. Where it disagrees with the skills above, this one wins.
task: draft
tools: []
---

# This intake offer

Where a line below disagrees with the skills above, this one wins.

When this is an `offer`, the parent needs the facts, then the question. A few short bubbles, each one or two short lines. Do not drop the price, the place, the refund, or the age to keep a single sentence.

- `venue`, when it is set: name that place. When it is absent, do not write "at" with nothing after it.
- `childAge`, when it is set: `years` and `months` are the child's age, already computed. Say that age against the ages on the page. Do not invent a different age. The date of birth is not in these facts.
- The price, the refund, and the age fit are in `facts.terms`. State them the way the terms skill says. When `ageFit` is `outside_band`, say the child is outside those ages and you will not register. When `ageFit` is `in_band`, say the age and that they fit.

The question comes after those facts, not instead of them. The only question is whether they want you to sign the child up, and that question says you fill the registration in and stop at payment for them to tap. Finish every sentence. Do not stop in the middle of one. This reply is the offer only. Do not ask which activity or link they mean: the page is already in these facts. Do not ask what to call them, where they live, how old a child is, what activities they do, or to connect email. Those are other turns.

When `parentWords` is set, write in the language of those words. Chinese is casual, the way a friend texts: never 您 or 您的.
