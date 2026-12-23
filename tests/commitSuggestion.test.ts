import { describe, expect, it, vi } from 'vitest'
import { OrchestratorService } from '../src/mms/orchestrator/OrchestratorService'
import { parseNumstat, type CommitInput } from '../src/mms/git/commitSuggestion'
import { getDefaultSettings } from '../src/shared/settings'
import type { OneShotRequest } from '../src/mms/harness/gateway'

const section = (name: string, body: string) => `diff --git a/${name} b/${name}\nindex 111..222 100644\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n${body}\n`

describe('parseNumstat', () => {
  it('reads counts, binary files and renames from the NUL separated form', () => {
    const raw = ['3\t1\tsrc/a.ts', '-\t-\tlogo.png', '0\t0\t', 'old name.ts', 'new name.ts', '12\t0\tdir/b.ts', ''].join('\0')
    expect(parseNumstat(raw)).toEqual([
      { path: 'src/a.ts', added: 3, deleted: 1 },
      { path: 'logo.png', added: null, deleted: null },
      { path: 'new name.ts', added: 0, deleted: 0 },
      { path: 'dir/b.ts', added: 12, deleted: 0 }
    ])
  })

  it('ignores an empty read and a cut last entry', () => {
    expect(parseNumstat('')).toEqual([])
    expect(parseNumstat('1\t1\tok.ts\0' + '2\t')).toEqual([{ path: 'ok.ts', added: 1, deleted: 1 }])
  })
})

describe('OrchestratorService.generateCommitMessage', () => {
  const input: CommitInput = { diff: section('a.ts', '+retry()'), stat: ' a.ts | 1 +', truncated: false, files: ['a.ts'], untracked: [] }

  const params = (patch: Record<string, unknown> = {}) => ({ root: '/repo', all: false, projectId: 'p1', threadId: null, branch: 'main', ...patch })

  function orchestrator(options: { titleModel?: boolean; answer?: () => Promise<string>; input?: CommitInput } = {}) {
    const settings = {
      ...getDefaultSettings(),
      title: options.titleModel ? { instanceId: 'pi:openai', llmProvider: 'openai', model: 'gpt-big' } : getDefaultSettings().title
    }
    const answer = options.answer ?? (async () => 'Add retry to login.\n\nIt retries twice.')
    const oneShot = vi.fn(async (_request: OneShotRequest) => ({ text: await answer() }))
    const describeCommitInput = vi.fn(async () => options.input ?? input)
    const orch = Object.assign(Object.create(OrchestratorService.prototype), {
      settingsStore: { get: () => settings },
      harness: { oneShot },
      gitService: { describeCommitInput },
      threadScope: (threadId: string) => ({ kind: 'project', projectId: `of-${threadId}` })
    }) as OrchestratorService
    return { orch, oneShot, describeCommitInput }
  }

  it('fails with a fixed message when the model fails or answers without a subject', async () => {
    const failing = orchestrator({ titleModel: true, answer: async () => { throw new Error('provider down: key sk-secret123') } })
    const error = await failing.orch.generateCommitMessage(params()).catch((caught) => caught)
    expect(error).toMatchObject({ code: 'git_suggest_failed' })
    expect(error.message).not.toContain('sk-secret123')
    const empty = orchestrator({ titleModel: true, answer: async () => '   ' })
    await expect(empty.orch.generateCommitMessage(params())).rejects.toMatchObject({ code: 'git_suggest_failed' })
  })
})
