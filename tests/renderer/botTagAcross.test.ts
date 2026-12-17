// @vitest-environment jsdom
/**
 * Tagging a bot of another computer that is not shared with this one (docs/bots.md, "Replies and tags across
 * computers"), as the owner sees it: an `@Loki` typed or picked becomes the same chip as a local bot's, in the composer
 * and in the sent message; a typed `@word` that names no bot it knows stays text; the owner's message shows its delivery
 * as a quiet mark. How it looks is checked in the real app (screenshots on the PR).
 */
import { describe, expect, it, vi } from 'vitest'
import { useBotsStore } from '../../src/renderer/stores/botsStore'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const PC = 'nod_0123456789abcdefghjkmnpqrs'
const LOKI_ID = `${PC}:loki`

describe('the @ list after the window reconnects', () => {
  it('is read again even when the first read failed while disconnected', async () => {
    const { fakeBots, installPreload, summary } = await import('./fakeBotsClient')
    const { setBotsClient } = await import('../../src/renderer/stores/botsStore')
    const fake = fakeBots({ bots: [summary('orthivo')] })
    installPreload(fake)
    let up = false
    const view = { bots: [{ id: LOKI_ID, name: 'Loki', computer: 'animatrix-k' }], sent: [] }
    const down = () => { if (!up) throw new Error('disconnected') }
    const client = {
      ...fake.client,
      messages: async (...args: Parameters<typeof fake.client.messages>) => { down(); return fake.client.messages(...args) },
      reach: async () => { down(); return view }
    }
    setBotsClient(client)
    useBotsStore.getState().activate('p1')
    // Both first reads fail: no chat and no list are kept.
    await useBotsStore.getState().loadChat('orthivo').catch(() => undefined)
    await useBotsStore.getState().loadReach('orthivo')
    expect(useBotsStore.getState().chats.orthivo).toBeUndefined()
    expect(useBotsStore.getState().reach.orthivo).toBeUndefined()
    up = true
    fake.emit.reread()
    await vi.waitFor(() => expect(useBotsStore.getState().reach.orthivo?.bots).toEqual(view.bots))
    setBotsClient(null)
  })
})
