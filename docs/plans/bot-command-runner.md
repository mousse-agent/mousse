# Mousse's command runner for bots

A bot's background commands (`watch_start`) start through one Mousse-owned runner (`src/mms/bots/sandbox/commandRunner.ts`). This is the first step of the design for #114 (one runner for every bot command on Windows, macOS, Linux and WSL); the owner's sandbox setting it reads is in [bot-sandbox-setting.md](bot-sandbox-setting.md).

## What it does

- **Checks the setting at the moment it starts a command.** A start carries the setting's revision the turn read; if the owner changed the setting since, nothing runs and the bot is told (`BOT_RUNNER_FENCED`).
- **Owns the command's lifetime.**
  - Windows: `mousse-bot-run.exe` (`native/bot-runner`, Rust, `windows-sys` only) makes an unnamed Job object that ends its programs when it closes, creates the command suspended, puts it in the job, and only then lets it run. When the command exits, anything it left in the job is ended and its output says how many; when Mousse stops the helper, the job closes and everything in it ends. The helper is built with `scripts/build-bot-runner.mjs` and packaged as `resources/bot-runner/mousse-bot-run.exe`. A checkout or package without it runs commands as before (the process tree).
  - Linux and WSL 2 with the sandbox on: bubblewrap's own PID namespace, which ends with the command.
  - macOS, and Linux with the sandbox off: the command's process group. A program that leaves the group is not followed, and nothing says it is.
  - About shows which (`BotSandboxView.runnerLifetime`, the Sandbox dialog's **Stopping** row).
- **Keeps a command the sandbox can't start.** It provably never started: the sandbox was unavailable when the bot asked, or the sandbox's own program could not be spawned. Mousse keeps it in memory for a day, under the revision it was read with, and posts a card for it with **Allow once** and **Keep allowing** (`BotSandboxCard.launch`). `bots.sandbox.launch` (a person at a Mousse window only, bound to the bot, the bot's computer and the card's revision) lets it through once:
  - Allow once starts that exact command once outside the sandbox; the setting is unchanged.
  - Keep allowing keeps allowing only what the card stated, then starts it: a saved allowance on the bot's setting (`BotSandboxAllowance`), for background commands on this computer, shown in the Sandbox dialog and removable there. Where the runner can't give the chosen network, background commands use this computer's network instead, their files still limited; for any other reason, they run outside the sandbox while it can't start here for that reason. The sandbox stays on for everything else. Removing it stops what it let start. **Turn off this limit** is the way to switch the sandbox off.
  - It is checked again first (paused, Run commands, Full commands for a destructive one). A refusal, a newer revision, or a second answer starts nothing.
- **Stops what a stricter setting no longer allows.** Turning the sandbox on, or a network change that is not only wider, stops the commands the runner started under the looser setting. Their wake tells the bot a sandbox change stopped them and to check what they did before running them again. Any change drops kept commands.

- **Never starts a command twice for one call.** `watch_start` keeps each call's answer under its key (the call's `clientRequestId`): a retry under it starts nothing and gets the first call's `watcherId` (`replayed`); another command under the same key is refused; one kept for the owner's card is not kept twice. A start that failed keeps nothing, so a retry may start it.

## What the bot is told

Every kept command has one wake. It fires once: when the command ends after the owner let it through (saying so), or when it never ran (the setting changed, the bot was paused or lost Run commands, Mousse restarted, the day passed, or it could not start after all). A sandboxed command whose output only reads as the sandbox failing to start may have run: its wake says to check before running it again. A command's title and text are quoted in the wake, never written into Mousse's sentences.

## Turning it off

`MOUSSE_BOT_RUNNER=legacy` (or `off`, `0`) starts background commands as before the runner: no fence, no kept commands, no Job object, and a command the sandbox can't start is refused. Saved settings keep their meaning either way.

## Not in this step

- Secret commands, Pi's `bash`, and the providers' own commands (Claude Code, Codex, Antigravity) still start on their own paths.
- Local-port access.
- Kept commands live in memory: a restart drops them, and their wake says so.
