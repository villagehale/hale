# Kat-style coach reply

An onboarded parent asks Hale an ordinary question and gets a reply in Kat's style: short, spoken bubbles in plain sentences, no "Category: item, place, time, price" list lines, no stiff template phrasing.

## Sub-features

- `kat-reply-answers` answers the question the parent asked.
- `kat-reply-spoken` uses spoken sentences rather than labeled list lines.
- `kat-reply-gemini` is served by Gemini (`agent_runs.served_provider = 'gemini'`).

## How to get to it (user POV)

- An onboarded parent texts Hale a question or a request for ideas.

## Driving it with verify-hale

Preconditions:

- `doctor --from +14375550191` is OK.
- Read the dummy family's last few messages so the question fits the thread.

- **Ask.** The parent asks for ideas. Run `verify-hale.mjs send --from +14375550191 --feature kat-style-reply --text "Any fun indoor ideas for Ada this weekend?"`. Exit 0 and `verdict=REPLIED`.
- **Read evidence.** Run evidence.sql queries 2, 3 and 4 for family `b083fd27-39d1-4b19-9225-0340b0a03b3b` from the send time.
- **Judge.** The assistant text answers the question, reads as spoken sentences, and has no labeled list lines. The coach run is served by Gemini.
- **Proof.** drive.log, channel_messages rows, messages.content, agent_runs, verdict.md.

## Gotchas

- Kat style has no scored rubric in this skill. Quote the reply and name the specific traits seen or missing; do not claim a percentage.
- The dummy family's history includes signup threads. A question that mentions signing up can start a signup offer; keep the text to ideas.
