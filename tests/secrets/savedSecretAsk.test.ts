// "use posthog_api_key secret": secret_run with a saved secret its thread was not given asks the person on one card, in
// every permission mode, then runs. Nothing is given without that answer.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SecretRequests } from '../../src/mms/secrets/SecretRequests'
import { SecretVault } from '../../src/mms/secrets/SecretVault'
import { createSecretToolHost } from '../../src/mms/secrets/secretToolHost'
import { appToolRegistry, appTurn, fakeAppToolHost } from '../run/appToolsFixture'
import { delegationFixture, type DelegationFixture } from '../run/delegationFixture'

const VALUE = 'phx_Saved0wnerKey123456'
const READS = 'node -e "console.log(String(process.env.POSTHOG_API_KEY).length)"'

describe('secret_run with a saved secret the thread was not given', () => {
  let fx: DelegationFixture | undefined
  let home: string | undefined
  afterEach(() => {
    fx?.dispose()
    fx = undefined
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  const setup = async (options: { mode?: 'ask' | 'accept_edits' | 'full'; answer?: 'allow' | 'reject'; unattended?: boolean; whileAsked?: (vault: SecretVault) => void } = {}) => {
    home = mkdtempSync(join(tmpdir(), 'mousse-named-secret-'))
    const vault = new SecretVault({ profileRoot: home, threadAlive: () => true })
    vault.setKey('POSTHOG_API_KEY', VALUE)
    vault.setKey('OTHER_KEY', `${VALUE}-2`)
    // Shared with another thread by /secform: that thread's alone.
    vault.store('SHARED_KEY', 'only-for-the-other-thread', { keep: 'saved', threadId: 'other', shareId: 'form' })
    const secrets = createSecretToolHost({ vault, requests: new SecretRequests(vault), scratchRoot: join(home, 'run') })
    fx = delegationFixture()
    const run = await fx.runningRun('parent')
    const asked: Array<{ prompt: string; reason?: string; given: boolean }> = []
    const fake = fakeAppToolHost({
      secrets: () => secrets,
      permissionModeFor: () => options.mode ?? 'full',
      askApproval: async (_threadId, questions, ask) => {
        asked.push({ prompt: questions[0]!.prompt, reason: ask.approval.reason, given: vault.usableIn('POSTHOG_API_KEY', 'parent') })
        options.whileAsked?.(vault)
        return { permission: options.answer ?? 'allow' }
      }
    })
    const { registry, turns, request } = appToolRegistry(fx.engine, fake.host)
    turns.register(appTurn({ threadId: 'parent', runId: run.runId, projectPath: home, ...(options.unattended ? { approvals: 'never' as const } : {}) }))
    const call = (names: string[], command = READS) => registry.call('secret_run', { command, secrets: names.map((name) => ({ name })) }, request({ threadId: 'parent', runId: run.runId }))
    return { asked, vault, call }
  }

  it.each(['full', 'accept_edits', 'ask'] as const)('asks once in %s mode, naming the secret and the command, then runs', async (mode) => {
    const { call, asked, vault } = await setup({ mode })
    const outcome = await call(['posthog_api_key'])
    expect(asked).toHaveLength(1)
    expect(asked[0]!.prompt).toContain('POSTHOG_API_KEY')
    expect(asked[0]!.prompt).toContain(READS)
    expect(asked[0]!.prompt).not.toContain(VALUE)
    // Only a person may answer it, and nothing is given before they do.
    expect(asked[0]!.reason).toMatch(/Only you can allow this/)
    expect(asked[0]!.given).toBe(false)
    expect(outcome.isError).toBeFalsy()
    expect(outcome.text).toContain(String(VALUE.length))
    expect(vault.usableIn('OTHER_KEY', 'parent')).toBe(false)
  })

  it('does not ask for it again in that thread', async () => {
    const { call, asked } = await setup()
    await call(['POSTHOG_API_KEY'])
    expect((await call(['POSTHOG_API_KEY'])).isError).toBeFalsy()
    expect(asked).toHaveLength(1)
  })

  it.each([
    ['the person declines', { answer: 'reject' }, 1],
    ['nobody can answer', { unattended: true }, 0]
  ] as const)('runs nothing and gives nothing when %s', async (_name, options, cards) => {
    const { call, asked, vault } = await setup(options)
    expect((await call(['POSTHOG_API_KEY'])).isError).toBe(true)
    expect(asked).toHaveLength(cards)
    expect(vault.usableIn('POSTHOG_API_KEY', 'parent')).toBe(false)
  })

  it('gives only what the card named, when another secret of the call is replaced while it waits', async () => {
    const { call, asked, vault } = await setup({
      whileAsked: (store) => {
        store.delete('OTHER_KEY')
        store.setKey('OTHER_KEY', 'a-new-value-the-card-never-named')
      }
    })
    vault.grant('OTHER_KEY', 'parent')
    expect((await call(['POSTHOG_API_KEY', 'OTHER_KEY'])).isError).toBe(true)
    expect(asked).toHaveLength(1)
    expect(asked[0]!.prompt).not.toContain('OTHER_KEY')
    expect(vault.usableIn('OTHER_KEY', 'parent')).toBe(false)
    expect(vault.usableIn('POSTHOG_API_KEY', 'parent')).toBe(false)
  })

  // A call that can't run anyway shows no card and gives nothing.
  it.each([
    ['a secret shared with another thread', ['SHARED_KEY'], READS],
    ['a missing secret beside a saved one', ['POSTHOG_API_KEY', 'NOPE_KEY'], READS],
    ['a command that reads the variable by a spelling that would be empty', ['posthog_api_key'], 'echo "$posthog_api_key"']
  ])('refuses %s without a card', async (_name, names, command) => {
    const { call, asked, vault } = await setup()
    expect((await call(names, command)).isError).toBe(true)
    expect(asked).toEqual([])
    expect(vault.usableIn('POSTHOG_API_KEY', 'parent')).toBe(false)
    expect(vault.usableIn('SHARED_KEY', 'parent')).toBe(false)
  })
})
