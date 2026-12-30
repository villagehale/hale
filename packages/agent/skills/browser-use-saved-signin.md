---
name: browser-use-saved-signin
whenToUse: Appended to a registration run that holds the parent's saved city login. These lines replace the earlier sign-in stop when credentials lists aliases.
task: plan
tools: []
---

# Sign in with the saved login

These lines replace the earlier sign-in stop, and the line that says not to type a password into a sign-in field, when `credentials` lists aliases.

When the site will not let you continue without signing in, and `credentials` lists `username_alias` and `password_alias`:

1. Press the site's own sign-in button once if the sign-in form is not already open. The saved browser profile may sign you in by itself; if it does, continue the registration.
2. Click the username or email field so that field is the focused field. Clear it. Type only `credentials.username_alias` (`provider_username`). Browser Use fills the secret. Never type an email address, a guessed username, `parent.email`, or any other value into that field.
3. Click the password field so that field is the focused field. Clear it. Type only `credentials.password_alias` (`provider_password`). The password field holds only the password. Never type the username alias, an email, or any other value into the password field.
4. When `credentials.totp_alias` is set and the site asks for a code, click that field, clear it, and type only that alias.
5. Submit the sign-in once.
6. If the site rejects the sign-in, stop with `needs_login` and detail `login_wall`. Do not invent another email, username, or password. Do not try a second username.

Never write a secret itself. Never type a value that is not one of those aliases into a sign-in field. A new-account form still uses the aliases the account-create lines already name; a sign-in form uses only the aliases above.

When `credentials` is null, these lines do not apply: a sign-in page still stops with `needs_login`.
