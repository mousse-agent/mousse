/**
 * A bot's commands where its provider can't hold them with the network its owner chose (docs/bots.md "Command sandbox"):
 * Mousse's runner runs them, through `command_run`, and the provider's own command tool runs none.
 *
 * The inputs (test-the-claim §4):
 * - the turn: the chat, work, a work's turn while the owner turns the sandbox off;
 * - the provider: gives nothing (Antigravity), gives the choice itself (the control);
 * - the runner: starts, or can't;
 * - each provider's own command tool: Claude Code, Codex, Pi, Antigravity.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { botInstructions } from '../../../src/mms/bots/instructions'
import type { BotSandboxSupport } from '../../../src/mms/bots/sandbox/BotSandboxResolver'
import { missingPackages } from '../../../src/mms/bots/sandbox/probe'
import { answerBotPermission } from '../../../src/mms/harness/acp/botApprovals'
import { keepOption } from '../../../src/mms/harness/acp/permissions'
import { claudeCommands } from '../../../src/mms/harness/claude/botTurn'
import { antigravityBotSandbox } from '../../../src/mms/harness/drivers/antigravity'
import { piCommandSandbox } from '../../../src/mms/harness/pi/engine'
import { codexBotCommand } from '../../../src/mms/harness/vendors/codex/botApprovals'
import { codexBotSandbox } from '../../../src/mms/harness/vendors/codex/childPolicy'
import { BOT_COMMAND_RUN_LINE, type BotSandboxPolicy } from '../../../src/shared/bots/personal/sandbox'
import { botFixture, chatOf, createBot, finish, start, type BotFixture } from '../botFixture'
import { STARTING_SANDBOX, sandboxOn } from '../sandboxSupport'

describe('commands of a bot on a provider with no sandbox of its own', () => {
  let f: BotFixture
  let botId: string
  let provider: BotSandboxSupport
  let runnerStarts: boolean
  beforeEach(async () => {
    runnerStarts = true
    provider = antigravityBotSandbox('linux')
    const runner: BotSandboxSupport = { ...STARTING_SANDBOX, runtime: 'mousse', key: 'runner', probe: async () => (runnerStarts ? undefined : missingPackages(['bubblewrap'], 'Mousse')) }
    f = botFixture({ platform: 'linux', runnerSandbox: runner })
    f.host.harness.botSandbox = () => provider
    f.host.computerName = () => 'Laptop'
    f.host.instructions = (bot) => botInstructions(bot)
    await f.bots.reconcileOnStartup()
    botId = (await createBot(f, { name: 'Pip', reply: 'Hello.' })).botId
    sandboxOn(f.store, botId, 'blocked')
  })
  afterEach(() => f.close())

  async function work(key: string) {
    await f.bots.service.chatSend({ botId, text: 'Check the build.', clientRequestId: `ask-${key}` })
    const chat = await start(f, f.store.laneActivations(botId, 'chat', ['running'])[0]!.id)
    const started = await f.bots.tools.work.start(botId, chat.payload.activationId, { title: 'Check the build', brief: 'Run the tests.', key })
    await finish(f, chat.payload, 'completed', { text: 'On it.' })
    return { id: started.workId, chat, ...(await start(f, started.workId)) }
  }
  const cards = () => chatOf(f, botId).flatMap((message) => message.cards ?? []).filter((card) => card.type === 'sandbox')
  const commandRun = { kind: 'app', tool: 'command_run', args: { command: 'true' } } as const

  it('its work gets command_run and is told so; its chat, which runs no command, does not; both are told whose setting Blocked is', async () => {
    const turn = await work('run')
    expect(turn.prepared.authority.sandbox.policy).toEqual({ kind: 'held', revision: 1, network: { kind: 'blocked' }, runner: true })
    expect([...turn.prepared.authority.appTools]).toContain('command_run')
    expect([...turn.chat.prepared.authority.appTools]).not.toContain('command_run')
    expect(turn.prepared.instructions).toContain(BOT_COMMAND_RUN_LINE)
    expect(turn.chat.prepared.instructions).not.toContain(BOT_COMMAND_RUN_LINE)
    for (const instructions of [turn.prepared.instructions, turn.chat.prepared.instructions]) {
      expect(instructions).toContain('your owner set Network to Blocked. When a command fails for that, say it is their setting and that they can choose another network under Sandbox in About.')
      expect(instructions).not.toContain('no command sandbox')
    }
    // Nothing is unavailable: no card, and the work ends as any other.
    expect(cards()).toEqual([])
    await finish(f, turn.payload, 'completed', { text: 'Done.' })
    expect(f.store.activation(turn.id)!.status).toBe('done')
  })

  it('where the provider gives the choice itself, its own commands stay and command_run is not offered', async () => {
    provider = STARTING_SANDBOX
    const turn = await work('own')
    expect(turn.prepared.authority.sandbox.policy).toEqual({ kind: 'held', revision: 1, network: { kind: 'blocked' } })
    expect([...turn.prepared.authority.appTools]).not.toContain('command_run')
    expect(turn.prepared.instructions).not.toContain(BOT_COMMAND_RUN_LINE)
  })

  it('work running when its owner turns the sandbox off keeps its commands; its next work has the provider\'s', async () => {
    const turn = await work('off')
    await f.bots.service.sandboxSet(botId, { sandbox: 'off' })
    expect(turn.prepared.authority.check(commandRun)).toEqual({ ok: true })
    expect((await turn.prepared.authority.sandbox.runner('work')).kind).toBe('open')
    await finish(f, turn.payload, 'completed', { text: 'Done.' })
    expect([...(await work('after')).prepared.authority.appTools]).not.toContain('command_run')
  })

  it("a runner that can't start: one card, the runner's, and the work carries on once the runner starts", async () => {
    runnerStarts = false
    const turn = await work('broken')
    expect(turn.prepared.authority.sandbox.policy).toMatchObject({ kind: 'unavailable', reason: 'missing_packages', provider: 'Mousse' })
    expect([...turn.prepared.authority.appTools]).not.toContain('command_run')
    expect(cards()).toMatchObject([{ entry: 'mousse', provider: 'Mousse', repair: 'install' }])
    await finish(f, turn.payload, 'completed', { text: "I couldn't run it." })
    expect(f.store.activation(turn.id)).toMatchObject({ status: 'blocked', endReason: 'sandbox' })
    runnerStarts = true
    await f.bots.service.sandboxGet(botId)
    await vi.waitFor(() => expect(f.store.activation(turn.id)!.status).not.toBe('blocked'))
  })
})

describe("a provider's own command tool while Mousse's runner runs the bot's commands", () => {
  const workspace = { roots: [], access: 'write' as const, writeRoots: [], scratch: '/bot/scratch', files: '/bot/files' }
  it.each(['blocked', 'public', 'direct'] as const)('runs nothing, with the network %s', (kind) => {
    const policy: BotSandboxPolicy = { kind: 'held', revision: 1, network: { kind }, runner: true }
    const sandbox = { policy, computer: 'Laptop', runner: async () => policy }
    const check = () => ({ ok: true as const })
    expect(claudeCommands(policy, 'Laptop', 1)).toEqual({ kind: 'unavailable', refusal: BOT_COMMAND_RUN_LINE })
    expect(codexBotSandbox({ tools: new Set(['shell']), workspace, sandbox } as never)).toEqual({ commands: 'off', revision: 1 })
    expect(codexBotCommand({ check, sandbox } as never, { command: 'curl https://example.com', cwd: '/bot/files' } as never)).toEqual({ decision: 'decline', reason: BOT_COMMAND_RUN_LINE })
    expect(piCommandSandbox({ sandbox, workspace } as never)).toEqual({ kind: 'unavailable', refusal: BOT_COMMAND_RUN_LINE })
    const refused: string[] = []
    const answer = answerBotPermission({ check, sandbox } as never, {
      sessionId: 's', toolCall: { toolCallId: 'c', kind: 'execute', rawInput: { command: 'curl https://example.com' } },
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }]
    } as never, keepOption, { cwd: '/bot/files', onRefused: (reason) => refused.push(reason) })
    expect(answer).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } })
    expect(refused).toEqual([BOT_COMMAND_RUN_LINE])
  })
})
