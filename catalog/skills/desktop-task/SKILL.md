---
name: Desktop and website tasks
description: Do a task on a computer screen step by step - fill web forms, use web apps without an API, check a site - with the computer tool.
version: 1.0.0
metadata:
  category: Automation
  tags: [computer use, browser, forms, automation]
  needs: [computer]
---
# Desktop and website tasks

Use the `computer` tool when the job needs clicking and typing in an interface (a web app without an API, a form, a dashboard to read). For reading public pages, the web tools are faster and cheaper.

## Before starting
- Restate the goal and the finish line ("done when the order shows as Submitted").
- Ask for anything you will need: addresses, the data to enter, login details. Never guess credentials; never pay, delete, publish or send anything final without an explicit yes for that action.

## Working method
1. `open` the web address (or "browser"), then look at the screenshot.
2. One action at a time: click the field, `type`, use `key` "Tab"/"Return"; `wait` 2-3 s after a page changes.
3. Before each click, find the element on the newest screenshot and use its centre. If the screen did not change as expected, take a screenshot and rethink instead of repeating.
4. `scroll` to find things below the fold; zoom with ctrl+plus if text is tiny.
5. CAPTCHAs, two-factor codes, and "are you a robot" checks: stop and ask the user to do that step.
6. At the finish line, take a final screenshot and report what was done, with any reference numbers.

Keep the user informed on long tasks (every ~10 steps, one line of progress).
