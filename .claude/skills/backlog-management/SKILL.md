---
name: backlog-management
description: >-
  Use to add, triage, or remove an item in docs/backlog.md, and to decide where a future task, a
  tech-debt note, or a "we should eventually…" idea belongs. The improvement-cycle skill finds and
  ships the items.
---

# Backlog management

`docs/backlog.md` holds only work that waits for a reopen signal. Its tables show the format.

- **Add** an item only if you checked it against the code and cannot do it now. Fill `Reopen when` and `Know before you start`. Use at most two lines for each item.
- **Do not add** work that you can do now, a survey log, or a measurement without a decision.
- **Remove** an item when it ships, or when the code makes it false. The commit is the record.
- **Refuted idea:** if someone will propose it again, write the constraint in a comment in the owning code. Otherwise, drop it.

Do not keep long-term tasks in `docs/plans/`, because Git ignores it.
