/**
 * Issue #983: a bot never shows an ask card for a permission its active grant already holds. A turn's permissions are
 * fixed when it starts, so a turn that was already running when the owner pressed Allow still lacks the permission.
 * Its `escalate` and its gate refusals are answered "you already have this" with no card and no count against the ask
 * caps; a chat turn hands the job to work, and running work continues in the same thread with the wider grant once its
 * turn ends.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BOT_ASK_HELD_NEXT_TEXT, BotEngine } from '../../src/mms/bots/activation/BotEngine'
import type { BotBrowserHost } from '../../src/mms/bots/activation/dispatcher'
import { askFingerprintOf } from '../../src/mms/bots/chat/projection'
import type { NormalisedCall } from '../../src/shared/bots/personal/authority'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

let f: BotFixture
let botId: string

const command = (text: string): NormalisedCall => ({ kind: 'builtin', tool: 'shell', nativeName: 'bash', args: { command: text } })
const shellFingerprint = askFingerprintOf({ tool: 'shell' })

beforeEach(async () => {
  f = botFixture()
  const browser: BotBrowserHost = {
    turn: () => ({ binding: { mode: 'structured' } as never, runtime: { resolveTarget: () => ({ backend: 'managed-chromium' }), dispatch: async () => ({}) } }),
    activationEnded: () => {}
  }
  f.host.browser = browser
  await f.bots.reconcileOnStartup()
  botId = (await createBot(f, { name: 'Learno', reply: 'Hello.', commands: false })).botId
})

afterEach(() => f.close())

/** The owner writes; the chat turn that answers it starts. */
async function chat(text: string, id: string) {
  const { message } = await f.bots.service.chatSend({ botId, text, clientRequestId: id })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { message, activation, ...(await start(f, activation.id)) }
}

/** A chat turn hands work off and ends; the work starts, before anything is allowed. */
async function workStarted(text: string, id: string) {
  const turn = await chat(text, id)
  const { workId } = await f.bots.tools.work.start(botId, turn.activation.id, { title: text, brief: text, key: id })
  await finish(f, turn.payload, 'completed', { text: 'On it.' })
  return { workId, ...(await start(f, workId)) }
}

describe('work that was running when the owner pressed Allow', () => {
  it('a restart in the middle of the turn continues it once, with the permission, and no further turn follows', async () => {
    const work = await workStarted('Is cua-driver installed?', 'm1')
    work.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'To check.' })
    await f.bots.service.answer(botId, f.store.openAsks(botId)[0]!.id, 'allow')
    expect(work.prepared.authority.escalate!({ permission: { tool: 'shell' }, reason: 'Again.' })).toBe(BOT_ASK_HELD_NEXT_TEXT)
    // Only 15 seconds of the prepaid allowance are charged, as a supervisor that saw the processes end records.
    const dispatch = f.store.dispatch(work.workId, 1)!
    f.store.run('UPDATE bot_dispatches SET prepaid_ms = 15000, exit_at = ? WHERE activation_id = ? AND n = 1', f.clock.now, work.workId)
    f.store.run('UPDATE bot_counters SET active_ms = active_ms - ? + 15000 WHERE activation_id = ?', dispatch.prepaidMs!, work.workId)
    // Mousse stops: the run ends interrupted, and the refusals kept in memory are gone with the old engine.
    f.runs.markTerminal(work.payload.runId, 'interrupted', { interruptedBy: 'daemon_restart' })
    f.bots.close()
    f.bots = new BotEngine(f.host)
    await f.bots.reconcileOnStartup()
    await flush(12)
    const continued = await start(f, work.workId, 2)
    expect(continued.prepared.prompt).toContain('Mousse restarted')
    expect(continued.prepared.authority.check(command('cua-driver --version'))).toEqual({ ok: true })
    await finish(f, continued.payload, 'completed', { text: 'cua-driver 1.2 is installed.' })
    expect(f.store.dispatch(work.workId, 3)).toBeUndefined()
    expect(f.store.activation(work.workId)!.status).toBe('done')
  })
})
