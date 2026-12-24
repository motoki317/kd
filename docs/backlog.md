# Backlog

Each item waits for its reopen signal. Do not start an item without its signal. The `backlog-management` skill explains how to add and remove items.

## Server

| Item | Reopen when | Know before you start |
| --- | --- | --- |
| Reduce idle memory | A cluster reports memory pressure | Candidates: drop Secret values from the cache (compute the sizes in `dataKeys` first), or start no informer for an empty kind (kd can then miss its first object). Do not strip workload `spec.template`. The graph reads it for edges. Caching typed conversions saves CPU but uses more memory. |
| Share one graph build between viewers of a namespace | Many people watch the same namespace at once | `loggable` depends on the viewer. Keep this annotation separate for each viewer. |
| Make graph patches scale | A profile shows the server rebuild as the bottleneck | Write an ADR first. Sharding breaks the rule that a namespace snapshot includes related cluster-scoped objects. |
| Resume a graph stream with `Last-Event-ID` | The stream protocol changes for another reason | A reconnect already sends a full snapshot, which is cheap. |
| Build `selects` edges from EndpointSlices | Users need exact endpoint readiness | Write an ADR on memory use, old `Endpoints` objects, and a port on edges. |
| Show GRPCRoute rules in the drawer | A user runs GRPCRoute | The graph already has its edges. Add a sibling of `httpRoutePaths` in `spec_routing.go`. |

## Client

| Item | Reopen when | Know before you start |
| --- | --- | --- |
| Use the mono font for card names | The card size changes for another reason | Mono is wider. Change the card width and `CARD_*` limits in `names.ts` together. |
| Shorten very long log lines | A user asks | |
| Stack the log header controls on a phone | A user asks | |
| Separate two edges that share one path | A user asks | Two link types between the same cards overlap. |
| Keep keyboard focus inside the phone drawer and the help card | A user asks | The page behind them stays in the tab order. |
| Keep the find position when the manifest format changes | A user asks | |

## Product

| Item | Reopen when | Know before you start |
| --- | --- | --- |
| Show history on a timeline | The product needs analysis after an incident | Write an ADR first. kd keeps no history, so this adds storage and retention. |
