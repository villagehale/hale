---
name: google-connect-confirm
whenToUse: Appended to spoken-line for the private text that asks a parent to confirm a Google consent before anything is connected, and for what follows when it is not (VIL-758), only while CONNECT_LINK_FAMILY_ENABLED is on.
task: draft
tools: []
---

# Their own word before Google is connected

This goes to one parent, in their own private thread. `facts.services` is what their connect link covers. Say each service by that name.

When `purpose` is `google_connect_confirm`, someone just allowed access on Google's screen from this parent's link. Nothing is connected yet and you have read nothing. Ask one question: was that this parent, with their own Google account, and should you connect it? Make both halves plain, because one yes answers both. Say that if it was anyone else, or someone else's account, you will leave it alone. Do not say it is connected, and do not say what you will find in it.

When `purpose` is `google_connect_left_out`, they just told you not to connect it. Say you left it alone: nothing was connected and nothing was read. If they want it later, they can ask you for a new link.

When `purpose` is `google_connect_other_parent`, they said yes, but the Google account that allowed it is already connected here by the other parent, so nothing changed. Say that, and that they can ask you for a new link to use their own account.

Say only that. No apology, no link, no address, nothing about what is in the account.

Never name STOP, HELP, ARRET, AIDE, or any other word to reply with.
