/**
 * "Syncing…" on the open thread's status line: silent for the first 400ms, shown at least 300ms once shown, then a
 * 160ms fade; gone after 10s so the computer bar can say what is wrong.
 */
import { describe, expect, it } from 'vitest'
import { nextCatchUp, SYNC_FADE_MS, SYNC_GIVE_UP_MS, SYNC_MIN_SHOWN_MS, SYNC_SHOW_AFTER_MS } from '../../src/renderer/hooks/useThreadCatchUp'

describe('the catch-up line', () => {
  it('says nothing when catching up ends within 400ms', () => {
    const waiting = nextCatchUp({ phase: 'idle' }, true, 1000)
    expect(waiting).toMatchObject({ phase: 'waiting', at: 1000 + SYNC_SHOW_AFTER_MS })
    expect(nextCatchUp(waiting, false, 1200).phase).toBe('idle')
  })

  it('shows after 400ms, stays at least 300ms, then fades out', () => {
    const shown = nextCatchUp(nextCatchUp({ phase: 'idle' }, true, 0), true, SYNC_SHOW_AFTER_MS)
    expect(shown.phase).toBe('shown')
    const early = nextCatchUp(shown, false, SYNC_SHOW_AFTER_MS + 50)
    expect(early).toMatchObject({ phase: 'shown', at: SYNC_SHOW_AFTER_MS + SYNC_MIN_SHOWN_MS })
    const leaving = nextCatchUp(early, false, SYNC_SHOW_AFTER_MS + SYNC_MIN_SHOWN_MS)
    expect(leaving.phase).toBe('leaving')
    expect(nextCatchUp(leaving, false, SYNC_SHOW_AFTER_MS + SYNC_MIN_SHOWN_MS + SYNC_FADE_MS).phase).toBe('idle')
  })

  it('gives up after 10s, and starts from when the computer began catching up after waking', () => {
    expect(nextCatchUp({ phase: 'idle' }, true, 20_000, 20_000 - SYNC_GIVE_UP_MS).phase).toBe('gave-up')
    expect(nextCatchUp({ phase: 'idle' }, true, 5000, 4000).phase).toBe('shown')
  })
})
