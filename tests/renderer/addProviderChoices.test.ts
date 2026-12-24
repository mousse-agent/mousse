import { describe, expect, it } from 'vitest'
import { addChoices, choiceName, type AddChoice } from '../../src/renderer/components/providers/AddProviderDialog'
import type { InstanceSnapshot } from '../../src/shared/harness/status'
import { snapshot, type SnapshotOverrides } from '../providerSnapshotFixture'

const claude = (overrides: SnapshotOverrides = {}) => snapshot(overrides)
const codex = (overrides: SnapshotOverrides = {}) => snapshot({ driver: 'codex', instanceId: 'codex', displayName: 'Codex', ...overrides })
const missing: SnapshotOverrides = { install: { state: 'not_installed', canInstall: false }, auth: { state: 'unknown' } }

const agent = (driver: string, entries: InstanceSnapshot[], replaceable?: () => boolean) => {
  const choice = addChoices(entries, [], replaceable).find((entry) => entry.key === `new:${driver}`) as Extract<AddChoice, { kind: 'new' }>
  return { label: choiceName(choice), another: Boolean(choice.another), missing: choice.missing }
}

describe('what Add provider calls an agent', () => {
  it.each([
    ['Claude Code that is here: a second account', 'claude', [claude()], true, { label: 'Claude Code 2', another: true, missing: undefined }],
    ['Claude Code that is not here: set up in its own entry', 'claude', [claude(missing)], true, { label: 'Claude Code', another: false, missing: 'setUp' }],
    ['Claude Code not looked for yet: a second account', 'claude', [claude({ ...missing, checkedAt: undefined })], true, { label: 'Claude Code 2', another: true, missing: undefined }],
    ['Codex that is here: a second account', 'codex', [codex()], true, { label: 'Codex 2', another: true, missing: undefined }],
    ['Codex that is not here and nothing uses: replaced', 'codex', [codex(missing)], true, { label: 'Codex', another: false, missing: 'replace' }],
    ['Codex that is not here but a chat uses: kept, a second one', 'codex', [codex(missing)], false, { label: 'Codex 2', another: true, missing: undefined }],
    ['Codex still being installed: signed in itself', 'codex', [codex({ install: { state: 'installing' }, auth: { state: 'unknown' } })], true, { label: 'Codex', another: true, missing: undefined }],
    ['Claude Code nobody signed in to: signed in itself', 'claude', [claude({ auth: { state: 'signed_out' } })], true, { label: 'Claude Code', another: true, missing: undefined }],
    ['two Claude Code entries, the first signed out: a third account', 'claude', [claude({ auth: { state: 'signed_out' } }), claude({ instanceId: 'claude:2', displayName: 'Claude Code 2', builtIn: false })], true, { label: 'Claude Code 3', another: true, missing: undefined }]
  ])('%s', (_name, driver, entries, replaceable, expected) => {
    expect(agent(driver, entries, () => replaceable)).toEqual(expected)
  })
})
