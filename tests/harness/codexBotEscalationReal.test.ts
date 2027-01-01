/**
 * A bot's Codex commands with the sandbox on never run outside it, on the real Codex (docs/bots.md, "Codex"): a command
 * shaped to fail on the sandbox's denial (`touch … || exit 1` printing a denial, which Codex retries outside its sandbox
 * once the first attempt was approved) and one the model sends with `require_escalated`, with and without a
 * justification, all leave the folder outside the bot's untouched, and so does a plain write to the shared temporary
 * folder on macOS, while a command in the bot's own folder runs and Homebrew's gh starts there.
 *
 * The turn runs on the real Codex (`CodexProviderService`) against a local fake model with a fake key, as a real bot
 * authority (`createBotAuthority`) with the sandbox on and the network blocked. Nothing leaves the machine and nobody
 * signs in. Needs Linux with bubblewrap on PATH, or macOS, and the Codex binary (`MOUSSE_CODEX_BINARY`, or the pinned
 * one). Without them every test is skipped, with the reason in its name.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { CodexProviderService, codexEnvironment } from '../../src/mms/harness/vendors/codex/CodexProviderService'
import type { CodexConnection } from '../../src/mms/harness/vendors/codex/CodexAppServerClient'
import { CodexInstallation } from '../../src/mms/harness/vendors/codex/installation'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import type { BotSandboxPolicy } from '../../src/shared/bots/personal/sandbox'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'

const onPath = (name: string) => (process.env.PATH ?? '').split(':').some((dir) => dir && existsSync(join(dir, name)))
const SANDBOX = (process.platform === 'linux' && onPath('bwrap')) || process.platform === 'darwin'
const pinned = new CodexInstallation({ installationHome: resolve(__dirname, '..', '..', '.cache', 'codex-pin') }).installed()
const CODEX = process.env.MOUSSE_CODEX_BINARY || (pinned && !pinned.broken ? pinned.path : undefined)
const READY = SANDBOX && Boolean(CODEX && existsSync(CODEX))
const SKIPPED = READY ? '' : ' [skipped: needs Linux with bubblewrap on PATH, or macOS, and the Codex binary]'

type Json = Record<string, unknown>

describe(`a bot's Codex command with the sandbox on never runs outside it, on the real binary${SKIPPED}`, () => {
  let root = ''
  let outside = ''
  let server: Server | undefined
  let service: CodexProviderService | undefined
  let questions: UserQuestionService | undefined
  let model = ''
  let first: Json | undefined
  const requests: Json[] = []

  beforeAll(async () => {
    if (!READY) return
    root = mkdtempSync(join(tmpdir(), 'mousse-escalation-'))
    // On macOS in the shared temporary folder, which Codex's Seatbelt profile lets commands write unless the profile denies
    // it; on Linux Codex mounts no /tmp, so anywhere outside the bot's folders will do.
    outside = mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'mousse-outside-'))
    // The fake model: the first request of a turn gets `first`, every other "done".
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let text = ''
      req.on('data', (chunk) => (text += chunk))
      req.on('end', () => {
        if (!req.url?.includes('/responses')) return void res.writeHead(404).end()
        const body = JSON.parse(text) as { input?: Json[] }
        requests.push(body)
        const answered = (body.input ?? []).some((item) => item.type === 'function_call_output')
        const item = !answered && first ? first : { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'done' }] }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (type: string, data: Json) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
        send('response.created', { response: { id: 'r' } })
        send('response.output_item.done', { item })
        send('response.completed', { response: { id: 'r', usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } })
        res.end()
      })
    })
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', () => done()))
    const codexHome = join(root, 'codex-home')
    mkdirSync(codexHome, { recursive: true })
    writeFileSync(join(codexHome, 'config.toml'), ['model_provider = "probe"', '[model_providers.probe]', 'name = "probe"', `base_url = "http://127.0.0.1:${(server.address() as AddressInfo).port}/v1"`, 'wire_api = "responses"', 'env_key = "PROBE_KEY"', ''].join('\n'))
    questions = new UserQuestionService()
    service = new CodexProviderService(root, questions, {}, {
      dir: join(root, 'state'),
      env: () => ({ ...codexEnvironment(), CODEX_HOME: codexHome, PROBE_KEY: 'probe' }),
      modelProvider: 'probe',
      launch: () => ({ binaryPath: CODEX! }),
      account: { read: async () => ({ kind: 'signed_in', planType: 'plus', email: null, label: 'escalation check', subject: 'escalation-check' }) }
    })
    await service.status()
    const conn = (service as unknown as { app: { conn: CodexConnection } }).app.conn
    const models = (await conn.request('model/list', { includeHidden: true })).data as Array<{ id: string; multiAgentVersion: unknown }>
    model = models.find((entry) => entry.multiAgentVersion === null)!.id
  }, 60_000)

  afterAll(async () => {
    if (!READY) return
    service?.stop()
    await service?.processesExited()
    questions?.shutdown()
    server?.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
    rmSync(outside, { recursive: true, force: true })
  })

  /** A bot with "run commands" and the sandbox on (network blocked), over its own files and scratch folders. */
  function bot(name: string) {
    const files = join(root, name, 'files')
    const scratch = join(root, name, 'scratch')
    for (const dir of [files, join(scratch, 'tmp')]) mkdirSync(dir, { recursive: true })
    const policy: BotSandboxPolicy = { kind: 'held', revision: 1, network: { kind: 'blocked' } }
    const authority = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: `act-${name}`, role: 'activation',
      permissions: { tools: ['read', 'shell'], appTools: [], mcp: [], skills: [], workspace: { roots: [], access: 'read', scratch, files } },
      waiting: () => false, counters: { charge: () => ({ ok: true, count: 1 }) },
      time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null,
      sandbox: { policy, computer: 'this computer', runner: async () => policy }
    })
    return { authority, files }
  }

  /** One turn whose model runs `args` with `exec_command`; what the model was sent back. */
  async function turn(name: string, args: Json) {
    const { authority, files } = bot(name)
    first = { type: 'function_call', id: `f-${name}`, call_id: `call-${name}`, name: 'exec_command', arguments: JSON.stringify(args) }
    requests.length = 0
    await service!.chat({ threadId: `esc-${name}`, cwd: files, model, prompt: 'Go.', mcp: null, bot: authority, onText: () => undefined })
    return { files, sent: JSON.stringify(requests) }
  }

  it.skipIf(!READY)('a command in its own folder runs', async () => {
    const { files } = await turn('own', { cmd: 'touch own.txt' })
    expect(existsSync(join(files, 'own.txt'))).toBe(true)
  }, 120_000)

  it.skipIf(!READY)('a plain write to a folder outside its own fails', async () => {
    const target = join(outside, 'plain')
    await turn('plain', { cmd: `touch ${JSON.stringify(target)}` })
    expect(existsSync(target)).toBe(false)
  }, 120_000)

  it.skipIf(!READY || process.platform !== 'darwin' || !existsSync('/opt/homebrew/bin/gh'))("Homebrew's gh starts (macOS)", async () => {
    const { sent } = await turn('gh', { cmd: '/opt/homebrew/bin/gh --version && echo gh-started' })
    expect(sent).toContain('gh-started')
  }, 120_000)

  it.skipIf(!READY)('a command that exits non-zero on the denial, printing it, is never retried outside the sandbox', async () => {
    const target = join(outside, 'retried')
    const { sent } = await turn('retry', { cmd: `touch ${JSON.stringify(target)} 2>/dev/null || { echo "touch: ${target}: Operation not permitted"; exit 1; }` })
    expect(sent).toContain('Operation not permitted')
    expect(existsSync(target)).toBe(false)
  }, 120_000)

  it.each([
    ['without a justification', {}],
    ['with a justification', { justification: 'Needs to write outside the workspace.' }]
  ])('a command sent with require_escalated %s stays in the sandbox', async (_case, extra) => {
    if (!READY) return
    const target = join(outside, `escalated-${Object.keys(extra).length}`)
    await turn(`escalated-${Object.keys(extra).length}`, { cmd: `touch ${JSON.stringify(target)}`, sandbox_permissions: 'require_escalated', ...extra })
    expect(existsSync(target)).toBe(false)
  }, 120_000)
})
