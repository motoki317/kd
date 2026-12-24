# What to look for in the kd UI

Use kd for a real task and check for the defects below. Each item was a real defect. `docs/live-debug.md` explains the setup, failure injection, and false findings.

After tests pass for a feature, test it on the real resource that required it. Real data often has what the fixture lacks: an empty selector, an unset field, or a CronJob that never ran.

## Gaps a user feels

- **A path that ends without an answer.** Start at the namespace with the most problems and open a Degraded resource. Ask why it is degraded. A missing edge is often the fix.
- **The drawer shows less than the card.** Compare status, restarts, and age.
- **A scrolling row without a cue.** When `scrollWidth > clientWidth`, the edge must fade (`scrollEdges.ts`).
- **Counts that disagree.** Compare the counts in a namespace with folded matches.
- **"Unknown" health on a built-in kind.** The kind matched the custom-resource rule. Add a typed rule in `health.go` and an entry in `typedFactories`.
- **A card for an unmanaged object.** If kd never reads it, add it to `DefaultSkipKinds`. If its details help but its edges do not, drop it in `graph/build.go`.

## Defects that return

| Defect | Check |
| --- | --- |
| "Zoom to X" makes X smaller | Measure X before and after. Fit the axis that carries the meaning |
| An automatic fit makes text unreadable | Test matches that are far apart. The scale must stay at or above `MIN_FIT_SCALE` |
| A tooltip or panel goes outside the window | Hover at the right and bottom edges. Compare its bounds with the window |
| A bar extends past its track in the Nodes view | The last `.cap-seg.use` must end inside `.cap-track.use`, unless node usage exceeds the track |
| A request URL contains `//` | Select a cluster-scoped resource. Use `CLUSTER_SCOPE` in the URL builder, not at each call site |
| A finished, empty stream shows "waiting" | Open the previous logs of a container that crashed without output. The server must send `done` |
| A listener stops after an unexpected payload | The server sends `[]` instead of `null`. The client still accepts both |

## Nodes view

- Click an empty part of `.cap-node-frame.clickable` to expand or collapse a row. Click a segment to select its Pod. Click the node name to select the Node.
- Click `.cap-bullet` to select a Pod. Its card must grow on screen.
- Hover over `.cap-seg.use`. The other segments get `.faded`. `.cap-tooltip` appears.

## Light and dark theme

1. Search `web/src/styles/` for colors outside `tokens.css`. The log pane is dark in both themes by design.
2. Load the page fresh in each theme and measure the contrast of computed colors. Bars need at least 3:1 contrast against the panel. A faint `--border` line is normal.

## Do not change

- **The Nodes view does not fit again when you switch between CPU and memory.** An automatic jump would disturb the user.
- **Hidden drawer tabs stay mounted, without a `hidden` attribute.** CSS hides them, so logs keep streaming and the find state survives.
- "Deliberate behavior" in `docs/frontend-internals.md` lists the choices for the canvas.
