---
name: improvement-cycle
description: >-
  Use for self-directed improvement of kd: "improve the UX", "find things to improve", "keep improving
  X", or work on the backlog. Finds candidates, tries to refute each one against the code, and ships
  the survivors one at a time.
---

# Improvement cycle

Treat each idea as a hypothesis. Try to refute it before you build it. On a mature part of kd, about 94% of generated ideas failed this check.

## One cycle

1. **Find.** Use the app as an operator. Note where you stop or have trouble. Read the code for that area. `dogfooding-kd-ui.md` in this skill lists what to look for. Cite `file:line` for each candidate.
2. **Refute.** Drop a candidate in any of these cases:
   - The code already does it.
   - It misreads the code.
   - It reverses a deliberate choice. Check the comments, `docs/ADR/`, and "Deliberate behavior" in `docs/frontend-internals.md`.
   - A user would not notice it.
3. **Choose** the candidate with the most value for the least work.
4. **Build** the smallest change and add a test. Follow `docs/design.md` for visible changes.
5. **Measure** the change in the running app. Follow `docs/live-debug.md`.
6. **Commit** the change alone. Update the backlog with the `backlog-management` skill.

Make design decisions yourself. Give the reason in the commit. Ask the user only about a destructive step or a blocker.

## Stop

Stop when a strict pass finds almost nothing worth building. Tell the user. Real user feedback or a new feature area is then a better source than another pass.
