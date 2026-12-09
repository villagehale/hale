# Payment handoff — iPhone checklist

Preview review only. Do not merge on this list. Barton marks each box on a real iPhone after the Preview deploy.

Flags for that Preview:

- `PAYMENT_HANDOFF_PAGE_ENABLED` exact `true` — the payment page.
- `BROWSER_USE_PHONE_VIEWPORT` exact `true` — the takeover frame uses `fit=1&ui=false`.
- `BROWSER_USE_SIGNUP_PAYMENT_ENABLED` stays unset. This page does not turn it on, and the phone must not show a Hale card form.

Layout stubs, for the five states and the takeover frame, while the page flag is on and the deployment is Preview:

- `/l/preview/ready`
- `/l/preview/paying`
- `/l/preview/paid`
- `/l/preview/expired`
- `/l/preview/full`
- `/l/preview/takeover`

The checks below need a real `/l/<code>` whose run is stopped on a provider payment page, plus one takeover link for each of sign-in, code, passkey, and captcha. The stubs have no provider form, so they cannot pass the keyboard, autofill, or 3-D Secure checks.

Phone: Safari, not an in-app browser. Width about 390. Hold the phone in portrait.

## Soft keyboard in the iframe

1. Open a real payment link and tap the pay button so the live view fills the screen.
2. Tap a text field inside the provider page (name or card).
3. Watch the keyboard and the field.

Pass when the keyboard opens, the field stays visible above it, and the Hale Help and Leave controls are still reachable. Fail when the keyboard covers the field, the iframe does not scroll to it, or the page behind the iframe scrolls instead.

Pass: [ ]

Fail: [ ]

Notes:

## Numeric keypad for card and postal fields

1. On the same payment page, tap the card number field.
2. Tap the postal or ZIP field.

Pass when the card field offers the numeric keypad (or the card keypad) and the postal field offers a keypad that can enter the postal code. Fail when either field opens the full alphabet keyboard and will not switch, or when the keypad is clipped by the iframe.

Pass: [ ]

Fail: [ ]

Notes:

## Pinch and auto-zoom on focus

1. Pinch the provider page inside the iframe.
2. Tap a field, then dismiss the keyboard.
3. Pinch again after the field blurs.

Pass when pinch zoom works inside the iframe, a focused field may zoom on its own and then returns when you leave it, and the Hale page does not lock the scale. Fail when pinch does nothing, the page stays zoomed after blur, or a focus zoom makes the pay button unreachable.

Pass: [ ]

Fail: [ ]

Notes:

## Autofill and Apple Pay

1. Tap the card field and use the Safari card autofill suggestion, if one is offered.
2. If the provider page shows Apple Pay, tap it and complete or cancel the sheet.

Pass when autofill can fill the provider fields, and Apple Pay either completes inside the iframe or explains that the provider page cannot take it. Fail when autofill is offered and then dropped, the Apple Pay sheet never appears on a page that shows the button, or Hale shows its own card form.

Pass: [ ]

Fail: [ ]

Notes:

## 3-D Secure redirect inside the iframe

1. Pay with a card the bank will challenge.
2. Complete the bank's check inside the iframe. Do not expect Safari to leave Hale's page unless the bank forces it.

Pass when the bank page appears inside the live view, the challenge can be finished, and the provider page returns to a confirmation or a clear failure. Fail when the iframe goes blank, the challenge opens and cannot be dismissed, or the Hale tab navigates away and loses the link.

Pass: [ ]

Fail: [ ]

Notes:

## A passkey prompt

1. Open a takeover link whose step is a passkey, with `BROWSER_USE_PHONE_VIEWPORT` on.
2. Tap the provider's passkey or security-key button inside the frame.

Pass when the iPhone passkey sheet appears and can be completed or cancelled, and the frame is still there afterward. Fail when the sheet never appears, it appears behind the iframe, or cancelling it leaves the frame blank.

Pass: [ ]

Fail: [ ]

Notes:

## Takeover link — sign-in

1. Open a `/l/<code>` card whose step is sign-in, with the phone viewport flag on.
2. Tap through until the provider's sign-in page fills the frame.
3. Sign in, then tap I'm done.

Pass when the frame fills the phone, the provider page is usable, and I'm done returns to Hale's confirmation. Fail when the frame is a small box in a tall page, Browser Use's own toolbar covers the form, or I'm done does nothing.

Pass: [ ]

Fail: [ ]

Notes:

## Takeover link — code

1. Open a card whose step is a one-time code.
2. Bring up the code from the provider's text or email.
3. Type it in the frame and tap I'm done.

Pass when the code field accepts the digits and the keyboard does not hide it. Fail when the field cannot be typed in, or the code is visible in a link preview before the page is opened.

Pass: [ ]

Fail: [ ]

Notes:

## Takeover link — passkey

Same phone and flag as the passkey prompt above. This box is the whole link, not only the sheet.

1. Open the passkey card.
2. Finish or cancel the prompt.
3. Tap I'm done.

Pass when the link opens the phone frame and I'm done is available after the prompt. Fail when the link opens the old desktop frame, or the prompt traps the page.

Pass: [ ]

Fail: [ ]

Notes:

## Takeover link — captcha

1. Open a card whose step is a captcha.
2. Solve the provider's check inside the frame.
3. Tap I'm done.

Pass when the captcha can be solved with a finger and the frame does not reload underneath it. Fail when the challenge is too small to use, reloads on pinch, or I'm done is covered by it.

Pass: [ ]

Fail: [ ]

Notes:
