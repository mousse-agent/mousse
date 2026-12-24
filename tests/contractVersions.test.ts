import { describe, expect, it } from 'vitest'
import { BOTS_MIGRATIONS } from '../src/mms/bots/store/BotStore'
import { CONTRACT_VERSIONS } from '../src/mms/contractVersions'

describe('contract versions', () => {
  // Changing a value here means older or newer builds can no longer read or speak that contract.
  // Update this list in the same PR and call the bump out in its description (docs/releases.md).
  it('lists every contract at its current version', () => {
    expect(CONTRACT_VERSIONS).toEqual({
      daemonProtocol: 3,
      daemonOwnerLease: 2,
      netProtocol: '1.0',
      netEnvelope: 1,
      runDatabase: 42,
      botsDb: 28,
      mousseConf: 1,
      installation: 2,
      profile: '1.0.0',
      workflowFormat: 1,
      agentDefinition: 1,
      resourceLifecycle: 1,
      execution: 1
    })
  })

  it('the bots.db version is the newest of BOTS_MIGRATIONS', () => {
    expect(CONTRACT_VERSIONS.botsDb).toBe(BOTS_MIGRATIONS.at(-1)!.version)
  })
})
