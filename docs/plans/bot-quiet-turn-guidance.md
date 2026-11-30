# Bot guidance for turns the owner didn't start

Design level 3 (bot prompt text), decided by a council. Prompt text only: no code limits.

## Problem

A bot left to run a batch of work ("merge these six PRs") posts one message per merge, per finished job, per wake-up and per "still waiting" check. These come from turns the owner did not start: a wake-up, a thread's notice or message, another bot's message (`unattendedChatTurn` in `src/mms/bots/activation/unattended.ts`), and work started from them. The owner wants to hear when the batch is done or when they are needed, and nothing in between.

Root cause: the standing rule offered silence as one of two equal choices ("Reply once in your own words (with links), or exactly [SILENT]"), "a result needs your owner" was open to judgement, and wake-ups and "still waiting" checks were not named. The run rule made "one short line" the default.

Rules that must hold:

1. In these turns the default is exactly `[SILENT]`.
2. The bot speaks only when the owner must act or decide, a result changes the plan they know, or their whole request is done (one summary).
3. One item finishing while others of the same request still go is never a reason to speak.
4. A wake-up, timer, "still running" or "I checked" alone always ends with `[SILENT]`.
5. Work started from such a turn follows the same rule; work the owner asked for directly always reports.
6. A saved owner wish to hear more often wins.
7. No counters, caps, timers or code that holds messages back.
8. Bots learn of the change once, through changelog entry 43.

## Options

Three proposers from different families were asked, given only the problem and code pointers. One proposer (Gemini) failed twice with an internal error before writing, so two proposals came back. The first draft written before the design was added as the smallest change.

- **A.** Rewrite both standing bullets as a default plus three named reasons, with "a wake-up … alone always ends with [SILENT]"; point `workNoteAnswer`'s quiet line back to the rule; update docs; changelog entry.
- **B (smallest change).** Rewrite the two standing bullets and add a changelog entry; nothing else.
- **C.** Split the chat rule into four bullets with a never-list; add facts to the related-jobs line and the wake-up notice; point the tool line back; changelog entry with `gone` patterns and a sentence keeping saved wishes.

## Council marks

Three judges (Reviewer 1–3), each fresh, proposals unnamed. Criteria: 1 one owner per rule, 2 kept by structure, 3 next features fit (owner wish, new notice kinds), 4 parts replaceable, 5 no leftover old wording, 6 batch rule, 7 no new limits, 8 short and concrete.

| | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | Winner |
|---|---|---|---|---|---|---|---|---|---|
| Reviewer 1: A | partly | met | met | met | met | met | met | met | **A** |
| Reviewer 1: B | not | partly | partly | met | not | partly | met | partly | |
| Reviewer 1: C | partly | partly | met | met | met | partly | met | partly | |
| Reviewer 2: A | met | met | met | met | met | met | met | met | **A** |
| Reviewer 2: B | partly | partly | partly | met | partly | partly | met | partly | |
| Reviewer 2: C | partly | partly | met | met | met | partly | met | partly | |
| Reviewer 3: A | met | met | met | met | partly | partly | met | partly | |
| Reviewer 3: B | not | partly | not | partly | not | partly | met | partly | |
| Reviewer 3: C | partly | met | met | met | met | met | met | partly | **C** |

Words added to every chat turn: A +41, B +61, C +100.

**Decision: A, 2 of 3.**

Rejected: B leaves `workNoteAnswer`'s looser "only if they need to know something now" and the old docs wording, its run rule drops plan changes, its "wake-ups always [SILENT]" would swallow the summary when the last merge arrives by wake-up, and its "Never one line per merge" could make a bot delete a saved "tell me about each one" (the changelog block tells chat turns to replace memory it contradicts). C is the heaviest, and its related-jobs sentence ("what finished here is no reason to write") argues against speaking at the moment a failed job's notice arrives.

## Grafted onto A

- From C: the changelog sentence that keeps a saved wish, and `gone` patterns for the retired wording (so a test fails if it comes back); "a failure you can't fix yourself counts"; "what you started or set up next" as no reason to post (a reviewer noted the chat's hand-off line pulls toward posting "on it").
- From B: the plain examples "one job, merge or step" and "never post that a time came, that something still runs or that you checked".
- Kept from the current text, which A had reworded without being asked: "Notices come merged, with a line on whether related jobs still go" and the owner-away sentence.
- Run bullet: "your part finishing while others still go" instead of A's "finishing your part … alone", so the run that ends a request can still report.

## Final text

Chat (`BOT_CHAT_INSTRUCTIONS`, `src/mms/bots/instructions.ts`):

> reply="if-needed": your owner never sees what started this turn. Notices come merged, with a line on whether related jobs still go. Do what the turn needs, then end with exactly [SILENT]: that is the default. Speak once, in your own words with links, only when your owner must act or decide (a failure you can't fix yourself counts), a result changes the plan they know, or their whole request is done (one summary; skip what you already told them). One job, merge or step finishing while others of the same request still go is no reason to post, nor is what you started or set up next. A wake-up, timer, "still running" or "I checked" alone always ends with [SILENT]: never post that a time came, that something still runs or that you checked. A saved owner wish to hear more often wins. Owner away and a real owner's call blocks jobs: go on with a default that's easy to undo, costs nothing and doesn't speak for them; hold the rest.

Run (`BOT_RUN_INSTRUCTIONS`):

> Work you started yourself (from a wake-up, a thread's notice or message, or another bot's message) ends with exactly [SILENT] by default (nothing is posted). End with one short line instead only when your owner must act or decide, a result changes the plan they know, or it finishes their whole request and that still needs a summary. Your part finishing while others still go, or checking on progress, is never a reason. A saved owner wish to hear more often wins. Work your owner asked for directly always reports.

`workNoteAnswer` in a turn the owner didn't start: "Passing this on is no reason to write to the owner: end your turn with [SILENT] unless the reply="if-needed" rule gives you one."

Changelog entry 43 says the same in the bot's terms and keeps saved wishes.

## Proof

- `tests/bots/botWakes.test.ts`: a wake-up turn's instructions say the default and the wake-up rule.
- `tests/bots/botChangelog.test.ts`: fails while any prompt text or tool description still says the retired wording (entry 43's `gone`).
- Not checked automatically: how a real model follows the text. Worth a manual replay: a six-PR batch (silent until the last merge, one summary), a timer that finds the last merge, a failure that needs the owner, and the same batch with "tell me about each one" saved.

## Revisit when

Bots still post per item with this text in place (then the next step is a fact in the notice, such as C's related-jobs line, or a code signal for "request done"), or owners report missing a result they needed.
