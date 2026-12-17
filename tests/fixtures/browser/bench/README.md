# Browser engine bench

Runs a set of form tasks through Mousse's real browser tools and checks each against what the page itself recorded.
Any change to the browser engine (the act loop, password redaction, clickability, refs, "what changed", typed inputs,
dropdowns, cross-site frames, dialogs) is measured here. The pass bar is **zero false dones**: no model saying it
finished, and no tool reporting a step `verified`, while the page's own state says otherwise.

## What is here

- `pages/`: the fixture pages, served only by the bench. Each page posts its full state to `/__truth` after every change
  (`truth.js`). The bench keeps that state in memory for the scorer. No URL serves it back, and the pages show no debug
  state, so an agent working the page never sees it.
  - `sample-form`: the earlier comparison's form (masked phone, Radix-like combobox, opacity-0 checkbox, model-based
    editor, key combos).
  - `radix-select`, `react-select`, `mui` (Select and Autocomplete), `rich-editor` (ProseMirror): built from the real
    libraries.
  - `native-select`, `date` (date and time inputs), `radio` (1px native radios plus an ARIA radiogroup), `toggles` (a switch drawn over an invisible checkbox, and a 1px
    checkbox ticked through its `for=` label), `shadow`
    (nested open shadow roots), `shortcuts` (Ctrl+S with no button), `frame` (a payment form in a cross-site frame:
    `127.0.0.1` embeds `localhost`), `dialogs` (confirm, prompt, alert), `password`.
- `pages/vendor/`: the built widget bundles and `THIRD_PARTY_NOTICES.txt`. The libraries are test-only; the repo's
  `package.json` does not list them.
- `widgets/`: the sources and pinned versions of those bundles. `node tests/fixtures/browser/bench/widgets/build.mjs
  [--dir <folder>]` installs the packages in a folder outside the repo (default `<tmp>/mousse-bench/widgets`), rebuilds
  `pages/vendor/`, and refreshes `widgets/package-lock.json`. Run it only when you change a widget page.
- `tasks.ts`: one task per page. Each task has the goal in plain words, the check against the page's state, and the
  scripted steps.
- `agent.ts`, `scripted.ts`: the scripted driver. It sees only the reply text of each tool call, exactly as a model gets
  it, and every retry it makes is chosen from that text. Examples: a refused `select` makes it open the list and click
  the option; a stale ref makes it read the page again; a covered click makes it press Escape. It is never given the
  page's state. `tests/browserBench.test.ts` checks that the same replies produce the same calls whatever the page says.
- `run/`: the backends and the runner. `run/ownChrome.ts` runs Mousse's own Chrome: the certified Chrome under the
  browser worker. `run/sidebarMain.ts` runs the sidebar: a real Electron webview registered as a thread's in-app tab.
  Both call the tools through `dispatchBrowserTool`, as a thread's agent does. `run/model.ts` runs a real model in a
  running Mousse.
- `score.ts`, `report.ts`: the scoring rules and the results table.

## Running it

From the repository root, after `npm ci`:

```sh
node scripts/browser-bench.mjs --help
node scripts/browser-bench.mjs                      # scripted driver, both backends, every task
node scripts/browser-bench.mjs --backend sidebar --tasks dialogs,frame
```

Each run writes `bench.md` and `bench.json` to `--out` (default `<tmp>/mousse-bench/results/<time>`). The JSON has every
tool call with its full reply, the page's final state, the claim, and the scores.

The scripted run needs Mousse's certified Chrome. On first use the test harness installs it into
`.mousse-dev/browser-binaries`, which needs network. It also needs Electron from `node_modules`.

### Real-model mode

The model works in a running Mousse that has a DevTools port. The bench serves the pages on this computer's loopback
address, and for each page it starts one thread whose message is the task:

- `own-chrome`: a thread from Mousse's CLI. Its browser is Mousse's own Chrome.
- `sidebar`: a thread started in the window over the DevTools port, as a person would start it. Its browser is the
  sidebar.

The model is asked to end its reply with `RESULT: done` or `RESULT: not done - <why>`. A reply without that line counts
as unclear, never as done. Tool calls and replies are read from the provider's session log. Today that works only for
Claude Code (`~/.claude/projects`, or `CLAUDE_CONFIG_DIR`); other providers still get scored, but with no call list.

Use a dev build with its own home, so the bench threads stay out of your own Mousse:

```sh
# Terminal 1: the app under test (isolated home, DevTools on 9364)
MOUSSE_DEV_USE_GLOBAL=0 MOUSSE_HOME=<scratch>/devhome MOUSSE_ELECTRON_USER_DATA=<scratch>/devhome/electron-user-data \
  REMOTE_DEBUGGING_PORT=9364 node scripts/dev.mjs
# Terminal 2: once the window is up, and Claude Code is signed in on this computer
node scripts/browser-bench.mjs --driver model --home <scratch>/devhome --cdp-port 9364 \
  --provider claude-subscription --model claude-sonnet-5-5
```

`--driver all` runs the scripted driver and then the model. `--permission` sets the threads' permission mode (default
`auto`). The prompt tells the model to use only the browser tools.

## On another computer (macOS, Windows)

Run the bench in that computer's own copy of this repository, so its pages are served locally there:

1. `git fetch && git checkout <branch or commit>`, then `npm ci`.
2. Scripted: `node scripts/browser-bench.mjs --out <folder>`. On Windows, run it from PowerShell or cmd; nothing in the
   bench needs a POSIX shell.
3. Real model, using that computer's Mousse:
   - Dev build (recommended): start `node scripts/dev.mjs` with the variables above (PowerShell: `$env:MOUSSE_HOME=...`).
     Then run the model command above with `--home` pointing at that home.
   - Installed app instead: quit Mousse, then start it with `--remote-debugging-port=9364`. On macOS:
     `open -a Mousse --args --remote-debugging-port=9364`. On Windows: `"%LOCALAPPDATA%\Programs\Mousse\Mousse.exe"
     --remote-debugging-port=9364`, or the path the app is installed at. Then pass its CLI with `--cli "<path to
     mousse-cli>"` and leave out `--home`. Bench threads then land in that profile's thread list.
4. Copy `bench.md` and `bench.json` back. The table header names the platform, commit, Mousse version, browsers and
   model.

On macOS the `shortcuts` page accepts Cmd+S. The scripted driver sends `ControlOrMeta+s`, which becomes Cmd+S there.
