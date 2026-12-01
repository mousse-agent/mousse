import { lockedEnv } from '../harness/env'

/**
 * How a personal bot's `secret_run` runs (bot/thread parity, the bot's "use secrets you give it"). A thread's agent runs
 * its secret command as its own commands run. A bot's commands run inside its runtime, which Mousse can't run a command
 * in from the service, so a bot's secret command runs on Mousse's own runner (`bots/sandbox/mousseRunner.ts`), as its
 * background commands do (`watch_start`), never with the service's environment. It needs "run commands", so it never
 * reaches more than the owner allowed that bot's commands:
 *
 * - **Environment.** The bot's locked command environment (`lockedEnv`, as its background commands get it: the
 *   platform's own variables and proxies, `TMPDIR` in its scratch folder), plus only the secrets the call names. No
 *   ambient credential or other variable of the owner's comes through, whether its sandbox is on or off.
 * - **Folders and network** follow the owner's sandbox setting, read for Mousse's runner (`BotCommandSandbox.runner`):
 *   held, in the sandbox with only the bot's folders writable and the network as the owner set it; open, in a shell from
 *   its files folder like the owner's own commands; unavailable, not at all.
 */

/**
 * The environment of a bot's secret command: its locked command environment, as its background commands get it
 * (`BotEngine.startWatcher`), `TMPDIR` in its scratch folder. The secrets are added by `runWithSecrets`.
 */
export function botSecretEnv(base: NodeJS.ProcessEnv, scratch: string, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  return lockedEnv({ platform, base, driver: 'pi', credential: 'api_key', scratch })
}
