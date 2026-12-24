# Client gotchas

These are browser and framework behaviors that break a change without a type error or a failing test.

## Solid

- `createMemo` runs immediately when you create it. If it reads a `const` declared later, it throws. Declare the dependency first, or read the prop directly.
- Signal setters commit synchronously. Apply each repeated key press immediately, because easing from a signal that lags merges fast presses.
- `on(dep, fn, { defer: true })` skips the first run.
- After an update, read a DOM class or size in `queueMicrotask`, not in the same effect.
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
