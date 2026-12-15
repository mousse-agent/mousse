> Historical: Mousse ID was removed. This note describes it as it was; Mousse Plus replaces it.

# What bots call you

Status: built.

## The problem

Every profile got a random two-word name ("Wobbly Pickle") the first time its settings loaded. Nothing in the app showed it, and every bot was told "The owner is Wobbly Pickle." The person couldn't say what bots should call them. At the root, the name bots read was a placeholder that the settings loader filled in, so "no name" looked the same as "a name the person chose".

## The record

There is one record on the profile: `settings.profile.ownerAddress`.

| Field | Meaning |
|---|---|
| `name: string \| null` | `null` means unset. A string is a name the person gave. Nothing else ever supplies a name. |
| `setupShown`, `newBotShown` | The Welcome field and the New bot field were each given to a window once. |
| `invitation: { deliveryId, botId, at, spentAt? } \| null` | The one chat ask. A chat turn holds it (`deliveryId` is its activation); `spentAt` is when its name question was posted. Clearing the name in Settings resets it. |

- **One writer.** `OwnerAddress` (`src/mms/settings/OwnerAddress.ts`), built in `MmsProfileServices` right after `SettingsStore`, is the only writer. It writes through `MousseConfigStore.replaceProfileKey`, which writes the file before it changes the live copy, so a failed write throws and the old value stays. Its methods are synchronous, so the service thread runs one at a time: two bots or two windows can't both win a claim.
- **No other way in.** `SettingsStore.set` drops `profile` from every update and leaves it out of what it writes, so `settings.set`, `mousse config set` and a whole settings object sent back by an older window can't change the record. `ownerAddress.set` and `ownerAddress.shown` answer only a Mousse window on this computer: the CLI, agents and other computers are refused.
- **Old key.** `settings.profile.username` is read once, to migrate, and never again. The random-name generator is gone from the defaults and from the loader, and `SettingsStore.get` no longer returns the old key.
- **Upgrade.** The migration runs once, when the record is missing, and reads the file as loaded (the defaults hold no profile key):
  - A non-blank `username` that is not exactly one of the generator's 400 outputs is kept as written.
  - An exact generator output, a blank or a missing value becomes `null`.
  - `username` itself is left as it is, for older builds.
  - Known limit: someone who once typed exactly "Rusty Fox" can't be told apart from a generated "Rusty Fox", so they are asked again.
- **Older builds.** An older build opening the same profile keeps the record (checked by hand on the design). It may write a new random `username` and show it to its own bots. The newer build ignores that value.
- **Packs frozen before the upgrade.** The packs frozen per activation carry a format version. One without it may say "The owner is Wobbly Pickle.", so it is built again at the turn's next dispatch, a waiting run's included. A running chat epoch's update then sends the changed `owner` fact. Building it moved the epoch's chat cursor past what it held, so it is built again from the first chat line it held: a work report in it is not lost. An epoch's start is built again as a start.

## What bots are told

- Key `owner`, in every pack's situation:
  - set: `What to call the owner: "Sam".` (the name JSON-quoted, as data)
  - unset: `What to call the owner: no name is set, so use none.`
- Key `ownerLanguage`: `The owner writes in <language>.`
- Base instructions: `Use only the name in your situation for your owner. If none is set, use no name: never guess one or take one from memory, files or old chats, and don't ask unless your situation tells you to. When your owner tells you what to call them, or answers your question about it, use save_owner_name, and confirm only after it is saved.`
- Changelog entry 45, sent once to existing bots: `Your owner's name now comes only from your situation. If none is set, use no name, even if you used one before.`
- Only the turn that holds the ask: `In this reply only, unless your owner already told you, ask in your own words what they'd like you to call them. Keep it brief and easy to skip. Put that question alone on the last line of your reply, starting with [[ask-name]]. Mousse removes the marker and shows that line as its own message, so don't ask it anywhere else.`

## The one chat ask

- **Who holds it.** While the name is unset and the ask unspent, the first greeting or reply to the owner (`owner_message`, `owner_tap` or `first_message` turns) of any bot on the profile claims it when its pack is built (`botInvitationClaim`). Work, schedules, wake-ups, threads and other bots' messages never do.
- **How long.** The turn holds it until its name question is posted, or until it can post nothing more: it ended, and its final words are not on their way (`BotEngine.replyPending`, up to a few seconds after the turn ends). A turn that failed or posted no question frees it for the next turn. A turn whose bot was removed frees it too.
- **The question.** `BotEngine.postReply` takes the line the bot marked with `[[ask-name]]` out of its reply and posts it as a message of its own after the reply (`bm_<activation>_name`). When the bot marked none, a reply with words gets Mousse's `What should I call you?` as that message. A reply with no words (a question card or a card alone), or one at a permission wall, gets no unmarked question; a later reply of the same turn may. A marked line never shows on any other turn (a name set, or the ask spent): its question is dropped, and a reply with nothing else posts nothing.
- **The marker.** It counts only at the start of a line: in any case, with spaces inside (`[[ Ask-Name ]]`), more than once, and inside simple Markdown (bold, italics, a code span, a list bullet or a quote), whose leftover marks are dropped with it. A marker alone on its line takes the next line as its question. Windows line endings read the same. A reply that ends in the middle of a marker (`[[ask-`) loses it. One in the middle of a sentence, or in a fenced code block, is the bot's words and stays.
- **Not on screen in the chat.** The question shows only as its own message. While a chat reply is written, the message events of the bot's home thread, which windows, phones and other computers get, carry it without the marked line and anything after it, or a marker it is still writing at the end (`withoutNameQuestion`, in `OrchestratorService.shownMessage`); the home thread's stored row drops it once the turn ends. The chat's live reply drops the same, for a service that still sends it, and so do a stopped reply and the voice reading it aloud. Work threads are never filtered. Not filtered: reading the stored thread itself (loading or paging it), which still holds the line for a turn that was stopped or published applets, and the activation's result, which the chat reads the question from.
- **Spent.** The ask is spent (`spentAt`) just before the question is posted, so a crash can never let a second turn ask. Answering, declining and ignoring leave it spent. Clearing a chat, resetting or deleting a bot never reopens it; only clearing the name in Settings does, once. A reply that asks something else ("Which inbox should I check?") never spends it.
- **The owner already said it.** If the owner's message already says "call me Sam", the bot saves it with `save_owner_name`, and no question is posted.

## Saving from chat

`save_owner_name { name }` is a core tool of the main chat only (listed directly on every runtime), never work, a consult or a subagent.

- **Checks** (`BotEngine.saveOwnerName`): the turn is a chat turn of that bot, and one message the owner typed in this turn names the name as words of its own (`nameSaidIn`: case and spacing aside, never inside a longer word, so "Sam" is not in "Samantha"; in scripts without spaces, such as Chinese, Japanese and Korean, the letters around it don't count). Tapped answers are the bot's words and don't count.
- **Whose name.** The tool can't tell the owner's own name from one they mention about someone else ("My colleague Samantha"). Its description says never to use it for such a name; the bot's confirmation shows the save, and Settings corrects it.
- **Results.** `Saved. Every bot will use it from its next turn.` or `Not saved: <reason>. Tell your owner, and that they can set it in Settings → General.`
- The bot's message saying it saved the name has the chip "saving your name", and the name shows at once in every window's Settings.

## Setup and Settings

One optional field each, never blocking:

- **Set up Mousse → Welcome:** "What should bots call you?", note "Optional. Change it later in Settings.", placeholder "Your name". Leaving Welcome (Get started or Skip setup) saves a name typed there; a failed save shows a toast with Retry.
- **New bot → What it does:** under "What should it do?", label "What should bots call you?", placeholder "Optional. Every bot will use this name." Not shown, and not used up, while another computer can be picked under Lives on (that step comes later, and a bot there reads that computer's name). The bot is made even if the name is not saved; the failure is said in its new chat.
- **Settings → General → You → What bots call you:** "Every bot uses only this name.", placeholder "Not set". Saves on Enter or when the field loses focus; emptying it clears the name and opens the chat ask once more.
- **Once, in one window.** A setup field shows while no name is set, it was never shown there, and the chat ask is unspent. The window claims it first (`ownerAddress.shown` answers `claimed`), and only the window that got it shows it, each time that page or dialog opens. A claim tells the other windows. A window keeps its claims per profile: after it moves to another profile, that profile's own claim decides.
- **Setup saves keep a newer name.** Welcome and New bot save with `setup: true`: only while no name is set, so a draft typed earlier never overwrites a name saved since in Settings or from a chat. Welcome may correct the name it saved itself: it sends that name as `replaces`, and the save goes through while the name is still that. A save refused because another name was saved first is said in a toast. New bot sends the name only while its field shows; a name typed there stays in the draft when New bot is closed on a later step, and Create bot saves it after it opens again.

## Not checked

- A bot living on another computer.
- A reply from the phone.
- How real models word the question and use the marker.

## Revisit if

- names need to sync across computers (Mousse ID);
- per-bot nicknames are wanted (they would be resolved at the per-bot situation read);
- bots keep using old names from memory.
