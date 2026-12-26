---
name: Weekly report
description: Write a weekly status report (done, in progress, blockers, next week, numbers) from notes, tasks or chat history.
version: 1.0.0
metadata:
  category: Productivity
  tags: [report, weekly, status, docx]
  needs: []
---
# Weekly report

## Gather
From what the user gives you, your memory of the week, Svaramind notes/tasks, and `session_search` of this week's chats. Ask only for what is missing: the audience (boss, client, team) and any numbers to include.

## Structure
1. **Highlights** - the 2-3 things the reader must know.
2. **Done this week** - results, not activities ("Launched promo page; 140 visits, 9 orders").
3. **In progress** - with % or the next milestone and date.
4. **Blockers / help needed** - with what is needed from whom.
5. **Next week** - 3-5 priorities.
6. **Numbers** - a small table if there are KPIs.

Keep it to one page. Default to chat text; make a docx (python-docx) or a Svaramind note when asked, and `send_file` it. Offer to schedule it every Friday afternoon with `cronjob`.
