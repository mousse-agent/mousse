import { describe, expect, it, vi } from 'vitest'
import { dispatchMethod } from '../src/mms/protocol/handlers'
import type { ProviderUsage } from '../src/shared/providerAuth'

/**
 * The usage page reads progressively: the list of providers with their last readings first, then
 * each provider on its own, within its own deadline, so a slow one never holds the others up.
 */

const reading = (id: string, patch: Partial<ProviderUsage> = {}): ProviderUsage => ({ id, label: id, status: 'available', windows: [{ id: 'five_hour', label: '5-hour limit', remainingPercent: 50 }], ...patch })

describe('the protocol methods', () => {
  function services(options: { slow?: string } = {}) {
    const providerAccess = {
      usageSlots: () => [{ id: 'xai', label: 'Grok (xAI)', authType: 'oauth' as const }, { id: 'vercel-ai-gateway', label: 'Vercel AI Gateway', authType: 'api_key' as const }],
      usageFor: vi.fn(async (id: string) => (id === options.slow ? new Promise<ProviderUsage>(() => {}) : reading(id)))
    }
    const harness = { instances: { usageSlots: () => [{ id: 'codex:chatgpt-subscription', label: 'ChatGPT subscription', signedOut: true as const }], usageFor: vi.fn(async (_scope: unknown, id: string) => ({ id, label: 'ChatGPT subscription', status: 'unavailable' as const, windows: [], signedOut: true as const, message: 'Signed out' })) } }
    const claudeSubscription = { configured: () => false }
    return { providerAccess, harness, claudeSubscription }
  }
  const call = (mms: object, method: string, params?: unknown) => dispatchMethod({ mms: mms as never, globalSequence: () => 0, connection: { clientType: 'gui' } as never }, method, params)

  it('uses a limit reset for this computer only, passing the credit on', async () => {
    const useLimitReset = vi.fn(async () => ({ outcome: 'reset' as const }))
    const mms = { ...services(), harness: { instances: { ...services().harness.instances, useLimitReset } } }
    expect(await call(mms, 'providers.useLimitReset', { providerId: 'codex:chatgpt-subscription', creditId: 'rc_1' })).toEqual({ outcome: 'reset' })
    expect(useLimitReset).toHaveBeenCalledWith({ kind: 'device' }, 'codex:chatgpt-subscription', 'rc_1')
    const remote = dispatchMethod({ mms: mms as never, globalSequence: () => 0, connection: { clientType: 'bridge' } as never }, 'providers.useLimitReset', { providerId: 'codex:chatgpt-subscription' })
    await expect(remote).rejects.toMatchObject({ code: 'forbidden' })
    expect(useLimitReset).toHaveBeenCalledTimes(1)
  })

  it('answers only a window or the CLI on this computer', async () => {
    const mms = services()
    const remote = (method: string, params?: unknown) => dispatchMethod({ mms: mms as never, globalSequence: () => 0, connection: { clientType: 'bridge' } as never }, method, params)
    await expect(remote('providers.usageSlots')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(remote('providers.getUsageFor', { providerId: 'xai' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(remote('providers.limitTrends', { range: '7d' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(remote('providers.watchUsage', { providerId: 'xai' })).rejects.toMatchObject({ code: 'forbidden' })
    expect(mms.providerAccess.usageFor).not.toHaveBeenCalled()
  })
})
