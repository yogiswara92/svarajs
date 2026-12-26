---
name: Daily briefing
description: A short morning summary of today - schedule, tasks, unread mail, news on the user's topics - ready by a set time.
version: 1.0.0
metadata:
  category: Productivity
  tags: [morning, summary, schedule, cron]
  needs: [cron]
---
# Daily briefing

Goal: one message the user can read in under a minute that tells them what matters today.

## When asked to set it up
1. Ask (once, all together) only what you do not already know from memory: the time to send it (default 07:00 in their time zone), which sources to include (calendar/tasks in Svaramind, email inbox, news topics, sales numbers), and the channel to receive it on (the chat they are talking from is the default).
2. Create a scheduled task with the `cronjob` tool: daily at that time, prompt `Run the daily-briefing skill for today`, delivered to the chosen chat.
3. Save their choices in memory (`memory` tool, user file) so every run uses them.
4. Run it once now so they see what it looks like.

## Each run
Gather, skipping any source that is not connected (never invent data):
- **Today's schedule**: meetings and deadlines (Svaramind tasks/memo, calendar).
- **Tasks**: overdue first, then due today. At most 5.
- **Inbox** (if the email tool is on): count of unread, and the 3 that most need a reply, one line each.
- **Topics**: 2-3 headlines on the user's topics from a quick web search, each with its source link.
- **Numbers** (if they asked): yesterday's sales or leads.

## Format
```
Good morning, <name>. <Day, date>
Today: <1-line summary, e.g. "3 meetings, 2 tasks due, 1 invoice overdue">

Schedule
- 09:00 ...
Tasks
- ...
Inbox (12 unread)
- ...
Worth knowing
- <headline> (source)
```
Keep it under 15 lines. Write in the user's language. End with one suggestion, e.g. "Want me to draft a reply to ...?"
