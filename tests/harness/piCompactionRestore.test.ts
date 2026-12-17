import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { afterEach, describe, expect, it } from 'vitest'
import { rehydrationSection } from '../../src/mms/harness/pi/extension/rehydrate'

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
})
