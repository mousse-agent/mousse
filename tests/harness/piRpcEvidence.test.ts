import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PI_RPC_EVIDENCE_ITEMS, PI_RPC_NO_SHELL_ITEMS, type ContainmentEvidence } from '../../src/mms/harness/containmentEvidence'
import { PI_RPC_CAPS, PI_RPC_EXACT_CAPS, PI_RPC_NO_SHELL_CAPS, piDriver, piRpcCaps, piRpcEvidenceLevel, type PiRpcDriverOptions } from '../../src/mms/harness/drivers/pi'
import { piRuntimeVersion } from '../../src/mms/harness/drivers/pi/engines/rpc'
import { checkPolicy } from '../../src/mms/harness/policy'

// PR 4 4d-rpc: Pi RPC is `exact`/`strong`, and runs agent definitions, on a platform whose evidence
// record for the pinned Pi holds every item; `exact`/`weak` with a no-shell record (every item but the
// contained shell), and it runs definitions there too. Everywhere else definitions are refused.

const piRoot = resolve(__dirname, '..', '..', 'node_modules/@earendil-works/pi-coding-agent')
const version = piRuntimeVersion(piRoot)!
const record = (overrides: Partial<ContainmentEvidence> = {}): ContainmentEvidence =>
  ({ driver: 'pi', kind: 'tools', cliVersion: version, platform: 'linux', items: PI_RPC_EVIDENCE_ITEMS, recordedAt: '2026-10-27T00:00:00Z', ...overrides })

function driver(platform: NodeJS.Platform, evidence: readonly ContainmentEvidence[]) {
  const rpc = { runtime: () => ({ root: piRoot, entry: join(piRoot, 'dist/bundle/rpc-entry.js'), extension: 'unused.mjs' }), catalog: () => ({ revision: 1, provider: { id: 'x', builtin: false, models: [] } }), platform, evidence } as unknown as PiRpcDriverOptions
  return piDriver({ rpc })
}

const definitionPolicy = { origin: 'definition' as const, approvals: 'grants' as const, tools: { allow: ['read'] }, authority: { kind: 'definition' as const, digest: 'd' }, budget: { maxTurns: 3, maxToolCalls: 5 } }

describe('Pi RPC’s evidence gate', () => {
  it('is exact only with a full record for this platform and this Pi', () => {
    expect(piRpcCaps({ platform: 'linux', piVersion: version, evidence: [record()] })).toBe(PI_RPC_EXACT_CAPS)
    expect(PI_RPC_EXACT_CAPS).toMatchObject({ toolControl: 'exact', containment: 'strong', budgets: 'hard', spendLimits: 'reserved' })
    for (const input of [
      { platform: 'darwin' as const, piVersion: version, evidence: [record()] },
      { platform: 'win32' as const, piVersion: version, evidence: [record()] },
      { platform: 'linux' as const, piVersion: '0.0.1', evidence: [record()] },
      { platform: 'linux' as const, piVersion: undefined, evidence: [record()] },
      { platform: 'linux' as const, piVersion: version, evidence: [record({ items: PI_RPC_EVIDENCE_ITEMS.filter((item) => item !== 11) })] },
      { platform: 'linux' as const, piVersion: version, evidence: [record({ items: PI_RPC_NO_SHELL_ITEMS.filter((item) => item !== 1) })] },
      { platform: 'linux' as const, piVersion: version, evidence: [record({ driver: 'claude' })] },
      { platform: 'linux' as const, piVersion: version, evidence: [] }
    ]) expect(piRpcCaps(input), JSON.stringify(input)).toBe(PI_RPC_CAPS)
    expect(PI_RPC_CAPS).toMatchObject({ toolControl: 'approval_only', containment: 'weak' })
  })

  it('a no-shell record (every item but the contained shell) is exact with weak containment, for this platform and this Pi only', () => {
    const noShell = record({ platform: 'win32', items: PI_RPC_NO_SHELL_ITEMS })
    expect(PI_RPC_NO_SHELL_ITEMS).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12])
    expect(piRpcEvidenceLevel({ platform: 'win32', piVersion: version, evidence: [noShell] })).toBe('no_shell')
    expect(piRpcCaps({ platform: 'win32', piVersion: version, evidence: [noShell] })).toBe(PI_RPC_NO_SHELL_CAPS)
    expect(PI_RPC_NO_SHELL_CAPS).toEqual({ ...PI_RPC_CAPS, toolControl: 'exact' })
    expect(PI_RPC_NO_SHELL_CAPS.containment).toBe('weak')
    // Not another platform, version or driver; and a full record wins over a no-shell one.
    expect(piRpcCaps({ platform: 'darwin', piVersion: version, evidence: [noShell] })).toBe(PI_RPC_CAPS)
    expect(piRpcCaps({ platform: 'win32', piVersion: '0.86.0', evidence: [noShell] })).toBe(PI_RPC_CAPS)
    expect(piRpcCaps({ platform: 'win32', piVersion: version, evidence: [{ ...noShell, driver: 'claude' }] })).toBe(PI_RPC_CAPS)
    expect(piRpcCaps({ platform: 'win32', piVersion: version, evidence: [noShell, record({ platform: 'win32' })] })).toBe(PI_RPC_EXACT_CAPS)
  })

  it('with a no-shell record, definitions and bots without shell run on Pi RPC and pass admission', () => {
    const noShell = driver('win32', [record({ platform: 'win32', items: PI_RPC_NO_SHELL_ITEMS })])
    expect(noShell.caps({})).toBe(PI_RPC_NO_SHELL_CAPS)
    // Interactive and unattended definition turns are admitted: shell is decided per call, at the gate.
    expect(checkPolicy(PI_RPC_NO_SHELL_CAPS, definitionPolicy)).toEqual({ ok: true })
    expect(checkPolicy(PI_RPC_NO_SHELL_CAPS, { ...definitionPolicy, origin: 'workflow' })).toEqual({ ok: true })
    // A bot authority is admitted too (Bot Phase 1 §5.9: no runtime gaps left), and still refused
    // while a gap is listed.
    const botPolicy = { ...definitionPolicy, origin: 'bot' as const, authority: { kind: 'bot' as const, digest: 'b' } }
    expect(checkPolicy(PI_RPC_NO_SHELL_CAPS, botPolicy, undefined, undefined, { hostApprovals: true })).toEqual({ ok: true })
    expect(checkPolicy(PI_RPC_NO_SHELL_CAPS, botPolicy, undefined, undefined, { hostApprovals: true, botRuntimeGaps: ['a piece'] })).toMatchObject({ ok: false, error: { missing: expect.arrayContaining(['containment']) } })
  })

  it('with evidence, an instance runs definitions itself; without it, they are refused', () => {
    const proven = driver('linux', [record()])
    expect(proven.caps({})).toBe(PI_RPC_EXACT_CAPS)
    expect(checkPolicy(proven.caps({}), definitionPolicy)).toEqual({ ok: true })

    const unproven = driver('darwin', [record()])
    expect(unproven.caps({})).toBe(PI_RPC_CAPS)
    expect(checkPolicy(unproven.caps({}), definitionPolicy)).toMatchObject({ ok: false, error: { missing: expect.arrayContaining(['toolControl']) } })
  })
})
