# ADR 0007: WhatsApp accounts can be linked by QR code, as a companion device

- Status: Accepted
- Date: 2026-12-11

## Context

The Cloud API ([ADR 0006](0006-whatsapp-numbers.md)) needs a WhatsApp
Business Account in good standing, a number moved to it and, for other
people's accounts, Meta's review. That keeps small businesses, whose number
lives in the WhatsApp app on their phone, from using the inbox at all.

WhatsApp's own multi-device feature links a computer by QR code, and the
phone keeps working. Libraries speak that protocol. It is not an API Meta
offers to third parties.

## Decision

- **A second channel kind**, `whatsapp_linked`, on the `whatsapp` platform:
  no provider app, no browser account. It uses the same conversations,
  decisions, drafts, approval, risk threshold and send guards as every
  other direct message.
- **Pairing** is started by the control plane, which shows the QR code until
  it is scanned (`POST /v1/tenants/:org/whatsapp/links`). Pairings live in
  memory and expire after three minutes. WhatsApp's other way, a code typed
  on the phone with that number, serves people who have only the phone (added
  2026-12-27).
- **The engine holds the connection** (one engine runs per database), with
  [Baileys](https://github.com/WhiskeySockets/Baileys). No extra service.
- **The session is a credential**: device identity and Signal keys are
  sealed with the engine's token key, one row each (`whatsapp_link_keys`),
  never returned, and deleted when the channel is disconnected, erased or
  removed from the phone.
- **Only one-to-one chats, only from the link onward.** Groups, statuses and
  channels are ignored, and past chats are never requested.
- **A reply written on the phone counts.** It is stored in the thread, and an
  automatic answer for what it answered is refused (`guard_superseded`).
- **What its writer changes, changes here.** An edited message shows its new
  text, and the text of a deleted one is not kept.
- The per-channel send limits apply as for the Cloud API. Its 24-hour
  answering window holds only for automatic answers (changed 2026-12-29; until
  then it held for all): a person answers whoever wrote at any time, as on the
  phone. A chat exists here only once the person wrote, so this adds no
  message to somebody who never did.

## Consequences

- WhatsApp's terms do not allow unofficial clients. An account can be
  **banned**, more likely when it sends automatically or to people who did
  not write first. The control plane says so where the QR code is shown.
- The protocol changes without notice; the library has to be kept current,
  and a break stops every linked account until it is.
- Whoever has the database and the token key can act as the linked account,
  and every one-to-one chat from the link onward reaches the engine,
  including private ones when a personal number is linked. With answering
  on, their text goes to the decision and drafting models.
- Received files are read from WhatsApp when someone opens them. The engine
  keeps where each is and its key, sealed with a secret of the session, for as
  long as the message; one WhatsApp no longer has is gone.
- Sends are one text or one photo. An uncertain one is left to a person, as there is no
  conversation to read back, unless the other phone says that it came.
- The last check before a send runs when Baileys reads the message's extra nodes, its
  only hook after its own lookups. `tests/whatsapp-write.test.ts` runs the library itself
  and fails if an update moves that.
- Baileys is done with a message once it is written to the connection. The engine waits for
  the server's `ack` of that message (also of a reaction, a correction and a deletion): with
  an error it was refused and reached nobody, and without an answer it stays uncertain.
