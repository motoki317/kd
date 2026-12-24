# Client gotchas

These are browser and framework behaviors that break a change without a type error or a failing test.

## Solid

- `createMemo` runs immediately when you create it. If it reads a `const` declared later, it throws. Declare the dependency first, or read the prop directly.
- A signal write becomes visible to reads and the DOM only after the next microtask. To step from the latest value, use `setN((n) => n + 1)`. To read the result of your own write, use `onFlush`. In tests, call `flush()`.
- `createEffect(compute, apply)` tracks only `compute`. Return the cleanup from `apply`, and wrap a deliberate read there in `untrack`, or the dev build warns.
- To follow or reset from another value, derive it with `createMemo` or `createSignal((prev) => …)`. An effect that writes the signal shows the old value for one flush.
- An uncaught error, such as a `lazy()` chunk that fails to load, stops all later updates, so `ErrorPage` replaces the page. Put `<Errored>` around a part that can fail alone. An error in an event handler, a stream listener, or a timer is only logged.
- A read of a pending async memo delays the writes that made it pending. If the screen must change immediately, as in a context switch, load in an effect and write plain signals.
- `true` renders as an empty attribute. Write ARIA booleans as `` `${value}` ``.
- `ref={name}` assigns the element to the variable. For a component prop with another meaning, use a different name.

## SVG and CSS

- SVG `<text>` ignores `text-overflow`. Shorten the string in TypeScript (`names.ts`).
- An SVG marker grows with the stroke width unless you set `markerUnits="userSpaceOnUse"`.
- `pointer-events: none` prevents clicks on an SVG element. A wide transparent stroke over a thin line still receives pointer events. Check hit targets with `document.elementFromPoint`.
- Setting `display` on a direct child of `<details>` keeps it visible while `<details>` is closed. Hide it with a `:not([open])` rule.
- In a wrapping flex row, an item with a zero basis can shrink to 0px beside a full-width sibling. Put a banner outside the row.
- Do not use `!important` against a selector with higher specificity. Raise the specificity, and check the import order in `index.css`.
- Wrap motion in `prefers-reduced-motion`.

## Tests in jsdom

- jsdom has no layout. `offsetParent` is null, and every rectangle is zero.
- jsdom has no `scrollIntoView` or `Element.animate` unless you stub them. It never fires `animationend`.
- Assert the DOM contract, such as the class that starts an animation. Then check the behavior in a browser with [live debugging](live-debug.md).

## Plain HTTP

`navigator.clipboard` is undefined on `http://<lan-ip>`. `navigator.clipboard?.writeText(x).then(…)` is safe, but breaking the chain, such as storing the result, throws. Use `await` in `try`/`catch`, and confirm to the user only after success. `CopyButton` does this.
