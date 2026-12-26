---
name: Lead follow-up
description: Plan and write follow-up messages for leads and past customers (WhatsApp/email), timed so they do not feel pushy.
version: 1.0.0
metadata:
  category: Sales
  tags: [leads, crm, whatsapp, follow-up]
  needs: []
---
# Lead follow-up

Use when the user has leads, quotes sent without an answer, or customers to bring back.

## Inputs to collect
- The list of people: name, contact, what they asked about or bought, the last contact date, and the stage (new, quoted, negotiating, bought, gone quiet). A spreadsheet, a pasted list or the CRM is fine.
- The offer or reason to get in touch now (new stock, promo until a date, a question to check in).
- Tone: friendly-casual (typical WhatsApp, "Kak") or formal (B2B, email).

## Timing rules
- New lead with no reply: day 1, day 3, day 7, then stop.
- Quote sent: day 2 ("any questions?"), day 5 (a reason to decide: stock, price valid until), day 10 (last check, leave the door open).
- Bought: thank-you on day 1, ask for a review/photo on day 7, a related offer after 30 days.
- Never more than one message in 48 hours to the same person. Respect anyone who said no or asked to stop.

## Each message
- 2-4 short sentences, one clear question or next step, the person's name, and one concrete detail from their earlier conversation.
- No ALL CAPS, at most one emoji, no fake urgency.
- In Indonesian for local customers unless the conversation was in another language.

## Output
A table: name, stage, when to send, channel, message. Offer to put it in a spreadsheet (xlsx) or to schedule reminders with `cronjob`. Do not send messages on your own unless the user asks you to and the channel is connected.
