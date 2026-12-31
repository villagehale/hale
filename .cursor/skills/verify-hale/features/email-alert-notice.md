# Email alert notice

When a family-related email arrives in a connected inbox, Hale texts the parent a notice about it. Emails that are not about the family or kids get no notice.

## Sub-features

- `email-alert-kid` sends a notice for a family or kid email. VIL-977 item 1.
- `email-alert-adult` sends nothing for an adult-only email.
- `email-alert-not-held` a new family-related notice is not left held. VIL-977 item 11.

## How to get to it (user POV)

- A school, class, or activity provider emails the parent's connected inbox, and Hale texts a notice.

## Driving it with verify-hale

Preconditions:

- The dummy family has a connected email inbox that a verification run may deliver to. As of Dec 28 2026 the probe dummy has no such inbox set up for verification, so this journey is mapped, not driven.

- **Observe.** Run evidence.sql query 8 for the family, and queries 2 and 3 for the notice text. A notice exists as an `email_alert_offers` row linked to a `channel_message_id`, and the assistant text names the email's subject.
- **Drive.** Deliver one known family email to the connected test inbox through the existing email path, then wait for the notice. Do not resend old held alerts.
- **Proof.** The offer row, the outbound channel_messages row, messages.content of the notice, and verdict.md.

## Gotchas

- SMS cannot trigger an email alert. Do not count a coach reply as an email notice.
- Old held alerts are intentionally not resent (Barton). Judge only notices created after the fix.
