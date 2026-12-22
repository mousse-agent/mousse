/**
 * Antigravity runs Mousse's single requests (thread titles, drafts) on `acp:antigravity`: a fresh agent process and
 * session of its own in a place's empty `work` folder, no MCP server, the system text and prompt as one prompt, every
 * tool refused, one attempt, and the process ended afterwards; its settings folder and session files are the place's
 * typed leftovers. The agent is a hand-authored ACP stand-in at the connection boundary (`connect`); it
 * proves Mousse's side only.
 *
 * Inputs the agent may send during the prompt: text (answer), too much text, a `tool_call` update before any text,
 * a permission request, a client file read, a terminal request, an unknown extension request, a question, a file
 * left in its folder, an empty folder left there, a cancelled stop reason, nothing until Stop, nothing until the
 * deadline, "authentication required". While it ends: a tool report, or no end at all. Session files: this
 * request's, another session's, this session's naming another folder, one that cannot be removed. Leftovers: a live
 * request's, a recorded running process's, an ended one's.
 *
 * A picture is one such request that may use agy's image subagent only (`generateImage`). Its agent may: make one, and
 * go on (never ends); ask leave for the subagent, its picture, its answer, another subagent, one it does not name, a
 * second picture, a command, a message with no subagent; report the subagent failed, before or after its picture started;
 * end with words and no picture; say the quota is used up; ask for a sign-in; be lost before it is asked, once asked, or
 * after the subagent starts; use another tool, or write in its folder, once a picture is there; give the subagent's call
 * the id of its own; run until Stop. The picture file: whole, cut short (after a smaller picture inside it too), still
 * growing, not a picture, there after Stop. The check of the ended run: done, or failed.
 */
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { methods, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AntigravityProviderService } from '../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { pictureIn } from '../src/mms/harness/acp/presets/antigravity/images'
import { ANTIGRAVITY_LEFTOVER_RULES } from '../src/mms/harness/acp/presets/antigravity/oneShotGuards'
import { placesFs, sweepPlaces } from '../src/mms/harness/oneShot/places'
import { ONE_SHOT_INSTRUCTION, ONE_SHOT_OUTPUT_CAP } from '../src/mms/harness/acp/session'
import type { LlmModelOption } from '../src/shared/settings'
import { connectAcpProcess, type AcpClientHandlers, type AcpLaunchRequest } from '../src/mms/harness/acp/connection'
import { antigravityDriver } from '../src/mms/harness/drivers/antigravity'
import { ProviderInstanceService } from '../src/mms/harness/instanceMap'
import type { Harness } from '../src/mms/harness/gateway'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { testHarness } from '../src/mms/run/testkit/harness'
import { extractLimitFromError } from '../src/mms/models/usageLimits'
import { classifyOneShotFailure } from '../src/mms/harness/oneShot/runner'

const homes: string[] = []
const services: AntigravityProviderService[] = []
const harnesses: Harness[] = []
afterEach(() => {
  for (const harness of harnesses.splice(0)) harness.stop()
  for (const service of services.splice(0)) service.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

type Agent = { handlers: AcpClientHandlers; update(update: unknown, session?: string): void; aborted: AbortSignal; cwd: string; sessionId: string }
/** What the agent's own requests were answered, in order. */
const answers: unknown[] = []
afterEach(() => { answers.length = 0 })
type Script = (agent: Agent) => Promise<unknown>

type Process = { requests: Array<[string, Record<string, unknown>]>; close: ReturnType<typeof vi.fn>; launched: AcpLaunchRequest; update(update: unknown): void; exit(): void }

/**
 * An Antigravity service whose agent processes are scripted: `prompt` answers each `session/prompt`. Ending a process
 * (kill or close) reports its exit, unless `onKill` says otherwise: it runs first, and `'stays'` keeps it running.
 * `onOpen` runs as it opens its session.
 */
function fixture(prompt: Script, options: { onKill?: (process: Process) => void | 'stays'; onOpen?: (process: Process) => void; entry?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'mousse-agy-one-shot-'))
  homes.push(home)
  const processes: Process[] = []
  const questions = new UserQuestionService()
  const entry = options.entry ? { instanceId: 'antigravity_work', stateDir: join(home, 'entry'), home: join(home, 'entry', 'home') } : undefined
  const service = new AntigravityProviderService(home, home, questions, undefined, {
    ...(entry ? { entry } : {}),
    connect: (launched) => {
      const abort = new AbortController()
      const requests: Array<[string, Record<string, unknown>]> = []
      let exited = false
      const exit = () => {
        if (exited) return
        exited = true
        abort.abort(new Error('ACP closed'))
        launched.onExit?.()
      }
      const kill = vi.fn(() => {
        if (options.onKill?.(process) === 'stays') return
        exit()
      })
      // Closing ends the process, which then reports its exit (`AcpLaunchRequest.onExit`).
      const close = vi.fn(() => {
        if (abort.signal.aborted) return
        kill()
      })
      const active = {
        child: { pid: undefined, exitCode: null, signalCode: null, kill },
        connection: {
          signal: abort.signal,
          close,
          agent: {
            request: vi.fn(async (method: string, params: Record<string, unknown>) => {
              requests.push([method, params])
              abort.signal.throwIfAborted()
              if (method === methods.agent.initialize) return { protocolVersion: PROTOCOL_VERSION }
              if (method === methods.agent.session.new) options.onOpen?.(process)
              if (method === methods.agent.session.new) return {
                sessionId: `session-${processes.length}`,
                configOptions: [{ id: 'model', type: 'select', options: [{ value: 'account-model', name: 'Account Model' }] }]
              }
              if (method === methods.agent.session.prompt) {
                const agent: Agent = { handlers: launched.handlers, update: (update, session = String(params.sessionId)) => active.onUpdate?.(update, session), aborted: abort.signal, cwd: launched.cwd!, sessionId: String(params.sessionId) }
                // The connection closing rejects the request, as the SDK does.
                const closed = new Promise((_resolve, reject) => abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true }))
                return await Promise.race([closed, prompt(agent)])
              }
              return {}
            }),
            notify: vi.fn(async () => undefined)
          }
        },
        onUpdate: undefined as ((update: unknown, sessionId?: string) => void) | undefined
      }
      const process: Process = { requests, close, launched, update: (update) => active.onUpdate?.(update), exit }
      processes.push(process)
      return active as never
    }
  })
  services.push(service)
  vi.spyOn(service, 'configured').mockReturnValue(true)
  /** The account's models, which `AcpSessions.selectModel` checks against too. */
  const models = (listed: LlmModelOption[]) => { (service as unknown as { settings: { models: LlmModelOption[] } }).settings.models = listed }
  models([{ id: 'account-model', label: 'Account Model' }])
  const spec = (patch: Partial<{ model: string; system: string; prompt: string; onActivity: () => void }> = {}) => ({
    model: 'account-model', system: 'You name chats.', prompt: 'User request: fix the login bug', onActivity: vi.fn(), ...patch
  })
  /** The request on the route's transport, as the runner sends it (`acp:antigravity`). */
  const ask = async (request: ReturnType<typeof spec>, signal: AbortSignal) => ({
    text: await service.oneShotTransport({ model: request.model }).send({ model: request.model, system: request.system, prompt: request.prompt },
      { activity: request.onActivity, text: () => {}, tool: () => {}, launching: () => {}, sending: () => {} }, signal)
  })
  const stateDir = entry?.stateDir ?? join(home, 'providers', 'antigravity')
  // Single requests run in places under the profile (`oneShot/places.ts`).
  const oneShotDir = join(home, 'one-shot')
  const ledgerDir = join(home, 'one-shot-ledger')
  const geminiHome = join(entry?.home ?? stateDir, 'gemini-home')
  /** Every file a single request left: places, their records, settings folders. */
  const leftovers = () => [oneShotDir, ledgerDir].flatMap((dir) => existsSync(dir) ? readdirSync(dir) : [])
    .concat(existsSync(join(geminiHome, 'antigravity-acp')) ? readdirSync(join(geminiHome, 'antigravity-acp')).filter((name) => name.startsWith('one-shot-')) : [])
  return { home, service, processes, models, spec, ask, questions, stateDir, oneShotDir, ledgerDir, geminiHome, leftovers }
}

const text = (value: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })

describe('Antigravity one-shot', () => {
  it('answers with the agent text from a session of its own in an empty folder, with no MCP server, and ends the process', async () => {
    const s = fixture(async (agent) => {
      agent.update(text('Fix the '))
      agent.update(text('login bug'))
      return { stopReason: 'end_turn' }
    })
    const spec = s.spec()
    const result = await s.ask(spec, new AbortController().signal)
    expect(result).toEqual({ text: 'Fix the login bug' })
    expect(s.processes).toHaveLength(1)
    const [process] = s.processes
    expect(process.launched.purpose).toBe('one_shot')
    const opened = process.requests.find(([method]) => method === methods.agent.session.new)![1]
    expect(opened.mcpServers).toEqual([])
    // The place's `work` folder.
    expect(String(opened.cwd).startsWith(s.oneShotDir)).toBe(true)
    expect(String(opened.cwd).endsWith('work')).toBe(true)
    // The process starts in the same folder.
    expect(process.launched.cwd).toBe(opened.cwd)
    // The folder, its home and its settings folder are gone afterwards.
    expect(s.leftovers()).toEqual([])
    expect(process.requests).toContainEqual([methods.agent.session.setConfigOption, expect.objectContaining({ configId: 'model', value: 'account-model' })])
    const sent = process.requests.find(([method]) => method === methods.agent.session.prompt)![1].prompt as Array<{ type: string; text: string }>
    expect(sent).toEqual([{ type: 'text', text: `${ONE_SHOT_INSTRUCTION}\n\nYou name chats.\n\nUser request: fix the login bug` }])
    expect(spec.onActivity).toHaveBeenCalled()
    expect(process.close).toHaveBeenCalled()
  })

  it.each([
    ['a tool call update before any text', async (agent: Agent) => {
      agent.update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file', name: 'view_file' })
      agent.update(text('after the tool'))
      return await new Promise(() => {})
    }],
    ['a permission request', async (agent: Agent) => {
      answers.push(await agent.handlers.requestPermission({ sessionId: 's', toolCall: { toolCallId: 't1', title: 'Run command' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } as never))
      return await new Promise(() => {})
    }],
    ['a client file read', async (agent: Agent) => {
      answers.push(await agent.handlers.readTextFile!({ sessionId: 's', path: '/etc/hosts' } as never).catch((error: Error) => `refused: ${error.message}`))
      return await new Promise(() => {})
    }],
    ['a terminal request', async (agent: Agent) => {
      answers.push(await agent.handlers.refuseRequest!(methods.client.terminal.create).catch((error: Error) => `refused: ${error.message}`))
      return await new Promise(() => {})
    }],
    ['an unknown extension request', async (agent: Agent) => {
      answers.push(await agent.handlers.refuseRequest!('_google/run_workflow').catch((error: Error) => `refused: ${error.message}`))
      return await new Promise(() => {})
    }],
    ['a question', async (agent: Agent) => {
      answers.push(await agent.handlers.createElicitation!({ sessionId: 's', mode: 'form', message: 'Which file?', requestedSchema: { type: 'object', properties: {} } } as never))
      return await new Promise(() => {})
    }]
  ])('ends the request as refused on %s, asks nobody, and ends the process', async (_name, script) => {
    const s = fixture(script)
    const asked = vi.spyOn(s.questions, 'requestAnswers')
    await expect(s.ask(s.spec(), new AbortController().signal)).rejects.toMatchObject({ code: 'one_shot_tool_refused' })
    expect(asked).not.toHaveBeenCalled()
    // A permission is answered cancelled, a question declined, every other request fails: nothing is allowed.
    for (const answer of answers) expect(answer).toSatisfy((value) => typeof value === 'string' ? value.startsWith('refused:')
      : 'action' in (value as object) ? (value as { action: string }).action === 'decline'
        : (value as { outcome: { outcome: string } }).outcome.outcome === 'cancelled')
    expect(s.processes[0].close).toHaveBeenCalled()
    expect(s.leftovers()).toEqual([])
  })

  it('a file the agent leaves in its folder fails the request once the process has ended; empty folders do not', async () => {
    const wrote = fixture(async (agent) => {
      writeFileSync(join(agent.cwd, 'notes.md'), 'hello')
      agent.update(text('Login bug'))
      return { stopReason: 'end_turn' }
    })
    await expect(wrote.ask(wrote.spec(), new AbortController().signal)).rejects.toMatchObject({ code: 'one_shot_tool_refused', message: expect.stringContaining('notes.md') })
    expect(wrote.leftovers()).toEqual([])
    const folders = fixture(async (agent) => {
      mkdirSync(join(agent.cwd, '.agents', 'workflows'), { recursive: true })
      agent.update(text('Login bug'))
      return { stopReason: 'end_turn' }
    })
    await expect(folders.ask(folders.spec(), new AbortController().signal)).resolves.toEqual({ text: 'Login bug' })
    // What agy keeps in the place's own gemini dir and temporary folder is its own, not a write in the request's folder.
    const own = fixture(async (agent) => {
      for (const folder of ['home', 'tmp']) {
        mkdirSync(join(agent.cwd, '..', folder), { recursive: true })
        writeFileSync(join(agent.cwd, '..', folder, 'agy.log'), 'started')
      }
      agent.update(text('Login bug'))
      return { stopReason: 'end_turn' }
    })
    await expect(own.ask(own.spec(), new AbortController().signal)).resolves.toEqual({ text: 'Login bug' })
    expect(own.leftovers()).toEqual([])
  })

  it('an answer longer than the cap ends the request and the process', async () => {
    const s = fixture(async (agent) => {
      agent.update(text('x'.repeat(ONE_SHOT_OUTPUT_CAP)))
      agent.update(text('y'))
      return await new Promise(() => {})
    })
    await expect(s.ask(s.spec(), new AbortController().signal)).rejects.toMatchObject({ code: 'protocol' })
    expect(s.processes[0].close).toHaveBeenCalled()
  })

  it("removes the files of the session it opened, and only those, once they name this request's folder", async () => {
    const appData = join('antigravity-acp')
    const s = fixture(async (agent) => {
      const base = join(s.geminiHome, appData)
      for (const dir of ['conversations', join('brain', agent.sessionId), join('brain', 'other-session'), 'annotations']) mkdirSync(join(base, dir), { recursive: true })
      // agy's saved conversation names its workspace.
      writeFileSync(join(base, 'conversations', `${agent.sessionId}.db`), `workspace file:///${agent.cwd.replaceAll('\\', '/')}`)
      writeFileSync(join(base, 'annotations', `${agent.sessionId}.pbtxt`), '')
      writeFileSync(join(base, 'conversations', 'other-session.db'), `workspace file:///${agent.cwd.replaceAll('\\', '/')}`)
      agent.update(text('Login bug'))
      return { stopReason: 'end_turn' }
    })
    await expect(s.ask(s.spec(), new AbortController().signal)).resolves.toEqual({ text: 'Login bug' })
    const base = join(s.geminiHome, appData)
    expect(readdirSync(join(base, 'conversations'))).toEqual(['other-session.db'])
    expect(readdirSync(join(base, 'brain'))).toEqual(['other-session'])
    expect(readdirSync(join(base, 'annotations'))).toEqual([])
  })

  it('keeps the files of its session when its saved conversation names another folder', async () => {
    const s = fixture(async (agent) => {
      const conversations = join(s.geminiHome, 'antigravity-acp', 'conversations')
      mkdirSync(conversations, { recursive: true })
      writeFileSync(join(conversations, `${agent.sessionId}.db`), 'workspace file:///somewhere/else')
      agent.update(text('Login bug'))
      return { stopReason: 'end_turn' }
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(s.ask(s.spec(), new AbortController().signal)).resolves.toEqual({ text: 'Login bug' })
    expect(readdirSync(join(s.geminiHome, 'antigravity-acp', 'conversations'))).toEqual(['session-1.db'])
  })

  it('Stop aborts a prompt the agent never answers, and ends the process', async () => {
    const s = fixture(async () => await new Promise(() => {}))
    const stop = new AbortController()
    const pending = s.ask(s.spec(), stop.signal)
    await vi.waitFor(() => expect(s.processes[0]?.requests.some(([method]) => method === methods.agent.session.prompt)).toBe(true))
    stop.abort()
    await expect(pending).rejects.toBeDefined()
    expect(s.processes[0].close).toHaveBeenCalled()
    expect(s.processes).toHaveLength(1)
  })

  it('a prompt the agent ends cancelled is a failure, not an empty title, and is not tried again', async () => {
    const s = fixture(async (agent) => {
      agent.update(text('partial'))
      return { stopReason: 'cancelled' }
    })
    await expect(s.ask(s.spec(), new AbortController().signal)).rejects.toBeDefined()
    expect(s.processes).toHaveLength(1)
  })

  it("agy's quota notice sent as the reply is a usage limit until the time it names, not a title", async () => {
    // The reply agy 1.5.13 sent for a model whose quota was used up (seen live, November 2026).
    const s = fixture(async (agent) => {
      agent.update(text('\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h28m19s.\n'))
      return { stopReason: 'end_turn' }
    })
    const failed = await s.ask(s.spec(), new AbortController().signal).catch((error: unknown) => error)
    // The model's own limit (its other models still run), until the reset the notice names.
    const limit = extractLimitFromError(failed)
    expect(limit).toMatchObject({ scope: 'model' })
    expect(Date.parse(limit!.until) - Date.now()).toBeGreaterThan(2 * 60 * 60_000)
    expect(classifyOneShotFailure(failed)).toBe('rate_limited')
  })

  it("agy's spent-quota notice in its failed-request form is the model's limit, not a title", async () => {
    const s = fixture(async (agent) => {
      agent.update(text('\n⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h28m19s.\n'))
      return { stopReason: 'end_turn' }
    })
    const failed = await s.ask(s.spec(), new AbortController().signal).catch((error: unknown) => error)
    expect(extractLimitFromError(failed)).toMatchObject({ scope: 'model' })
    expect(classifyOneShotFailure(failed)).toBe('rate_limited')
  })

  it('a stop before it starts launches nothing', async () => {
    const s = fixture(async () => ({ stopReason: 'end_turn' }))
    const stop = new AbortController()
    stop.abort()
    await expect(s.ask(s.spec(), stop.signal)).rejects.toBeDefined()
    expect(s.processes).toHaveLength(0)
    expect(existsSync(s.oneShotDir)).toBe(false)
  })

  it('a tool the agent reports while it ends, after its answer, still refuses the request', async () => {
    const s = fixture(async (agent) => {
      agent.update(text('Login bug'))
      return { stopReason: 'end_turn' }
    }, { onKill: (process) => process.update({ sessionUpdate: 'tool_call', toolCallId: 't9', title: 'Write file' }) })
    await expect(s.ask(s.spec(), new AbortController().signal)).rejects.toMatchObject({ code: 'one_shot_tool_refused', message: expect.stringContaining('Write file') })
  })

  it('a session file it cannot remove keeps the place and its record, and the places sweep removes them once it can', async () => {
    const s = fixture(async (agent) => {
      const conversations = join(s.geminiHome, 'antigravity-acp', 'conversations')
      mkdirSync(conversations, { recursive: true })
      writeFileSync(join(conversations, `${agent.sessionId}.db`), `workspace file:///${agent.cwd.replaceAll('\\', '/')}`)
      writeFileSync(join(conversations, `${agent.sessionId}.db-wal`), '')
      agent.update(text('Login bug'))
      return { stopReason: 'end_turn' }
    })
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const unlink = placesFs.unlink
    let locked = true
    vi.spyOn(placesFs, 'unlink').mockImplementation((path) => {
      if (locked && path.endsWith('.db-wal')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      unlink(path)
    })
    await expect(s.ask(s.spec(), new AbortController().signal)).resolves.toEqual({ text: 'Login bug' })
    const conversations = join(s.geminiHome, 'antigravity-acp', 'conversations')
    // The conversation that proves the files are the place's goes last, so it is still there to prove them next time.
    expect(readdirSync(conversations).sort()).toEqual(['session-1.db', 'session-1.db-wal'])
    expect(readdirSync(s.ledgerDir)).toHaveLength(1)
    locked = false
    const report = await sweepPlaces(s.home, ANTIGRAVITY_LEFTOVER_RULES)
    expect(report.removed).toHaveLength(1)
    expect(readdirSync(conversations)).toEqual([])
    expect(s.leftovers()).toEqual([])
  })

  it("an added entry's request answered \"authentication required\" fails without signing the entry out", async () => {
    const s = fixture(async () => { throw new RequestError(-32000, 'Authentication required') }, { entry: true })
    const signedOut = vi.spyOn(s.service as unknown as { markSignedOut(): void }, 'markSignedOut')
    await expect(s.ask(s.spec(), new AbortController().signal)).rejects.toMatchObject({ code: 'signed_out' })
    expect(signedOut).not.toHaveBeenCalled()
  })
})

describe('a picture on Antigravity', () => {
  /** A JPEG by its parts: `preview` in one of its own (as a smaller picture is kept), then the picture's data. */
  const jpeg = (preview: Buffer) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, preview.length + 2]), preview, Buffer.from([0xff, 0xda, 0, 2]), Buffer.from('a red kite'), Buffer.from([0xff, 0xd9])])
  const JPEG = jpeg(Buffer.from('notes'))
  const chunk = (type: string, data: Buffer) => Buffer.concat([Buffer.from([0, 0, 0, data.length]), Buffer.from(type), data, Buffer.alloc(4)])
  const png = (preview: Buffer) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('teXt', preview), chunk('IDAT', Buffer.from('a red kite')), chunk('IEND', Buffer.alloc(0))])
  /** agy's image subagent as agy 1.6.2 reports its start. */
  const helper = { toolCallId: 'call-1', name: 'invoke_subagent', title: 'Run invoke_subagent', rawInput: { TypeName: 'image-generator', Role: 'Image Generator', Prompt: 'a red kite' } }
  const started = { ...helper, sessionUpdate: 'tool_call', status: 'in_progress' }
  const options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
  const askLeave = async (agent: Agent, toolCall: Record<string, unknown>) => {
    const answer = await agent.handlers.requestPermission({ sessionId: agent.sessionId, toolCall, options } as never)
    answers.push(answer.outcome.outcome === 'selected' ? answer.outcome.optionId : answer.outcome.outcome)
  }
  const never = async () => await new Promise(() => {})
  const spec = { model: 'nano-banana', prompt: 'a red kite over a green hill', shape: 'landscape' as const }
  /** The folder agy keeps for a session. */
  const folderOf = (s: ReturnType<typeof fixture>, session: string) => join(s.geminiHome, 'antigravity-acp', 'brain', session)
  /** What agy keeps of the run: its session, with the picture, and the image subagent's own. */
  const save = (s: ReturnType<typeof fixture>, agent: Agent) => {
    const subagents = join(folderOf(s, agent.sessionId), '.system_generated', 'subagents')
    const conversations = join(s.geminiHome, 'antigravity-acp', 'conversations')
    for (const dir of [subagents, folderOf(s, 'subagent-1'), conversations]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(subagents, 'subagent-1.json'), '{}')
    for (const session of [agent.sessionId, 'subagent-1']) writeFileSync(join(conversations, `${session}.db`), `workspace file:///${agent.cwd.replaceAll('\\', '/')}`)
    writeFileSync(join(folderOf(s, agent.sessionId), 'red_kite.jpg'), JPEG)
  }
  const make = (s: ReturnType<typeof fixture>, signal = new AbortController().signal) => s.service.generateImage(spec, signal)

  it('is the first whole one its image subagent saves: the run is asked once, then ended, and nothing of it is left', async () => {
    const s = fixture(async (agent) => {
      agent.update(started)
      await askLeave(agent, helper)
      await askLeave(agent, { toolCallId: 'call-2', name: 'generate_image', title: 'Generate image', rawInput: { Prompt: 'a red kite' } })
      save(s, agent)
      return await never()
    })
    s.models([{ id: 'gemini-4-neon', label: 'Neon', efforts: ['low', 'high'] }, { id: 'gemini-4-hydrogen', label: 'Hydrogen', efforts: ['low', 'high'] }])
    await expect(make(s)).resolves.toEqual({ mimeType: 'image/jpeg', data: JPEG.toString('base64') })
    expect(answers).toEqual(['allow', 'allow'])
    expect(s.processes).toHaveLength(1)
    const { requests, close } = s.processes[0]
    const prompts = requests.filter(([method]) => method === methods.agent.session.prompt)
    expect(prompts).toHaveLength(1)
    const [{ text: sent }] = prompts[0][1].prompt as Array<{ text: string }>
    expect(sent).toContain('AspectRatio "3:2"')
    expect(sent).toContain(spec.prompt)
    // The title's instruction forbids every tool.
    expect(sent).not.toContain(ONE_SHOT_INSTRUCTION)
    // The smallest model the account lists passes the request on.
    expect(requests).toContainEqual([methods.agent.session.setConfigOption, expect.objectContaining({ configId: 'model', value: 'gemini-4-hydrogen' })])
    expect(close).toHaveBeenCalled()
    expect(s.leftovers()).toEqual([])
    expect(readdirSync(join(s.geminiHome, 'antigravity-acp', 'brain'))).toEqual([])
    expect(readdirSync(join(s.geminiHome, 'antigravity-acp', 'conversations'))).toEqual([])
  })

  it.each([
    // Asked for, it never ran; reported as running, it may have been a picture unless its name says otherwise.
    ['a command', [{ toolCallId: 'x', name: 'run_command', title: 'Run command', rawInput: { CommandLine: 'ls' } }], 'unsupported', 'unsupported'],
    ['a message with no subagent', [{ toolCallId: 'x', name: 'send_message' }], 'unsupported', 'unsupported'],
    ['a tool with no name', [{ toolCallId: 'x', title: 'Generate image' }], 'unsupported', 'failed'],
    ['another subagent', [{ ...helper, rawInput: { ...helper.rawInput, TypeName: 'research' } }], 'unsupported', 'failed'],
    ['a subagent it does not name', [{ ...helper, rawInput: undefined }], 'unsupported', 'failed'],
    ['another subagent under the first one\'s call', [helper, { ...helper, rawInput: { TypeName: 'research' } }], 'failed', 'failed'],
    ['a second image subagent', [helper, { ...helper, toolCallId: 'x' }], 'failed', 'failed'],
    ['a second picture', [helper, { toolCallId: 'p', name: 'generate_image' }, { toolCallId: 'x', name: 'generate_image' }], 'failed', 'failed']
  ] as const)('ends at %s, asked for or reported, and makes none', async (_name, calls, asked, reported) => {
    const asking = fixture(async (agent) => {
      for (const call of calls) await askLeave(agent, { ...call })
      return await never()
    })
    await expect(make(asking)).rejects.toMatchObject({ name: 'ImageRequestError', kind: asked })
    expect(answers).toEqual([...calls.slice(1).map(() => 'allow'), 'cancelled'])
    const reporting = fixture(async (agent) => {
      for (const call of calls) agent.update({ ...call, sessionUpdate: 'tool_call', status: 'in_progress' })
      return await never()
    })
    await expect(make(reporting)).rejects.toMatchObject({ name: 'ImageRequestError', kind: reported })
    for (const s of [asking, reporting]) expect([s.processes.length, s.leftovers()]).toEqual([1, []])
  })

  it("a call's id is its own only in its session: the subagent's calls may have the agent's ids", async () => {
    const s = fixture(async (agent) => {
      agent.update(started)
      agent.update({ sessionUpdate: 'tool_call', toolCallId: helper.toolCallId, name: 'generate_image', status: 'in_progress' }, 'subagent-1')
      // The agent's first call is still known by its id, so this is a second subagent.
      agent.update({ ...started, toolCallId: 'x' })
      return await never()
    })
    await expect(make(s)).rejects.toMatchObject({ name: 'ImageRequestError', kind: 'failed' })
    const unnamed = fixture(async (agent) => {
      agent.update(started)
      const answer = await agent.handlers.requestPermission({ sessionId: 'subagent-1', toolCall: { toolCallId: helper.toolCallId }, options } as never)
      answers.push(answer.outcome.outcome)
      return await never()
    })
    await expect(make(unnamed)).rejects.toMatchObject({ name: 'ImageRequestError', kind: 'failed' })
    expect(answers).toEqual(['cancelled'])
  })

  it('a call it reported in full may be asked for by its id alone', async () => {
    const s = fixture(async (agent) => {
      agent.update({ ...helper, sessionUpdate: 'tool_call', status: 'pending' })
      await askLeave(agent, { toolCallId: helper.toolCallId })
      save(s, agent)
      return await never()
    })
    await expect(make(s)).resolves.toMatchObject({ mimeType: 'image/jpeg' })
    expect(answers).toEqual(['allow'])
  })

  it.each([
    // Nothing was made: another account may be asked.
    ['the quota is used up', async (agent: Agent) => {
      agent.update(text('\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h28m19s.\n'))
      return { stopReason: 'end_turn' }
    }, 'busy'],
    ['agy asks for a sign-in', async () => { throw RequestError.authRequired() }, 'signed_out'],
    ['the agent only answers', async (agent: Agent) => {
      agent.update(text("I can't make pictures."))
      return { stopReason: 'end_turn' }
    }, 'unsupported'],
    ['the image subagent does not start', async (agent: Agent) => {
      agent.update(started)
      agent.update({ ...helper, sessionUpdate: 'tool_call_update', status: 'failed' })
      return { stopReason: 'end_turn' }
    }, 'unsupported'],
    ['agy says its model request failed', async (agent: Agent) => {
      agent.update(text('\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n'))
      return { stopReason: 'end_turn' }
    }, 'unsupported'],
    // It may have been made.
    ['the image subagent fails after it started a picture', async (agent: Agent) => {
      agent.update(started)
      agent.update({ sessionUpdate: 'tool_call', toolCallId: 'call-2', name: 'generate_image', status: 'in_progress' })
      agent.update({ ...helper, sessionUpdate: 'tool_call_update', status: 'failed' })
      return { stopReason: 'end_turn' }
    }, 'no_image'],
    ['the subagent ends without one', async (agent: Agent) => {
      agent.update(started)
      agent.update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' })
      agent.update({ sessionUpdate: 'tool_call', toolCallId: 'call-3', name: 'send_message', status: 'completed' })
      return { stopReason: 'end_turn' }
    }, 'no_image']
  ])('when %s, says so by kind', async (_name, script, kind) => {
    const s = fixture(script)
    await expect(make(s)).rejects.toMatchObject({ name: 'ImageRequestError', kind })
    expect(s.processes).toHaveLength(1)
  })

  it('an agent lost once it was asked may have made one, whatever it reported; one lost before made none', async () => {
    const lost = async (reports: unknown[]) => {
      const s = fixture(async (agent) => {
        for (const report of reports) agent.update(report)
        s.processes[0].exit()
        return await never()
      })
      return await make(s).catch((error: { kind: string }) => error.kind)
    }
    expect(await lost([])).toBe('no_answer')
    expect(await lost([started])).toBe('no_answer')
    expect(await lost([started, { ...helper, sessionUpdate: 'tool_call_update', status: 'failed' }])).toBe('no_answer')
    const early = fixture(never, { onOpen: (process) => process.exit() })
    expect(await make(early).catch((error: { kind: string }) => error.kind)).toBe('unsupported')
    expect(early.processes[0].requests.map(([method]) => method)).not.toContain(methods.agent.session.prompt)
  })

  it('a picture saved just before the agent ended, or was lost, is still taken', async () => {
    for (const lost of [false, true]) {
      const s = fixture(async (agent) => {
        save(s, agent)
        if (lost) s.processes[0].exit()
        return { stopReason: 'end_turn' }
      })
      await expect(make(s)).resolves.toMatchObject({ mimeType: 'image/jpeg' })
      expect(s.leftovers()).toEqual([])
    }
  })

  it.each([
    ['reports a command', (agent: Agent) => agent.update({ sessionUpdate: 'tool_call', toolCallId: 'x', name: 'run_command', status: 'in_progress' })],
    ['wrote in its folder', (agent: Agent) => writeFileSync(join(agent.cwd, 'notes.txt'), 'x')]
  ])('a picture is not taken from an agent that %s: that may be where it came from', async (_name, breach) => {
    const s = fixture(async (agent) => {
      save(s, agent)
      breach(agent)
      return { stopReason: 'end_turn' }
    })
    await expect(make(s)).rejects.toMatchObject({ name: 'ImageRequestError', kind: 'failed' })
    expect(s.leftovers()).toEqual([])
  })

  it('a picture is not taken when the check of its run could not be finished', async () => {
    const s = fixture(async (agent) => {
      save(s, agent)
      return { stopReason: 'end_turn' }
    })
    // The release throws after the picture was found (its folder went away while it was read, say).
    const service = s.service as unknown as { runInPlace(run: unknown): Promise<unknown> }
    const run = service.runInPlace.bind(s.service)
    vi.spyOn(service, 'runInPlace').mockImplementation(async (input) => {
      await run(input)
      throw new Error('ENOENT: no such file or directory')
    })
    await expect(make(s)).rejects.toMatchObject({ name: 'ImageRequestError', kind: 'no_answer' })
  })

  it('Stop ends the agent and gives no picture, even one already there', async () => {
    const stop = new AbortController()
    const s = fixture(async (agent) => {
      agent.update(started)
      save(s, agent)
      stop.abort(new Error('stopped by the owner'))
      return await never()
    })
    await expect(make(s, stop.signal)).rejects.toThrow('stopped by the owner')
    expect(s.processes[0].close).toHaveBeenCalled()
    expect(s.leftovers()).toEqual([])
  })

  it('comes back from an agent on its own output, which Mousse also reads beside the connection, and that agent is ended', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mousse-agy-picture-'))
    homes.push(home)
    const log = join(home, 'agent.log')
    const appData = join(home, 'providers', 'antigravity', 'gemini-home', 'antigravity-acp')
    const ended = vi.fn()
    const service = new AntigravityProviderService(home, home, new UserQuestionService(), undefined, {
      connect: (launched) => connectAcpProcess(spawn(process.execPath, [join(__dirname, 'harness', 'fakeAcpOneShotAgent.mjs')], {
        cwd: launched.cwd, env: { ...process.env, FAKE_ACP_MODE: 'picture', FAKE_ACP_LOG: log, FAKE_ACP_APP_DATA: appData }, stdio: ['pipe', 'pipe', 'pipe']
      }), launched.handlers, { onExit: () => { ended(); launched.onExit?.() } })
    })
    services.push(service)
    vi.spyOn(service, 'configured').mockReturnValue(true)
    ;(service as unknown as { settings: { models: LlmModelOption[] } }).settings.models = [{ id: 'account-model', label: 'Account Model' }]
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await expect(service.generateImage(spec, new AbortController().signal)).resolves.toEqual({ mimeType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff, 0xda, 0, 2, 1, 2, 0xff, 0xd9]).toString('base64') })
    expect(readFileSync(log, 'utf8')).toContain('"optionId":"allow"')
    expect(ended).toHaveBeenCalledOnce()
  })

  it('a file still growing, or that is no picture, is not taken', () => {
    const folder = mkdtempSync(join(tmpdir(), 'mousse-agy-picture-'))
    homes.push(folder)
    const look = pictureIn(folder)
    writeFileSync(join(folder, 'notes.md'), 'a red kite')
    writeFileSync(join(folder, 'red_kite.jpg'), JPEG.subarray(0, 6))
    expect(look()).toBeUndefined()
    writeFileSync(join(folder, 'red_kite.jpg'), JPEG)
    expect(look()).toBeUndefined()
    expect(look()).toEqual({ mimeType: 'image/jpeg', data: JPEG.toString('base64') })
  })

  it.each([
    ['PNG', png(Buffer.from('notes')), undefined],
    ['PNG holding a smaller one', png(png(Buffer.from('notes'))), png(Buffer.from('notes'))],
    ['JPEG', JPEG, undefined],
    ['JPEG holding a smaller one', jpeg(JPEG), JPEG],
    ['WebP', Buffer.concat([Buffer.from('RIFF'), Buffer.from([10, 0, 0, 0]), Buffer.from('WEBPpixels')]), undefined]
  ])('a %s cut short is not taken, even when nothing writes any more', (_type, whole, preview) => {
    const folder = mkdtempSync(join(tmpdir(), 'mousse-agy-picture-'))
    homes.push(folder)
    // Cut before its last byte, or right where the smaller one ends.
    writeFileSync(join(folder, 'red_kite'), whole.subarray(0, preview ? whole.indexOf(preview) + preview.length : -1))
    const look = pictureIn(folder)
    expect([look(), look(), look(true)]).toEqual([undefined, undefined, undefined])
    writeFileSync(join(folder, 'red_kite'), whole)
    expect(look(true)?.data).toBe(whole.toString('base64'))
  })

  it('is offered by a signed-in entry that lists its models, and by no other', () => {
    const s = fixture(never)
    expect(s.service.imageModels()).toMatchObject([{ id: 'nano-banana', default: true, agentAccount: true }])
    s.models([])
    expect(s.service.imageModels()).toEqual([])
    s.models([{ id: 'account-model', label: 'Account Model' }])
    vi.spyOn(s.service, 'configured').mockReturnValue(false)
    expect(s.service.imageModels()).toEqual([])
  })
})

describe('gateway one-shot on Antigravity', () => {
  it('lists Antigravity best-effort for thread titles and runs a title request through its driver in a place', async () => {
    const s = fixture(async (agent) => {
      agent.update(text('Login bug'))
      return { stopReason: 'end_turn' }
    })
    vi.spyOn(s.service, 'signedIn').mockReturnValue(true)
    // The entry's check finds an `agy` on any computer and reads its version: a route that launches a program runs
    // only once that check has read it. Windows starts only a program there (no `.cmd` that is not npm's shim).
    const bin = join(s.home, 'bin')
    mkdirSync(bin, { recursive: true })
    if (process.platform === 'win32') copyFileSync(process.execPath, join(bin, 'agy.exe'))
    else writeFileSync(join(bin, 'agy'), '#!/bin/sh\necho 1.5.0\n', { mode: 0o755 })
    let stored: unknown = { antigravity: { driver: 'antigravity', enabled: true } }
    const instances = new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } })
    const harness = testHarness({ drivers: [antigravityDriver({ builtIn: () => s.service })], instances, profileHome: homes[0], shellPath: async () => ({ entries: [bin], source: 'login_shell' }) })
    harnesses.push(harness)
    const listed = (await harness.llmProviders({ kind: 'device' })).find((provider) => provider.instanceId === 'antigravity')
    // On `acpOneShot` with its own launch, labelled best-effort as any ACP agent.
    expect(listed?.models.find((model) => model.id === 'account-model')?.title).toMatchObject({ state: 'best_effort', route: 'acp:antigravity' })
    const answer = await harness.oneShot({
      selection: { instanceId: 'antigravity', llmProvider: 'antigravity', model: 'account-model' },
      purpose: 'title',
      system: 'You name chats.',
      prompt: 'User request: fix the login bug',
      maxChars: 80
    })
    expect(answer).toEqual({ text: 'Login bug' })
    expect(s.processes).toHaveLength(1)
    // In a place of its own, removed afterwards.
    expect(String(s.processes[0]!.launched.cwd)).toMatch(/[\\/]one-shot[\\/][0-9a-f-]{36}[\\/]work$/)
    expect(s.leftovers()).toEqual([])
  })
})
