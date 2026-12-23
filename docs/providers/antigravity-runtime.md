# Antigravity runtime

Mousse runs Google Antigravity through the `agy acp` command.

## Which executable runs

In this order:

1. **A manual path** in Settings → Providers → Antigravity. Select the `agy` or `antigravity` executable.
2. **The user's own `agy`**, found on PATH or where Google's installer puts it
   (`%LOCALAPPDATA%\agy\bin` on Windows, `~/.local/bin` elsewhere). A copy whose `--version` is
   older than 1.5.0 is passed over. It updates itself, so Mousse only shows its version and offers
   no Update for it.
3. **Mousse's own `agy`**, installed into the installation (shared by every profile).

## Mousse's own install

- Mousse installs the version Google's update feed names for this computer
  (`<feed>/manifests/<target>.json`, `NATIVE_FEED_BASE` in `nativeRelease.ts`): version 1.5.0 or
  newer, from Google's exact storage path for that version and system, and only when the download
  matches the feed's SHA-512. A download is capped at 768 MB (an executable in an archive at 1 GB).
  The macOS and Linux archive must hold exactly one plain file, `antigravity`.
- The staged executable is started as `agy acp` on a temporary profile. It must answer `initialize`
  as `Antigravity ACP Server` with exactly the feed's version. Only then does `active.json` switch
  to it, in one atomic write that keeps the previous release as the last good one. Other releases
  are removed. A release whose executable is still running stays until a later install.
- The feed is read when installing, and at most every six hours while Mousse's own install is what
  runs. When it names a newer release, the card offers Update, and the update installs on its own
  once no turn is running. When it names an older release than the installed one, the installed one
  counts as withdrawn: the last good one runs, and the feed's release installs on the next update.
  `WITHDRAWN_NATIVE_VERSIONS` lists releases Mousse itself never runs.
- Turns already running finish on their process. Idle processes close, and a busy thread switches
  on its next turn. One install runs per installation; every profile sees its progress and can
  cancel it.

## Sign-in

`agy` keeps its Google sign-in per user on this computer (the system keyring on Windows and macOS,
and on Linux with a D-Bus session; otherwise a file under its folders). Mousse's Antigravity uses
that same sign-in, whichever `agy` runs: the user's own `agy`, Mousse's install and every Mousse
profile share it. Mousse never reads the credentials itself.

- Mousse's settings and app data stay private: `agy acp` runs with `--gemini-dir
  <profile>/providers/antigravity/gemini-home` and `--app-data-dir antigravity-acp`.
- Whether `agy` is already signed in is asked of `agy` itself: it opens a session without signing in.
  This runs on Sign in, and on an explicit check (Add, Check again, after an install), never at
  start-up. When it succeeds, the card shows Signed in with no Google flow. Otherwise Google's
  sign-in runs on `agy`: an `agy` with `acp --login` runs that terminal sign-in, whose link goes to
  the browser and whose Google page shows a code to paste into Mousse, on this computer and from
  another one. `agy` 1.6.0's ACP sign-in opens a blank onboarding page instead. An older `agy`
  without `--login` keeps its browser sign-in on this computer.
- Sign out signs `agy` out on this computer, which ends the sign-in for the user's own `agy` and every
  Mousse profile too. The button's tooltip says so.

## More than one account

The first Antigravity entry is the one above, on this computer's `agy` sign-in. Each entry added after it
("Antigravity 2", "Antigravity 3", ...) is another Google account with a home of its own:

- Its settings, models and saved sessions are in `<profile>/harness/<id>/`, and `agy`'s folders, its Google
  sign-in included, in `<profile>/harness/<id>/home` (`gemini-home`, `bot-gemini-home`). Every `agy` it starts
  (turns, sign-in, the model list, the Usage page's `/usage`) gets `--gemini-dir` there and
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`, set over the entry's own variables.
- That variable makes `agy` keep the sign-in in a file under `--gemini-dir` instead of the system keyring.
  Checked on agy 1.5.17 on Windows without signing in: with it, `agy acp` logged "Using file-based token storage
  because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set" and a new home answered `Authentication required` while the
  keyring held a sign-in; without it, the same new home signed in from the keyring
  (`tests/live/antigravityAgy.test.ts`, `MOUSSE_LIVE_AGY=1`). A sign-in on an added entry was not run.
- A bot's turn on an added entry reads that sign-in where it is: `--gemini-dir` is the entry's `bot-gemini-home`
  (none of the user's hooks, MCP servers or skill links), `--app-data-dir` is a relative path to
  `gemini-home/antigravity-acp`, and its settings are its own (`--cli_dir_name bot`), so the sign-in is never
  copied and nothing a person's session saves in the entry's settings reaches the bot. A sign-in request from the
  bot's launch fails its turn and leaves the entry's sign-in and models intact. Checked on agy 1.5.20 with an added
  entry's sign-in file copied into a scratch home: the bot's Ask-mode turn ran, its grant refused a write outside
  its folder, and a new process resumed the session (`tests/live/antigravityBotTurn.test.ts`,
  `MOUSSE_LIVE_AGY_ENTRY_SIGN_IN`). An `agy` without `--cli_dir_name` runs no bot on an added entry. The first
  entry's bot keeps its own home and signs in from the keyring.
- A home that never signed in but opens a session anyway is read as an `agy` that ignores the variable: the
  entry refuses that sign-in and says to update `agy`, so it never runs on another entry's account.
- Sign out deletes `gemini-home` and `bot-gemini-home` in the entry's home (the sign-in file with them) and does
  not run `agy`'s own sign-out, which may also clear the keyring, the first entry's sign-in. Removing the entry
  deletes its home. The links to the user's `~/.gemini` skills in it are removed, never followed. Neither touches
  the first entry, another entry or this computer's `agy`.
- Not separate: what `agy` keeps outside `--gemini-dir`, such as plugin secrets (`plugin-secrets.json` in the
  user's config folder) and its user-wide keyring timeout marker. Mousse does not set these per entry.

## Limits on the Usage page

The Usage page shows each quota pool's five-hour and weekly windows (Gemini; Claude and GPT; Gemini 4
Argon), with what is left and when each resets. Mousse reads them by running the same `agy` as its
turns, with the same folders, as `agy --gemini_dir … --app_data_dir antigravity-acp -p /usage
--output-format json`, without a shell (a shell such as Git Bash rewrites `/usage` into a path).
`agy` answers from its own command, with no model turn, in about 9 s; `agy` itself asks Google.

- Only when the Usage page asks, within its deadline; reads that arrive together share one run.
  Never at start-up, and never in the background: the window ids are per pool, so the background
  limit reads, which keep only a provider's single five-hour and weekly trend, never pick it up.
- An `agy` older than 1.1.11 is never asked: it takes `/usage` as a prompt and runs a turn.
- A reply that reports a turn (`num_turns` other than 0) stops all reading for that `agy` version,
  kept across restarts, and the page shows the error.

## Stopping

Closing an agent ends its whole process tree (the agent and its helpers), not only the process
Mousse started.

## Thread titles and other single requests

Thread titles, branch names, pull request drafts, commit messages and a bot's name and digest are
single requests. They run on `acp:antigravity`: the same single-request path as any ACP agent
(`acpOneShot`), in a place of its own (`src/mms/harness/oneShot/places.ts`), with Antigravity's own
launch. The route is labelled best-effort: `agy` may run a native action before Mousse sees it and
stops the request.

- **Place:** the request's record is written under `<profile>/one-shot-ledger/` before its folder
  `<profile>/one-shot/<id>/` exists, and the process tree is recorded before `agy` starts (a
  Windows job, or a POSIX process group with its watcher).
- **Launch:** the place's empty `work` folder is both the process's working folder and the
  session's workspace, and its `tmp` folder is the temporary folder.
  The process gets only system, locale and proxy variables, none of the user's arguments, variables
  or skill links, and `--include-default-customizations=false` where `agy acp --help` lists it.
  Its settings go in a folder of their own (`--cli_dir_name one-shot-<place id>`, beside the sign-in in
  `gemini-home/antigravity-acp`): `default` agent mode, `strict` tool permission, no access outside
  the workspace, and a rule denying every action `agy` names. An `agy` without `--cli_dir_name` is
  refused.
- **Hooks and MCP servers:** `agy` reads them from `<gemini-dir>/config` (`hooks.json`,
  `mcp_config.json`), and neither `--cli_dir_name` nor `--include-default-customizations=false`
  keeps them out (checked on agy 1.5.18 with hooks and an MCP server that each write a marker). So
  the request's `--gemini-dir` is the place's empty `home`, and `--app-data-dir` points back to
  `gemini-home/antigravity-acp` by a relative
  path: `agy` refuses an absolute one and reads a relative one from the gemini dir. The sign-in and
  sessions stay where they are. The keyring sign-in of the first entry was checked on a real request;
  an added entry's file-based sign-in was not, so an "authentication required" answer there fails
  the request without signing the entry out.
- **During:** permission requests are cancelled and questions declined; file, terminal and unknown
  requests are refused. Each of these, and any tool call `agy` reports, ends the request as
  `one_shot_tool_refused`, and Automatic naming moves on to its next model. The request ends at its
  deadline, or once the answer passes 128,000 characters.
- **Quota:** a quota notice sent as the answer ("Individual quota reached. … Resets in 2h28m19s.") is
  never a title: the request fails as that model's usage limit, until the reset it names. This is
  read at the ACP boundary, so any ACP agent that answers with the same notice is handled the same way.
- **While it ends:** the process tree is ended while the refusals still listen, and its output is
  read until it closes, so a tool it reports while it ends still fails the request.
- **After:** the request waits up to 8 s for the process to end; one still running fails it. The
  tree must be proven gone (its job empty, or its group gone) before anything is touched. Then
  anything but empty folders left in `work` fails the request, and the place is removed with its
  typed leftovers: the settings folder, and the session's saved conversation, notes and annotations
  once the saved conversation names this place. Ownership is read again from the files at removal,
  and the conversation that proves it goes last. Whatever can't be removed (a locked file, a tree
  not proven gone) stays with the place's record for the places sweep, which runs a minute after the
  daemon is ready and every 30 minutes after.

## Pictures

A bot's picture on an Antigravity entry (`make_image`, [Images in `docs/bots.md`](../bots.md)) is a single request too,
in a place of its own with the same sealed settings (`AntigravityProviderService.generateImage`, `images.ts`).

- **How `agy` makes one:** its agent hands the request to its own `image-generator` subagent
  (`invoke_subagent`), which calls `generate_image` ("powered by Nano Banana") and leaves the file in the folder of the
  session that asked, `antigravity-acp/brain/<session id>/`. Seen once on agy 1.6.2, in a thread's turn: a 1024×1024 JPEG
  in 26 seconds.
- **What it may use:** one `image-generator` subagent, one `generate_image`, and `send_message` once that subagent was
  called. The subagent's type must be named, when `agy` reports the call or when it asks. Any other tool ends the
  request, as in a title's, and then no picture is taken from it, even one already in the folder.
- **One picture:** the subagent may try an image three times. The prompt asks for one, and Mousse looks at the session's
  folder four times a second and ends the run at the first whole picture: the same size in two looks, and all of it there.
  Mousse never sends the request again.
- **Another account is asked** only when none can have been made: `agy` was never asked, or it answered (signed out,
  quota used up, a failed model request, words only) with no sign of the subagent. If it is lost or runs out of time
  after it was asked, no other account is.
- **Which model passes it on:** the smallest the account lists, at its lowest level.
- **Its launch** keeps Google's default customizations, as the run above had them.
- **After:** the subagent's own session files are the place's leftovers too. Its saved conversation names the folder it
  worked in, as the agent's does (agy 1.6.2), so both prove to be the place's. A Stop in the few hundredths of a second
  between that session's file and `agy`'s record of it leaves that file behind, with no picture in it.

Not yet seen on a real account: this sealed run itself, so whether `agy` asks before these tools and accepts them under
`strict` is not proven.

## Start-up time

On Windows 11 x64 on 20 November 2026, `agy acp` 1.5.13 answered `initialize` in about
0.2 s and opened a session on an existing sign-in in about 3.5 s.
