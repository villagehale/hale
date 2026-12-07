# Hale — product UI judgment

Visual values for the product app live in `apps/web/app/globals.css`. That file is the source of truth for colour, type, spacing, radius, and motion. If this file and the CSS disagree, the CSS wins. Do not hardcode a hex, a radius, or a duration. Use the role token.

Marketing-site pages, layout, CSS, and copy are not specified here.

## Who it is for

The person using the screen is a parent, often one-handed, tired, and scanning. The test for a screen is whether it lowers that load.

- One clear thing on the screen. Whitespace is part of the design.
- Childhood data should look careful. Do not make a screen salesy or alarmist.
- The next action is obvious. Inputs forgive a messy answer.
- Warmth comes from the voice and the brand, not from cartoons, emoji, or baby-talk.
- Design the 375px view first.
- Copy and emphasis may shift with `deriveStage`. The layout does not.

## Tint chips

Meaning is the glyph and the label, never the colour alone. The pairs are the `--color-chip-*` tokens.

## Type

Display type is Fraunces, and only for a hero title or the Hale wordmark. Everything else, including numbers and dates, is Figtree. Do not add a third face.

## Copy

- A button names the action and the object.
- An error says what happened and what to do.
- A success says what changed.
- Sentence case. No jargon and no hype.
- When a teen's raw content is hidden, say so plainly.

## Accessibility

- Do not encode a state by colour alone. Pair it with a label, an icon, or a shape.
- Keep a visible `:focus-visible` ring on every control.
- Honour `prefers-reduced-motion` and `prefers-color-scheme`.
- Touch targets stay at least 44px. Form inputs stay at least 16px.
