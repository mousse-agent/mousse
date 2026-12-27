import { describe, expect, it } from 'vitest'
import type { AgentActivityItem } from '../../src/shared/agentActivity'
import type { ChatMessage } from '../../src/shared/types'
import { closeStaleActivity, cutOffActivityOf, cutOffReplyOf, formatRestartNote, RESTART_INTERRUPTED_TEXT, RESTART_NOTE_LABEL_CHARS, type RestartNote } from '../../src/mms/run/restartNote'

const note = (patch: Partial<RestartNote> = {}): RestartNote => ({
  runIds: ['r1'],
  uncertainRunIds: [],
  cutOffTools: [],
  epoch: 2,
  ...patch
})

describe('formatRestartNote', () => {
  describe('cut-off activity', () => {
    const HEADER = 'This work was cut off and will not report back on its own; resume or restart what you still need:'

    it('cuts a long native id and keeps credentials out of labels', () => {
      const text = formatRestartNote(
        note({
          cutOffActivity: [
            { kind: 'command', label: 'API_TOKEN=abc123 npm run deploy --password hunter2' },
            { kind: 'command', label: 'curl -H "Authorization: Bearer sk-live-abcdef123456" https://x.test' },
            { kind: 'subagent', label: 'Explore', nativeId: 'n'.repeat(300) }
          ]
        })
      )
      expect(text).toContain('command: API_TOKEN=[redacted] npm run deploy --password [redacted]')
      expect(text).not.toMatch(/abc123|hunter2|sk-live|Bearer/)
      expect(text).toContain(`(id ${'n'.repeat(64)})`)
      expect(text).not.toContain('n'.repeat(65))
    })
  })
})

const at = '2026-10-27T10:00:00.000Z'

function row(id: string, activity: AgentActivityItem, patch: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    role: 'system',
    kind: 'mcp_tool_call',
    content: '',
    timestamp: at,
    toolCall: { title: activity.toolName, summary: '', details: [], status: activity.status === 'running' ? 'processing' : 'complete' },
    activity,
    ...patch
  } as ChatMessage
}

const command = (id: string, status: AgentActivityItem['status'], runId: string | undefined, text: string, extra: Record<string, unknown> = {}): ChatMessage =>
  row(id, { id, callId: `call-${id}`, toolName: 'Bash', kind: 'command', command: text, status, startedAt: at, ...(runId ? { runId } : {}), ...extra } as AgentActivityItem)

describe('cutOffReplyOf', () => {
  const said = (role: ChatMessage['role'], content: string, patch: Partial<ChatMessage> = {}): ChatMessage => ({ id: content, role, content, timestamp: at, ...patch })
  const cut = said('system', RESTART_INTERRUPTED_TEXT, { turnId: 'r1' })
  const half = said('assistant', 'half a story', { incomplete: true })

  it.each<[string, ChatMessage[], string | undefined]>([
    ['the reply it was writing', [said('user', 'a story'), half, cut, said('user', 'go on')], 'half a story'],
    ['before what ran after it', [said('user', 'a story'), half, command('c1', 'interrupted', 'r1', 'npm test'), cut], 'half a story'],
    ['the end of a long one', [said('assistant', `start ${'x'.repeat(8_000)}`, { incomplete: true }), cut], `…${'x'.repeat(8_000)}`],
    ['nothing written yet', [said('assistant', 'an older reply'), said('user', 'a story'), cut], undefined],
    ['a finished note before a tool call, which the runtime has', [said('user', 'a story'), said('assistant', 'Looking first'), cut], undefined],
    ['the thread cleared since', [said('user', 'a story'), half, cut, said('assistant', 'Context cleared', { kind: 'context_cleared' }), said('user', 'hello')], undefined],
    ['another run', [half, said('system', RESTART_INTERRUPTED_TEXT, { turnId: 'r0' })], undefined]
  ])('%s', (_case, messages, reply) => {
    expect(cutOffReplyOf(messages, ['r1'])).toBe(reply)
  })
})

describe('cutOffActivityOf', () => {
  it('never reads output, cwd, a result, or the arguments and text of a generic row', () => {
    const messages = [
      command('c1', 'interrupted', 'r1', 'npm test', { output: 'SECRET OUTPUT sk-abcdef123456', cwd: '/home/secret-dir' }),
      row('g1', { id: 'g1', callId: 'g', toolName: 'delegate_task', kind: 'generic', input: { prompt: 'SECRET PROMPT TEXT' }, output: 'SECRET RESULT', status: 'interrupted', startedAt: at, runId: 'r1' }, {
        toolCall: { title: 'delegate_task', summary: '', details: [], status: 'complete', input: { prompt: 'SECRET PROMPT TEXT' } },
        content: 'SECRET PROMPT TEXT'
      })
    ]
    const text = formatRestartNote(note({ cutOffActivity: cutOffActivityOf(messages, ['r1']) }))
    expect(text).toContain('command: npm test')
    expect(text).toContain('delegate_task')
    expect(text).not.toMatch(/SECRET|sk-abcdef|secret-dir/)
  })

  it('a native helper is labelled by the capped start of its prompt, cut to the note limit and redacted', () => {
    // A Codex helper's `description` is the first 200 characters of its prompt.
    const prompt = `Audit the schema with API_TOKEN=hunter2secret and report ${'every table '.repeat(30)}`
    const description = prompt.slice(0, 200)
    const helper = row('h1', { id: 'h1', callId: 'helper:thr-1', toolName: 'spawnAgent', kind: 'subagent', description, agentType: 'explorer', nativeId: 'thr-1', status: 'interrupted', startedAt: at, runId: 'r1' })
    const text = formatRestartNote(note({ cutOffActivity: cutOffActivityOf([helper], ['r1']) }))
    const line = text.split('\n')[1]!
    expect(line).toMatch(/^- subagent: Audit the schema with API_TOKEN=\[redacted\] and report every table/)
    expect(line).toMatch(/…\s\(id thr-1\)$/)
    expect(line.slice('- subagent: '.length, line.indexOf(' (id '))).toHaveLength(RESTART_NOTE_LABEL_CHARS)
    expect(text).not.toContain('hunter2secret')
  })

  it('redacts PowerShell assignments and API-key headers in command lines, through selection and formatting', () => {
    const commands = [
      "powershell -NoProfile -Command \"$env:API_TOKEN = 'privatevalue123'; npm run deploy\"",
      '$env:GITHUB_TOKEN="privatevalue123"; gh pr list',
      'Set-Item Env:SERVICE_SECRET -Value x; $env:SERVICE_SECRET = privatevalue123',
      'curl -H "x-api-key: privatevalue123" https://example.test',
      "curl -H 'X-Api-Key: privatevalue123' https://example.test",
      'curl -H "Authorization: Bearer privatevalue123" https://example.test',
      'curl -H "Authorization: Basic privatevalue123" https://basic.example.test',
      'curl -d \'{"api_key": "privatevalue123"}\' https://example.test',
      'deploy --api-key privatevalue123 --password=privatevalue123',
      'DB_PASSWORD=privatevalue123 npm run migrate'
    ]
    const messages = commands.map((text, index) => command(`c${index}`, 'interrupted', 'r1', text))
    const text = formatRestartNote(note({ cutOffActivity: cutOffActivityOf(messages, ['r1']) }))
    expect(text).not.toContain('privatevalue123')
    expect(text.split('\n').filter((line) => line.startsWith('- command:'))).toHaveLength(commands.length)
    expect(text).toContain('$env:API_TOKEN=[redacted]; npm run deploy')
    expect(text).toContain('curl -H "x-api-key: [redacted]')
    expect(text).toContain('deploy --api-key [redacted] --password=[redacted]')
  })
})

describe('closeStaleActivity', () => {
  const endedAt = '2026-10-27T11:00:00.000Z'

  it('ends running items as interrupted by a restart and leaves everything else alone', () => {
    const running = command('c1', 'running', 'r1', 'npm test')
    const done = command('c2', 'done', 'r1', 'ls', { endedAt: at })
    const stopped = command('c3', 'interrupted', 'r1', 'sleep 9', { interruptedBy: 'stop' })
    const plain: ChatMessage = { id: 'm1', role: 'user', content: 'hi', timestamp: at }
    const closed = closeStaleActivity([running, done, stopped, plain], endedAt)
    expect([...closed.keys()]).toEqual(['c1'])
    expect(closed.get('c1')).toMatchObject({
      activity: { status: 'interrupted', interruptedBy: 'daemon_restart', summary: 'Cut off by a Mousse restart', endedAt, command: 'npm test', runId: 'r1' },
      toolCall: { status: 'complete' }
    })
    // The input rows are not changed in place.
    expect(running.activity?.status).toBe('running')
  })

  it('also ends a subagent and its nested child', () => {
    const parent = row('s1', { id: 's1', callId: 'a', toolName: 'Agent', kind: 'subagent', status: 'running', startedAt: at, runId: 'r1' })
    const child = command('c1', 'running', 'r1', 'npm test', { parentId: 's1' })
    const closed = closeStaleActivity([parent, child], endedAt)
    expect([...closed.values()].map((message) => message.activity?.status)).toEqual(['interrupted', 'interrupted'])
  })
})
