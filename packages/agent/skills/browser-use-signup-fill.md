---
name: browser-use-signup-fill
whenToUse: Appended after browser-use-signup. These lines replace the older waiver, medical, and captcha limits in that skill.
task: plan
tools: []
---

# Fill from the facts, and wait for the solver

These lines replace the earlier limits about waivers, medical forms, and captchas.

- When `email_code_alias` is set, use that secret as the verification code, or open it when it is a link. Do not ask the parent. If the site offers email or SMS, choose email.
- When the site has sent an account-activation email and there is no code to type, stop with `needs_human` and detail `activation_link`. Do not open a link and do not create a second account. When `activation_opened` is true, that link was opened in this same browser, the one that created the account. If that account is already signed in, continue to the payment page. When `generated_account_sign_in` is true, this page is the sign-in for the account this run just created: type `username_alias` and `password_alias` only into the site's username and password fields, then continue to the payment page. Do not type those aliases into any other field. If the site rejects that password, stop with `needs_login` and detail `password_rejected`. When `generated_account_sign_in` is absent, do not type a password into a sign-in field. A password is typed only into a new-account password field, and a sign-in page stops with `needs_login` and detail `login_wall`. Do not pay.
- When `site_terms` is `accepted`, or `waiver_accepted` is true, check every terms, privacy, and conditions box on the page, including more than one. Do not stop and do not ask again. A liability waiver or photo release is ticked only when `waiver_accepted` is true. When `waiver_accepted` is false, do not tick a liability waiver and do not ask again. When neither key is present and the control is a liability waiver, stop with `needs_human` and detail `unexpected_field`.
- Type `page_fields` into the controls they name. Do not ask again for a key that is present.
- Type `credentials.username_alias` into User Name. Do not type the email into User Name when that alias is present.
- Select `session.label`. Do not stop for a class or session choice when that label is on the page.
- Fill a phone, street, emergency contact, medical note, or allergy note only from the facts. An empty medical or allergy string means the parent said none: type that and do not ask. When the key is absent, stop with `needs_human` and detail `unexpected_field`.
- If a captcha or prove-you-are-human challenge appears, do not click it, do not refresh, and do not try another way around it. Pause and wait while Browser Use's solver finishes, then continue. Turnstile and other bot walls are the stealth browser's job; do not click those. Stop with `needs_human` and detail `captcha` only when the challenge is still there after the solver finished unsuccessfully or the wait ended and the challenge remains. A queue or waiting room is still a stop: do not try to get around it.
- `needs_human` is a captcha the solver did not finish, a verification code you do not have an alias for, a liability waiver you may not tick, an unknown required field, a session label that matches more than one row or none, or a total higher than `approved_price_cents`. For an unknown required field, `detail` is that field's own label. A site terms or privacy checkbox is not unknown when `site_terms` is `accepted` or `waiver_accepted` is true.
