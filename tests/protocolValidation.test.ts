/**
 * Adversarial validation of protocol nested payloads.
 */

import { describe, expect, it } from 'vitest'
import { buildScheduleAddInput } from '../src/cli/commands/automation'
import { parseArgs } from '../src/cli/parseArgs'
import { asCreateScheduledJobInput, asPlainObject, asScheduledJobPatch, asSettingsPartial } from '../src/mms/protocol/validators'

describe('protocol nested validators', () => {
  it('rejects prototype pollution keys', () => {
    const polluted = JSON.parse('{"constructor":{"prototype":{"x":1}}}')
    expect(() => asPlainObject(polluted, 'o')).toThrow(/forbidden/)
    const settingsPolluted = JSON.parse(
      '{"profile":{"username":"a"},"constructor":{"evil":true}}'
    )
    expect(() => asSettingsPartial(settingsPolluted)).toThrow()
  })

  it('validates job patches', () => {
    expect(asScheduledJobPatch({ enabled: false }).enabled).toBe(false)
    expect(() => asScheduledJobPatch({ state: 'running' })).toThrow(/not allowed/)
  })

  it('validates a job\'s model and workspace, and drops only the retired agent mode', () => {
    const input = asCreateScheduledJobInput({
      name: 'n',
      prompt: 'p',
      schedule: { kind: 'manual' },
      selection: { instanceId: 'codex', model: 'gpt-x' },
      mode: 'agent',
      workspace: { kind: 'worktree', path: '/repo/wt' }
    })
    expect(input.selection).toEqual({ instanceId: 'codex', llmProvider: '', model: 'gpt-x' })
    expect(input).not.toHaveProperty('mode')
    expect(input.workspace).toEqual({ kind: 'worktree', path: '/repo/wt' })
    expect(asCreateScheduledJobInput({ name: 'n', prompt: 'p', schedule: { kind: 'manual' }, workspace: { kind: 'newWorktree' } }).workspace).toEqual({ kind: 'newWorktree' })
    const base = { name: 'n', prompt: 'p', schedule: { kind: 'manual' } }
    // A client older than this one may still send Plan: refused, never run as an agent turn.
    expect(() => asCreateScheduledJobInput({ ...base, mode: 'plan' })).toThrow(/no longer supported/)
    expect(() => asScheduledJobPatch({ mode: 'plan' })).toThrow(/no longer supported/)
    expect(asScheduledJobPatch({ mode: null, name: 'x' })).toEqual({ name: 'x' })
    expect(() => asCreateScheduledJobInput({ ...base, workspace: { kind: 'elsewhere' } })).toThrow(/project\|newWorktree\|worktree/)
    expect(() => asCreateScheduledJobInput({ ...base, workspace: { kind: 'worktree' } })).toThrow(/path/)
    expect(() => asCreateScheduledJobInput({ ...base, selection: { model: 'm' } })).toThrow(/instanceId or selection.llmProvider/)
  })

  it('accepts what `schedule add` sends, and a stored empty provider', () => {
    // CLI to protocol: the flags become the request, and the protocol takes the request.
    const argv = ['automation', 'add', '--name', 'Check CI', '--prompt', 'Check CI', '--manual', '--instance', 'codex', '--model', 'gpt-x', '--workspace', 'new-worktree', '--project', 'p1']
    const args = parseArgs(argv)
    const input = buildScheduleAddInput('Check CI', 'Check CI', { kind: 'manual' }, args.flags)
    const parsed = asCreateScheduledJobInput(JSON.parse(JSON.stringify(input)))
    expect(parsed).toMatchObject({ selection: { instanceId: 'codex', model: 'gpt-x' }, workspace: { kind: 'newWorktree' }, projectId: 'p1', schedule: { kind: 'manual' } })
    // `--mode json` is the output format, never a job field.
    const json = parseArgs(['--mode', 'json', ...argv])
    expect(buildScheduleAddInput('n', 'p', { kind: 'manual' }, json.flags)).not.toHaveProperty('mode')
    expect(() => buildScheduleAddInput('n', 'p', { kind: 'manual' }, parseArgs(['automation', 'add', '--model', 'm']).flags)).toThrow(/go together/)
    // A selection saved with an empty provider still passes.
    expect(asCreateScheduledJobInput({ name: 'n', prompt: 'p', schedule: { kind: 'manual' }, selection: { instanceId: 'codex', llmProvider: '', model: 'gpt-x' } }).selection)
      .toEqual({ instanceId: 'codex', llmProvider: '', model: 'gpt-x' })
  })

  it('lets a patch clear the model and workspace with null', () => {
    expect(asScheduledJobPatch({ selection: null, workspace: null })).toMatchObject({ selection: null, workspace: null })
    // Agent was the only mode left, so an older client's mode 'agent' is accepted and dropped.
    expect(asScheduledJobPatch({ mode: 'agent', workspace: { kind: 'project' } })).toEqual({ workspace: { kind: 'project' } })
  })
})
