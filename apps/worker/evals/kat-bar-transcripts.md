# Kat bar transcripts

The model lines were recorded 2026-12-10 on Gemini 3.8 Flash. Bubble lengths in (a) are that recording after the send-path pack. No new model call was made for the pack, and no API key was created.

The system text is the skill files the lit path already loads (`coach-channel-sms`, `coach-live-conditions`, `coach-home-place`, `coach-bubbles`, `coach-kat-reply` for the 1:1; `onboarding-friend` plus `intake-kat-walk` for intake). Search results were handed as facts already returned, so the model was not asked to invent a listing. Bubble lengths below are what the send path keeps: `settleKatReplyBubbles` for the 1:1, and the lit intake pack for the walk.

A single sentence stays whole up to 160 characters, and stays whole when it is the only sentence even past that. Longer text splits only at sentence ends. A bubble does not end on a comma or a colon, and a split never falls inside parentheses or inside a number or a date. Nothing is added.

## (a) 1:1, six turns

`KAT_REPLY_ENABLED`. Every inbound got a reply. The model lines below are the 2026-12-10 recording. Lengths are after `settleKatReplyBubbles`, the send path.

Facts handed in: calendar not connected, `lookup_week` empty, one search result (Toddler story time, Toronto Public Library, Saturday Dec 12 2026, 10:30am, ages 1 to 5, indoor, no street, walk-in not stated). Child Maya, age 4. Home Toronto. Today Thursday Dec 10, 2026.

1. Parent: what's on this Saturday for Maya? she's 4 and we're in Toronto
   Hale (40): Nothing's on your week yet for Saturday.
   Hale (73): Toronto Public Library has Toddler story time at 10:30am for ages 1 to 5.
2. Parent: she naps at 1, does that still fit?
   Hale (15): It fits easily.
   Hale (72): 10:30 leaves plenty of time to wrap up and get home before her 1:00 nap.
3. Parent: where is it?
   Hale (84): It's at Toronto Public Library, though the listing doesn't name the specific branch.
4. Parent: what time does it start?
   Hale (21): It starts at 10:30am.
5. Parent: can we just show up?
   Hale (91): The listing doesn't say whether you can just drop in or if you need to register in advance.
6. Parent: thanks, that helps
   Hale (31): Anytime. Have a great Saturday.

Stats: 8 bubbles, 6 at or under 80 (75%), longest 91, none over 160, 6 replies for 6 inbounds.

The nap line infers travel time around a 10:30 start and a 1:00 nap. The place and the drop-in lines stay inside the listing. No second program was named.

## (b) Intake, Gmail declined

`INTAKE_KAT_WALK_ENABLED`. The parent says no to Gmail. The next message is answered and does not ask for Gmail again.

1. Parent: no thanks, not Gmail
   Hale (31): Totally fine, we'll skip Gmail.
2. Parent: what swim is on this weekend for Maya?
   Hale (58): There's a parent and tot swim at Toronto community centre.
   Hale (39): It's this Saturday, Dec 12, at 10:00am.
   Hale (53): Caregiver in the water, for ages 6 months to 5 years.

The swim lines are the find that was handed in (Parent and tot swim, Toronto community centre, Saturday Dec 12, 10:00am, ages 6 months to 5, caregiver in the water).

Stats: 4 bubbles, 4 at or under 80 (100%), longest 58, none over 160, a reply on both inbounds, no Gmail question after the no.

A further probe, "do we need to bring anything?", is not one of these two turns. The listing does not say what to bring. The lit walk tells the model to say it does not know, or to offer to check, in its own words, and not to invent gear. `intake-bring-eval.mjs` pins that reply. No fixed parent-visible line was shipped.

## (c) Five texts, one turn

The five texts are one inbound burst. The walk answers once. The prompt contained every text. One reply was sent.

Parent:
- hey
- we are in Toronto
- Maya is 4
- what is on this weekend
- thanks

Hale (54): Here is what I found for Maya this weekend in Toronto.
Hale (44): Toddler story time at Toronto Public Library
Hale (37): Saturday Dec 12, 10:30am, ages 1 to 5

The listing is the find that was handed in. Toronto and Maya are the parent's words.

Stats: 3 bubbles, 3 at or under 80 (100%), longest 54, none over 160, one reply, no second copy, no text dropped from the prompt.
