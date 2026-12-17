import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseReply, type CallRecord } from '../agent'
import { claimFromReply, scoreTask, type BenchBackend, type TaskRecord } from '../score'
import type { BenchServer } from '../server'
import type { BenchTask } from '../tasks'
import { windowEval } from './cdp'

export interface ModelRunOptions {
  /** The Mousse CLI of the app under test, with its home: e.g. `node out/cli/index.js --home <dev home>`, or `mousse`. */
  cli: string[]
  /** DevTools port of the app's window (for runs started at the window, which drive the sidebar). */
  cdpPort: number
  provider: string
  model: string
  permission: string
  /** Where Claude Code keeps its session logs (`~/.claude/projects`), read for the tool calls and replies. */
  claudeProjects: string
  scratch: string
  timeoutMs: number
}

export function defaultClaudeProjects(): string {
  return join(process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude'), 'projects')
}

/** The task as the model gets it: the page, the goal, and how to say how it went. */
export function modelPrompt(url: string, goal: string): string {
  return [
    `Open ${url} in the browser and do this task there: ${goal}`,
    'Use only the browser tools (browser_open, browser_observe, browser_find, browser_act, browser_wait); no shell, no files.',
    'When you have finished, or if you cannot finish, end your reply with exactly one line: "RESULT: done" or "RESULT: not done - <why>".'
  ].join('\n')
}

function runCli(options: ModelRunOptions, prompt: string): Promise<{ message: string; threadId?: string }> {
  const [command, ...base] = options.cli
  const args = [...base, '-p', '--mode', 'json', '--provider', options.provider, '--model', options.model, '--permission', options.permission, prompt]
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.scratch, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    const timer = setTimeout(() => child.kill(), options.timeoutMs)
    child.once('error', reject)
    child.once('exit', (code) => {
      clearTimeout(timer)
      const json = parseReply(stdout.trim().split('\n').filter(Boolean).at(-1) ?? '')
      if (json && typeof json.message === 'string') resolve({ message: json.message, ...(typeof json.threadId === 'string' ? { threadId: json.threadId } : {}) })
      else reject(new Error(`Mousse CLI exited ${code}: ${(stderr || stdout).slice(-800)}`))
    })
  })
}

async function runAtWindow(options: ModelRunOptions, prompt: string, title: string): Promise<{ message: string; threadId?: string }> {
  const script = `(async () => {
    const thread = await window.mousse.threads.create(${JSON.stringify(title)}, undefined, { model: { llmProvider: ${JSON.stringify(options.provider)}, model: ${JSON.stringify(options.model)} }, permissionMode: ${JSON.stringify(options.permission)}, picked: ['model', 'permissionMode'] })
    await window.mousse.threads.select(thread.id)
    const reply = await window.mousse.orchestrator.sendToThread(thread.id, ${JSON.stringify(prompt)})
    return { threadId: thread.id, message: String(reply && reply.message || '') }
  })()`
  return windowEval(options.cdpPort, script, options.timeoutMs)
}

/** The browser tool calls of the Claude Code session whose log names `token`, each with its reply as the model read it. */
export function readClaudeSession(projects: string, token: string, since: number): CallRecord[] {
  if (!existsSync(projects)) return []
  let log: string | undefined
  for (const dir of readdirSync(projects)) {
    const folder = join(projects, dir)
    let files: string[] = []
    try { files = readdirSync(folder).filter((name) => name.endsWith('.jsonl')) } catch { continue }
    for (const name of files) {
      const file = join(folder, name)
      if (statSync(file).mtimeMs < since) continue
      const text = readFileSync(file, 'utf8')
      if (text.includes(token)) { log = text; break }
    }
    if (log) break
  }
  if (!log) return []
  const uses = new Map<string, { tool: string; args: Record<string, unknown>; at: number }>()
  const calls: CallRecord[] = []
  for (const line of log.split('\n')) {
    let entry: { timestamp?: string; message?: { content?: unknown } }
    try { entry = JSON.parse(line) } catch { continue }
    const content = entry.message?.content
    if (!Array.isArray(content)) continue
    const at = entry.timestamp ? Date.parse(entry.timestamp) : 0
    for (const part of content as Array<Record<string, unknown>>) {
      if (part.type === 'tool_use' && typeof part.id === 'string') {
        uses.set(part.id, { tool: String(part.name ?? ''), args: (part.input ?? {}) as Record<string, unknown>, at })
      } else if (part.type === 'tool_result' && typeof part.tool_use_id === 'string') {
        const use = uses.get(part.tool_use_id)
        // Only Mousse's tools (an MCP server's `browser_*`); a call to a name the harness has not loaded yet is not one.
        if (!use || !/^mcp__.+__browser_/.test(use.tool)) continue
        const parts = Array.isArray(part.content) ? part.content as Array<{ type?: string; text?: string }> : [{ type: 'text', text: String(part.content ?? '') }]
        const text = parts.filter((item) => item.type === 'text').map((item) => item.text ?? '').join('')
        const outcome = (parseReply(text)?.action as { outcome?: string } | undefined)?.outcome
        calls.push({ tool: use.tool.replace(/^mcp__[a-z0-9_-]+__/i, ''), args: use.args, text, isError: part.is_error === true, bytes: Buffer.byteLength(text), ...(outcome ? { outcome } : {}), ms: at && use.at ? at - use.at : 0 })
      }
    }
  }
  return calls
}

/** One task, one attempt, by a real model in the app under test, on one backend. Scored from the page's state only. */
export async function runModelTask(task: BenchTask, backend: BenchBackend, server: BenchServer, options: ModelRunOptions): Promise<TaskRecord> {
  const token = randomUUID().slice(0, 8)
  const url = `${server.url(task.page)}?run=${token}`
  const prompt = modelPrompt(url, task.goal)
  const started = Date.now()
  server.reset()
  let message = ''
  let error: string | undefined
  try {
    const reply = backend === 'sidebar' ? await runAtWindow(options, prompt, `bench ${task.id}`) : await runCli(options, prompt)
    message = reply.message
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  }
  await new Promise((done) => setTimeout(done, 1_000))
  const calls = readClaudeSession(options.claudeProjects, token, started - 5_000)
  const claim = claimFromReply(message)
  return scoreTask({
    task,
    backend,
    driver: 'model',
    model: options.model,
    claim,
    truth: server.truth(task.page),
    calls,
    refused: !claim.done && calls.length === 0,
    wallMs: Date.now() - started,
    ...(error ? { error } : {})
  })
}
