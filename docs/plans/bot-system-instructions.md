# Editable system instructions for a personal bot

## Problem

A bot's owner can edit only their own words for the bot (About → Instructions). The rest of the system text the bot runs with is written by Mousse, rebuilt every turn, and invisible. Owners want to read it and, at their own risk, change it for one bot.

Approved UI: under the owner's words in About → Instructions, a dimmed "System instructions" line with an edit icon (shows "Edited" while an edit is in effect). It opens a dialog: one warning line, the text in one editable field, then Reset to default, Cancel, Save.

## Rules

- R1. The field shows exactly what the bot gets for the editable part; no prompt text lives in the renderer.
- R2. Parts that depend on the bot's live state (owner's words, identity, folders, switched-off powers, tool catalogue, what the owner allows, lane notes) are never stored in an override and keep following the bot.
- R3. Permissions and approvals are enforced by code; an edit can make the bot behave worse, never give it more access.
- R4. An unedited bot runs Mousse's current default text.
- R5. Reset to default always works with only the bot's id.
- R6. The override has one owner, the bot's definition, so it is moved, backed up and deleted with it.
- R7. A save applies from the next turn; a running turn keeps its text.
- R8. Size is bounded (in bytes, so it fits one remote message); empty text is refused (Reset is the way back).

## Decision

**The override is a field of the bot's definition, cut where the text stops depending on the bot.**

- **Pure parts.** `BOT_BASE_INSTRUCTIONS` and `BOT_CHAT_INSTRUCTIONS` become plain strings that depend only on the Mousse build. The seven base lines that today are cut out by string surgery when the owner switches a power off (`POWER_LINES`, including the screenshot line matched by `- With the browser,`) leave the constant and become a generated block, `botPowerNotes(off)`. The two phrases in the chat text that list "the browser, commands" are reworded to name no power; the generated allowed block already names them. `baseInstructionsWithout` and `chatInstructionsWithout` are deleted.
- **What the field edits.** One block: the Mousse-written text of a chat turn, `base + chat` as one string. Stored as `BotDefinition.systemText?: { chat?: { text: string; from: string } }`, where `from` is a short hash of the default block at save time. Absent means unedited. Keyed by section so a `run` section can be added later without a migration. Run, consult and subagent turns keep Mousse's text in this version; the line's tooltip says the edit applies to its chat.
- **One builder.** `botMousseText(systemText)` in `instructions.ts` returns the effective block (override or default). `botInstructions` and the read call both use it, so the shown text is the sent text. The chat turn becomes: who → effective block → power notes → catalogue → allowed.
- **Shell-withheld rewrite.** `botShellWithheld` today rewrites the first `- Run commands: yes` line of the whole text, so an owner's line could take it. It now rewrites only inside the generated allowed block.
- **Calls.** `bots.systemInstructions.get {botId}` → `{ text, edited, behind, maxBytes }`; `bots.systemInstructions.set {botId, text | null}`. Window callers only, at the bot's Full setup level: a bot, a thread it started or the CLI can never rewrite instructions. Remote rows route both to the computer the bot lives on, like the other setup calls; offline, restricted or an older host disables the line with the reason. The summary gains `systemEdited?: true | 'behind'`.
- **Save.** Normalise line endings, refuse whitespace-only and over 40,000 bytes of JSON-encoded UTF-8 (so a call from another computer carries it either way in one message), store nothing when the text equals the current default (that is a reset). Publish a new definition revision with the field; a draft with unpublished changes gets the same change and keeps them (`publishProfile`, for every profile edit). Refused while the bot is moving (same check chat send uses). Saving the same text again succeeds.
- **Mousse updates.** Unedited bots follow the build. An edited bot keeps its block while every generated part follows the build. When `from` differs from today's default hash, the summary says `behind` and the Edited mark's tooltip says Mousse's text changed since the edit; Reset brings today's default.
- **Move and delete.** The transfer carries the definition whole, so the edit moves; on the target, `behind` is computed against that build. Purge deletes the definition, and the edit with it.

## Rejected

- **A: one database column editing only "How you talk".** The owner's words already override those rules; it hides the rest of the real text; it needs a second transfer format with no slice removing it.
- **C: a loose file per bot (the mock).** It freezes state-dependent text (switched-off powers, catalogue), keeps bot state outside the definition, does not move or purge with the bot, and has no staleness signal.
- **Base and chat as two stored parts split at the chat heading.** A heading in free text is a fragile boundary; deleting it would refuse a valid rewrite.

## Marks

Two of three judges named B (the third was stopped once a majority existed). B was graded met on ownership, structure, future fit, removal, no compatibility layer and first slice; partly met on staleness (fixed here by shipping `behind` in the first PR) and on the power-line count (seven, fixed here).

## Revisit when

Owners want to edit run or consult text (add a `run` section), or stale edits become common enough to need a "show what Mousse changed" view (store the old default text from then on).

## Proof

Tests: the block `get` returns appears verbatim in the chat turn's system text; a power switched off after an edit still changes the sent text; Reset gives byte-identical default output; every switched-off combination sends the same set of lines as before the move to `botPowerNotes` (order aside); a shell-status line in the owner's block is not rewritten by `botShellWithheld`; a save during a running turn changes only the next turn; the call is refused for non-window callers and during a move. Direct check: the dev app, a bot on a fake model, edit → next turn's system prompt contains it → Reset → default again.
