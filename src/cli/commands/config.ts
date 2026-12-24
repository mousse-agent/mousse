import type { ParsedArgs } from '../parseArgs'
import { flagString } from '../parseArgs'
import { exitWithError, writeOutput } from '../output'
import { closeMmsContext, openMms } from '../mmsContext'
import { CONFIG_HELP } from '../help'
import { promptLine, promptSelect } from './chat'
import { addProvider, providerAddOptions } from '../providerSetup'
import { addSignedIn, CommandTerminal, signInProvider, signOutProvider, type SignInClient } from '../providerSignIn'

export async function runConfig(args: ParsedArgs): Promise<void> {
  const { globals, subcommand, positional } = args

  if (!subcommand || subcommand === 'help' || globals.help) {
    process.stdout.write(CONFIG_HELP)
    return
  }

  if (subcommand === 'providers') {
    await runConfigProviders(args)
    return
  }

  const ctx = await openMms(globals)
  const client = ctx.client

  try {
    switch (subcommand) {
      case 'list':
      case 'get': {
        const res = await client.request<{ settings: unknown }>('settings.get')
        if (subcommand === 'get') {
          const path = positional[0]
          if (!path) exitWithError('config get requires a dotted path.', globals.mode)
          writeOutput(globals.mode, getByPath(res.settings, path))
        } else {
          writeOutput(globals.mode, res.settings)
        }
        break
      }
      case 'set': {
        const path = positional[0]
        const rawValue = positional.slice(1).join(' ')
        if (!path || !rawValue) {
          exitWithError('config set requires <path> <json-value>.', globals.mode)
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(rawValue)
        } catch {
          parsed = rawValue
        }
        const partial = pathToPartial(path, parsed)
        await client.request('settings.set', { partial })
        writeOutput(globals.mode, { path, value: parsed })
        break
      }
      default:
        exitWithError(`Unknown config subcommand: ${subcommand}`, globals.mode)
    }
  } finally {
    await closeMmsContext(ctx)
  }
}

async function runConfigProviders(args: ParsedArgs): Promise<void> {
  const { globals, flags } = args
  if (args.positional.length) return runProviderAction(args)
  // The key is saved below, once the provider is added; the global `--api-key` only replaces one.
  const ctx = await openMms({ ...globals, provider: undefined, model: undefined, apiKey: undefined })
  const client = ctx.client

  try {
    let providerId = flagString(flags, 'provider') ?? globals.provider
    let model = flagString(flags, 'model') ?? globals.model
    const apiKey = flagString(flags, 'api-key') ?? globals.apiKey

    const options = await providerAddOptions(client)
    if (!providerId) {
      providerId =
        (await promptSelect(
          'Select orchestrator provider:',
          options.filter((o) => o.methods.includes('api_key') && !o.runsAs).map((o) => ({ id: o.id, label: o.label }))
        )) ?? undefined
    }

    if (!providerId) {
      exitWithError('No provider selected. Use --provider.', globals.mode)
    }

    const added = await addProvider(client, providerId!, apiKey, options)

    if (!model) {
      model = await promptLine('Default model id (optional): ')
    }

    if (model?.trim()) {
      await client.request('settings.set', {
        partial: { provider: { instanceId: added.instanceId, llmProvider: providerId, model: model.trim() } }
      })
    }

    const settings = await client.request<{ settings: { provider: { model?: string } } }>(
      'settings.get'
    )
    writeOutput(globals.mode, {
      provider: providerId,
      model: model?.trim() || settings.settings.provider.model,
      configured: added.configured
    })
  } finally {
    await closeMmsContext(ctx)
  }
}

/** `config providers add|sign-in|sign-out <provider>`, in the profile `--profile` names. */
async function runProviderAction({ globals, flags, positional }: ParsedArgs): Promise<void> {
  const [action, provider] = positional
  if (action !== 'add' && action !== 'sign-in' && action !== 'sign-out') exitWithError(`Unknown config providers action: ${action}. Use add, sign-in or sign-out.`, globals.mode)
  if (!provider) exitWithError(`config providers ${action} requires a provider, such as claude or openrouter.`, globals.mode)
  const method = flagString(flags, 'method')
  const ctx = await openMms({ ...globals, provider: undefined, model: undefined, apiKey: undefined })
  const { client, request } = ctx.client
  const daemon: SignInClient = {
    request,
    onEvent: (handler) => client.onEvent(handler),
    onConnectionClosed: (handler) => client.onConnectionClosed(handler),
    subscribe: (after) => client.subscribe(after)
  }
  const terminal = new CommandTerminal(globals.mode)
  try {
    const result =
      action === 'sign-out' ? await signOutProvider(daemon, provider)
      : action === 'sign-in' ? await signInProvider(daemon, terminal, provider, method)
      : await addSignedIn(daemon, terminal, provider, { thisComputer: flags.get('this-computer') === true, ...(method ? { method } : {}) })
    writeOutput(globals.mode, result, () => result.message)
  } finally {
    terminal.close()
    await closeMmsContext(ctx)
  }
}

function getByPath(obj: unknown, path: string): unknown {
  const parts = path.split('.')
  let cur: unknown = obj
  for (const p of parts) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[p]
  }
  return cur
}

function pathToPartial(path: string, value: unknown): Record<string, unknown> {
  const parts = path.split('.')
  const root: Record<string, unknown> = {}
  let cur = root
  for (let i = 0; i < parts.length - 1; i++) {
    const next: Record<string, unknown> = {}
    cur[parts[i]] = next
    cur = next
  }
  cur[parts[parts.length - 1]] = value
  if (parts[0] === 'settings' && parts.length > 1) {
    return root.settings as Record<string, unknown>
  }
  return root
}
