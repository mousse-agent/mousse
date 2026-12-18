import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClaudeSubscriptionProviderService } from '../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { claudeResetGrants } from '../src/mms/harness/vendors/claude/usage'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'

const homes: string[] = []
const services: ClaudeSubscriptionProviderService[] = []
afterEach(() => {
  for (const service of services.splice(0)) service.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  vi.useRealTimers()
})
function fixture(query: (input: { options: Options; prompt: unknown }) => Query, extra: Partial<ConstructorParameters<typeof ClaudeSubscriptionProviderService>[2]> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'claude-usage-'))
  homes.push(home)
  const binary = join(home, 'claude')
  writeFileSync(binary, 'fixture')
  chmodSync(binary, 0o755)
  const directory = join(home, 'providers', 'claude-subscription')
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'settings.json'),
    // Models are already known, so the first sign-in check starts no model discovery.
    JSON.stringify({ loginPolicy: 'cli', binaryPath: binary, models: [{ id: 'sonnet', label: 'Sonnet' }] })
  )
  const runAuth = async () => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })
  // No local proxy unless a test sets one: nothing reads the network.
  const service = new ClaudeSubscriptionProviderService(home, new UserQuestionService(), { query, runAuth, launchConfig: () => ({ binaryPath: binary }), proxyUsage: async () => undefined, ...extra })
  services.push(service)
  return { home, service }
}
const sdkMethod = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET'
const quota = {
  rate_limits_available: true,
  rate_limits: { five_hour: { utilization: 23, resets_at: '2026-10-07T20:00:00Z' } }
}
function fakeQuery(read = vi.fn(async () => quota)) {
  return { close: vi.fn(), [sdkMethod]: read } as unknown as Query
}

describe('limit-reset grants (cedar_ember, juniper_tide)', () => {
  it('an unexpected shape shows nothing and does not throw', () => {
    for (const odd of [{ cedar_ember: { eligible: true, arm: 'reset', available: true } }, { cedar_ember: 'yes' }, { juniper_tide: [1, 2] }, { cedar_ember: { available: -3 } }, { cedar_ember: { count: 2.5 } }])
      expect(claudeResetGrants(odd as Record<string, unknown>)).toBeUndefined()
  })
})

describe('Claude subscription account quota', () => {
  it('uses an empty input stream with denied tools and skips transcript scanning', async () => {
    const read = vi.fn(async () => quota)
    const query = fakeQuery(read)
    let yielded = false
    let consumed: Promise<void> | undefined
    const { service, home } = fixture(({ prompt, options }) => {
      expect(options.tools).toEqual([])
      expect(options.mcpServers).toEqual({})
      expect(options.canUseTool).toBeTypeOf('function')
      consumed = (async () => {
        for await (const _ of prompt as AsyncIterable<unknown>) yielded = true
      })()
      return query
    })
    expect(await service.getUsage(home)).toMatchObject({ status: 'available' })
    await consumed
    expect(yielded).toBe(false)
    expect(read).toHaveBeenCalledWith({ skipBehaviors: true })
    expect(query.close).toHaveBeenCalledOnce()
    expect(service.configuredProvider()?.id).toBe('claude-subscription')
  })
  it('supports older SDKs without the experimental method', async () => {
    const query = { close: vi.fn() } as unknown as Query
    const { service, home } = fixture(() => query)
    expect(await service.getUsage(home)).toMatchObject({ status: 'unavailable', windows: [] })
    expect(query.close).toHaveBeenCalledOnce()
  })
  it('cancels pending usage on service stop without waiting for SDK completion', async () => {
    const read = vi.fn(() => new Promise<never>(() => {}))
    const query = fakeQuery(read)
    const { service, home } = fixture(() => query)
    const result = service.getUsage(home)
    await vi.waitFor(() => expect(read).toHaveBeenCalled())
    service.stop()
    expect(await result).toMatchObject({
      status: 'error',
      message: expect.stringContaining('canceled')
    })
    expect(query.close).toHaveBeenCalledOnce()
  })
  it('does not expose raw SDK error details', async () => {
    const query = fakeQuery(
      vi.fn(async () => {
        throw new Error('https://secret.example/?token=private')
      })
    )
    const { service, home } = fixture(() => query)
    expect(await service.getUsage(home)).toMatchObject({
      status: 'error',
      message: 'Unable to retrieve Claude account usage limits. Try refreshing.'
    })
  })
})
