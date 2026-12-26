---
name: Meeting minutes
description: Turn a meeting recording, transcript or rough notes into minutes with decisions, action items, owners and dates.
version: 1.0.0
metadata:
  category: Productivity
  tags: [meeting, minutes, notulen, action items, transcript]
  needs: []
---
# Meeting minutes

## Input
- A recording: transcribe it first with `transcribe_audio` (long recordings: split into 10-minute parts with `video_edit` extract_audio/trim or ffmpeg, then transcribe each).
- A transcript or notes: use as is.
Ask for the meeting title, date and attendees if they are not in the material.

## Output (in the meeting's language)
```
# <Title> - <date>
Attendees: ...
## Summary
3-5 sentences: what the meeting was for and what came out of it.
## Decisions
1. ...
## Action items
| # | Task | Owner | Due |
## Open questions
- ...
## Discussion notes
Short bullets per topic.
```
Rules: an action item must have a verb and a clear result; if no owner or date was said, write "TBD" instead of guessing. Keep names exactly as spoken. Offer to save it as a docx/Svaramind note and to set reminders for the action items.
