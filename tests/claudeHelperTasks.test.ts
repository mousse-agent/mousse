/**
 * Who hears about a background task's end: the agent that started it. A helper's own command, monitor or helper is
 * answered by that helper, so it must not start a turn in the thread's chat; the thread's own tasks, and a helper's end,
 * do. `tests/fixtures/claude-helper-tasks.json` holds frames recorded from the real Claude Code 2.1.355 (2.1.291 where a
 * name says so), driven by a scripted Messages endpoint with a throwaway profile. Only the fields Mousse may read are
 * kept.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { LiveSession, type LiveRun } from '../src/mms/harness/vendors/claude/liveSession'
import { FakeClaudeCli, type Frame } from './run/fakeClaudeCli'

const RECORDED = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'claude-helper-tasks.json'), 'utf8')) as Record<string, Frame[]>
const step = () => new Promise((resolve) => setImmediate(resolve))

/** Replays `frames` as Claude Code wrote them: the thread's own turn first, then what came after it. */
async function replay(frames: readonly Frame[]) {
  const wakes: Array<{ of: string[]; says: string }> = []
  const waiting: boolean[] = []
  const lists: string[][] = []
  let session!: LiveSession
  const follow = (run: LiveRun, says: (text: string) => void) => {
    run.attach((message) => {
      const frame = message as unknown as { type: string; parent_tool_use_id?: string | null; message?: { content: Array<{ type: string; text?: string }> } }
      if (frame.type === 'assistant' && !frame.parent_tool_use_id) says(frame.message!.content.map((block) => block.text ?? '').join(''))
    })
    void run.done.then(() => session.commit(run), () => undefined)
  }
  session = new LiveSession('thread', {
    backgroundWork: (active) => waiting.push(active),
    backgroundTasks: (tasks) => lists.push(tasks.map((task) => task.description)),
    continuationStarted: (run, info) => {
      const wake = { of: info.tasks.map((task) => task.description ?? task.taskId), says: '' }
      wakes.push(wake)
      follow(run, (text) => { wake.says += text })
    },
    ended: vi.fn()
  })
  const cli = new FakeClaudeCli()
  cli.reply = undefined
  session.attach(cli.query({ prompt: session.queue, options: {} as never }))
  let reply = ''
  const run = session.beginRun(() => undefined)
  follow(run, (text) => { reply += text })
  session.push(run, { type: 'user', message: { role: 'user', content: 'go' }, parent_tool_use_id: null, session_id: '' } as never)
  for (const frame of frames) {
    cli.last.emit(frame)
    await step()
    await step()
  }
  const left = session.busy
  session.close()
  return { reply, wakes, waiting, lists, left }
}

/** What the real Claude Code had the thread's agent answer after its own turn, in order: whose end, and the reply. */
const WAKES: Record<string, Array<[task: string, reply: string]>> = {
  'helper waits for its command': [['Helper sub', 'A reply 2'], ['Helper sub', 'A reply 3']],
  'helper waits for its command (2.1.291)': [['Helper sub', 'A reply 2'], ['Helper sub', 'A reply 3']],
  'helper inside a helper': [['Helper outer', 'B reply 2']],
  'outer helper ends first': [['Helper outerJ', 'J reply 2'], ['Helper innerJ', 'J reply 3']],
  'outer helper fails first': [['Helper outerP', 'P reply 2'], ['Helper innerP', 'P reply 3']],
  'outer helper waits for its own command': [['Helper outerS', 'S reply 2'], ['Helper innerS', 'S reply 3'], ['Helper outerS', 'S reply 4']],
  'own command beside a helper\'s': [['Main slow', 'C reply 2'], ['Helper subC', 'C reply 3']],
  'helper fails, its command runs on': [['Helper subI', 'I reply 2']],
  'foreground helper': [],
  'workflow agent': [['Probe', 'W reply 2']],
  'helper ends again while its first wake is answered': [['Helper subL', 'slow wake reply'], ['Helper subL', 'L reply 3']],
  'helper ends while the reply is written': [['Helper subM', 'M reply 2']],
  'helper ends while a tool runs': []
}

describe('a background task reports to the agent that started it (recorded from Claude Code)', () => {
  it.each(Object.entries(WAKES))('%s', async (name, wakes) => {
    const seen = await replay(RECORDED[name]!)
    expect(seen.wakes.map((wake) => [wake.of.join(', '), wake.says])).toEqual(wakes)
    expect(seen.left).toBe(false)
  })

  it('the thread waits, without a gap, from a helper\'s start until its last end, also while the helper only waits for its command', async () => {
    const seen = await replay(RECORDED['helper waits for its command']!)
    expect(seen.waiting).toEqual([true, false])
    expect(seen.lists).toContainEqual(['Helper sub', 'Slow one'])
    // The helper ended its reply; its last command is what the thread waits on.
    expect(seen.lists).toContainEqual(['Slow three'])
  })

  it('a task nothing says a helper started opens a turn, though its start was never seen; one marked at its end does not', async () => {
    const end = (id: string, extra: Frame = {}): Frame => ({ type: 'system', subtype: 'task_notification', task_id: id, status: 'completed', summary: `${id} ended`, ...extra })
    const wake = (text: string): Frame => ({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } })
    const over: Frame = { type: 'result', subtype: 'success', result: '', num_turns: 1, origin: { kind: 'task-notification' } }
    const listed: Frame = { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'theirs', description: 'theirs' }, { task_id: 'unmarked', description: 'unmarked' }] }
    const seen = await replay([{ ...over, origin: undefined }, listed, end('theirs', { owned_by_subagent: true }), end('unmarked'), wake('Read it.'), over])
    expect(seen.wakes).toEqual([{ of: ['unmarked'], says: 'Read it.' }])
    expect(seen.waiting).toEqual([true, false])
  })
})
