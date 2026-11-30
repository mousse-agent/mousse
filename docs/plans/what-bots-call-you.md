# What bots call you

Status: built. Design level 3, designed against `origin/master` 29164f309; built on 426d060b1. Where the design and the build differ, "As built" at the end says so.

## The problem

Every profile gets a random two-word name ("Wobbly Pickle") the first time its settings load. Nothing in the app shows it, and every bot is told "The owner is Wobbly Pickle." The person can't say what bots should call them. At the root, the name bots read is a placeholder that the settings loader fills in, so "no name" looks the same as "a name the person chose".

## Decision

**State.** There is one record on the profile: `settings.profile.ownerAddress`.

| Field | Meaning |
|---|---|
| `name: string \| null` | `null` means unset. A string is a name the person gave. Nothing else ever supplies a name. |
| `setupShown`, `newBotShown` | The Welcome field and the New bot field were each shown once. |
| `invitation: { deliveryId, botId, at } \| null` | The one chat ask has been given out. It stays spent until the name is cleared in Settings. |

- **One owner.** A small `OwnerAddress` service in `MmsProfileServices` is the only writer. It runs one operation at a time per profile, writes the file before it updates the live copy, and keeps the old value if the write fails.
- **No other way in.** Generic `settings.set`, `mousse config set` and a settings reset can't change the record, as `bots` is already protected.
- **Old key.** `settings.profile.username` is read once, to migrate, and never again. The random-name generator is deleted from the defaults and from the loader.
- **Upgrade.** The migration runs once, when the record is missing, and reads the raw file before defaults are applied:
  - A non-blank `username` that is not exactly one of the generator's 400 outputs is copied as written (kept as set).
  - An exact generator output, a blank or a missing value becomes `null`.
  - `username` itself is left as it is.
  - Known limit: someone who once typed exactly "Rusty Fox" can't be told apart from a generated "Rusty Fox", so they are asked again.
- **Older builds.** Spike result: an older build opening the same profile keeps the new record. It may write a new random `username` and show it to its own bots. The newer build ignores that value. There is no mirror back to the old key.

**What bots are told** (the situation part of the context pack, under keyed facts):

- Key `owner`, present on every turn:
  - set: `What to call the owner: "Sam".`
  - unset: `What to call the owner: no name is set, so use none.`
- Key `ownerLanguage`: `The owner writes in <language>.`
- Only on the one turn that holds the invitation: `Ask in your own words what your owner would like you to call them. Keep it brief and easy to skip.`
- New line in the base instructions: `Use only the name in your situation for your owner. If none is set, use no name: never guess one or take one from memory, files or old chats, and don't ask unless your situation tells you to. When your owner tells you what to call them, or answers your question about it, use save_owner_name, and confirm only after it is saved.`
- Changelog entry, sent once to existing bots: `Mousse used to tell you a made-up name for your owner. From now on, use only the name in your situation. If none is set, use no name.`

**Asking in chat.**

- **Who gets the ask.** While the name is unset and the invitation is unspent, the first visible chat reply of any bot on the profile claims it. That is a greeting or a reply to the owner. Jobs, runs, bot-to-bot messages and thread messages can't claim it. Two bots can't both claim it, because the service decides.
- **When it is spent.** The reply is posted with the `deliveryId`, and the invitation is spent once that reply is posted, not when the turn settles. If the model leaves the question out, Mousse adds "What should I call you?" to the end of that reply.
- **No double question.** After a crash, the same `deliveryId` finds the reply that was already posted, so nothing is asked twice.
- **The owner already said it.** If the owner's message already says "call me Sam", the name is saved and no question is asked.
- **Answering, skipping, ignoring.** Answering, declining and ignoring all leave the invitation spent. Clearing the name in Settings opens it again, once.

**Saving from chat.** `save_owner_name { messageId, name }` is a main-chat tool only.

- **Checks.**
  - The message is one the owner typed in this turn (the existing `ownerWords` row lookup, by single message, taps left out).
  - `name` appears in that message.
  - The message is either the direct reply to the invitation, or the bot judged it as the owner naming themselves.
- **The owner can see it.** The bot's confirmation ("Got it, I'll call you Sam") shows the save, and the owner can correct it in chat or in Settings.
- **Results.** `Saved. Every bot will use it from its next turn.` or `Not saved: <reason>. Tell your owner, and that they can set it in Settings → General.`
- **Not from these.** Never from a page, a file, a tool result, another bot or a job.

**Setup UI** (one optional field, never blocking):

- **Set up Mousse → Welcome:** "What should bots call you?" with the note "Optional. Change it later in Settings." It is saved on Get started. An empty field is a skip. A new profile gets its own Welcome page, so this covers new profiles too. The New profile dialog doesn't change.
- **New bot → What it does:** "What should bots call you?" appears while the name is unset, `newBotShown` is false and the invitation is unspent. It is hidden when the bot lives on another computer. The bot is created even if saving the name fails, and the failure is said in the new chat.
- **Settings → General → You → What bots call you:** text field, empty shows "Not set". Clearing it sets the name back to unset and opens the invitation again.
- **Rule 7.** A setup field is not shown once the chat invitation has been spent.

## What was rejected and why

- **Proposal 1's fixed design points:**
  - a write-through mirror into `username`: an old build already keeps the new record, and the mirror had no slice to remove it;
  - a chat "clear" command;
  - trimming names to 40 characters on read, which would silently change typed names;
  - releasing the ask when a turn fails, which can repeat a question that was already posted.
- **Proposal 2's extras:**
  - a fixed app-posted question, replaced by the bot's own words, which is what the owner asked for;
  - a separate answer widget and a sentence parser;
  - a `revision` counter;
  - fencing all older bot history from replay. One fresh provider conversation comes anyway with the instruction change, plus the changelog entry. Revisit if bots still use an old name from memory.

## Council marks (judges' summary)

- **The vote.** Proposal 2 (the base) won 2 to 1.
- **Agreed by all three judges:** the bot asks naturally, in its own words, and no mirror is added.
- **Proposal 2 marked best on:** one owner for each piece of state, no compatibility layer left behind, upgrade, and asking stops.
- **Proposal 1 marked best on:** small size and reuse of existing gates.
- **Rule 8 (only the owner sets it):** partly met for both. It depends on the chat lane's owner-typed-message check (open issue #2052 on trusting a connection's gui label).

## Slices

1. **The root fix.**
   - Record, service, migration, generator removed, the keyed `owner` line, the base instruction and the changelog entry.
   - Settings field.
   - Check: a fresh profile and an upgraded one (typed, generated and blank names) show the right line in the next model input. An old-build round trip keeps the record.
2. **Saving from chat.** `save_owner_name` and its checks. Check: owner text saves the name. Page text, another bot and a job are refused.
3. **The one ask.** The claim, the delivery ID, the fallback line and reopening on clear. Check: two bots start at once and only one asks; a crash before the reply is posted doesn't ask twice; the ask is ignored, then the name is cleared, and it is asked once more.
4. **Setup fields.** Welcome and New bot, hidden for bots on another computer and after the chat ask. Docs: `docs/bots.md`, `docs/bot-memory.md`, `docs/plans/bot-context.md` §5.1 and §9, `settingsClassification.ts`.

**Not checked without a second machine:**
- a bot living on another computer;
- a reply from the phone.

**Revisit if:**
- names need to sync across computers (Mousse ID);
- per-bot nicknames are wanted (they would be resolved at the per-bot situation read);
- bots keep using old names from memory.

**Collisions:**
- `contextPack.ts` was touched by recent bot-context branches; build on the keyed facts on master.
- The `desktop-phone-portal-pairing` branch edits `Onboarding.tsx`.

## As built

**Where it lives.**

- **The record and its rules.** `src/shared/ownerAddress.ts`: the record's shape, name checks (one line, at most 64 characters, never cut), the generator's 400 outputs (`wasGeneratedUsername`), the migration's rule (`ownerAddressFromLegacy`) and `nameSaidIn`.
- **The one writer.** `src/mms/settings/OwnerAddress.ts`, built in `MmsProfileServices` right after `SettingsStore`.
  - It migrates from the profile file as loaded. The defaults no longer hold any profile key, so the loader adds nothing there.
  - It writes through `MousseConfigStore.replaceProfileKey`, which writes the file before it changes the live copy.
  - It is synchronous, so one service thread runs one operation at a time.
- **Generic writes.** `SettingsStore.set` drops `profile` from every update and leaves it out of what it writes. `SettingsStore.get` no longer returns the old `username`.
- **Window methods.** `ownerAddress.set { name | null }` and `ownerAddress.shown { surface }`. Each emits `settings.changed`.
- **The ask.**
  - `src/mms/bots/ownerInvitation.ts` decides which turns may hold it and reads where it stands from `bots.db`.
  - The chat pack asks for the claim through `ownerInvitation`. The ask line rides with the turn's other carried lines, outside the situation budget.
  - `BotEngine.postReply` adds the fallback question.
- **The tool.** `save_owner_name` is in `src/mms/run/mcp/appTools/bots.ts`, with its checks in `BotEngine.saveOwnerName`. It is granted to chat turns only (`frontDesk`) and listed in the `you` group.
- **The UI.** The shared hook is `src/renderer/lib/ownerAddress.ts`. The fields are in `Onboarding.tsx` (Welcome), `NewBotDialog.tsx` (What it does; the draft keeps the field once shown) and `GeneralSettings.tsx` (You).

**Departures from the decision above, and why.**

- **`save_owner_name` takes `{ name }`, without a `messageId`.**
  - Why: the owner's message reaches a chat turn as its request, with no id the bot can see.
  - Instead: the tool checks each message the owner typed in that turn on its own, never the messages joined together. It saves only when one of them names the name as words of their own.
- **What counts as the bot having asked.** A reply with a question mark in any script (`?`, `？`, `؟`). Any other reply gets "What should I call you?" added.
- **Which turns may hold the ask.** A reply to a tapped answer (`owner_tap`) may, besides a greeting and a reply to a typed message: it is a reply to the owner too.
- **When the ask is spent.** Only a `text` row of the bot's counts as the reply that carried it. An error or notice row of the same turn doesn't spend it.
- **Leaving Welcome.** A typed name is saved when the person leaves Welcome by Skip setup as well as by Get started. A failed save shows a toast with Retry, and setup goes on.
- **A chip.** `save_owner_name` shows the chip "saving your name", so the owner sees the save beside the bot's confirmation.
