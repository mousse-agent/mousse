---
name: mousse-ui
description: Use before building, restyling, or reviewing any UI in src/renderer (settings, dialogs, menus, lists, pickers, layouts). Applies Mousse's UI/UX principles and anti-slop checks.
---

# Mousse UI

Mousse should feel calm, intentional and quietly lit. Every element earns its place; anything that does not change a decision or carry information is removed. When in doubt, take something away. When implementing UI changes (not only reviewing), follow [work](../work/SKILL.md) alongside this skill.

The concrete tokens and per-rule CSS live in the comment at the top of `src/renderer/styles/settings.css`. This skill is the reasoning behind them; apply it everywhere, not only in Settings.

## 1. Intent before layout

- **Every control must be intentional.** Before adding or keeping a setting, check that something reads it (`rg` the key) and that a sensible default would not serve nearly everyone. Remove dead settings, debug knobs and duplicates of controls that exist elsewhere.
- **One decision, one control.** Provider + model + effort + speed is one choice: one model picker. A policy with an on/off and a number is one select ("Never / After 7 / 30 / 90 days").
- **A page must deserve to exist.** A page with one setting is merged into the page it belongs to (Notifications → General, Context → Agents). A page that restates the build (an update channel you cannot really choose) is removed; keep only the action ("Check for updates").
- **Show only what the user has.** List added providers, installed models, own skills. The catalog of what could be added lives behind an action ("Add provider", "Get more models") in a picker or dialog the user opens, picks from and closes.
- **Progressive disclosure is for the genuinely rare.** One "Advanced" disclosure per page at most. Things people commonly change (chat titles) are never hidden.

## 2. Say less

- **Never state the implied.** No "This device · <name>" with one device and no choice; no "runs on this computer" on every row of a local-models dialog; no description that restates its heading; no "Read-only" when a group heading already says where items come from. If a selector would have one option, show nothing.
- **Styling carries state, not sentences.** A dimmed row is disabled; a green / amber / red status word or dot says ready / needs attention / failed; exact wording goes in the tooltip or aria-label.
- **One line of copy, plain words.** No policy essays, no jargon ("orchestrator", "registry", "expose", "RNNoise"), no word repeated across rows. Errors are actionable.
- **No placeholder chatter.** Never show "Loading settings…": render the shell immediately and show a small, delayed (≈160ms) custom loader only where data is pending. Empty states are one muted line.

## 3. Hierarchy

- **Type scale (one, everywhere):** page title 17/600 · section heading 16/600 · heading subtitle 13/400 secondary · row title 13.5/400 · row description and control text 12.5/400, quieter than a subtitle. A heading must never look like a row.
- **Proximity:** space above a section (32) ≫ heading to first row (8); a description sits closer to its title (4) than to the next row.
- **One row anatomy:** text left, one control right, vertically centred, hairline divider between rows, none after the last.
- **One readable column** (~720px): text left edges and control right edges line up down the page.
- **One spacing scale** (4 / 8 / 12 / 16 / 24 / 32 / 48). Every gap has a token and a reason; icon and label share a line, and a title and its subtitle sit tight (2–4px).

## 4. Surfaces and the specular identity

- **Lighting, not boxes.** Identity is specular light from above: `--ui-specular` (top inner glint + dark bottom lip), `--ui-sheen`, `--ui-glint` in `polish.css`. Raised things are lit, not outlined.
- **One raised pane, then rows.** A page beside a list (the chat, a Settings page) is one pane lit at its edge. In Settings a group's rows sit straight on it, flush with their heading, with hairlines between them. On a page without a pane, a group's rows sit on one barely lifted surface with no border, only a very mild specular edge.
- **Never nest.** No container inside a container. Expanded rows and sub-rows stay on their group's surface; a sub-group is a sibling surface; a disclosure is not a surface.
- **No cards for their own sake**, no icons inside cards, no gradients beyond the app sheen, no coloured glows. Option tiles are one-row choices, not tall cards.
- **Dialogs** are the surface. Tight, token-based padding, no divider under the header or above the footer. A title only when the content does not already name the task (a "Create skill / Upload package" choice needs no "Add skill" title); keep an `aria-label`. Close is a 28px icon button. Inside, the same group/row anatomy without inner surfaces. No intro paragraph unless it changes a decision. No footer button that duplicates the close button. A click outside never closes a modal: only Escape, its close button or an action inside does, so every modal has both. Use `ui/Modal`; a modal that draws its own dimmed layer spreads `modalBackdrop` (`src/renderer/lib/modalBackdrop.ts`) on it. Menus and popovers still close on a press outside.

## 5. Colour and icons

- **Colour means identity, state or status. Never decoration.**
  - Identity: one categorical hue per nav item, only at icon scale (tinted nav tile, that page's heading icons).
  - State: the accent lights an "on" switch. Do not spread the lilac accent; at most one accent-filled primary action per screen, usually none (neutral buttons).
  - Status: success / warning / danger on status words or a small dot by the name, never next to a switch. When a page hue collides with a status colour (a green page hue beside success green), use the accent for that page's action icons.
- **Icons replace or clarify text** wherever they can: nav items, logos that identify a row, section-heading icons (bare, 15px, all-or-none per page), and **icon-only buttons for common actions** (download, cancel, delete, retry, refresh, edit, add, copy, open, more) with a tooltip and aria-label. Keep a text label only for an uncommon, destructive-and-final, or ambiguous action. One icon family (Hugeicons); 14px in controls, 15px in headings.
- **Small doses of colour on icons are welcome:** the accent or page hue on a row's primary action icon, success green on an "installed/connected" check, the accent on a progress ring. Never colour a whole row, block of text or surface.
- **Selection is a filled background** (plus the shared specular top light; in a list beside a pane, the band of light in `specular.css`). Never side or edge bars.

## 6. Controls

- **Same height for every control** (28px), same radius, same text size. A switch is a 28×22 key, raised when off, held down and lit when on; a tick box is the bare tick mark (`styles/tick.css`).
- **On/off is always the shared `Switch`** in a row (title left, switch right), never a native checkbox. The only checkbox allowed is an explicit consent in a destructive flow, and it is the shared `Checkbox` (`ui/Tick`). Every control must actually work: verify it toggles and saves.
- **One dropdown language** for every menu (custom `ui/Select`, the model menu, context menus): themed raised surface, compact rows, neutral hover, checkmark or neutral raised fill for the selected item, never an accent tint, never the OS-drawn native popup.
- **Buttons** are neutral (`.settings-btn`) by default; common actions are icon buttons (`.settings-icon-btn`, 28px square, tooltip required). An action on the owner's own things takes one click; one that can be undone acts at once and offers Undo in a toast. Only irreversible data loss, or something that affects other people, confirms.
- **Search fields** are soft-filled, borderless, with a leading icon and a clear button.
- **Data viz:** no bars for unbounded counts (show the number, compact units); a small ring gauge only for a true ratio; never render an indicator for zero or missing data.

## 7. Lists

- **Deduplicate** by name; show the copy in effect and mention other sources in its one description line.
- **Separate what the user owns from what was discovered.** Items from other apps go in a collapsed "From other apps · N" sub-group without controls.
- **Status near the name**, actions in a "…" menu, the one primary control on the right.

## 8. Process

- Start from these rules and the app's own `polish.css` tokens. Consult outside guides (NN/g, Apple HIG, Fluent 2, Material 3) only for a design question they leave unresolved.
- Build on the shared primitives in `src/renderer/components/settings/` (`SettingsGroup`, `SettingsRow`, `Segmented`, `Switch`, `SettingsAdvanced`, `SettingsSearch`) and `ui/Select`, `ui/Modal`. Extend a primitive rather than restyling one page.
- Verify by looking at the running app ([run-the-app](../work/run-the-app.md)): capture its window with a local screenshot tool or CDP. A headless preview of the real CSS can help during editing. Capture the themes and states the change affects (dark, light and high contrast only when colour, contrast or surfaces change; hover, empty, error or disabled when the change touches them), before and after. The captures go in the PR's `verification-report` ([gh-attach-images](../gh-attach-images/SKILL.md)), never in the repository.
- Before calling a screen done, ask of every element: does it change a decision or carry information? If not, remove it.
