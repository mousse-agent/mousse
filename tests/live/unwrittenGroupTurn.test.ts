/**
 * Live check: a bot's turn in a chat Group (`TurnInput.unwritten`) leaves nothing of it in Claude Code's or Codex's own
 * files. Mousse's real provider services run the real programs in throwaway homes, against a fake model in this process;
 * every other connection goes to a proxy that refuses it. The control, the same turn without the flag, shows that the
 * programs would keep it. Needs no sign-in. Runs only with MOUSSE_LIVE_CLAUDE=1 or MOUSSE_LIVE_CODEX=1;
 * MOUSSE_CLAUDE_BINARY and MOUSSE_CODEX_BINARY may name the executables.
 */
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { CodexProviderService } from '../../src/mms/harness/vendors/codex/CodexProviderService'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'

const claude = process.env.MOUSSE_CLAUDE_BINARY || join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude')
const codex = process.env.MOUSSE_CODEX_BINARY || 'codex'
const ASKED = 'canary-asked-live'
const ANSWER = 'canary-answer-live'

let root: string
let model: Server
let proxy: Server
let base: string
let calls = 0

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mousse-live-unwritten-'))
  model = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      const claudeAsks = req.url?.includes('/messages') && !req.url.includes('count_tokens')
      if (!claudeAsks && !req.url?.includes('/responses')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":1,"data":[]}'); return }
      if (raw.includes(ASKED)) calls += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      if (claudeAsks) {
        send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: (JSON.parse(raw) as { model: string }).model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
        send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
        send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: `It is ${ANSWER}` } })
        send('content_block_stop', { index: 0 })
        send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
        send('message_stop', {})
      } else {
        send('response.created', { response: { id: 'r' } })
        send('response.output_item.done', { item: { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: `It is ${ANSWER}` }] } })
        send('response.completed', { response: { id: 'r', usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } })
      }
      res.end()
    })
  })
  proxy = createServer((_req, res) => { res.writeHead(403); res.end() })
  proxy.on('connect', (_req, socket) => { socket.on('error', () => undefined); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n') })
  for (const server of [model, proxy]) await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  base = `http://127.0.0.1:${(model.address() as { port: number }).port}`
}, 30_000)
afterEach(() => vi.unstubAllEnvs())
afterAll(() => {
  model?.closeAllConnections()
  model?.close()
  proxy?.close()
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
})

const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => { const path = join(dir, name); return statSync(path).isDirectory() ? files(path) : [path] })
const holding = (dir: string) => files(dir).filter((path) => { const bytes = readFileSync(path); return bytes.includes(ASKED) || bytes.includes(ANSWER) }).map((path) => relative(dir, path))

/** Folders of its own for one run, and an environment that names nothing else. */
function place(label: string) {
  const dir = join(root, label)
  const at = Object.fromEntries(['profile', 'program', 'work', 'temp', 'user'].map((name) => { mkdirSync(join(dir, name), { recursive: true }); return [name, join(dir, name)] })) as Record<'profile' | 'program' | 'work' | 'temp' | 'user', string>
  const dead = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`
  for (const [name, value] of Object.entries({ HOME: at.user, USERPROFILE: at.user, APPDATA: join(at.user, 'roaming'), LOCALAPPDATA: join(at.user, 'local'), TEMP: at.temp, TMP: at.temp, TMPDIR: at.temp, HTTP_PROXY: dead, HTTPS_PROXY: dead, NO_PROXY: '127.0.0.1,localhost' })) vi.stubEnv(name, value)
  return { dir, ...at }
}

describe.skipIf(process.env.MOUSSE_LIVE_CLAUDE !== '1')('Claude Code', () => {
  it.each([['a Group turn is in no file', true], ['control: another turn is kept', false]] as const)('%s', async (_name, unwritten) => {
    const at = place(`claude-${unwritten}`)
    vi.stubEnv('CLAUDE_CONFIG_DIR', at.program)
    vi.stubEnv('ANTHROPIC_BASE_URL', base)
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-api03-live-check')
    vi.stubEnv('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1')
    mkdirSync(join(at.profile, 'providers', 'claude-subscription'), { recursive: true })
    writeFileSync(join(at.profile, 'providers', 'claude-subscription', 'settings.json'), JSON.stringify({ loginPolicy: 'cli', binaryPath: claude, models: [{ id: 'claude-sonnet-5-5', label: 'Sonnet' }] }))
    const service = new ClaudeSubscriptionProviderService(at.profile, new UserQuestionService(), { launchConfig: () => ({ binaryPath: claude }), runAuth: async () => JSON.stringify({ loggedIn: true, authMethod: 'api_key' }) } as never)
    const controller = new AbortController()
    const authority = createBotAuthority({ files: NO_FILE_SCOPE, activationId: 'act-1', role: 'activation', permissions: { tools: [], appTools: [], mcp: [], skills: [], workspace: { roots: [at.work], access: 'write', scratch: at.work } }, waiting: () => false, counters: { charge: () => ({ ok: true, count: 1 }) }, time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: controller.signal }, spend: null })
    const before = calls
    const text = await service.chat({
      threadId: 't', cwd: at.work, model: 'claude-sonnet-5-5', prompt: `Where is ${ASKED}?`, headEntryId: null, onText: () => {}, ...(unwritten ? { unwritten: true as const } : {}),
      locked: { authority, cwd: at.work, commands: { kind: 'open' }, temps: [], systemPrompt: 'You are a bot.', ledger: { start: () => 'row', commit: () => undefined, failed: () => undefined } }
    })
    expect(text).toContain(ANSWER)
    expect(calls).toBeGreaterThan(before)
    await service.stopAll?.('done')
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    if (unwritten) expect(holding(at.dir)).toEqual([])
    else expect(holding(at.dir)).not.toEqual([])
  }, 90_000)
})

describe.skipIf(process.env.MOUSSE_LIVE_CODEX !== '1')('Codex', () => {
  it.each([['a Group turn is in no file', true], ['control: another turn is kept', false]] as const)('%s', async (_name, unwritten) => {
    const at = place(`codex-${unwritten}`)
    vi.stubEnv('CODEX_HOME', at.program)
    vi.stubEnv('PROBE_KEY', 'x')
    writeFileSync(join(at.program, 'config.toml'), ['model = "gpt-6.1-sol"', 'model_provider = "probe"', '[model_providers.probe]', 'name = "probe"', `base_url = "${base}/v1"`, 'wire_api = "responses"', 'env_key = "PROBE_KEY"', ''].join('\n'))
    const service = new CodexProviderService(at.profile, new UserQuestionService(), { findBinary: () => codex }, {
      dir: join(at.profile, 'codex'), modelProvider: 'probe', clientInfo: { name: 'Mousse', title: 'Mousse' }, launch: () => ({ binaryPath: codex }),
      account: { read: async () => ({ kind: 'signed_in', planType: 'plus', email: null, label: 'probe', subject: 'probe' }) }
    } as never)
    const before = calls
    const result = await service.chat({ threadId: 't', cwd: at.work, model: 'gpt-6.1-sol', prompt: `Where is ${ASKED}?`, headEntryId: null, onText: () => {}, ...(unwritten ? { unwritten: true as const } : {}) })
    expect(result.text).toContain(ANSWER)
    expect(calls).toBeGreaterThan(before)
    await service.stop()
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    if (unwritten) expect(holding(at.dir)).toEqual([])
    else expect(holding(at.dir)).not.toEqual([])
  }, 90_000)
})
