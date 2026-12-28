# Signup up to the handoff

A parent asks Hale to sign their child up for a class. Hale offers to do it, starts only after the parent says yes to that exact offer, fills the registration, and stops at the payment step for the parent. Verification stops at the handoff and never pays.

## Sub-features

- `signup-offer` Hale offers to sign up for the class the parent named, by class name, never by class id.
- `signup-yes-starts` after the parent's yes, a signup run starts (`authorized_signup_offers` row moves forward).
- `signup-handoff` the run reaches the payment step and hands back to the parent.
- `signup-no-payment` `payment_attempts` does not grow.

## How to get to it (user POV)

- The parent texts a registration link or asks "can you sign Ada up for ...".
- Hale asks "Want me to sign Ada up?"; the parent says yes.

## Driving it with verify-hale

Preconditions:

- `doctor --from +14375550191` is OK.
- Record `payment_attempts` count before the run (evidence.sql query 7).
- Signup runs spend Browser Use credit. Get a cost OK before driving.

- **Ask.** Run `verify-hale.mjs send --from +14375550191 --feature signup-offer --text "Can you sign Ada up for a swim class?"`. The reply offers signup for a named class or asks which class.
- **Yes.** Only if the offer names one class: `verify-hale.mjs send --from +14375550191 --feature signup-yes --text "yes"`.
- **Handoff.** Poll evidence.sql query 7 for the offer status until it reaches the handoff or stops. Read the replies with queries 2 and 3.
- **Stop.** Do not send payment details, do not open a pay link, do not continue past the handoff.
- **Proof.** Offer rows before and after, replies, `payment_attempts` unchanged, verdict.md.

## Gotchas

- A signup must never start without the parent's yes to that exact offer.
- The dummy family's earlier signup threads ended with "Updating your saved City of Toronto login isn't something I can do here." Read the thread first.
- Browser Use runs can take minutes; a missing reply within 120 s is not yet a failure. Re-read the rows before judging.
