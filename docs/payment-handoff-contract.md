# Payment handoff route contract

Backend contract for the parent payment page. The page itself is not this change. These routes are the only surface it codes against.

The page is bearer-auth: the code in `/l/:code` is the credential. Nothing here uses a Hale session. Every response sets `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.

## Flags

| Env | Default | Who reads it |
| --- | --- | --- |
| `PAYMENT_HANDOFF_ENABLED` | off, exact `true` | These routes and the handoff. Anything else, including `true\n`, `TRUE` and `1`, is off. | 
| `PAYMENT_HANDOFF_FAMILIES` | empty, every family | When set, only those family ids. It never turns the flag on. A family off the list is the same as the flag being off. A route looks the family up from the code, then applies the list. |
| `BROWSER_USE_PHONE_VIEWPORT` | off, exact `true` | `POST /live` adds `fit=1` and `ui=false` to the live view. `GET /state` reports it as `phoneViewport`. |
| `PAYMENT_HANDOFF_PAGE_ENABLED` | off | The page only. These routes do not read it. |
| `PAYMENT_SESSION_KEEPALIVE_ENABLED` | off, exact `true` | The minute pass only. While a handoff is `ready` or `paying`, the remote browser refreshes the provider login session. On ActiveNet it answers only the stay-signed-in dialog's Yes button. It never pays and never types card data. |

While `PAYMENT_HANDOFF_ENABLED` is off, or the card's family is off `PAYMENT_HANDOFF_FAMILIES` when that list is set, every route below answers `404` `{ "error": "gone" }`. A takeover card on `POST /live` is unchanged.

`BROWSER_USE_SIGNUP_PAYMENT_ENABLED` is Hale paying with a saved card. It stays off. This handoff never turns it on and never pays.

## Purpose

A payment card is a login link whose `purpose.kind` is `payment`. It has no `takeover` field. The raw `live.browser-use.com` URL is sealed on the card and is not in `GET /state`, not in the link preview, and not in any audit row.

The page at `/l/:code` must not render the password vault for `purpose.kind === 'payment'`.

## Status

`ready`, `paying`, `paid`, `expired`, `full`, `failed`.

- `ready` — the hold is open and the parent has not started. Show the program, the child, the provider, the price when Hale has one, and a start action.
- `paying` — the parent is on the provider's payment page. The live view is full width.
- `paid` — the provider confirmed. Show the confirmation and add-to-calendar when `calendarUrl` is set.
- `expired` — the hold ran out.
- `full` — the section filled.
- `failed` — the provider declined, or the parent stopped it.

`paid`, `expired`, `full` and `failed` do not move again.

## `GET /api/signup/l/:code/state`

No body. Does not return the live view. A link-preview fetch may call this; it still must not receive the live view.

`200`:

```json
{
  "purpose": "payment",
  "status": "ready",
  "program": "Preschool Swim Sat 9:00",
  "child": "Ada",
  "provider": "register.example-rec.test",
  "priceCents": 9800,
  "currency": "cad",
  "holdExpiresAt": "2026-12-09T05:00:00.000Z",
  "confirmationNumber": null,
  "amountCents": null,
  "calendarUrl": null,
  "phoneViewport": false
}
```

| Field | Meaning |
| --- | --- |
| `program` | Session title. `null` when Hale has none. |
| `child` | The child's name from the family row. `null` when there is no child on the handoff. The link preview does not use this field. |
| `provider` | Provider host. |
| `priceCents` | Quoted cart total in cents, when the stop knew one. `null` otherwise. Not a charge. |
| `currency` | `cad`, `usd`, or `null`. `null` means Hale did not read one. Do not guess. |
| `holdExpiresAt` | ISO-8601. When the provider hold ends. |
| `confirmationNumber` | Set when `status` is `paid` and the page or the provider's mail showed one. Otherwise `null`. |
| `amountCents` | Amount the provider confirmed, in cents. `null` until `paid`, and `null` on `paid` when no amount was visible. |
| `calendarUrl` | Absolute `/api/ics/event/:token` URL when `paid` and a family event exists. Otherwise `null`. |
| `phoneViewport` | `true` only when `BROWSER_USE_PHONE_VIEWPORT` is exact `true`. |

`404` `{ "error": "gone" }` when the flag is off, the code is unknown, the card is not a payment card, or the card was consumed.

A payment code past its `expiresAt` still resolves here and returns the stored status, so the page can show `expired` or `paid`. `POST /live` does not.

## `POST /api/signup/l/:code/live`

Existing route. A payment card is served when `PAYMENT_HANDOFF_ENABLED` is on for that card's family. A takeover card is unchanged and still requires `TAKEOVER_LINK_ENABLED`.

`200`:

```json
{ "liveViewUrl": "https://live.browser-use.com/s/…" }
```

When `BROWSER_USE_PHONE_VIEWPORT` is exact `true`, that URL's query is `fit=1` and `ui=false`. The page uses the URL as returned and does not strip those params. When the flag is off, the URL is the pinned live view with no extra query.

Opening the live view moves `ready` to `paying`. A second open while `paying` returns the same URL and does not change the status.

`404` `{ "error": "gone" }` when the flag is off, the code is not an open payment or takeover card, the hold has passed, or the status is `paid`, `expired`, `full` or `failed`.

The live view is never logged and never written to an audit row.

## `POST /api/signup/l/:code/view`

Page-view beacon. No body.

`204` empty. Sets `openedAt` the first time and `engagedAt` every time the card is still open. Idempotent.

`404` `{ "error": "gone" }` on the same conditions as `GET /state`.

The parent has not opened the link until this returns `204`. That is what gates the one nudge and the engaged re-run.

## `POST /api/signup/l/:code/answer`

Page actions. Not a free-text classifier. A parent's SMS is a different lane.

Body:

```json
{ "action": "start" }
```

or

```json
{ "action": "exit" }
```

- `start` moves `ready` to `paying`. `paying` stays `paying`. A terminal status stays.
- `exit` records that the parent left the payment page. The status does not change.

`200` is the same JSON as `GET /state`.

`400` `{ "error": "action" }` when `action` is missing or anything else.

`404` `{ "error": "gone" }` on the same conditions as `GET /state`.

## What the page does not call

Parent replies (`yes`, `paid`, `never mind`, `try again`) are SMS. The page does not send them here. Hale paying with a saved card is not a route on this card.
