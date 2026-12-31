# Onboarding

Onboarding is a new parent's first texts to Hale: Hale learns where the family is and how old the child is, then finds something to do, without stalling on the child's name, without re-asking a place the parent already gave, and without dropping conditions the parent stated.

## Sub-features

- `onboarding-first-text` answers a new parent's first text and asks only for what is missing.
- `onboarding-burst` treats two or three texts sent seconds apart as one turn and answers them together, in order.
- `onboarding-east-end` takes "east end" as a Toronto place and does not ask "Which city are you in?" again. VIL-977 item 3.
- `onboarding-no-name-gate` finds classes once age and area are known, even when the child's name is not given. VIL-977 item 2.
- `onboarding-constraints` keeps stated conditions (not ballet, not too expensive, reachable by transit) in the suggestions, or says which one it could not meet. VIL-977 item 4.

## How to get to it (user POV)

- A new parent texts Hale's number for the first time.
- A parent sends several short texts in a row ("east end", "15 months").
- A parent asks for classes and adds conditions in the same or a later text.

## Driving it with verify-hale

Preconditions:

- A fictional number whose family is either new or listed in `PROD_PROBE_FAMILIES`. As of Dec 28 2026 no fresh-onboarding number is listed, and a fresh number is refused `family_not_probe` once its family row exists, so a multi-turn onboarding journey cannot be driven end to end. Report it as not driven until a fresh dummy family is listed (needs Barton's OK, since it is a Prod env change).
- `doctor` is OK.

- **East end first text.** A new parent texts "east end for a 15 month old". Run `verify-hale.mjs send --from <fresh listed dummy> --feature onboarding-east-end --text "east end for a 15 month old"`. The reply names east end or Toronto east and does not ask which city.
- **Burst.** The parent sends "east end" and then "she's 15 months" within seconds. Run `verify-hale.mjs send --from <fresh listed dummy> --feature onboarding-burst --text "east end" --text "she's 15 months"`. One reply turn covers both texts; no reply answers only the first and ignores the second.
- **No name gate.** After age and area are known, the parent asks "can you find a class for her?". Run `verify-hale.mjs send --from <dummy> --feature onboarding-no-name-gate --text "can you find a class for her?"`. The reply gives at least one real class within two turns and does not stop on asking the child's name.
- **Constraints.** The parent says "dance but not ballet, nothing too expensive, and somewhere we can get to by bus". Run `verify-hale.mjs send --from <dummy> --feature onboarding-constraints --text "dance but not ballet, nothing too expensive, and somewhere we can get to by bus"`. Every suggested class is not ballet, and price and transit are respected, or the reply says which condition it could not meet.
- **Proof.** Save drive.log, the channel_messages rows, messages.content, and agent_runs for the window, plus verdict.md quoting each reply.

## Gotchas

- The probe dummy `+14375550191` is already `sms_active` with a named child (Ada) and a Toronto history, so it cannot show first-text onboarding. A constraint or find text on it still exercises items 2 and 4 for an onboarded family; say so in the verdict.
- Two texts posted back to back may be folded into one turn or answered separately. Record both inbound rows and every reply bubble, and judge order.
- A reply that asks the child's name is a failure for `onboarding-no-name-gate` only when no class is offered; read the whole reply.
