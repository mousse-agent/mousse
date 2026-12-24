/**
 * `mousse-cli config providers add|sign-in|sign-out` for two profiles of one computer. The commands talk to the real
 * provider handlers over a gateway per profile. The agent is made up: its sign-in shows a link and takes a pasted code,
 * and it keeps an account per home, as Claude Code does.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addSignedIn, signInProvider, signOutProvider, type SignInClient, type SignInTerminal } from '../src/cli/providerSignIn'
import type { HarnessDriver } from '../src/mms/harness/driver'
import { decodeInstanceConfig } from '../src/mms/harness/driver'
import type { Harness } from '../src/mms/harness/gateway'
import { ProviderInstanceService } from '../src/mms/harness/instanceMap'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'
import type { ProtocolEvent } from '../src/mms/protocol/types'
import { adapterDriver, testHarness } from '../src/mms/run/testkit/harness'
import type { ProviderOperationEvent } from '../src/shared/harness/types'
import { PiStubAdapter } from './support/piStub'

const cleanups: Array<() => void> = []
afterEach(() => { for (const clean of cleanups.splice(0).reverse()) clean() })

const LINK = 'https://agent.example/oauth/authorize?state=s'

/** The computer: each home's account, and every sign-in that ran with what it was told about the browser. */
function computer() {
  const accounts = new Set<string>()
  const signIns: Array<{ home: string; elsewhere: boolean }> = []
  const base = adapterDriver(new PiStubAdapter())
  const driver: HarnessDriver = {
    ...base,
    kind: 'claude',
    label: 'Claude Code',
    multiInstance: true,
    privateHome: true,
    decodeConfig: (raw) => decodeInstanceConfig(raw, { privateHome: true }),
    create: (context) => {
      const home = context.env.home ?? 'computer'
      return {
        ...base.create(context),
        auth: async () => ({ state: accounts.has(home) ? 'signed_in' : 'signed_out' }),
        signIn: async (session) => {
          signIns.push({ home, elsewhere: session.remote })
          const callbacks = session.createAuthCallbacks()
          try {
            callbacks.notify({ type: 'auth_url', url: LINK })
            for (;;) if (await callbacks.prompt({ type: 'manual_code', message: 'Paste the code' }) === 'good') break
            accounts.add(home)
            return { success: true, sessionId: session.sessionId }
          } catch (error) {
            return { success: false, sessionId: session.sessionId, error: (error as Error).message }
          }
        },
        signOut: async () => { if (context.env.home) accounts.delete(home) }
      }
    }
  }
  return { accounts, signIns, driver }
}

/** One profile's service on that computer, and `mousse-cli --profile` connected to it. */
function profile(driver: HarnessDriver) {
  const home = mkdtempSync(join(tmpdir(), 'mousse-cli-sign-in-'))
  // A profile without providers.
  let stored: unknown = {}
  const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
  const harness: Harness = testHarness({ profileHome: home, instances, drivers: [driver] })
  const connection = new AbortController()
  cleanups.push(() => rmSync(home, { recursive: true, force: true }), () => harness.stop())
  const context = {
    mms: { harness }, globalSequence: () => 0,
    connection: { id: 'cli', clientType: 'cli', capabilities: new Set(), lifetime: connection.signal }
  } as unknown as HandlerContext
  const seen: ProviderOperationEvent[] = []
  const client: SignInClient = {
    request: async <T>(method: string, params?: unknown) => (await dispatchMethod(context, method, params ?? {})) as T,
    subscribe: async () => undefined,
    onConnectionClosed: () => () => undefined,
    onEvent: (handler) => harness.instances.subscribe((event) => {
      if (event.type !== 'operation') return
      seen.push(event.data)
      handler({ type: 'providers.operation', data: { event: event.data } } as unknown as ProtocolEvent)
    })
  }
  const state = async (instanceId: string) => (await harness.instances.recheck(instanceId)).auth.state
  return { client, harness, seen, state, disconnect: () => connection.abort() }
}

/** A person at the terminal who types `answers`; without more, the input has ended. */
function person(...answers: string[]) {
  const shown: string[] = []
  const terminal: SignInTerminal = {
    show: (event) => { if (event.phase === 'prompt') shown.push(event.prompt.type === 'auth_url' ? event.prompt.url : event.prompt.type) },
    note: () => undefined,
    ask: async () => answers.shift()
  }
  return { terminal, shown }
}

const OWN = 'claude:claude-code'

describe('config providers', () => {
  it('gives a profile a sign-in of its own with a pasted code, opens no browser, and signs it out, all without touching the other profile', async () => {
    const pc = computer()
    pc.accounts.add('computer')
    const [first, bot] = [profile(pc.driver), profile(pc.driver)]
    await addSignedIn(first.client, person().terminal, 'claude', { thisComputer: true })
    expect(pc.signIns).toEqual([])

    const { terminal, shown } = person('wrong', '', 'good')
    expect(await addSignedIn(bot.client, terminal, 'claude')).toMatchObject({ provider: OWN, name: 'Claude Code', state: 'signed_in' })
    expect(shown).toContain(LINK)
    expect(pc.signIns).toEqual([{ home: expect.stringContaining('home'), elsewhere: true }])
    // The terminal of this computer sees its own sign-in: only one started from another computer is kept from it.
    expect(bot.seen.some((event) => event.remoteSignIn)).toBe(false)
    expect(first.seen).toEqual([])

    // Again: signed in already, so nothing runs.
    expect((await signInProvider(bot.client, person().terminal, OWN)).message).toMatch(/already signed in/)
    expect(pc.signIns).toHaveLength(1)

    expect(await signOutProvider(bot.client, OWN)).toMatchObject({ state: 'signed_out' })
    expect(await bot.state(OWN)).toBe('signed_out')
    expect(await first.state('claude')).toBe('signed_in')
    expect(pc.accounts).toEqual(new Set(['computer']))
  })

  it('--this-computer uses the computer\'s sign-in beside one of the profile\'s own; a sign-out stays in the profile, and one command signs in again', async () => {
    const pc = computer()
    pc.accounts.add('computer')
    const [first, bot] = [profile(pc.driver), profile(pc.driver)]
    await addSignedIn(first.client, person().terminal, 'claude', { thisComputer: true })
    await addSignedIn(bot.client, person('good').terminal, 'claude')
    expect(await addSignedIn(bot.client, person().terminal, 'claude', { thisComputer: true })).toMatchObject({ provider: 'claude', state: 'signed_in' })
    expect(pc.signIns).toHaveLength(1)

    expect((await signOutProvider(bot.client, 'claude')).message).toMatch(/Your Claude Code sign-in on this computer is unchanged/)
    expect(await first.state('claude')).toBe('signed_in')
    expect(pc.accounts.has('computer')).toBe(true)
    expect(await signInProvider(bot.client, person().terminal, 'claude')).toMatchObject({ state: 'signed_in' })
    expect(pc.signIns).toHaveLength(1)

    // Signed out in the profile, then on the computer too: the same command goes on to the agent's own sign-in.
    await signOutProvider(bot.client, 'claude')
    pc.accounts.delete('computer')
    expect(await signInProvider(bot.client, person('good').terminal, 'claude')).toMatchObject({ state: 'signed_in' })
    expect(pc.signIns.at(-1)).toEqual({ home: 'computer', elsewhere: true })
  })

  it('a sign-in ends with the terminal that started it, and the next one can start', async () => {
    const pc = computer()
    const bot = profile(pc.driver)
    let asked!: () => void
    const asking = new Promise<void>((resolve) => { asked = resolve })
    const terminal: SignInTerminal = { ...person().terminal, ask: () => { asked(); return new Promise(() => undefined) } }
    const lost = addSignedIn(bot.client, terminal, 'claude')
    const ended = expect(lost).rejects.toThrow('The sign-in was cancelled.')
    await asking
    bot.disconnect()
    await ended
    expect(await bot.state(OWN)).toBe('signed_out')
    // A new command is a new connection; the entry it left is still there.
    await expect(bot.harness.instances.signIn(OWN)).resolves.toMatchObject({ kind: 'sign_in' })
  })

  it('says what it cannot do, and adds nothing then', async () => {
    const { client, harness } = profile(computer().driver)
    const { terminal } = person()
    await expect(addSignedIn(client, terminal, 'opencode')).rejects.toThrow(/one sign-in per computer.*--this-computer/)
    await expect(addSignedIn(client, terminal, 'cursor', { thisComputer: true })).rejects.toThrow(/no sign-in on this computer/)
    await expect(signInProvider(client, terminal, 'claude')).rejects.toThrow('This profile has no provider "claude". Add one with config providers add.')
    await expect(signOutProvider(client, 'claude')).rejects.toThrow(/has no provider/)
    expect(await harness.instances.snapshots({ kind: 'device' })).toEqual([])
  })
})
