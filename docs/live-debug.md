# Live debugging

Run kd against a disposable k3d cluster. Measure the changed property in a real browser. Unit tests cannot see layout overflow, broken hit targets, or a stream that stops silently.

## Start the demo cluster

The cluster needs Docker. Its kubeconfig is `/tmp/kd-demo.kubeconfig`. It is never merged into `~/.kube/config`, so kd sees only the context `k3d-kd-demo`.

```bash
just demo-up      # cluster with healthy namespaces: shop, blog, team-a
just demo-down    # delete it
```

Usage bars appear 30 to 60 seconds after Pods start.

### Add a failure

Each file in `docs/demo/diagnostics/` creates one failure in namespace `diag-<file name>`. Its first comment states what the UI must show. Most failures appear within one minute.

Set `KUBECONFIG` in every command. Otherwise `kubectl` connects to your default cluster, which can be a real one.

```bash
KUBECONFIG=/tmp/kd-demo.kubeconfig kubectl apply -f docs/demo/diagnostics/oom.yaml   # one failure
KUBECONFIG=/tmp/kd-demo.kubeconfig kubectl apply -f docs/demo/diagnostics/           # all of them
KUBECONFIG=/tmp/kd-demo.kubeconfig kubectl delete namespace diag-oom                 # remove one
```

For a new failure, add one file with a namespace, a BusyBox image, fictional names, and the first comment.

Some states need more than a manifest:

- **Pod stuck in deletion:** add a finalizer. Run `kubectl delete --wait=false`. To clean up, remove `/metadata/finalizers` with a JSON patch. A merge patch with `finalizers: []` does not remove it.
- **HPA at its limit:** run a BusyBox busy loop with CPU request `10m`. Put it under an HPA with `maxReplicas: 2` and a 50% target. It takes about one minute.
- **Node condition or any other status:** patch the `status` subresource. Read the UI at once because the kubelet restores the value within seconds. Find `<idx>` in `.status.conditions`.
  ```bash
  KUBECONFIG=/tmp/kd-demo.kubeconfig kubectl patch node k3d-kd-demo-server-0 \
    --subresource=status --type=json \
    -p '[{"op":"replace","path":"/status/conditions/<idx>/status","value":"True"}]'
  ```
- **Custom resource without its operator:** apply a CRD with `x-kubernetes-preserve-unknown-fields: true` in its schema. Then apply one instance. kd reads the object without a controller.

## Run kd

```bash
just build   # required after each client change: the binary embeds the client
KUBECONFIG=/tmp/kd-demo.kubeconfig ./kd --dev-user dev --addr 127.0.0.1:8099
```

- Run `kd` in the background. Wait until `/healthz` responds.
- Stop it by the PID listening on port 8099 (`ss -ltnp 'sport = :8099'`). `pkill -f` can match your own shell.
- API paths start with `/api/v1/contexts/<context>/`. Namespace `__cluster__` means cluster scope.
- A link opens one state: `?ctx=k3d-kd-demo&ns=diag-oom&group=nodes&sel=Pod/<name>`. Use `sel=Kind/<namespace>/<name>` for another namespace.
- A context stays `pending` until a client requests its namespaces. The first sync of a remote cluster can take 25 seconds.

## Drive the UI

Use the `agent-browser` skill. Wait about six seconds for the stream after you open a page.

```bash
agent-browser open "http://127.0.0.1:8099/?ctx=k3d-kd-demo&ns=diag-crashloop"
agent-browser screenshot /tmp/kd.png
```

- **Measure with `eval`.** Compare a class, computed style, count, or rectangle against its bounds. A screenshot proves only layout.
- Wrap each `eval` script in `(() => { … })()`. All scripts share one scope.
- Repeat the check at phone width. Run `agent-browser set viewport 375 667`, then reload.

### False findings in a headless browser

Check this table before you report a bug.

| You see | Cause | Do this |
| --- | --- | --- |
| Pan or zoom does not change after a click | `requestAnimationFrame` may never fire | Test the math in `viewport.test.ts` ([ADR](ADR/20260605-testing-view-math-vs-headless-animation.md)) |
| A new element is shifted or transparent | Its entry animation stays at the first frame | Set `el.style.animation = 'none'`, or run `agent-browser set media light reduced-motion` before loading |
| Old colors after a theme change | The CSS transition does not advance | Set `kd:theme` in `localStorage`, then reload |
| A wrong contrast value | The computed color is `color(srgb …)` or `oklab(…)`, or has alpha | Convert it and blend it with its background first |
| Old attributes or counts after an action | The DOM updates later, or your reference points to a replaced element | Wait, then query the element again |
| No drawer right after a selection | It loads lazily | Check again |
| No "Copied" message | The clipboard rejects a page without focus | Test the handler in a unit test |
| A default state is wrong | `kd:*` keys in `localStorage` survive between runs | Remove them, then reload |
| Screenshots fail but `eval` works | The browser connection broke | Run `agent-browser close`, open the page again, and check `location.href` |

### A feature stops updating without an error

A throw inside an `EventSource` listener shows no visible error. Check the server first.

- Read `…/namespaces/<ns>/graph/stream` with an `EventSource` in `eval`. Add one listener per event name.
- Do not mix the events. `snapshot` and `patch` carry the namespace graph. `capacity` carries all cluster Nodes and running Pods without edges.

## Measure CPU

An idle page must have no running animations. One endless CSS animation keeps the GPU and compositor threads busy while the main thread looks idle.

1. Confirm the page is at rest: `document.getAnimations()` returns no running animations, and a `MutationObserver` counts no changes.
2. Record with `agent-browser profiler start` and `agent-browser profiler stop trace.json`.
3. Sum the `RunTask` durations for each thread, not only `CrRendererMain`. Continuous `DrawFrame` events mean something still animates.
4. To confirm a suspect, cancel its animation and record again.

Targets are about 1% at rest and 10% under load. To create load, run `kubectl rollout restart` on a 5-replica Deployment every 4 seconds.

## Use a real cluster only as an escalation

Use a real cluster only for shapes k3d cannot produce. Examples are dozens of Pods on one node or a real operator. Never write its cluster, namespace, node, or workload names into a tracked file or commit message. Run `go test ./internal/leakcheck/` before you commit.
