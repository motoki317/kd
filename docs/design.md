# UI design

A Kubernetes beginner must succeed from the screen alone. Judge each change by one question: does a beginner understand it immediately?

## Principles

Help users compare and scan values instead of reading every value.

- **Proximity:** Put a value next to what it describes. Each node bar has its own `value / capacity` label.
- **Alignment:** Share edges and baselines. All node tracks start at one left edge.
- **Repetition:** Use one visual form for one meaning. Fold every crowded group behind the same "+N more" pill.
- **Contrast:** Make different states clearly different. Style a live value as semibold `--text` and its capacity as `--text-dim`.
- **Explicit over implicit:** Label a color or shape in words. The gray block says "other namespaces". Pair an icon with text.
- **Less over more:** Fold or remove a feature before adding one. If a control overflows, shrink or move it.

## Copy

Many readers are not native English speakers. Use simple words. Name the concrete effect: "big things look big", not "intuitive".

## Visual rules

- **Select the font by role.** Use IBM Plex Sans for UI text. Use IBM Plex Mono for data users can paste into a terminal: names, values, logs, and manifests. Keep card names in Sans because card width is tuned to it.
- **Use only the size tokens** `--fs-caps`, `--fs-meta`, `--fs-body`, and `--fs-title` from `web/src/styles/tokens.css`. Use `--fs-meta` as the minimum size for readable text. Use `--fs-caps` only for uppercase labels. Zooming SVG text is exempt.
- **Keep corners sharp** with `--radius-s` or `--radius-m`. Make only status dots round.
- **Use green, red, and amber only for status**, such as health, warnings, or errors. Syntax colors in the manifest are the exception.
- **Keep the resting toolbar small:** show search, grouping, and health. Put other filters under Filters. When closed, the Filters button counts the active kinds and the relationships that differ from the default. Do not add a permanent legend.

## Controls

- **Keep four global shortcuts:** `/`, `↑` `↓`, `Esc`, and `?` (`web/src/appKeyboard.ts`). Give every action a visible control. To add a shortcut, remove one.
- **Keep the native meaning of `↑` `↓`** in a focused select, log body, or manifest body.
- **Match the role to the choice type.** Use `radiogroup` for one choice from several. Use `aria-pressed` buttons in a `toolbar` for multiple choices, and for one choice that the user can clear, such as Health. Use `tablist` for drawer sections. Use `nextRovingIndex` from `web/src/rovingFocus.ts` for arrow keys.
- **Make actionable SVG elements buttons.** Add `role="button"`, `tabindex`, `aria-label`, Enter and Space, and a visible focus ring. Keep selection-only SVG elements out of the tab order because search reaches them.
- **Do not move focus into the drawer when it opens.** When it closes, return focus only if focus was inside.
- **Give every icon-only button an `aria-label`.** A `title` is not enough.
