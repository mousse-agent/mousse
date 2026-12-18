import { describe, expect, it } from 'vitest'
import { filterActionsForMode } from '../src/shared/chatMode'
import { isToolAllowedForMode } from '../src/shared/modes'
import { findMentionQueryAtCaret, findThreadTagQueryAtCaret, isImeComposing, mentionItemReference, pickerKeyAction } from '../src/shared/composerCommands'
import { parseChatReference } from '../src/shared/chatReferences'
import { parseActions, stripActionBlocks, filterActionsForChatMode } from '../src/mms/orchestrator/actions'
import { ProjectGitTools } from '../src/mms/workflows/tools/ProjectGitTools'
import { FileService } from '../src/mms/files/FileService'
import { GitService } from '../src/mms/git/GitService'
import { ModeRegistry } from '../src/mms/modes/ModeRegistry'
import { mkdir, mkdtemp, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

describe('chat mode helpers', () => {
  it('filters orchestration actions from every mode except agent', () => {
    // spawn_agents is retired (SPEC §14.5); complete_task is the remaining orchestration action.
    const actions = [
      { type: 'complete_task' },
      { type: 'message', content: 'ok' }
    ] as const
    const directMessage = [{ type: 'message', content: 'ok' }]

    expect(filterActionsForMode([...actions], 'build')).toEqual(directMessage)
    expect(filterActionsForMode([...actions], { type: 'skill', skillId: 'x' })).toEqual(directMessage)
    expect(filterActionsForChatMode([...actions], 'agent')).toHaveLength(2)
  })
})

describe('mode-aware prompts and plan output', () => {
  it('applies a mode’s YAML permissions and refuses tools when its rules cannot be read', async () => {
    const projectPath = await mkdtemp(join(tmpdir(), 'mousse-modes-'))
    try {
      const root = join(projectPath, '.mousse', 'modes')
      await mkdir(root, { recursive: true })
      await writeFile(join(root, 'review.md'), '---\npermission: { read: allow, edit: deny }\n---\n\nReview the changes.')
      await writeFile(join(root, 'malformed.md'), '---\npermission: { edit: deny\n---\nReview the changes.')
      const modes = new ModeRegistry({ includeExternalCliConfigs: false })
      const review = modes.getModeSync('review', { projectPath })
      expect(review?.prompt).toBe('Review the changes.')
      expect(isToolAllowedForMode(review, 'read')).toBe(true)
      expect(isToolAllowedForMode(review, 'write')).toBe(false)
      expect(isToolAllowedForMode(modes.getModeSync('malformed', { projectPath }), 'write')).toBe(false)
    } finally {
      await rm(projectPath, { recursive: true, force: true })
    }
  })

  it('trims edge whitespace so raw stream snapshots dedupe against display text', () => {
    // OrchestratorService folds a completed stream into the final message by
    // comparing stripped-to-stripped; a raw trailing newline must not append
    // a visually identical twin message.
    expect(stripActionBlocks('Here is the plan.\n')).toBe('Here is the plan.')
    expect(stripActionBlocks('\n  Here is the plan.  \n')).toBe('Here is the plan.')
  })

  it('never executes ordinary or inline JSON examples', () => {
    const fenced = `Example only:\n\`\`\`json\n{ "actions": [{ "type": "spawn_agents", "agents": [] }] }\n\`\`\``
    const inline = `Example: { "actions": [{ "type": "complete_task", "agentIds": ["a"], "merge": true }] }`

    expect(parseActions(fenced)).toEqual([])
    expect(parseActions(inline)).toEqual([])
    expect(stripActionBlocks(fenced)).toBe(fenced)
    expect(stripActionBlocks(inline)).toBe(inline)
  })

  it('requires explicit targets for completion actions', () => {
    const unsafe = `\`\`\`mousse-actions\n{ "actions": [{ "type": "complete_task", "merge": true }] }\n\`\`\``
    const targeted = `\`\`\`mousse-actions\n{ "actions": [{ "type": "complete_task", "agentIds": ["agent-1"], "merge": true }] }\n\`\`\``

    expect(parseActions(unsafe)).toEqual([])
    expect(parseActions(targeted)).toEqual([
      { type: 'complete_task', agentIds: ['agent-1'], merge: true }
    ])
  })

  it('parses mousse-actions when task strings contain nested markdown fences', () => {
    const nestedTask =
      'Honor this contract:\n```ts\nexport type IssueStatus = \'open\'\n```\nThen implement domain.'
    const response = [
      'Recording the contract.',
      '',
      '```mousse-actions',
      JSON.stringify({
        actions: [
          { type: 'message', content: nestedTask },
          { type: 'message', content: 'Second note without fences.' }
        ]
      }),
      '```',
      '',
      'Waiting for settle.'
    ].join('\n')

    const actions = parseActions(response)
    expect(actions).toEqual([
      { type: 'message', content: nestedTask },
      { type: 'message', content: 'Second note without fences.' }
    ])
    expect(stripActionBlocks(response).replace(/\n{2,}/g, '\n\n')).toBe(
      'Recording the contract.\n\nWaiting for settle.'
    )
  })
})

describe('composer mentions', () => {
  const review = { id: 'review', name: 'review', description: 'Review a change' }
  const skills = [
    { id: 'plan', name: 'plan', description: 'Plan work, then review it' },
    review,
    { id: 'reviewer', name: 'reviewer', description: 'Second opinion' }
  ]
  const file = (path: string, kind: 'file' | 'directory' = 'file', positions: number[] = []) => ({ path, kind, positions })

  describe('findThreadTagQueryAtCaret', () => {
    // [text, caret at its end] → the `#query` typed, or null when `#` means something else.
    const opens: Array<[string, { index: number; query: string } | null]> = [
      ['#', { index: 0, query: '' }],
      ['#pair', { index: 0, query: 'pair' }],
      ['Compare with #pair', { index: 13, query: 'pair' }],
      ['(#pair', { index: 1, query: 'pair' }],
      ['line one\n#pair-ip', { index: 9, query: 'pair-ip' }],
      ['#a1b2c3x', { index: 0, query: 'a1b2c3x' }],
      ['#face', { index: 0, query: 'face' }],
      // An issue or PR number, a colour, a heading, words and links that hold `#`, and code never open it.
      ['#123', null],
      ['see #2512', null],
      ['#fff', null],
      ['#1a2b3c', null],
      ['#1a2b3c4d', null],
      ['# Heading', null],
      ['## Title', null],
      ['C#', null],
      ['page#top', null],
      ['file.ts#L42', null],
      ['`#pair', null],
      ['```\n#pair', null],
      ['#pair x', null],
      // A `/` command's arguments may be secrets: never searched.
      ['/secform password #hunter2', null],
      [' /remind me #pair', null]
    ]
    it.each(opens)('%j', (text, expected) => {
      expect(findThreadTagQueryAtCaret(text, text.length)).toEqual(expected)
    })
  })

  describe('inserting a pick', () => {
    it('builds a file reference under the daemon root, not the project', () => {
      const reference = mentionItemReference(
        { kind: 'file', path: 'src/My App/index (1).ts', positions: [] },
        'C:\\repo\\.mousse-worktrees\\t1\\',
        { threadId: 't1', projectId: 'p1' },
        'file:1'
      )
      expect(reference).toEqual({
        id: 'file:1',
        kind: 'file',
        title: 'index (1).ts',
        path: 'C:\\repo\\.mousse-worktrees\\t1/src/My App/index (1).ts',
        threadId: 't1',
        projectId: 'p1'
      })
      expect(parseChatReference(reference)).toMatchObject({ kind: 'file', path: reference.path })
    })
  })

  describe('input method composition', () => {
    it('does nothing for any key while composing, so committing text never picks', () => {
      for (const key of ['Enter', 'Tab', 'Escape', 'ArrowDown', 'ArrowUp', 'Home', 'PageDown']) {
        expect(pickerKeyAction({ key, isComposing: true }, { count: 4 })).toBeNull()
      }
    })

    it('treats keyCode 229 as composing, which is how Safari reports the committing Enter', () => {
      expect(isImeComposing({ isComposing: false, keyCode: 229 })).toBe(true)
      expect(isImeComposing({ isComposing: true, keyCode: 13 })).toBe(true)
      expect(isImeComposing({ isComposing: false, keyCode: 13 })).toBe(false)
      expect(isImeComposing({})).toBe(false)
      expect(pickerKeyAction({ key: 'Enter', isComposing: false, keyCode: 229 }, { count: 4 })).toBeNull()
    })

    it('still finds the query in text an input method has already committed', () => {
      expect(findMentionQueryAtCaret('看看 @文档', 6)).toEqual({ index: 3, query: '文档' })
    })
  })
})

describe('ProjectGitTools', () => {
  it('runs commands in the project root and blocks dangerous commands', async () => {
    const root = await mkdtemp(join(tmpdir(), 'mousse-build-'))
    const tools = new ProjectGitTools(new FileService(), new GitService())

    try {
      await writeFile(join(root, 'marker.txt'), 'hello', 'utf-8')

      const readResult = await tools.execute('read_file', { path: 'marker.txt' }, root)
      expect(readResult.isError).toBe(false)
      expect(readResult.text).toBe('hello')

      const blocked = await tools.runCommand(root, 'rm', ['-rf', '/'])
      expect(blocked.isError).toBe(true)
      expect(blocked.text).toContain('Blocked command')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
