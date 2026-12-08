import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it } from 'vitest'
import { recentFiles, rehydrationSection, restoredFileTokens } from '../../src/mms/harness/pi/extension/rehydrate'

const at = Date.now()
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
const call = (id: string, name: string, path: string): Message => ({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: { path } }], api: 'openai-completions', provider: 'mock', model: 'm', usage, stopReason: 'toolUse', timestamp: at } as AssistantMessage)
const result = (id: string, name: string, isError = false): Message => ({ role: 'toolResult', toolCallId: id, toolName: name, content: [{ type: 'text', text: isError ? 'failed' : 'ok' }], isError, timestamp: at })

function branch(calls: Array<[string, string, boolean?]>) {
  const manager = SessionManager.inMemory('/tmp')
  manager.appendMessage({ role: 'user', content: 'go', timestamp: at })
  calls.forEach(([name, path, failed], index) => {
    manager.appendMessage(call(`c${index}`, name, path))
    manager.appendMessage(result(`c${index}`, name, failed))
  })
  return manager.getBranch()
}

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-restore-'))
  dirs.push(dir)
  return dir
}

describe('the files a compaction restores', () => {
  it('newest first, each once, at most five; failed calls and calls without a path are left out', () => {
    const files = recentFiles(branch([
      ['read', 'a.ts'], ['read', 'b.ts'], ['edit', 'a.ts'], ['read', 'c.ts'], ['read', 'd.ts'],
      ['write', 'e.ts'], ['read', 'f.ts'], ['read', 'broken.ts', true], ['bash', 'g.ts']
    ]), '/project')
    expect(files.map((file) => `${file.path}:${file.use}`)).toEqual(['f.ts:read', 'e.ts:edited', 'd.ts:read', 'c.ts:read', 'a.ts:edited'])
    expect(files[0].absolute).toBe(join('/project', 'f.ts'))
  })

  it('a file inside the folder comes back with its current content; one too large, outside the folder or reached by a link out of it comes back as a path', async () => {
    const project = folder()
    const outside = folder()
    writeFileSync(join(project, 'small.ts'), 'export const small = 1\n')
    writeFileSync(join(project, 'large.ts'), 'x'.repeat(25_000))
    writeFileSync(join(outside, 'secret.txt'), 'SECRET')
    symlinkSync(join(outside, 'secret.txt'), join(project, 'link.txt'))
    mkdirSync(join(project, 'dir'))
    const section = await rehydrationSection(branch([
      ['read', join(outside, 'secret.txt')], ['read', 'link.txt'], ['read', 'large.ts'], ['edit', 'small.ts']
    ]), 98_304, { cwd: project, readFiles: true })
    expect(section).toContain('<file path="small.ts" last="edited">\nexport const small = 1\n\n</file>')
    expect(section).toContain('- large.ts (read): read it again')
    expect(section).toContain('- link.txt (read): read it again')
    expect(section).not.toContain('SECRET')
  })

  it('on a bot’s turn only paths come back', async () => {
    const project = folder()
    writeFileSync(join(project, 'small.ts'), 'export const small = 1\n')
    const section = await rehydrationSection(branch([['read', 'small.ts']]), 98_304, { cwd: project, readFiles: false })
    expect(section).toContain('- small.ts (read): read it again')
    expect(section).not.toContain('export const small')
  })

  it('the files together stay within 8% of the window', async () => {
    const project = folder()
    for (const name of ['a', 'b', 'c']) writeFileSync(join(project, `${name}.ts`), name.repeat(4_000))
    // A 32K window restores 2,560 tokens of files: one 1,000-token file and another fit, the third does not.
    expect(restoredFileTokens(32_000)).toBe(2_560)
    const section = await rehydrationSection(branch([['read', 'a.ts'], ['read', 'b.ts'], ['read', 'c.ts']]), 32_000, { cwd: project, readFiles: true })
    expect(section.match(/<file /g)).toHaveLength(2)
    expect(section).toContain('- a.ts (read): read it again')
  })
})

describe('the thread’s tasks and running work', () => {
  it('come back from Mousse’s tools for the live turn; an empty list, a refusal or a failure leaves its part out', async () => {
    const answers: Record<string, string | undefined> = { task_list: '[{"id":"t1","description":"Fix the parser","status":"in_progress"}]', running_list: 'Running now for your folder.\n- npm run dev (http://127.0.0.1:5173)', list_subagents: '[]' }
    const section = await rehydrationSection([], 98_304, { cwd: '/project', readFiles: true, mousseTool: async (name) => answers[name] })
    expect(section).toContain('### The thread\'s tasks (task_list)\n[{"id":"t1","description":"Fix the parser"')
    expect(section).toContain('npm run dev')
    expect(section).not.toContain('Subagents')
    const failing = await rehydrationSection([], 98_304, { cwd: '/project', readFiles: true, mousseTool: async () => { throw new Error('refused') } })
    expect(failing).toBe('')
  })
})
