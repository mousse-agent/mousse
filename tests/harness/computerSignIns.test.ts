/**
 * `providers.instances.computerSignIns`: what this computer's own Claude Code, Codex and Antigravity say of their
 * sign-in, asked through the real drivers and the real process boundary, in a profile with no entries.
 *
 * The programs are hand-authored stand-ins, so this proves Mousse's side only. Their words were taken from
 * `codex login status` 0.180.0 (run offline on made-up homes) and from what `claude auth status` prints. What the real
 * `agy` does with an empty home is checked by `tests/live/antigravityAgy.test.ts`.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AntigravityProviderService } from '../../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { antigravityDriver } from '../../src/mms/harness/drivers/antigravity'
import { claudeCodeDriver } from '../../src/mms/harness/drivers/claudeCode'
import { codexDriver } from '../../src/mms/harness/drivers/codex'
import { opencodeDriver } from '../../src/mms/harness/drivers/opencode'
import { ProviderInstanceService } from '../../src/mms/harness/instanceMap'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { dispatchMethod, type HandlerContext } from '../../src/mms/protocol/handlers'
import { testHarness } from '../../src/mms/run/testkit/harness'

const cleanups: Array<() => void> = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const HANG = 'setInterval(() => {}, 1000)'
const prints = (text: string, code = 0) => `process.stdout.write(${JSON.stringify(text)}); process.exitCode = ${code}`
/** `agy acp`: opens a session, or answers that it needs a sign-in. */
const agy = (signedIn: boolean) => `
  if (process.argv[2] === '--version') { console.log('1.6.1'); process.exit() }
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method } = JSON.parse(line)
    log({ method })
    const reply = method === 'initialize' ? { result: { protocolVersion: 1, agentCapabilities: {} } }
      : ${signedIn} ? { result: { sessionId: 's' } } : { error: { code: -32000, message: 'Authentication required' } }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, ...reply }))
  })`

interface Call { program: string; args?: string[]; method?: string; pid: number; fileSignIn?: string }

/** A profile with no entries, on a computer whose PATH has only `programs`. */
function computer(programs: { claude?: string; codex?: string; agy?: string; opencode?: string }, authMs?: number) {
  const root = mkdtempSync(join(tmpdir(), 'mousse-computer-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const [bin, profileHome, userHome, temp] = ['bin', 'profile', 'user', 'tmp'].map((name) => join(root, name))
  for (const dir of [bin, profileHome, userHome, temp]) mkdirSync(dir)
  const log = join(root, 'calls.jsonl')
  writeFileSync(log, '')
  for (const [program, body] of Object.entries(programs))
    writeFileSync(join(bin, program), `#!${process.execPath}
      const log = (entry) => require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ program: ${JSON.stringify(program)}, pid: process.pid, ...entry }) + '\\n')
      log({ args: process.argv.slice(2), fileSignIn: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE })
      ${body}`, { mode: 0o755 })
  vi.stubEnv('PATH', [bin, '/usr/bin', '/bin'].join(':'))
  vi.stubEnv('HOME', userHome)
  vi.stubEnv('TMPDIR', temp)
  vi.stubEnv('XDG_DATA_HOME', '')
  vi.stubEnv('OPENCODE_DB', '')
  const service = new AntigravityProviderService(profileHome, profileHome, new UserQuestionService())
  cleanups.push(() => service.stop())
  let stored: unknown = {}
  const harness = testHarness({
    profileHome,
    instances: new ProviderInstanceService({ store: { read: () => ({ instances: stored, seedVersion: 1 }), write: (next) => { stored = next.instances } } }),
    drivers: [claudeCodeDriver(), codexDriver({ builtIn: () => { throw new Error('no entry uses Codex') } }), antigravityDriver({ builtIn: () => service }), opencodeDriver()],
    ...(authMs ? { probeTimeouts: { authMs } } : {})
  })
  cleanups.push(() => void harness.stop())
  const context = { mms: { harness }, globalSequence: () => 0 } as unknown as HandlerContext
  return {
    profileHome,
    userHome,
    temp,
    stored: () => stored,
    calls: () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Call),
    /** Each agent is asked by itself, all at once, as a page does. */
    ask: async (agents = ['claude', 'codex', 'antigravity']) => Object.fromEntries(await Promise.all(agents.map(async (driver) => {
      const { state } = await dispatchMethod(context, 'providers.instances.computerSignIns', { driver }) as { state: string }
      return [driver, state]
    })))
  }
}

const claudeSays = (loggedIn: boolean) => prints(JSON.stringify({ loggedIn, authMethod: loggedIn ? 'claude.ai' : 'none' }), loggedIn ? 0 : 1)

// The stand-ins are scripts with a `#!` line, which Windows does not start.
describe.skipIf(process.platform === 'win32')('this computer\'s own sign-ins', () => {
  it.each([
    ['nothing installed', {}, { claude: 'not_installed', codex: 'not_installed', antigravity: 'not_installed' }],
    ['all signed in', { claude: claudeSays(true), codex: prints('Logged in using ChatGPT\n'), agy: agy(true) }, { claude: 'signed_in', codex: 'signed_in', antigravity: 'signed_in' }],
    ['all signed out', { claude: claudeSays(false), codex: prints('Not logged in\n', 1), agy: agy(false) }, { claude: 'signed_out', codex: 'signed_out', antigravity: 'signed_out' }],
    // Mousse runs Codex on a ChatGPT sign-in only; a program that fails or says something else is not guessed at.
    ['a Codex on an API key, a Claude Code that fails after saying signed in, an agy that ends', { claude: prints('{"loggedIn":true}', 1), codex: prints('API key configured - sk-made-***\n'), agy: '' }, { claude: 'unknown', codex: 'signed_out', antigravity: 'unknown' }],
    ['answers Mousse does not know', { claude: prints('Welcome'), codex: prints('Logged in using something new\n') }, { claude: 'unknown', codex: 'unknown', antigravity: 'not_installed' }]
  ])('%s', async (_name, programs, expected) => {
    expect(await computer(programs).ask()).toEqual(expected)
  })

  // OpenCode is not started for it: what counts is a sign-in in its database (the table as OpenCode 2 has it).
  it('OpenCode: signed in once its own database holds a sign-in', async () => {
    expect(await computer({}).ask(['opencode'])).toEqual({ opencode: 'not_installed' })
    const pc = computer({ opencode: HANG })
    expect(await pc.ask(['opencode'])).toEqual({ opencode: 'signed_out' })
    const folder = join(pc.userHome, '.local', 'share', 'opencode')
    mkdirSync(folder, { recursive: true })
    const db = new DatabaseSync(join(folder, 'opencode.db'))
    db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT NOT NULL)')
    expect(await pc.ask(['opencode'])).toEqual({ opencode: 'signed_out' })
    db.exec("INSERT INTO credential VALUES ('c1', 'made-up', '{}')")
    db.close()
    expect(await pc.ask(['opencode'])).toEqual({ opencode: 'signed_in' })
    expect(pc.calls()).toEqual([])
  })

  it('starts nothing until asked, signs in nowhere and leaves the profile as it was', async () => {
    const pc = computer({ claude: claudeSays(true), codex: prints('Logged in using ChatGPT\n'), agy: agy(true) })
    const before = readdirSync(pc.profileHome, { recursive: true })
    expect(pc.calls()).toEqual([])
    await pc.ask()

    expect(pc.stored()).toEqual({})
    expect(readdirSync(pc.profileHome, { recursive: true })).toEqual(before)
    const calls = pc.calls()
    expect(calls.filter((call) => call.program === 'claude').map((call) => call.args)).toEqual([['auth', 'status']])
    expect(calls.filter((call) => call.program === 'codex').map((call) => call.args?.slice(-2))).toEqual([['login', 'status']])
    expect(calls.flatMap((call) => call.method ?? [])).toEqual(['initialize', 'session/new'])
    // agy is asked for the computer's sign-in, not one kept in a file of the home it runs in, and that home is gone.
    const acp = calls.find((call) => call.args?.[0] === 'acp')!
    expect(acp.fileSignIn).toBeUndefined()
    const home = acp.args![acp.args!.indexOf('--gemini-dir') + 1]!
    expect(home.startsWith(pc.temp)).toBe(true)
    expect(existsSync(home)).toBe(false)
  })

  it('answers unknown for programs that never answer, and ends them', async () => {
    const pc = computer({ claude: HANG, codex: HANG, agy: `if (process.argv[2] === '--version') { console.log('1.6.1'); process.exit() } ${HANG}` }, 1_000)
    expect(await pc.ask()).toEqual({ claude: 'unknown', codex: 'unknown', antigravity: 'unknown' })
    const running = () => pc.calls().filter((call) => call.args?.[0] !== '--version').filter(({ pid }) => {
      try { return process.kill(pid, 0) } catch { return false }
    })
    expect(pc.calls().length).toBeGreaterThanOrEqual(4)
    await vi.waitFor(() => expect(running()).toEqual([]), { timeout: 8_000 })
  })
})
