<p align="center">
  <img src="docs/images/readme-hero.jpg" alt="Mousse. Every agent. One window." width="100%" />
</p>

<h1 align="center">Mousse</h1>

<p align="center">
  <strong>Run AI agents on your own machines — reach them from any device, any time.</strong>
</p>

<p align="center">
  <a href="https://github.com/mousse-agent/mousse/releases"><strong>Download Desktop</strong></a> ·
  <a href="https://github.com/mousse-agent/mousse-client"><strong>Mobile &amp; Web</strong></a> ·
  <a href="https://github.com/mousse-agent/mousse-net"><strong>Networking</strong></a> ·
  <a href="https://mousse.work">Website</a> ·
  <a href="docs/">Docs</a>
</p>

<p align="center">
  <a href="https://github.com/mousse-agent/mousse/actions/workflows/ci.yml"><img src="https://github.com/mousse-agent/mousse/actions/workflows/ci.yml/badge.svg?branch=master" alt="CI" /></a>
  <a href="https://github.com/mousse-agent/mousse/actions/workflows/nightly.yml"><img src="https://github.com/mousse-agent/mousse/actions/workflows/nightly.yml/badge.svg" alt="Nightly" /></a>
  <a href="https://github.com/mousse-agent/mousse/releases/latest"><img src="https://img.shields.io/github/v/release/mousse-agent/mousse?label=release" alt="Latest Release" /></a>
  <a href="https://github.com/mousse-agent/mousse/commits/master"><img src="https://img.shields.io/github/commit-activity/m/mousse-agent/mousse" alt="Commit Activity" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/mousse-agent/mousse" alt="MIT License" /></a>
</p>

Mousse is a free, open-source desktop app for working with AI agents on your own hardware. Your files and keys stay on your machines, while you control everything from your desk, another computer, or your phone.

- **Everywhere you are** — Link computers over encrypted peer-to-peer or self-hosted relay connections ([`mousse-net`](https://github.com/mousse-agent/mousse-net)) and check in from Android, iOS, or the web ([`mousse-client`](https://github.com/mousse-agent/mousse-client)).
- **Bring your own AI** — Works with Claude Code, Codex, Google Antigravity, Grok Build, any [ACP](https://agentclientprotocol.com) agent, or API keys (Anthropic, OpenAI, Grok, Bedrock, Vertex AI).
- **Automate & share** — Schedule background jobs, save repeatable workflows, and bring teammates and bots together in **Spaces** using one owner's setup.
- **Yours to keep** — MIT licensed, no paywalls, no device limits, no lock-in.

> **Built with Mousse, every day.** We live in Mousse to develop Mousse itself — shipping daily nightlies and catching rough edges fast. It's still early, so [issues and PRs](https://github.com/mousse-agent/mousse/issues) are always welcome.

## Get started

1. Download **Mousse** for Windows, macOS (Apple silicon), or Linux from [Releases](https://github.com/mousse-agent/mousse/releases) *(daily nightlies included)*. On an Intel Mac, [build it from source](#for-developers).
2. Connect an agent CLI ([Claude Code](https://claude.com/product/claude-code), [Codex](https://developers.openai.com/codex/cli), etc.) or an API key in **Settings → Providers**.
3. Optional: pair your phone or browser with [**mousse-client**](https://github.com/mousse-agent/mousse-client).

## For developers

Requires Node 24+ and Git:

```bash
git clone https://github.com/mousse-agent/mousse.git && cd mousse
npm install && npm run dev
```

To make an installable app for the computer you are on, see [Releases and versions](docs/releases.md); on a Mac it is `npm run dist:mac`.

- **Ecosystem:** [mousse-client](https://github.com/mousse-agent/mousse-client) (Android, iOS & Web) · [mousse-net](https://github.com/mousse-agent/mousse-net) (open Rust engine for encrypted device pairing, routing & self-hosted relays)
- **Docs:** [Architecture](docs/ARCHITECTURE.md) · [Configuration](docs/CONFIGURATION.md) · [Desktop pill](docs/pill.md) · [Headless CLI](docs/CLI.md) · [Releases](docs/releases.md)
- **Contributing:** Open an issue before large changes; small PRs are welcome ([conventions](docs/team-workflow.md)). Report security bugs via GitHub Security Advisories.
- **License:** [MIT](LICENSE)
