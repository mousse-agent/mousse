/**
 * Which runtimes get the MCP relay (SPEC §15.5): on by default for every runtime but pi, off per
 * runtime when the user stores `false`, and off for all when MCP is off.
 */
import { describe, expect, it } from 'vitest'
import { MCP_RELAY_RUNTIMES, relayEnabledFor } from '../../src/shared/integrations'

describe('MCP relay settings', () => {
  it('is on when relay settings are absent (settings saved before the relay)', () => {
    for (const runtime of MCP_RELAY_RUNTIMES) expect(relayEnabledFor({ enabled: true }, runtime), runtime).toBe(true)
  })

  it('is off for every runtime when MCP is off', () => {
    for (const runtime of MCP_RELAY_RUNTIMES) expect(relayEnabledFor({ enabled: false, relay: { runtimes: { [runtime]: true } } }, runtime), runtime).toBe(false)
  })
})
