# Frontend internals: the topology canvas

The server streams one full graph. The client decides which edges to draw, how to place cards, and what to frame. Read this file before you change `web/src/layout/`, `web/src/capacityLayout.ts`, or `web/src/components/Topology.tsx`. It covers only rules that no single file shows. Function comments cover the rest.

## From stream to screen

Each step reads only the output of the steps above it.

| Step | Owner in `web/src/` |
| --- | --- |
| Apply `snapshot` and `patch` events to the store | `graphSubscription.ts`, `graphState.ts` |
| Keep the edges of the active relationship chips, and reverse `refers` | `relationships.ts` (`projectEdges`) |
| Place cards for the selected grouping | `layout/relationship.ts`, `layout/kind.ts`, `capacityLayout.ts` |
| Decide what fades | `components/topology/spotlight.ts`, `fade.ts` |
| Decide when to frame something | effects in `components/Topology.tsx` |
| Move the camera and keep it in bounds | `components/topology/camera.ts`, with math in `viewport.ts` |

## Rules that cross files

A change that breaks one of these still compiles.

- **The relationship layout receives only `id`, `kind`, and `name` of each node.** `Topology.tsx` strips the other fields so that a status patch does not run Dagre again, and `withLiveNodes` adds them back. A layout function that reads another field gets `undefined`.
- **There are two edge sets.** The layout, the spotlight, and the selection fit use the projected edges. Card-name shortening and the chip counts use the full `props.edges`.
- **There are two node sources.** The Nodes view draws the cluster-wide `capacity` event, not the namespace graph, so a selected Pod can be missing from `graph.nodes`. Resolve a selection through `selection.ts`.
- **A folded resource is not in `layout().nodes`.** Count resources from the full node set, or add the hidden nodes of collapsed pills as `kindStats.ts` does.
- **Every fold goes through `splitForFold` and passes on `prioritize`.** Otherwise the Degraded filter hides its own matches behind a "+N more" pill.
- **Never order by node ID.** It is a random UID, so cards would move as Pods are replaced. Order by kind and name.
- **The fit of the whole graph runs on a change of `scope` or `layoutKey`, never on node count.** Add a new control that rearranges the canvas to `layoutKey` in `Topology.tsx`. A scope change waits for the graph to become empty first. A `layoutKey` change must not wait, because no empty graph follows it.
- **Without a namespace, no graph stream opens.** A new startup failure must therefore set `connState` or get its own state in `CanvasEmpty.tsx`. Otherwise the canvas shows "Connecting…" forever.

## Nodes capacity view

Bar length shows a quantity on one linear scale for all nodes and Pods. See the [capacity ADR](ADR/20260603-nodes-capacity-usage-visualization.md) for the design.

- **Never give each Pod segment a minimum width.** Many near-zero Pods then fill an almost empty bar. Small healthy Pods fold into one block with their exact sum.
- **Never fold an unhealthy or near-limit Pod**, even when it is small.
- **Fit an expanded row or Pod card by bar width.** Fitting by height or to the full card makes the bars too small to read.

## Drawer resource gauges

All bars for one resource share one scale. Fill shows live usage, and track length shows the limit or request. See the [gauge ADR](ADR/20260610-drawer-usage-gauges-attribution.md) for the Pod and container split.

- **Hide a legend segment by subtracting it from totals, never by summing visible segments.** Limits and requests include containers that metrics-server does not report yet. Summing visible segments drops those containers.
- **Sum usage, requests, and limits over the same Pods.** `usageAggregate.ts` excludes any Pod without a reading from all three.
- **Count only app containers and native sidecars toward Pod limits and requests.** Usage can also include running init and ephemeral containers.

## Deliberate behavior

These behaviors look like defects or missing features. Do not change them without a maintainer decision.

| Behavior | Reason |
| --- | --- |
| Trees stack in one column, even on a wide canvas | Readers find a tree by its vertical position alone |
| Many parents of one shared resource do not fold | Partly framed Pod groups were confusing |
| The Kind view draws no edges and no spotlight | Lines across kind boxes trace no path |
| Typing in the search box moves neither cards nor camera | Moving on each keystroke loses the user's place |
| Closing the drawer keeps pan and zoom | The user is about to select the next resource |
| The Fit button can zoom out until text is unreadable | Fit means "show everything". Automatic fits stop at `MIN_FIT_SCALE` |
| The Req bar of an expanded Pod fills with usage, not request | It shows how much of the request is used |

## Add a grouping

1. Add the value to `GroupBy` in `types.ts` and `GROUP_OPTIONS` in `components/topology/Toolbar.tsx`. The URL parameter then accepts it.
2. Write the layout under `layout/`, export it from `layout/index.ts`, and test it in `layout.test.ts`.
3. Call it from the `layout` memo in `Topology.tsx`.
4. Search `web/src/` for `'kind'` and `'nodes'`. Several checks treat every other value as the relationship view, such as `isRelGrouping` and `relGrouping`.
