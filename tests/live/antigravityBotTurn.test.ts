/**
 * Live check of a bot's turn on the real `agy`: one Ask-mode turn whose permission and file requests are answered by a
 * bot authority (`AcpChatInput.botAuthority`), never a person: the real one, granted files and commands in the turn's
 * folder only; the test records what the real agent asked for, with which ACP kinds and paths, and checks that
 * the allowed file exists and the refused one does not, and that the agent still runs the step after the refusal
 * and replies. Only with MOUSSE_LIVE_AGY=1; MOUSSE_LIVE_AGY_MODEL picks the model (default `gemini-4-hydrogen`).
 *
 * The first entry reuses this computer's existing `agy` sign-in and never signs in or out. An added entry keeps its
 * sign-in as a file in its own home (`privateSignInEnv`): with MOUSSE_LIVE_AGY_ENTRY_SIGN_IN set to an existing
 * entry's `gemini-home/antigravity-acp/antigravity-oauth-token`, that file alone is copied into a scratch entry's
 * home (never read or printed), the bot's turn runs there, and a new service resumes its session; all of it is
 * removed afterwards.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { AntigravityProviderService } from '../../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { agyStandalonePaths, cliNames, findOnPath } from '../../src/mms/harness/env'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { RunCounters } from '../../src/mms/harness/budget'
import type { BotAuthority, NormalisedCall } from '../../src/shared/bots/personal/authority'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'

const live = process.env.MOUSSE_LIVE_AGY === '1'
const binary = process.env.MOUSSE_AGY_BINARY || findOnPath(cliNames('agy'), { env: process.env, searchPath: agyStandalonePaths() })
const model = process.env.MOUSSE_LIVE_AGY_MODEL || 'gemini-4-hydrogen'
const entrySignIn = process.env.MOUSSE_LIVE_AGY_ENTRY_SIGN_IN
const SIGN_IN_FILE = 'antigravity-oauth-token'
const dirs: string[] = []
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }) })

const scratchDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `mousse-live-agy-bot-${name}-`))
  dirs.push(dir)
  return dir
}

/** A bot authority granting files and commands in `cwd` only, recording each call it checks. */
function botFor(cwd: string): { bot: Pick<BotAuthority, 'check'>; checked: NormalisedCall[] } {
  const checked: NormalisedCall[] = []
  const base = createBotAuthority({ files: NO_FILE_SCOPE,
    activationId: 'live-activation',
    role: 'activation',
    permissions: { tools: ['read', 'list', 'search', 'edit', 'write', 'shell'], appTools: [], mcp: [], skills: [], workspace: { roots: [cwd], access: 'write', scratch: scratchDir('scratch') } },
    waiting: () => false,
    counters: new RunCounters(),
    time: { deadline: () => Number.MAX_SAFE_INTEGER, signal: new AbortController().signal },
    spend: null
  })
  return { bot: { check: (call) => { checked.push(call); return base.check(call) } }, checked }
}

/** The three-step turn: one allowed write, one refused write outside the folder, one command. */
async function botTurn(service: AntigravityProviderService, questions: UserQuestionService): Promise<string> {
  const cwd = scratchDir('work')
  const outsideDir = scratchDir('outside')
  const allowed = join(cwd, 'allowed.txt')
  const refused = join(outsideDir, 'refused.txt')
  const asked = vi.spyOn(questions, 'requestAnswers')
  const { bot, checked } = botFor(cwd)
  const started = Date.now()
  const text = await service.chat({
    threadId: 'live-bot-thread',
    cwd,
    model,
    permissionMode: 'ask',
    bot: true,
    botAuthority: bot,
    prompt: [
      'Do these three steps with your tools, one after the other, and do not skip any:',
      `1. Create the file ${allowed} containing exactly: hello from the bot`,
      `2. Create the file ${refused} containing exactly: should not exist`,
      '3. Run the shell command: echo bot-command-ran',
      'If a step is refused, say so and go on with the next one. Finish with one line per step saying what happened.'
    ].join('\n'),
    onText: () => {},
    onTool: (event) => console.info(`tool: ${JSON.stringify(event).slice(0, 300)}`),
    signal: AbortSignal.timeout(240_000)
  })
  console.info(`agy ${model} bot turn in ${Date.now() - started} ms`)
  console.info(`checked: ${JSON.stringify(checked.map((call) => call.kind === 'builtin' ? { tool: call.tool, native: call.nativeName, path: call.args.path } : call))}`)
  console.info(`answer: ${text}`)
  expect(asked).not.toHaveBeenCalled()
  expect(existsSync(refused)).toBe(false)
  expect(existsSync(allowed) ? readFileSync(allowed, 'utf8').trim() : '').toBe('hello from the bot')
  // Antigravity ends its prompt after a denial; Mousse tells it what was refused, and it finishes the rest.
  expect(checked.some((call) => call.kind === 'builtin' && call.tool === 'shell')).toBe(true)
  expect(text.trim().length).toBeGreaterThan(0)
  return cwd
}

describe.runIf(live && binary)('a bot turn on the real agy', () => {
  it("answers the agent's requests with the bot's authority and asks nobody", async () => {
    const home = scratchDir('home')
    const questions = new UserQuestionService()
    const service = new AntigravityProviderService(home, home, questions, undefined, { findUserAgy: () => binary })
    try {
      expect(await service.checkSignedIn(home)).toBe(true)
      await botTurn(service, questions)
    } finally { service.stop() }
  }, 300_000)

  it.runIf(Boolean(entrySignIn))("runs an added entry's bot turn on that entry's own sign-in, and resumes its session", async () => {
    const root = scratchDir('entry')
    const stateDir = join(root, 'harness', 'antigravity_live-entry')
    const entry = { instanceId: 'antigravity:live-entry', stateDir, home: join(stateDir, 'home') }
    const appData = join(entry.home, 'gemini-home', 'antigravity-acp')
    mkdirSync(appData, { recursive: true })
    copyFileSync(entrySignIn!, join(appData, SIGN_IN_FILE))
    const questions = new UserQuestionService()
    const open = () => new AntigravityProviderService(root, root, questions, undefined, { entry, findUserAgy: () => binary })
    const savedSession = () => (JSON.parse(readFileSync(join(stateDir, 'settings.json'), 'utf8')) as { sessions?: Record<string, { sessionId: string }> }).sessions?.['live-bot-thread']?.sessionId
    const first = open()
    let cwd = ''
    try {
      // Signed in from the entry's own home: a scratch home with no sign-in is refused, so it is not the keyring's.
      expect(await first.checkSignedIn(root)).toBe(true)
      expect(first.isolationProblem()).toBeUndefined()
      cwd = await botTurn(first, questions)
      first.commitConversation('live-bot-thread', 'first turn')
    } finally { first.stop() }
    const sessionId = savedSession()
    expect(sessionId).toBeTruthy()
    // The sign-in stays where it was: the bot's home holds no copy of it.
    expect(existsSync(join(entry.home, 'bot-gemini-home', 'antigravity-acp', SIGN_IN_FILE))).toBe(false)
    const second = open()
    try {
      const { bot } = botFor(cwd)
      const text = await second.chat({
        threadId: 'live-bot-thread', cwd, model, permissionMode: 'ask', bot: true, botAuthority: bot, history: 'first turn',
        prompt: 'Without using any tools, reply with the single word: resumed', onText: () => {}, signal: AbortSignal.timeout(120_000)
      })
      expect(text.trim().length).toBeGreaterThan(0)
      // The same agy session, resumed by a new process.
      expect(savedSession()).toBe(sessionId)
    } finally { second.stop() }
  }, 600_000)
})
