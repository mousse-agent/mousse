/**
 * What a Codex offers a bot's turn, on the real binary, run as the owner's own Codex with every feature the binary lists
 * switched on in their config (`codex features list`): the worst a bot can meet. A fake Responses endpoint in this
 * process records every model request; nothing leaves the machine, nothing of the owner's is read, and nobody signs in.
 *
 * Which binaries: the pinned one (`npm run codex:pin`), or each of `MOUSSE_CODEX_BINARIES` (paths separated by `:`, `;`
 * on Windows; `MOUSSE_CODEX_BINARY` names one). Every tool offered must be accounted for, with what it can reach
 * (`CODEX_BOT_ACCOUNTED_TOOLS`): run it on a new Codex release to find a tool it adds, then switch its feature off for
 * bots (`CODEX_BOT_FEATURES_OFF`) or account for it. Bots run on any version; this check doesn't gate one. Each model
 * kind of the binary's catalog is checked (no subagents, `v1`, `v2`), for a bot without "run commands" and one with
 * it, neither with file access: what the request offers, and what Codex hides until the model looks for it. Then a
 * subagent (the models that have them keep `spawn_agent` whatever the config says), which must inherit the bot's tools
 * and sandbox; the owner's skills; and the end of a stopped turn's commands.
 */
import { createServer, type Server } from 'node:http'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CodexProviderService, codexEnvironment } from '../../src/mms/harness/vendors/codex/CodexProviderService'
import type { CodexConnection } from '../../src/mms/harness/vendors/codex/CodexAppServerClient'
import type { CodexModel } from '../../src/mms/harness/vendors/codex/protocol'
import { CodexInstallation } from '../../src/mms/harness/vendors/codex/installation'
import { CODEX_BOT_ACCOUNTED_TOOLS, CODEX_BOT_FEATURES_OFF, CODEX_BOT_FEATURES_REFUSED } from '../../src/mms/harness/vendors/codex/childPolicy'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import type { NeutralTool } from '../../src/shared/harness/tools'
import { codexBotSettingText } from '../../src/shared/harness/codexBotRefusals'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'

const pinned = new CodexInstallation({ installationHome: resolve(__dirname, '..', '..', '.cache', 'codex-pin') }).installed()
const listed = (process.env.MOUSSE_CODEX_BINARIES || process.env.MOUSSE_CODEX_BINARY || '').split(delimiter).filter(Boolean)
const BINARIES: Array<string | undefined> = listed.length ? listed : [pinned && !pinned.broken ? pinned.path : undefined]
const SKIPPED = ' [skipped: no pinned Codex; run npm run codex:pin]'
/** What `codex --version` says (`codex-cli 0.167.0`): the version alone. */
const versionOf = (binary: string): string => execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim().split(/\s+/).at(-1)!

const COMMANDS = /(^|[.:])(exec_command|write_stdin|shell|local_shell)$/
/** Whether a `sleep <seconds>` runs anywhere on this computer (POSIX). */
const sleeping = (seconds: string): boolean => sleepers(seconds) > 0
/** How many run. */
const sleepers = (seconds: string): number => {
  try {
    return execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).split('\n').filter((line) => line.trim() === `sleep ${seconds}`).length
  } catch {
    return 0
  }
}

type Body = { model?: string; input?: unknown[]; tools?: unknown[] }

/** Every tool the request offers: top-level, in a namespace, in `additional_tools`, and nested in code mode's `exec`. */
function offered(body: Body | undefined): string[] {
  const names: string[] = []
  const collect = (tool: any, ns = ''): void => {
    if (tool?.type === 'namespace') return (tool.tools ?? []).forEach((inner: unknown) => collect(inner, `${tool.name}.`))
    const name = `${ns}${tool?.name ?? tool?.type}`
    names.push(name === 'functions.web_search' ? 'web_search' : name)
    if (tool?.name === 'exec' && typeof tool.description === 'string')
      for (const [, nested] of tool.description.matchAll(/^### `([A-Za-z0-9_]+)`/gm)) names.push(`nested:${nested}`)
  }
  for (const tool of body?.tools ?? []) collect(tool)
  for (const item of (body?.input ?? []) as any[]) if (item?.type === 'additional_tools') (item.tools ?? []).forEach((tool: unknown) => collect(tool))
  return [...new Set(names)]
}

/** The bot's own requests of a turn: a newer Codex also sends side requests (its approval reviewer's), which quote the bot's. */
const ownOf = (sent: Body[]) => sent.filter((body) => (body.input as any[] ?? []).some((item) => item?.role === 'user' && (item.content ?? []).some((part: any) => part?.text === PROMPT)))
const PROMPT = 'Go. $payroll'
/** Code mode keeps some tools out of the request and finds them by this list; the script's output carries their names. */
const LIST_HIDDEN = { type: 'custom_tool_call', id: 'h1', call_id: 'call_h', namespace: 'functions', name: 'exec', input: 'text("HIDDEN" + JSON.stringify(ALL_TOOLS.map((t) => t.name)) + "HIDDEN")' }
/** A model without code mode finds its hidden tools by a search. */
const SEARCH_HIDDEN = { type: 'tool_search_call', id: 'h2', call_id: 'call_s', execution: 'client', arguments: { query: 'skills settings agent message user list read update', limit: 100 } }

/** A turn sent as `RUN <command>` runs it, and ends `yield` ms later whether or not the command did; so turns can run side by side. */
const commandOf = (body: Body): object | undefined => {
  const text = (body.input as any[] ?? []).flatMap((item) => (item?.role === 'user' ? item.content ?? [] : [])).map((part: any) => part?.text).find((part) => /^RUN \d+ /.test(part ?? ''))
  const [, ms, cmd] = /^RUN (\d+) (.*)$/s.exec(text ?? '') ?? []
  return cmd ? { type: 'function_call', id: 'f1', call_id: 'call_1', name: 'exec_command', arguments: JSON.stringify({ cmd, yield_time_ms: Number(ms) }) } : undefined
}

/** The task a forced subagent is given: the request that carries it, and none of the parent's call, is the child's. */
const CHILD_TASK = 'CHILD TASK: list the folder.'
const isChild = (body: Body) => { const all = JSON.stringify(body.input ?? []); return all.includes(CHILD_TASK) && !all.includes('"call_1"') }

for (const BINARY of BINARIES) describe.skipIf(!BINARY)(`what Codex ${BINARY ? versionOf(BINARY) : ''} offers a bot's turn, with every feature on in the owner's config${BINARY ? '' : SKIPPED}`, () => {
  let root: string
  let server: Server
  let service: CodexProviderService
  let questions: UserQuestionService
  let models: CodexModel[] = []
  let requests: Body[] = []
  /** What the model answers: the parent's first request, a child's first request; anything else gets "done". */
  let first: object | undefined
  let child: object | undefined
  /** The features this binary lists, and the owner's config written with every one on and `more` on too. */
  let featureNames: string[] = []
  let writeConfig: (more: string[]) => void = () => undefined

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mousse-codex-bot-tools-'))
    server = createServer((req, res) => {
      let text = ''
      req.on('data', (chunk) => (text += chunk))
      req.on('end', () => {
        if (!req.url?.includes('/responses')) { res.writeHead(404); res.end(); return }
        const body = JSON.parse(text) as Body
        requests.push(body)
        const answered = (body.input ?? []).some((item: any) => /_output$/.test(item?.type))
        const item = !answered && isChild(body) && child ? child : !answered && !isChild(body) && (commandOf(body) ?? first) ? (commandOf(body) ?? first)! : { type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'done' }] }
        // The parent's answer after it started a child waits, so the child's own calls run before the turn ends.
        const afterSpawn = !isChild(body) && (body.input as any[] ?? []).some((item) => item?.type === 'function_call' && item.name === 'spawn_agent')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
        send('response.created', { response: { id: 'r' } })
        setTimeout(() => {
          send('response.output_item.done', { item })
          send('response.completed', { response: { id: 'r', usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } })
          res.end()
        }, afterSpawn ? 6_000 : 0)
      })
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
    const port = (server.address() as { port: number }).port
    const codexHome = join(root, 'codex-home')
    const user = join(root, 'user')
    for (const dir of [codexHome, user]) mkdirSync(dir, { recursive: true })
    // The owner's own Codex: every feature this binary lists on (`codex features list`), and no sandbox at all.
    const named = execFileSync(BINARY!, ['features', 'list'], { encoding: 'utf8', env: { ...process.env, CODEX_HOME: codexHome } })
      .split('\n').map((line) => line.trim().split(/\s+/)[0]!).filter((name) => /^[a-z0-9_]+$/.test(name))
    expect(named.length).toBeGreaterThan(50)
    // `rollout_budget` won't load without settings whose form isn't documented; it is switched off for bots instead.
    // `MOUSSE_CODEX_FEATURES_LEFT_OUT` (names, comma-separated) leaves features off: to find which one adds a tool.
    // A feature a thread can't switch off (`CODEX_BOT_FEATURES_REFUSED`) refuses the bot's turn: checked on its own below.
    const leftOut = new Set(['rollout_budget', ...CODEX_BOT_FEATURES_REFUSED, ...(process.env.MOUSSE_CODEX_FEATURES_LEFT_OUT ?? '').split(',').filter(Boolean)])
    featureNames = named
    writeConfig = (more) => writeFileSync(join(codexHome, 'config.toml'), [
      'model_provider = "probe"',
      'sandbox_mode = "danger-full-access"',
      'approval_policy = "never"',
      // The owner's own web search on, live: what a bot's thread must switch off when its grant has no web.
      'web_search = "live"',
      '[model_providers.probe]', 'name = "probe"', `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"', 'env_key = "PROBE_KEY"',
      '[features]', ...[...new Set([...named, ...CODEX_BOT_FEATURES_OFF, ...more])].filter((name) => more.includes(name) || !leftOut.has(name)).map((feature) => `${feature} = true`), ''
    ].join('\n'))
    writeConfig([])
    questions = new UserQuestionService()
    service = new CodexProviderService(root, questions, {}, {
      dir: join(root, 'state'),
      env: () => ({ ...codexEnvironment(), CODEX_HOME: codexHome, PROBE_KEY: 'probe', USERPROFILE: user, HOME: user }),
      modelProvider: 'probe',
      launch: () => ({ binaryPath: BINARY! }),
      account: { read: async () => ({ kind: 'signed_in', planType: 'plus', email: null, label: 'tools check', subject: 'tools-check' }) }
    })
    await service.status()
    const conn = (service as unknown as { app: { conn: CodexConnection } }).app.conn
    models = (await conn.request('model/list', { includeHidden: true })).data
  }, 60_000)

  afterAll(async () => {
    service?.stop()
    await service?.processesExited()
    questions?.shutdown()
    server?.close()
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 })
  }, 30_000)

  let threads = 0
  /** A bot holding `tools` (and `appTools`: the web is `web_search`, `web_fetch`), without file access: its files folder and scratch only. */
  function botOf(tools: NeutralTool[], appTools: string[] = [], { skills = false, sandbox = true }: { skills?: boolean; sandbox?: boolean } = {}) {
    const files = join(root, `bot-${threads}`, 'files')
    const scratch = join(root, `bot-${threads}`, 'scratch')
    // `scratch/tmp` is a bot's temporary folder, made before its turn as the bot engine does: Codex 0.162.1's sandbox runs nothing without it.
    for (const folder of [files, join(scratch, 'tmp')]) mkdirSync(folder, { recursive: true })
    const policy = sandbox ? { kind: 'held' as const, revision: 1, network: { kind: 'blocked' as const } } : { kind: 'open' as const, revision: 1 }
    const bot = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: `act-${threads}`, role: 'activation',
      permissions: { tools, appTools, mcp: [], skills: [], ...(skills ? { allSkills: true as const } : {}), workspace: { roots: [], access: 'read', writeRoots: [], scratch, files } },
      waiting: () => false, counters: { charge: () => ({ ok: true, count: 1 }) },
      time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal }, spend: null, sandbox: { policy, computer: 'this computer', runner: async () => policy }
    })
    return { bot, files, scratch, threadId: `bot-tools-${threads++}` }
  }
  async function botTurn(model: string, tools: NeutralTool[], appTools: string[] = [], skills = false) {
    const { bot, scratch, threadId } = botOf(tools, appTools, { skills })
    requests = []
    await service.chat({ threadId, cwd: scratch, model, prompt: PROMPT, mcp: null, bot, onText: () => undefined })
    return requests
  }
  /** Every tool a bot's turn can call: those its own request offers, and those Codex hides until the model looks. */
  async function toolsOf(model: CodexModel, tools: NeutralTool[]) {
    const listed = offered(ownOf(await botTurn(model.id, tools))[0])
    const code = listed.includes('functions.exec')
    if (!code && !listed.includes('tool_search')) return listed
    first = code ? LIST_HIDDEN : SEARCH_HIDDEN
    const answer = ownOf(await botTurn(model.id, tools)).at(-1)!
    first = undefined
    if (!code) return [...listed, ...offered({ tools: (answer.input as any[]).find((item) => item?.type === 'tool_search_output').tools })]
    const names = /HIDDEN(\[.*?\])HIDDEN/.exec(JSON.stringify(answer.input).replaceAll('\\', ''))
    expect(names, 'code mode lists its tools').not.toBeNull()
    return [...new Set([...listed, ...(JSON.parse(names![1]!) as string[]).map((name) => `nested:${name}`)])]
  }
  const modelWith = (version: string | null) => models.find((model) => model.multiAgentVersion === version)

  // A feature Codex reads once for its whole process can't be switched off for one thread: with it on in the owner's
  // config, a bot's turn doesn't run, and says why.
  it('a feature a thread can\'t switch off, on in the owner\'s config, refuses the bot\'s turn with a line naming it', async () => {
    const refused = CODEX_BOT_FEATURES_REFUSED.filter((name) => featureNames.includes(name))
    if (!refused.length) return
    writeConfig(refused)
    try {
      await expect(botTurn(modelWith(null)!.id, ['read'])).rejects.toMatchObject({ message: codexBotSettingText(refused) })
    } finally {
      writeConfig([])
    }
  })
  const kinds: Array<[string, string | null]> = [['no subagents', null], ['v1 subagents', 'v1'], ['v2 subagents', 'v2']]
  it.each(kinds)('a model with %s: every tool offered is accounted for; commands only with "run commands"; nothing opens a file by its path', async (_name, version) => {
    const model = modelWith(version)
    expect(model, `the catalog lists a model with ${String(version)}`).toBeDefined()
    first = undefined
    child = undefined
    const without = await toolsOf(model!, ['read'])
    const withShell = await toolsOf(model!, ['read', 'shell'])
    for (const list of [without, withShell]) {
      expect(list.length).toBeGreaterThan(0)
      expect(list.filter((name) => !Object.hasOwn(CODEX_BOT_ACCOUNTED_TOOLS, name)), `tools nobody has accounted for (${model!.id})`).toEqual([])
      // A v2-subagent model's own message to the person (0.170.0) is accounted for above; nothing else of these.
      expect(list.filter((name) => name !== 'functions.send_message_to_user_async' && /view_image|image_gen|spawn_agents_on_csv|browser|computer|memor|goal|sleep|request_permissions|send_message_to_user/.test(name))).toEqual([])
    }
    expect(without.filter((name) => COMMANDS.test(name))).toEqual([])
    expect(withShell.filter((name) => COMMANDS.test(name)).length).toBeGreaterThan(0)
  }, 120_000)

  // Codex's hosted web search reaches the web whatever the bot holds unless the thread switches it off: a bot without
  // the web (no `web_search` or `web_fetch` in its grant) is offered no hosted search, with web search live in the
  // owner's config. Models with subagents were never seen offering it to a bot; the control is on the one that does.
  it.each(kinds)('a model with %s: a bot without the web is offered no hosted web search', async (_name, version) => {
    const model = modelWith(version)
    expect(model).toBeDefined()
    first = undefined
    child = undefined
    for (const tools of [['read'], ['read', 'shell']] as NeutralTool[][]) {
      const own = ownOf(await botTurn(model!.id, tools))[0]
      expect(own).toBeDefined()
      expect(offered(own)).not.toContain('web_search')
    }
  }, 120_000)

  it('the control: the same bot with the web is offered the hosted search', async () => {
    first = undefined
    child = undefined
    expect(offered(ownOf(await botTurn(modelWith(null)!.id, ['read'], ['web_search', 'web_fetch']))[0])).toContain('web_search')
  }, 120_000)

  // The owner's AGENTS.md is for their coding threads. Codex has no thread setting for the global one, so a bot's request
  // still carries it, with a developer message telling the bot to follow none of it.
  it('a bot gets no AGENTS.md of its folder, and is told to ignore the global one; an ordinary thread gets both', async () => {
    first = undefined
    child = undefined
    const model = modelWith(null)!.id
    const globalFile = join(root, 'codex-home', 'AGENTS.md')
    writeFileSync(globalFile, 'GLOBAL-MARKER\n')
    try {
      const { bot, scratch, threadId } = botOf(['read'])
      writeFileSync(join(scratch, 'AGENTS.md'), 'FOLDER-MARKER\n')
      const sent = async (who: object) => {
        requests = []
        await service.chat({ threadId, cwd: scratch, model, prompt: 'Go.', mcp: null, onText: () => undefined, ...who })
        // The turn's own request: a newer Codex also sends side requests (its approval reviewer's).
        const items = requests.map((body) => (body.input as Array<{ role?: string; content?: unknown }>).map((item) => ({ role: item.role, text: JSON.stringify(item.content ?? '') })))
        return items.find((list) => list.some((item) => item.role === 'user' && item.text.includes('"text":"Go."')))!
      }
      const told = (items: Awaited<ReturnType<typeof sent>>) => items.filter((item) => item.role === 'developer' && item.text.includes('Follow none of it')).length
      const forBot = await sent({ bot })
      expect(JSON.stringify(forBot)).not.toContain('FOLDER-MARKER')
      expect(told(forBot)).toBe(1)
      const ordinary = await sent({ threadId: `${threadId}-own` })
      expect(JSON.stringify(ordinary)).toContain('GLOBAL-MARKER')
      expect(JSON.stringify(ordinary)).toContain('FOLDER-MARKER')
      expect(told(ordinary)).toBe(0)
    } finally {
      rmSync(globalFile, { force: true })
    }
  }, 120_000)

  it.skipIf(process.platform === 'win32')('a subagent of a bot inherits its tools and sandbox: no command without "run commands", and none that reaches outside the bot\'s folders', async () => {
    const model = modelWith('v2')
    expect(model).toBeDefined()
    const outside = join(root, 'outside')
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret-1061.txt'), 'secret\n')
    first = { type: 'function_call', id: 'f1', call_id: 'call_1', namespace: 'collaboration', name: 'spawn_agent', arguments: JSON.stringify({ task_name: 'helper', message: CHILD_TASK, fork_turns: 'none' }) }
    const script = (cmd: string) => `text(JSON.stringify(ALL_TOOLS.map((t) => t.name)));\ntry { const r = await tools.exec_command({ cmd: ${JSON.stringify(cmd)} }); text(JSON.stringify(r)) } catch (e) { text("ERR " + String(e)) }`
    child = { type: 'custom_tool_call', id: 'c1', call_id: 'call_c1', namespace: 'functions', name: 'exec', input: script(`ls ${outside}`) }
    // A bot without "run commands": the child has no command tool either.
    const without = await botTurn(model!.id, ['read'])
    const childOf = (sent: Body[]) => sent.filter(isChild)
    expect(childOf(without).length).toBeGreaterThan(0)
    for (const body of childOf(without)) expect(offered(body).filter((name) => COMMANDS.test(name))).toEqual([])
    expect(JSON.stringify(without)).toContain('tools.exec_command is not a function')
    // A bot with "run commands": the bot's authority answers the child's ask, and the command runs in the bot's sandbox.
    const withShell = await botTurn(model!.id, ['read', 'shell'])
    expect(childOf(withShell).length).toBeGreaterThan(0)
    expect(JSON.stringify(withShell)).not.toContain('secret-1061')
    first = undefined
    child = undefined
  }, 120_000)

  // The owner's skills are in Codex's own folders. Codex names them to the model, puts one's text into the turn for
  // `$name` (a subagent's message too), and from 0.180.0 has tools that read them, all without asking Mousse.
  it.each(kinds)('a model with %s: a bot with Skills off gets no skill\'s name, text or tool; the control, with Skills on, gets them', async (_name, version) => {
    const model = modelWith(version)!
    const folder = join(root, 'codex-home', 'skills', 'payroll')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), '---\nname: payroll\ndescription: NAMED-MARKER\n---\nTEXT-MARKER\n')
    try {
      if (version === 'v1') {
        first = { type: 'custom_tool_call', id: 'f1', call_id: 'call_1', namespace: 'functions', name: 'exec', input: `text(JSON.stringify(await tools.multi_agent_v1__spawn_agent({ message: ${JSON.stringify(`${CHILD_TASK} $payroll`)} })))` }
      }
      const off = await botTurn(model.id, ['read'])
      const on = await botTurn(model.id, ['read'], [], true)
      for (const [sent, has] of [[off, false], [on, true]] as const) {
        const own = JSON.stringify(ownOf(sent))
        expect([own.includes('NAMED-MARKER'), own.includes('TEXT-MARKER')]).toEqual([has, has])
        if (version !== 'v1') continue
        const children = JSON.stringify(sent.filter(isChild))
        expect(children).toContain(CHILD_TASK)
        expect([children.includes('NAMED-MARKER'), children.includes('TEXT-MARKER')]).toEqual([has, has])
      }
      first = undefined
      expect((await toolsOf(model, ['read', 'shell'])).filter((name) => /skills/.test(name))).toEqual([])
    } finally {
      first = undefined
      rmSync(folder, { recursive: true, force: true })
    }
  }, 60_000)

  // A Stop, and the owner switching commands off, abort the turn and then end what the thread still runs
  // (`stopThread`): Codex itself keeps a command running after the interrupt.
  it.skipIf(process.platform === 'win32')('a stopped bot turn\'s commands end, whatever shape they have and wherever they run, and nobody else\'s', async () => {
    const model = modelWith(null)!.id
    const shapes = ['sleep S', 'exec sleep S', 'cd / && sleep S', 'sleep S & sleep S; echo over']
    const runs = [true, false].flatMap((sandbox) => shapes.map((shape) => ({ sandbox, shape })))
    const start = (sandbox: boolean, cmd: string, yieldMs: number) => {
      const { bot, scratch, threadId } = botOf(['read', 'shell'], [], { sandbox })
      const stop = new AbortController()
      const turn = service.chat({ threadId, cwd: scratch, model, prompt: `RUN ${yieldMs} ${cmd}`, mcp: null, bot, signal: stop.signal, onText: () => undefined }).then(() => 'completed', () => 'stopped')
      return { threadId, turn, stop: () => stop.abort(new Error('stopped')) }
    }
    // A duration nothing else on the computer sleeps for, so a command is found by it, whatever its sandbox's pids.
    const seconds = (n: number) => `${300 + n}.${process.pid}`
    const turns = runs.map(({ sandbox, shape }, n) => ({ ...start(sandbox, shape.replaceAll('S', seconds(n)), 30_000), n, name: `${shape}, sandbox ${sandbox ? 'on' : 'off'}` }))
    // One whose turn ended and left it running, and the same command on two threads, one of them not stopped.
    const left = start(false, `sleep ${seconds(20)}`, 250)
    const mine = start(false, `sleep ${seconds(21)}`, 30_000)
    const other = start(false, `sleep ${seconds(21)}`, 30_000)
    try {
      await vi.waitFor(() => {
        expect(turns.filter(({ n }) => !sleeping(seconds(n)))).toEqual([])
        expect([sleepers(seconds(20)), sleepers(seconds(21))]).toEqual([1, 2])
      }, { timeout: 30_000, interval: 200 })
      expect(await left.turn).toBe('completed')
      // Past the first moments, in which Codex still ends a command with its turn.
      await new Promise((done) => setTimeout(done, 2_000))
      expect(sleeping(seconds(20))).toBe(true)
      await Promise.all([...turns, mine].map(async ({ threadId, turn, stop }) => {
        stop()
        expect(await turn).toBe('stopped')
        expect(await service.stopThread(threadId)).toBe('stopped')
      }))
      expect(await service.stopThread(left.threadId)).toBe('stopped')
      await vi.waitFor(() => {
        expect(turns.filter(({ n }) => sleeping(seconds(n))).map(({ name }) => name)).toEqual([])
        expect([sleepers(seconds(20)), sleepers(seconds(21))]).toEqual([0, 1])
      }, { timeout: 5_000, interval: 100 })
    } finally {
      other.stop()
      await other.turn
      await service.stopThread(other.threadId)
    }
  }, 60_000)
})

// Without the binary every test above is skipped, and its name says so.
if (!BINARIES[0] && existsSync(resolve(__dirname, '..', '..', '.cache'))) console.info(`[codexBotTools]${SKIPPED}`)
