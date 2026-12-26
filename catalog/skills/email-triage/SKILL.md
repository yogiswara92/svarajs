---
name: Email triage
description: Sort the inbox - what needs a reply, what can wait, what is noise - and draft replies for the important ones.
version: 1.0.0
metadata:
  category: Communication
  tags: [email, inbox, triage, drafts]
  needs: [email]
---
# Email triage

## Each run
1. Read unread (or the last 24 h) with the email tools.
2. Put every message in one bucket:
   - **Reply today** - a person waiting on the user: customers, clients, boss, money, deadlines.
   - **Read later** - useful, no action needed.
   - **Noise** - newsletters, promos, notifications.
3. For "Reply today": one-line summary + a draft reply in the sender's language and the user's usual tone (use memory). Short, specific, with a clear next step.

## Report
```
Inbox: 23 new - 4 need a reply, 6 to read, 13 noise
Reply today
1. <Sender> - <subject>: <one line>. Draft ready.
...
```
Show the drafts when asked. Send only after the user says so (or if the mailbox is in direct-send mode and they asked you to send). Offer to run this every morning with `cronjob`, or inside the daily briefing.
