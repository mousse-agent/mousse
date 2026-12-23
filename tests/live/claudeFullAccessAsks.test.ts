/**
 * Live check: what the real Claude Code asks about in a turn of each permission mode, and what Mousse does with it. A
 * fake Messages endpoint in this process has the agent run one command, such as `rm -f $S/*.png` with `S` in its
 * environment, which Claude Code's own check stops even while it bypasses permissions. Under Full access Mousse lets it
 * run; Auto-accept edits asks. Under Full access it still asks for what the user or their organization chose (a rule, a
 * hook, blocked reads, a file a rule refuses), and for every command when Claude Code does not bypass permissions at all.
 * A command a rule refuses is refused. Run it on a new Claude Code version to see whether the shapes in
 * `tests/claudeFullAccessAsk.test.ts` still hold.
 *
 * Everything is in a throwaway folder, with a throwaway `HOME` and `CLAUDE_CONFIG_DIR`, and needs no sign-in. Runs only
 * with MOUSSE_LIVE_CLAUDE=1; MOUSSE_CLAUDE_BINARY may name the executable. Not for Windows (the command is a shell's).
 */
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ClaudeSubscriptionProviderService } from '../../src/mms/harness/vendors/claude/ClaudeSubscriptionProviderService'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import type { PermissionMode } from '../../src/shared/permissionMode'

const live = process.env.MOUSSE_LIVE_CLAUDE === '1' && process.platform !== 'win32'
const binary = process.env.MOUSSE_CLAUDE_BINARY || join(homedir(), '.local', 'bin', 'claude')
const COMMAND = 'rm -f $S/*.png'

type Message = { content: string | Array<{ type: string }> }

/** A model that asks for one Bash call in every turn, then ends it. */
async function fakeModel(command: string) {
  // Every message and call has an id of its own: Claude Code takes messages with one id as parts of one.
  let replies = 0
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      if (!req.url?.includes('/v1/messages') || req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":1}'); return }
      const body = JSON.parse(raw) as { model: string; messages: Message[]; tools?: unknown[] }
      const last = body.messages.at(-1)
      const answered = Array.isArray(last?.content) && last.content.some((block) => block.type === 'tool_result')
      const call = Boolean(body.tools?.length) && !answered
      replies += 1
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      send('message_start', { message: { id: `msg_${replies}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      send('content_block_start', { index: 0, content_block: call ? { type: 'tool_use', id: `toolu_${replies}`, name: 'Bash', input: {} } : { type: 'text', text: '' } })
      send('content_block_delta', { index: 0, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: 'Do it' }) } : { type: 'text_delta', text: 'done' } })
      send('content_block_stop', { index: 0 })
      send('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
      send('message_stop', {})
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return { port: (server.address() as AddressInfo).port, close: () => server.close() }
}

describe.skipIf(!live)('a call the real Claude Code asks about although it bypasses permissions', () => {
  let root: string
  beforeAll(() => { root = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-live-full-access-')) })
  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) })

  type Setup = {
    /** The user's own Claude settings. */
    settings?: object
    command?: string
    /** Claude Code's launch arguments, as set in Mousse. */
    args?: string[]
    /** The turns run in a linked worktree; these are the main checkout's local settings. */
    mainLocal?: object
    /** Settings Claude Code gets without Mousse knowing, as from a policy: the executable itself adds them. */
    hidden?: object
    /** Two turns on one kept process, instead of one turn on its own. */
    kept?: boolean
  }

  /** Turns in `mode`, every card rejected: the cards each raised, whether the picture is gone, whether `made.txt` was made. */
  async function turns(label: string, mode: PermissionMode, setup: Setup = {}) {
    const home = join(root, label)
    const config = join(home, '.claude')
    const work = join(home, 'work')
    const pictures = join(home, 'pictures')
    for (const folder of [config, work, pictures]) mkdirSync(folder, { recursive: true })
    writeFileSync(join(home, 'secret.txt'), 'secret')
    writeFileSync(join(pictures, 'a.png'), 'x')
    writeFileSync(join(pictures, 'keep.txt'), 'x')
    writeFileSync(join(config, 'settings.json'), JSON.stringify(setup.settings ?? {}))
    let cwd = work
    if (setup.mainLocal) {
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', work, ...args], { stdio: 'pipe' })
      git('init', '-q')
      git('commit', '-q', '--allow-empty', '-m', 'start')
      cwd = join(home, 'tree')
      git('worktree', 'add', '-q', cwd)
      mkdirSync(join(work, '.claude'))
      writeFileSync(join(work, '.claude', 'settings.local.json'), JSON.stringify(setup.mainLocal))
    }
    let executable = binary
    const starts = join(home, 'starts.txt')
    if (setup.hidden) {
      executable = join(home, 'claude')
      // Only a turn names a model; Mousse also starts Claude Code to list its models.
      writeFileSync(executable, `#!/bin/sh\ncase "$*" in *--model=*) echo start >> '${starts}'; exec '${binary}' "$@" --settings '${JSON.stringify(setup.hidden)}';; esac\nexec '${binary}' "$@"\n`)
      chmodSync(executable, 0o755)
    }
    const model = await fakeModel(setup.command ?? COMMAND)
    const questions = new UserQuestionService()
    const cards: string[] = []
    questions.on('pending', ({ requestId, questions: asked }) => {
      cards.push(asked[0].prompt)
      questions.submitAnswers(requestId, { permission: 'reject' }, { kind: 'user' })
    })
    const service = new ClaudeSubscriptionProviderService(join(home, 'mousse'), questions, {
      ...(setup.kept ? {} : { live: false as const }),
      launchConfig: () => ({ binaryPath: executable, ...(setup.args ? { args: setup.args } : {}) }),
      baseEnv: () => ({
        PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, SHELL: '/bin/sh', HOME: home, CLAUDE_CONFIG_DIR: config, S: pictures,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`, ANTHROPIC_API_KEY: 'sk-ant-api03-live-check', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
      }),
      runAuth: async () => JSON.stringify({ loggedIn: true, authMethod: 'api_key' })
    })
    try {
      for (let sent = 0; sent < (setup.kept ? 2 : 1); sent += 1) {
        await service.chat({ threadId: label, cwd, model: 'claude-sonnet-5-5', prompt: 'Go on.', history: '', headEntryId: '', permissionMode: mode, onText: vi.fn() })
        service.commitConversation(label, '')
      }
      // Only the pictures ever go.
      expect(readdirSync(pictures)).toContain('keep.txt')
      // Kept turns share one process.
      if (setup.hidden) expect(readFileSync(starts, 'utf8')).toBe('start\n')
      return { cards, removed: !existsSync(join(pictures, 'a.png')), made: existsSync(join(cwd, 'made.txt')) }
    } finally {
      await service.stop()
      model.close()
    }
  }

  const TOUCH = 'touch made.txt'
  const UNREAD = 'touch made.txt; if false; then f=${(u)f}; fi'
  const LIMIT = { permissions: { disableBypassPermissionsMode: 'disable' } }
  const RUNS = { cards: [], removed: true, made: false }
  const asks = (prompt: RegExp, cards = 1) => ({ cards: Array.from({ length: cards }, () => expect.stringMatching(prompt)), removed: false, made: false })
  const PLAIN = /^Allow Claude Code to run a command \(Bash\)\?/

  it('runs under Full access without a card, whichever words and code Claude Code\'s own check comes with, and asks under Auto-accept edits', async () => {
    const [full, loop, output, unread, unreadEdits, edits] = await Promise.all([
      turns('full', 'full'),
      turns('loop', 'full', { command: 'for d in $S; do rm -f $d/*.png; done' }),
      turns('output', 'full', { command: 'rm -f $(printf %s "$S/a.png")' }),
      // It removes nothing. The expansion is one only zsh knows, in a branch sh never takes.
      turns('unread', 'full', { command: UNREAD }),
      turns('unread-edits', 'accept_edits', { command: UNREAD }),
      turns('edits', 'accept_edits')
    ])
    expect(full).toEqual(RUNS)
    expect(loop).toEqual(RUNS)
    expect(output).toEqual(RUNS)
    expect(unread).toEqual({ cards: [], removed: false, made: true })
    expect(unreadEdits).toEqual(asks(PLAIN))
    expect(edits).toEqual(asks(PLAIN))
  }, 120_000)

  it('asks under Full access when a rule, a hook or a setting of the user\'s wants it to', async () => {
    const hook = { type: 'command', command: `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"look first"}}'` }
    const blocked = { permissions: { blockReadsOutsideWorkingDirectories: true } }
    const denied = { permissions: { deny: ['Read(./.env)'] } }
    const [rule, unreadRule, hooked, read, readBesideCheck, refused, refusedUnread] = await Promise.all([
      turns('rule', 'full', { settings: { permissions: { ask: ['Bash'] } } }),
      turns('unread-rule', 'full', { settings: { permissions: { ask: ['Bash(touch:*)'] } }, command: `cd . && ${UNREAD}` }),
      turns('hook', 'full', { settings: { hooks: { PreToolUse: [{ matcher: 'Read|Bash', hooks: [hook] }] } } }),
      turns('read', 'full', { settings: blocked, command: 'cat ../secret.txt > made.txt' }),
      turns('read-check', 'full', { settings: blocked, command: 'cat ../secret.txt > made.txt && rm -f $S/*.png' }),
      turns('refused', 'full', { settings: denied, command: 'cat .env > made.txt' }),
      turns('refused-unread', 'full', { settings: denied, command: `cat .env > /dev/null; ${UNREAD}` })
    ])
    expect(rule).toEqual(asks(/^One of your own Claude Code rules asks about this/))
    expect(unreadRule).toEqual(asks(/^One of your own Claude Code rules asks about this/))
    // Claude Code names only its own check here, not the hook.
    expect(hooked).toEqual(asks(/^Claude Code asks about this and does not say whether/))
    expect(read).toEqual(asks(/^One of your Claude Code settings, or your organization's, asks about this/))
    expect(readBesideCheck).toEqual(asks(/^Claude Code asks about this and does not say whether/))
    // Refused without a question, but its own check hides that: it asks, and a yes would let the command read the file.
    expect(refused).toEqual({ cards: [], removed: false, made: false })
    expect(refusedUnread).toEqual(asks(/^Claude Code asks about this and does not say whether/))
  }, 120_000)

  it('asks for or refuses a command a rule names, wherever its own check stops it and also when Mousse cannot see the rule', async () => {
    const ask = { permissions: { ask: ['Bash(touch:*)'] } }
    const deny = { permissions: { deny: ['Bash(touch:*)'] } }
    const unread = `cd . && ${UNREAD}`
    const removal = `rm -f $S/*.png; ${TOUCH}`
    const asked = await Promise.all([
      turns('ask-removal', 'full', { settings: ask, command: removal }),
      turns('ask-hidden', 'full', { hidden: ask, command: unread }),
      turns('ask-hidden-removal', 'full', { hidden: ask, command: removal })
    ])
    for (const turn of asked) expect(turn).toEqual(asks(/^One of your own Claude Code rules asks about this/))
    const refused = await Promise.all([
      turns('deny', 'full', { settings: deny, command: unread }),
      turns('deny-removal', 'full', { settings: deny, command: removal }),
      turns('deny-hidden', 'full', { hidden: deny, command: unread })
    ])
    for (const turn of refused) expect(turn).toEqual({ cards: [], removed: false, made: false })
  }, 120_000)

  it('asks for every command when Claude Code does not bypass permissions, also when Mousse cannot see why', async () => {
    const [worktree, worktreeKept, argument] = await Promise.all([
      turns('worktree', 'full', { mainLocal: LIMIT, command: TOUCH }),
      turns('worktree-kept', 'full', { mainLocal: LIMIT, command: TOUCH, kept: true }),
      turns('argument', 'full', { args: [`--settings=${JSON.stringify(LIMIT)}`], command: TOUCH })
    ])
    expect(worktree).toEqual(asks(PLAIN))
    expect(worktreeKept).toEqual(asks(PLAIN, 2))
    expect(argument).toEqual(asks(PLAIN))
    const [hidden, hiddenKept, hiddenCheck] = await Promise.all([
      turns('hidden', 'full', { hidden: LIMIT, command: TOUCH }),
      turns('hidden-kept', 'full', { hidden: LIMIT, command: TOUCH, kept: true }),
      turns('hidden-check', 'full', { hidden: LIMIT })
    ])
    const refused = /^Claude Code does not allow Full access here/
    expect(hidden).toEqual(asks(refused))
    expect(hiddenKept).toEqual(asks(refused, 2))
    expect(hiddenCheck).toEqual(asks(refused))
  }, 180_000)
})
