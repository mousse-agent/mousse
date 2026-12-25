# Isolated profiles

Status: slices 1 to 4 built. Tracking issue: #4079.

## Problem

Profiles on one computer looked separate but used one set of keys. Any profile could spend any key, a new key showed up in every profile, and Remove or Sign out took it from all of them.

## Decisions

- **Keys and sign-ins belong to a profile.** Another profile never uses, shows or removes them, and no run falls back to another profile's key or to the environment.
- **Sharing is done by hand.** To use an API key in two profiles, enter it in both. There is no "share with profile", because it would need rules for who owns, changes and deletes the key.
- **An entry exists because a person added it.** A new profile has none, the first of an installation too. Neither a saved key nor a sign-in on the computer adds one.
- **API keys in the environment are the default profile's**, as its other environment secrets are. The computer's cloud credentials (Bedrock, Vertex) work in another profile once a person adds them there.
- **Per computer:** the public model lists, agents' programs, repository locks, and the GitHub account. `gh`, Git credentials and SSH keys belong to the computer's user, so a GitHub account per profile would only look isolated.

**The limit.** All profiles run as one user of the computer. Mousse keeps its own features apart. It cannot stop a full-access agent, a terminal or another program of that user from reading the files. People who do not trust each other need separate user accounts.

## Where things are

Each profile has `auth.json`, `local-connections.json` and `models-cache.json` in its folder, and its own `ProviderAuthService`, which starts and stops with it (`profileProviders`). The two lists anyone can read (`pi-catalog-cache.json`, `openrouter-voices.json`) are read once for all.

A run on a provider the profile has no sign-in for is refused before anything starts (`admissionGate`), so no process gets a chance to find a key elsewhere.

## Signing out

A sign-out never reaches past its profile. An entry on the profile's own sign-in (a key, a home of its own) is signed out for real. An entry on this computer's sign-in only stops being used there: `sharedSignIn` marks the agents that have one per computer, and Mousse never runs their own sign-out. Signing in again first tries the computer's sign-in.

## This computer's sign-ins

`providers.instances.computerSignIns` says for one agent (Claude Code, Codex, Antigravity or OpenCode) whether the computer's own copy is installed and signed in, so a page can offer that sign-in before any entry exists. Each answer is the agent's own, asked when a page needs it. Nothing is added, recorded or signed in, and the rest of Mousse never uses the answer.

- Claude Code: `claude auth status`. Codex: `codex login status`, where only a ChatGPT sign-in counts.
- Antigravity: a session opened in an empty home, which works only on a sign-in in the system keyring. Without a keyring (many Linux servers) `agy` keeps the sign-in inside one home, so that computer has none to offer.
- OpenCode: a sign-in in its own database. It is not started for this, and a key in the environment does not count.
- Every other agent reads `unknown`. Grok Build's sign-in is always the profile's own, and an ACP agent is not known before it is installed.

Add provider asks for every agent it offers when it opens. "Use this computer's sign-in" is there only for an agent that answered `signed_in`, and adds it on the person's own setup. "Continue with …" signs in to an account of the profile's own, and never takes a sign-in the computer has.

## The one-time update

`moveKeysToProfiles` runs after the service holds the installation and before any profile starts, so nothing can refresh a sign-in meanwhile.

- One profile gets everything, and nothing is asked of its history.
- With several, a profile gets a key if it used the provider or chose it. `providersUsedBy` lists the sources: runs, bot turns, bots' and agents' definitions, the title and bot models, schedules, project defaults, and the entry's folder or account.
- What Mousse fills in by itself is not evidence. That is the provider entries, and the last model of the composer, a project or a thread: those move by themselves to a provider that is signed in.
- No evidence at all: the default profile gets it, so no key is lost.
- A sign-in whose token changes at each refresh cannot be copied: the first refresh would end the other copy. One user keeps it.

The old files are only read, a profile's own keys are never replaced, and `profile-keys.json` is written last. So a pass cut off anywhere is made again with the same result. Without the default profile's keys Mousse does not start; a problem in another profile's folder is logged and tried again at the next start.

**Accepted limits**

- A key used only for speech or web search leaves no history. It may have to be entered again in a profile that is not the default one.
- Profiles made before slice 3 keep the entries they have, so one that was given Claude Code, Codex and Antigravity on this computer's sign-in still uses it. Sign out or Remove ends that in the profile.
- A profile opened in an older version is given those three entries again, and keeps them after updating.
- Claude Code and Codex on the computer's own setup still see a key in the environment, in every profile that has such an entry.
- A key added in an older version after going back must be added again after updating.

## Slices

1. Keys, local servers and model lists per profile, with the update above.
2. Signing out of Antigravity or an ACP agent stays in the profile and never signs the computer out.
3. New profiles start empty. Add provider offers this computer's sign-in or the profile's own.
4. Sign in and out per profile with `mousse-cli`, also over SSH.
5. A release later: delete the old files in the Mousse home.
