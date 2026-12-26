---
name: Presentation builder
description: Build a PowerPoint deck (pptx) from a topic, outline or document - clear story, one idea per slide, speaker notes.
version: 1.0.0
metadata:
  category: Productivity
  tags: [pptx, slides, presentation, pitch deck]
  needs: [terminal, filesystem]
---
# Presentation builder

## Plan first
Ask: audience, goal (inform, convince, report), length (slides or minutes), must-have content, brand colours/logo. Then propose the outline (title + one-line message per slide) and wait for an OK unless the user asked you to just do it.

Story shapes: pitch = problem, solution, how it works, proof, business model, ask. Report = headline result, details, issues, next steps.

## Build (python-pptx, installed)
- 16:9 (13.333 x 7.5 in). Title slide, then content slides.
- One message per slide as the title (a sentence, not a label: "Online sales doubled in Q3").
- At most 5 bullets, at most 8 words each; numbers big. Use charts (matplotlib PNG) or tables for data.
- Consistent fonts and the brand colour for accents; enough margin.
- Speaker notes on every content slide with what to say.
- Pictures: use the user's files; otherwise leave a clear placeholder box rather than random images.

Save as `decks/<name>.pptx`, render one slide preview is optional, then `send_file`. Offer a PDF copy.
