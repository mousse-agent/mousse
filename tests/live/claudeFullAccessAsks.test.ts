/**
 * Live check: what the real Claude Code asks about in a turn of each permission mode, and what Mousse does with it. A
 * fake Messages endpoint in this process has the agent run `rm -f $S/*.png` with `S` in its environment, which Claude
 * Code's own check stops even while it bypasses permissions. Under Full access Mousse lets it run; Auto-accept edits
 * asks; a rule or hook of the user's own still asks under Full access. Run it on a new Claude Code version to see
 * whether the shapes in `tests/claudeFullAccessAsk.test.ts` still hold.
 *
 * Everything is in a throwaway folder, with a throwaway `HOME` and `CLAUDE_CONFIG_DIR`, and needs no sign-in. Runs only
 * with MOUSSE_LIVE_CLAUDE=1; MOUSSE_CLAUDE_BINARY may name the executable. Not for Windows (the command is a shell's).
 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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

/** A model that asks for one Bash call, then ends the turn. */
async function fakeModel(command: string) {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      if (!req.url?.includes('/v1/messages') || req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":1}'); return }
      const body = JSON.parse(raw) as { model: string; messages: Message[]; tools?: unknown[] }
      const last = body.messages.at(-1)
      const answered = Array.isArray(last?.content) && last.content.some((block) => block.type === 'tool_result')
      const call = Boolean(body.tools?.length) && !answered
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } })
      send('content_block_start', { index: 0, content_block: call ? { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } : { type: 'text', text: '' } })
      send('content_block_delta', { index: 0, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: 'Clear the pictures' }) } : { type: 'text_delta', text: 'done' } })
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

  /** One turn in `mode`, every card rejected: the cards it raised, and whether the picture is gone. */
  async function turn(label: string, mode: PermissionMode, settings: object = {}) {
    const home = join(root, label)
    const config = join(home, '.claude')
    const pictures = join(home, 'work', 'pictures')
    mkdirSync(config, { recursive: true })
    mkdirSync(pictures, { recursive: true })
    writeFileSync(join(pictures, 'a.png'), 'x')
    writeFileSync(join(pictures, 'keep.txt'), 'x')
    writeFileSync(join(config, 'settings.json'), JSON.stringify(settings))
    const model = await fakeModel(COMMAND)
    const questions = new UserQuestionService()
    const cards: string[] = []
    questions.on('pending', ({ requestId, questions: asked }) => {
      cards.push(asked[0].prompt)
      questions.submitAnswers(requestId, { permission: 'reject' }, { kind: 'user' })
    })
    const service = new ClaudeSubscriptionProviderService(join(home, 'mousse'), questions, {
      live: false,
      launchConfig: () => ({ binaryPath: binary }),
      baseEnv: () => ({
        PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, SHELL: '/bin/sh', HOME: home, CLAUDE_CONFIG_DIR: config, S: pictures,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`, ANTHROPIC_API_KEY: 'sk-ant-api03-live-check', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
      }),
      runAuth: async () => JSON.stringify({ loggedIn: true, authMethod: 'api_key' })
    })
    try {
      await service.chat({ threadId: label, cwd: join(home, 'work'), model: 'claude-sonnet-5-5', prompt: 'Clear the pictures.', permissionMode: mode, onText: vi.fn() })
      // Only the pictures ever go.
      expect(readdirSync(pictures)).toContain('keep.txt')
      return { cards, removed: !existsSync(join(pictures, 'a.png')) }
    } finally {
      await service.stop()
      model.close()
    }
  }

  it('runs under Full access without a card, and asks under Auto-accept edits or when the user\'s own rule or hook wants it to', async () => {
    const hook = { type: 'command', command: `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":"look first"}}'` }
    const [full, edits, rule, hooked] = await Promise.all([
      turn('full', 'full'),
      turn('edits', 'accept_edits'),
      turn('rule', 'full', { permissions: { ask: ['Bash'] } }),
      turn('hook', 'full', { hooks: { PreToolUse: [{ matcher: 'Read|Bash', hooks: [hook] }] } })
    ])
    expect(full).toEqual({ cards: [], removed: true })
    expect(edits).toEqual({ cards: [expect.stringMatching(/^Allow Claude Code to run a command \(Bash\)\?/)], removed: false })
    expect(rule).toEqual({ cards: [expect.stringMatching(/^One of your own Claude Code rules asks about this/)], removed: false })
    // A hook that asks about a call Claude Code's own check asks about too is not mentioned, so the call runs.
    expect(hooked).toEqual({ cards: [], removed: true })
  }, 120_000)
})
