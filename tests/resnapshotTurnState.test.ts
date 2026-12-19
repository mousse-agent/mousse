/**
 * A window that missed events reads its open thread again (`resnapshotWindow` in registerGuiIpc). The turn state it
 * gets must be a whole TurnState with a phase: `{ threadId, state: 'processing' }` had none and read as no turn. The
 * transcript dropped Working (and the line under it) while the turn still ran, and at a turn's silent start the
 * composer read idle, so its steer key queued the text instead of steering (#873).
 */
import { describe, expect, it } from 'vitest'
import { resnapshotTurnState } from '../src/main/mms/resnapshotTurnState'
import { isTurnStoppable, type TurnState } from '../src/shared/types'

const NOW = new Date('2026-11-11T10:00:00Z')
const running = { active: true, running: true }
const thinking: TurnState = { threadId: 't1', turnId: 'run:1', phase: 'thinking', step: { kind: 'reasoning' }, updatedAt: NOW.toISOString() }

describe('the turn state of a window that read its thread again', () => {
  it("keeps what the service's waiting steers wait for, so the steer rows still show it and Interrupt & send", () => {
    const own: TurnState = {
      threadId: 't1', turnId: 'run:1', phase: 'tool_running', updatedAt: NOW.toISOString(),
      steerWait: { runId: 'run:1', waitRev: 2, messageIds: ['item-1'], reason: { kind: 'tool', calls: [{ callId: 'c1', name: 'Bash', detail: 'sleep 30' }], interruptible: true }, since: NOW.toISOString() }
    }
    expect(resnapshotTurnState('t1', { turnState: own, activeTurn: running }, thinking).steerWait).toEqual(own.steerWait)
  })

  it("is the service's own, with its phase, for a turn that runs but has not streamed yet (#873)", () => {
    // At a turn's silent start the service reports it running before it is active.
    const turnState: TurnState = { threadId: 't1', turnId: 'turn-1', phase: 'thinking', updatedAt: '2026-11-11T00:00:00.000Z' }
    const state = resnapshotTurnState('t1', { activeTurn: { active: false, running: true }, turnState }, undefined)
    expect(state).toBe(turnState)
    expect(state.phase).toBe('thinking')
    // So the composer reads a turn it can steer, not idle.
    expect(isTurnStoppable(state)).toBe(true)
  })

  it('without a state from the service, a turn that runs but is not active yet still reads as running (#873)', () => {
    const state = resnapshotTurnState('t1', { activeTurn: { active: false, running: true } }, undefined, NOW)
    expect(state.phase).toBe('thinking')
    expect(state).not.toHaveProperty('state')
    // The window's own state for that turn stays.
    expect(resnapshotTurnState('t1', { activeTurn: { active: false, running: true } }, thinking, NOW)).toBe(thinking)
  })

  it("never takes another thread's state for this one", () => {
    const other: TurnState = { ...thinking, threadId: 't2' }
    const state = resnapshotTurnState('t1', { turnState: other }, other, NOW)
    expect(state.threadId).toBe('t1')
    expect(state.phase).toBe('idle')
    expect(resnapshotTurnState('t1', { turnState: other, activeTurn: running }, other, NOW)).toMatchObject({ threadId: 't1', phase: 'thinking' })
  })
})
