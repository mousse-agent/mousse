import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ProjectManager } from '../src/mms/data/ProjectManager'
import { ThreadDataStore } from '../src/mms/data/ThreadDataStore'
import type { UserMessage } from '../src/shared/transcript'
import type { ChatMessage, MousseAgentSessionSnapshot } from '../src/shared/types'

const timestamp = '2026-01-01T00:00:00.000Z'
const userMessage = (content: string): UserMessage => ({ role: 'user', content, timestamp: Date.parse(timestamp) })
const recent = userMessage('Ship it')
const snapshot: MousseAgentSessionSnapshot = {
  version: 2,
  agentId: 'agent-store',
  worktreePath: '/tmp/wt',
  task: 'Ship it',
  assignment: { provider: 'openai', model: 'model-a' },
  messages: [
    { id: 'u', role: 'user', content: 'Ship it', timestamp },
    { id: 'w', role: 'system', kind: 'warning', content: 'Budget warning', timestamp }
  ],
  history: [recent],
  runState: 'failed',
  lastError: 'safety budget',
  warnings: ['Budget warning'],
  usage: { totalTokens: 7 },
  updatedAt: timestamp
}

const parentMessage: ChatMessage = { id: 'parent', role: 'user', content: 'Delegate this work', timestamp }

describe('durable subagent sessions in SQLite', () => {
  let home: string
  let threadId: string
  let threadDir: string
  let store: ThreadDataStore

  const open = () => new ThreadDataStore(new ProjectManager(home), home)
  const close = async () => {
    store.closeThreadStorage()
    await store.closeSearchIndex()
  }

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-durable-agent-sessions-')))
    store = open()
    threadId = store.createThread('Session thread').id
    threadDir = store.getThreadDir(threadId)
    store.saveThreadData(threadId, { messages: [parentMessage], agents: [], tasks: [], mousseAgentSessions: [snapshot] })
    await close()
    store = open()
  })

  afterEach(async () => {
    await close()
    rmSync(home, { recursive: true, force: true })
  })

  it('reopens the presentation timeline and active history separately', () => {
    const loaded = store.loadThreadData(threadId)
    expect(loaded.messages).toEqual([parentMessage])
    expect(loaded.mousseAgentSessions).toEqual([snapshot])
    expect(loaded.mousseAgentSessions?.[0]?.history).toEqual([recent])
  })

  it('leaves the thread transcript intact when durable sessions are cleared', async () => {
    store.mutateThreadData(threadId, () => ({ mousseAgentSessions: null }))
    await close()
    store = open()
    const loaded = store.loadThreadData(threadId)
    expect(loaded.mousseAgentSessions).toEqual([])
    expect(loaded.messages).toEqual([parentMessage])
  })

  it('refuses corrupt session state and retains it for recovery', async () => {
    const path = join(threadDir, 'thread.db')
    const corrupt = '{not-json'
    let db = new DatabaseSync(path)
    try {
      expect(db.prepare("UPDATE state SET payload = ? WHERE key = 'sessions'").run(corrupt).changes).toBe(1)
    } finally {
      db.close()
    }
    expect(() => store.loadThreadData(threadId)).toThrow(SyntaxError)
    expect(() => store.mutateThreadData(threadId, () => ({ mousseAgentSessions: null }))).toThrow(SyntaxError)
    await close()
    db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare("SELECT payload FROM state WHERE key = 'sessions'").get()).toEqual({ payload: corrupt })
    } finally {
      db.close()
    }
  })
})
