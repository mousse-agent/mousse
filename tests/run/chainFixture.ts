import type { RunEngine } from '../../src/mms/run/RunEngine'

/**
 * The pause limit tests of held messages set. By default chains never pause (Settings → Agents → Guardrails), so a test
 * about holding sets one, as a person who chose "Agent chain pause: 12 messages" would.
 */
export const TEST_CHAIN_PAUSE = 12

/** Sets the chain limits the engine reads, in place of the profile's settings. */
export function pauseChainsAt(engine: Pick<RunEngine, 'chains'>, pauseAt = TEST_CHAIN_PAUSE, nudgeAt = 50): void {
  engine.chains.useLimits(() => ({ nudgeAt, pauseAt }))
}

/**
 * Spends `chainId`'s budget until `leave` messages are left before its pause limit, as that many earlier messages of the
 * chain would. With no pause limit set, it sets `TEST_CHAIN_PAUSE` first.
 */
export function spendChain(engine: Pick<RunEngine, 'chains'>, chainId: string, senderThreadId: string, targetThreadId: string, leave = 0): void {
  if (!engine.chains.limits().pauseAt) pauseChainsAt(engine)
  const pauseAt = engine.chains.limits().pauseAt
  for (let i = 0; (engine.chains.get(chainId)?.used ?? 0) < pauseAt - leave; i += 1)
    engine.chains.admit({ chainId, senderThreadId, senderRunId: null, targetThreadId, kind: 'work', requestKey: `spend:${chainId}:${i}`, payload: null })
}
