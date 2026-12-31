/**
 * One live turn's delivery of queued messages (`DeliveryController`), against a real `queue_messages` table:
 *
 * - The matrix of `humanSteerMode` × `agentNoticeDelivery`, for a person's steer and an agent's note, while the model
 *   writes or thinks, while a foreground call that acts runs (a command), while only calls that read run, while only a
 *   nested subagent's call runs (no foreground tool), while a person is asked (an approval or a question, a
 *   remote-origin turn's too) and while the context compacts.
 * - Interrupt when cheap: a person's steer goes in at once by Send now's path, with no click, unless a call that
 *   acts runs; then it waits for that call only and goes in when it ends. A refused automatic interrupt is not tried
 *   again until what runs or what waits changes (no loop), and nothing is offered twice or lost.
 * - What waits is published with a revision that rises when the reason, the messages or the calls change: Interrupt &
 *   send naming an older revision (tool A ended and tool B began, a question or a compaction came) is refused.
 * - One claim path: `offer` for `mid_turn`, `interrupt` and `boundary` (`atBoundary`), one token per batch, ownership
 *   reported by that token; the dispatch lock is released once the provider owns a batch, so the next message is
 *   offered with the owned one listed beside it.
 * - A refusal while the offer could go ahead closes mid-turn delivery until the provider's turn ends (no loop).
 * - A batch the adapter never settled is uncertain at the turn's end; a bot turn's notes come from its own steer, woken by
 *   its `onChange`.
 * - What waits for the person's next message (`extras`) goes in front of their steer, or of a bot's own note (told that
 *   nobody typed it in the thread), never an agent's note, and is settled once by the batch's token: delivered when read, released when refused, held or uncertain.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BotTurnSteer } from '../../src/mms/bots/activation/dispatcher'
import type { DeliveryBatch, DeliveryTrigger, ProviderCapabilities } from '../../src/mms/harness/adapter'
import { CLAUDE_SUBSCRIPTION_CAPABILITIES } from '../../src/mms/harness/drivers/claudeCode/adapter'
import { DeliveryController, type DeliveryExtras } from '../../src/mms/orchestrator/DeliveryController'
import { enqueueMessage } from '../../src/mms/queue/ThreadMessageQueue'
import { ProfileDatabase } from '../../src/mms/run/db/ProfileDatabase'
import { MessageQueue } from '../../src/mms/run/MessageQueue'
import { RunStore } from '../../src/mms/run/RunStore'
import type { AgentOrigin, QueuedMessage, SteerToolRef, SteerWaitState } from '../../src/shared/types'

const THREAD = 'thread-1'
const RUN = 'run-1'
const roots: string[] = []
const closers: Array<() => void> = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const AGENT: AgentOrigin = { kind: 'agent', threadId: 'sender', runId: 'sender-run' }

type Caps = Pick<ProviderCapabilities, 'humanSteerMode' | 'agentNoticeDelivery' | 'interrupt'>

function world(caps: Caps, options: { bot?: BotTurnSteer; isPerson?: (item: QueuedMessage) => boolean; extras?: DeliveryExtras } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mousse-delivery-'))
  roots.push(root)
  const store = new RunStore(new ProfileDatabase({ profileHome: root }))
  const queue = new MessageQueue(store.db)
  queue.setThreadDirs(() => root)
  const turn = { tools: [] as SteerToolRef[], asking: false }
  const offers: Array<{ batch: DeliveryBatch; trigger: DeliveryTrigger }> = []
  const consumed: Array<{ ids: string[]; token: string }> = []
  const waits: Array<SteerWaitState | undefined> = []
  const taken: string[][] = []
  const controller = new DeliveryController({
    runId: RUN,
    threadId: THREAD,
    caps,
    queue,
    foreground: () => turn.tools,
    asking: () => turn.asking,
    ...(options.isPerson ? { isPerson: options.isPerson } : {}),
    ...(options.bot ? { bot: options.bot } : {}),
    ...(options.extras ? { extras: options.extras } : {}),
    taking: () => undefined,
    consume: (items, token) => {
      consumed.push({ ids: items.map((item) => item.id), token })
      for (const item of items) {
        queue.markConsumed(item.id, token, { msgId: item.id, transcript: [], context: [] })
        queue.finishConsumed(item.id, token)
      }
    },
    publish: (state, ids) => { waits.push(state); taken.push(ids) }
  })
  closers.push(() => controller.close())
  let nextOffer: ((batch: DeliveryBatch, trigger: DeliveryTrigger) => void) | undefined
  const register = (react?: (batch: DeliveryBatch, trigger: DeliveryTrigger) => void) => {
    nextOffer = react
    return controller.register({ offer: (batch, trigger) => { offers.push({ batch, trigger }); nextOffer?.(batch, trigger) } })
  }
  const steer = async (content: string, origin?: AgentOrigin, internal?: true): Promise<QueuedMessage> => {
    let item!: QueuedMessage
    queue.mutate(THREAD, (items) => {
      const added = enqueueMessage(items, { threadId: THREAD, content, intent: 'steer', steerRunId: RUN, ...(origin ? { origin } : {}), ...(internal ? { internal } : {}) })
      item = added.item
      return added.items
    })
    await settle()
    return item
  }
  const state = (id: string) => queue.ownership(id)?.state
  return { queue, controller, turn, offers, consumed, waits, taken, register, steer, state, wait: () => controller.waitState }
}

/** Lets the queue's change notices (a microtask after each commit) and the wakes they cause run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

const TOOL_A: SteerToolRef = { callId: 'call-a', name: 'Bash', detail: 'npm test' }
const TOOL_B: SteerToolRef = { callId: 'call-b', name: 'Edit' }
/** A call that only reads (`stopCost`): a steer may stop it. */
const READ: SteerToolRef = { callId: 'call-r', name: 'Read', detail: 'src/a.ts', safeToStop: true }

describe('what waits for the next message goes with a person\'s steer', () => {
  const native: Caps = { humanSteerMode: 'native', agentNoticeDelivery: 'native_background', interrupt: true }
  const extrasWorld = (fail = false, bot?: BotTurnSteer) => {
    const log: string[] = []
    const w = world(native, {
      ...(bot ? { bot } : {}),
      extras: {
        claim: (_token, typed) => {
          if (fail) throw new Error('locked')
          log.push(typed ? 'claim' : 'claim untyped')
          return 'ANSWER'
        },
        delivered: (token) => log.push(`delivered ${token === w.offers.at(-1)!.batch.token}`),
        release: (token) => log.push(`release ${token === w.offers.at(-1)!.batch.token}`)
      }
    })
    return { ...w, log }
  }

  it.each([
    ['consumed', 'delivered true'], ['rejected', 'release true'], ['uncertain', 'release true'], ['held', 'release true']
  ] as const)('a steer that ends %s settles it once', async (report, settled) => {
    const w = extrasWorld()
    w.register()
    await w.steer('C')
    const { batch } = w.offers[0]!
    expect(batch.text).toBe('ANSWER\n\nC')
    expect(batch.messages.map((message) => message.text)).toEqual(['C'])
    w.controller[report](batch.token)
    w.controller[report](batch.token)
    expect(w.log.slice(0, 2)).toEqual(['claim', settled])
    expect(w.log.filter((entry) => entry === settled)).toHaveLength(1)
  })

  it("an agent's note leaves it", async () => {
    const w = extrasWorld()
    w.register()
    await w.steer('a note', AGENT)
    expect(w.offers.map((offer) => offer.batch.text)).toEqual(['a note'])
    expect(w.log).toEqual([])
  })

  it("a bot's own note takes it along, as one nobody typed here", async () => {
    let waiting: string | undefined = 'owner: also the logs'
    const w = extrasWorld(false, {
      attached: () => {}, peek: () => waiting,
      take: () => { const text = waiting; waiting = undefined; return text ? { text, token: 'bot-1' } : undefined },
      accepted: () => {}, handedBack: () => {}, compacted: () => {}, onChange: () => () => {}
    })
    w.register()
    await settle()
    expect(w.offers[0]!.batch.text).toBe('ANSWER\n\nowner: also the logs')
    w.controller.consumed(w.offers[0]!.batch.token)
    expect(w.log).toEqual(['claim untyped', 'delivered true'])
  })

  it('a failed claim costs only what waits: the message still goes in', async () => {
    const w = extrasWorld(true)
    w.register()
    await w.steer('C')
    expect(w.offers.map((offer) => offer.batch.text)).toEqual(['C'])
  })
})

describe('the matrix: what a mode offers mid-turn, and what waits', () => {
  type Doing = 'writing' | 'tool' | 'reading' | 'nested'
  type Expect = { offered: false; reason: SteerWaitState['reason']['kind'] } | { offered: true; trigger: DeliveryTrigger }
  const modes: Array<Caps['humanSteerMode']> = ['native', 'cut_on_announce', 'turn_end']
  const notices: Array<Caps['agentNoticeDelivery']> = ['native_background', 'tool_boundary']

  // A person's steer goes in at once unless a call that acts runs: as the provider's own mid-turn take where it has one
  // (`native` itself, also after a read; `cut_on_announce` by Mousse's cut while nothing runs), and otherwise by an
  // interrupt. While a command runs, only a `native` provider takes it (after the command).
  const person = (mode: Caps['humanSteerMode'], doing: Doing): Expect => {
    if (doing === 'tool') return mode === 'native' ? { offered: true, trigger: 'mid_turn' } : { offered: false, reason: 'tool' }
    // A `native` provider takes it after a read by itself: an interrupt would also stop the turn's background agents.
    if (mode === 'native') return { offered: true, trigger: 'mid_turn' }
    if (mode !== 'turn_end' && doing !== 'reading') return { offered: true, trigger: 'mid_turn' }
    return { offered: true, trigger: 'interrupt' }
  }
  const agent = (mode: Caps['humanSteerMode'], notice: Caps['agentNoticeDelivery'], doing: Doing): Expect => {
    const running = doing === 'tool' || doing === 'reading'
    if (mode === 'turn_end') return { offered: false, reason: running ? 'tool' : 'turn_end' }
    if (notice === 'tool_boundary' && running) return { offered: false, reason: 'tool' }
    return { offered: true, trigger: 'mid_turn' }
  }
  const words: Record<Doing, string> = { writing: 'the model writes or thinks', tool: 'a command runs', reading: 'only a call that reads runs', nested: 'only a nested subagent call runs' }

  for (const mode of modes) for (const notice of notices) for (const doing of ['writing', 'tool', 'reading', 'nested'] as const) {
    it(`${mode} × ${notice} while ${words[doing]}`, async () => {
      for (const who of ['person', 'agent'] as const) {
        const w = world({ humanSteerMode: mode, agentNoticeDelivery: notice, interrupt: true })
        // A nested subagent's call is never a foreground tool (`TranscriptAssembler.foregroundTools`).
        if (doing === 'tool') w.turn.tools = [TOOL_A]
        if (doing === 'reading') w.turn.tools = [READ]
        w.register()
        const item = await w.steer(`${who} message`, who === 'agent' ? AGENT : undefined)
        const expected = who === 'person' ? person(mode, doing) : agent(mode, notice, doing)
        expect(w.offers.length > 0, `${who} offered`).toBe(expected.offered)
        if (expected.offered) {
          expect(w.offers).toHaveLength(1)
          expect(w.offers[0]!.trigger).toBe(expected.trigger)
          expect(w.offers[0]!.batch.messages.map((message) => message.messageId)).toEqual([item.id])
          expect(w.offers[0]!.batch.person).toBe(who === 'person')
          expect(w.state(item.id)).toBe('dispatched')
        } else {
          expect(w.state(item.id)).toBe('queued')
          expect(w.wait()?.reason.kind).toBe((expected as { reason: string }).reason)
          expect(w.wait()?.messageIds).toEqual([item.id])
          // Only a person's message can be interrupted for, and only where the provider interrupts.
          expect(w.wait()?.reason.interruptible).toBe(who === 'person')
        }
      }
    })
  }

  for (const mode of modes) for (const notice of notices) {
    it(`${mode} × ${notice}: nothing goes in, and nothing is interrupted, while a person is asked or the context compacts`, async () => {
      for (const blocker of ['approval', 'compaction'] as const) {
        const w = world({ humanSteerMode: mode, agentNoticeDelivery: notice, interrupt: true })
        w.register()
        if (blocker === 'approval') w.turn.asking = true
        else w.controller.setCompacting(true)
        const mine = await w.steer('mine')
        await w.steer('note', AGENT)
        expect(w.offers).toEqual([])
        expect(w.wait()?.reason).toEqual({ kind: blocker, interruptible: false })
        expect(w.controller.interrupt(w.wait()!.waitRev)).toEqual({ ok: false, reason: 'not_interruptible' })
        // Once it is over, the person's message goes in at once: nothing runs that a stop would leave half-done.
        if (blocker === 'approval') w.turn.asking = false
        else w.controller.setCompacting(false)
        w.controller.wake()
        expect(w.offers[0]!.batch.messages[0]!.messageId).toBe(mine.id)
        expect(w.offers[0]!.trigger).toBe(mode === 'turn_end' ? 'interrupt' : 'mid_turn')
      }
    })
  }
})

describe('interrupt when cheap', () => {
  it('on Claude Code, a steer sent while the model only thinks goes in at once, even after the provider refused one earlier in the run', async () => {
    const w = world(CLAUDE_SUBSCRIPTION_CAPABILITIES)
    w.register()
    // A command runs: the steer is handed to Claude Code, which refuses it (a subagent it could not move, say).
    w.turn.tools = [TOOL_A]
    const item = await w.steer('use pnpm')
    expect(w.offers.map((offer) => offer.trigger)).toEqual(['mid_turn'])
    w.controller.rejected(w.offers[0]!.batch.token)
    expect(w.state(item.id)).toBe('queued')
    // The command ends and the model only thinks: the steer goes in now, by Send now's path.
    w.turn.tools = []
    w.controller.wake()
    expect(w.offers.map((offer) => offer.trigger)).toEqual(['mid_turn', 'interrupt'])
    expect(w.offers[1]!.batch.messages.map((message) => message.messageId)).toEqual([item.id])
    w.controller.providerOwned(w.offers[1]!.batch.token)
    // On its way: nothing says it waits for the turn's end.
    expect(w.wait()).toBeUndefined()
    w.controller.consumed(w.offers[1]!.batch.token)
    expect(w.consumed).toEqual([{ ids: [item.id], token: w.offers[1]!.batch.token }])
  })

  for (const mode of ['native', 'cut_on_announce', 'turn_end'] as const) {
    it(`${mode}: during a command it waits for that command only, with Send now, then goes in as it ends`, async () => {
      const w = world({ humanSteerMode: mode, agentNoticeDelivery: 'tool_boundary', interrupt: true })
      w.register((batch) => w.controller.providerOwned(batch.token))
      // A call that only reads runs beside the command: the steer waits for the command alone.
      w.turn.tools = [TOOL_A, READ]
      const item = await w.steer('use pnpm')
      expect(w.wait()?.reason).toEqual({ kind: 'tool', calls: [TOOL_A], interruptible: true })
      const before = w.offers.length
      // A native provider holds it meanwhile and takes it after the command; the others are offered nothing yet.
      expect(before).toBe(mode === 'native' ? 1 : 0)
      // The command ends; the read still runs (or the model goes on thinking).
      w.turn.tools = [READ]
      w.controller.wake()
      if (mode === 'native') expect(w.offers).toHaveLength(1)
      else {
        expect(w.offers.map((offer) => offer.trigger)).toEqual(['interrupt'])
        expect(w.offers[0]!.batch.messages.map((message) => message.messageId)).toEqual([item.id])
      }
      expect(w.state(item.id)).toBe('provider_owned')
      // Never "waits for the turn to end": the interrupt sent it in; a `native` provider takes it once the read ends,
      // and the wait says so.
      if (mode === 'native') expect(w.wait()?.reason).toEqual({ kind: 'tool', calls: [READ], interruptible: true })
      else expect(w.wait()).toBeUndefined()
      // Nothing runs any more: the native provider's next step takes it.
      w.turn.tools = []
      w.controller.wake()
      expect(w.wait()).toBeUndefined()
    })
  }

  it('a refusal that comes after what runs changed is answered by one automatic interrupt for the new state', async () => {
    const w = world({ humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true })
    w.register()
    w.turn.tools = [READ]
    const item = await w.steer('use pnpm')
    expect(w.offers.map((offer) => offer.trigger)).toEqual(['interrupt'])
    // The read ends before the provider's refusal arrives: the refusal was of the earlier state.
    w.turn.tools = []
    w.controller.rejected(w.offers[0]!.batch.token)
    expect(w.offers.map((offer) => offer.trigger)).toEqual(['interrupt', 'interrupt'])
    expect(w.offers[1]!.batch.messages.map((message) => message.messageId)).toEqual([item.id])
    // Refused again as things stand now: no loop.
    w.controller.rejected(w.offers[1]!.batch.token)
    expect(w.offers).toHaveLength(2)
  })

  it("only a message a person typed interrupts by itself: an owner's bot note or a notice waits, with no automatic interrupt", async () => {
    for (const origin of [{ ...AGENT, bot: { id: 'bot-1', name: 'Loki' }, asOwner: true }, AGENT]) {
      const w = world({ humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true }, { isPerson: (item) => !item.origin || (item.origin.kind === 'agent' && item.origin.asOwner === true) })
      w.register()
      const item = await w.steer('owner says: also check the logs', origin as AgentOrigin)
      expect(w.queue.list(THREAD).find((entry) => entry.id === item.id)?.origin).toMatchObject({ kind: 'agent', ...(origin.asOwner ? { asOwner: true } : {}) })
      expect(w.offers).toEqual([])
      expect(w.wait()?.reason.kind).toBe('turn_end')
      // An owner's note still counts as the person's for the button they may press.
      expect(w.wait()?.reason.interruptible).toBe(origin.asOwner === true)
    }
  })

  it("a message the provider holds only for its turn's end still waits, with Send now, and goes in by an interrupt once nothing that acts runs", async () => {
    const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'tool_boundary', interrupt: true })
    w.register((batch, trigger) => w.controller.providerOwned(batch.token, trigger === 'mid_turn' ? { until: 'turn_end' } : undefined))
    w.turn.tools = [TOOL_A]
    const item = await w.steer('use pnpm')
    expect(w.state(item.id)).toBe('provider_owned')
    expect(w.wait()?.reason).toEqual({ kind: 'tool', calls: [TOOL_A], interruptible: true })
    // The command ends; the model only writes: the provider would read it only at its turn's end.
    w.turn.tools = []
    w.controller.wake()
    expect(w.offers.map((offer) => offer.trigger)).toEqual(['mid_turn', 'interrupt'])
    expect(w.offers[1]!.batch.owned.map((owned) => owned.messages.map((message) => message.messageId))).toEqual([[item.id]])
    expect(w.offers[1]!.batch.automatic).toBe(true)
  })

  it('a refused automatic interrupt is not tried again until what runs changes; the click still works, and the message is read once', async () => {
    const w = world({ humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true })
    w.register()
    const item = await w.steer('use pnpm')
    expect(w.offers.map((offer) => offer.trigger)).toEqual(['interrupt'])
    w.controller.rejected(w.offers[0]!.batch.token)
    // No loop: it waits, with the button.
    expect(w.offers).toHaveLength(1)
    expect(w.state(item.id)).toBe('queued')
    expect(w.wait()?.reason).toEqual({ kind: 'turn_end', interruptible: true })
    // A call that reads starts: what runs changed, so it is tried once more.
    w.turn.tools = [READ]
    w.controller.wake()
    expect(w.offers).toHaveLength(2)
    w.controller.rejected(w.offers[1]!.batch.token)
    expect(w.offers).toHaveLength(2)
    expect(w.wait()?.reason).toEqual({ kind: 'tool', calls: [READ], interruptible: true })
    // The person presses Send now.
    w.register((batch) => w.controller.providerOwned(batch.token))
    expect(w.controller.interrupt(w.wait()!.waitRev)).toEqual({ ok: true })
    const click = w.offers[2]!.batch
    expect(click.messages.map((message) => message.messageId)).toEqual([item.id])
    w.controller.consumed(click.token)
    w.controller.consumed(click.token)
    expect(w.consumed).toEqual([{ ids: [item.id], token: click.token }])
    expect(w.queue.steersOf(THREAD, RUN)).toEqual([])
    expect(w.offers).toHaveLength(3)
  })
})

describe('waitRev and Send now', () => {
  it('refuses a click shown for tool A once tool B runs, and takes one for the wait now', async () => {
    const w = world({ humanSteerMode: 'cut_on_announce', agentNoticeDelivery: 'native_background', interrupt: true })
    w.register()
    w.turn.tools = [TOOL_A]
    const item = await w.steer('stop and listen')
    const shown = w.wait()!
    expect(shown.reason).toEqual({ kind: 'tool', calls: [TOOL_A], interruptible: true })
    // Tool A ends and tool B starts before the click lands.
    w.turn.tools = [TOOL_B]
    w.controller.wake()
    const now = w.wait()!
    expect(now.waitRev).toBeGreaterThan(shown.waitRev)
    expect(now.since).toBe(shown.since)
    expect(w.controller.interrupt(shown.waitRev)).toEqual({ ok: false, reason: 'stale' })
    expect(w.offers).toEqual([])
    expect(w.controller.interrupt(now.waitRev)).toEqual({ ok: true })
    expect(w.offers.map((offer) => offer.trigger)).toEqual(['interrupt'])
    expect(w.offers[0]!.batch.messages[0]!.messageId).toBe(item.id)
  })

  it('says while the provider has been offered the message and has not answered, apart from a wait Send now cannot end', async () => {
    for (const interrupt of [true, false]) {
      const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'native_background', interrupt })
      w.register()
      w.turn.tools = [TOOL_A]
      await w.steer('stop and listen')
      expect(w.offers.map((offer) => offer.trigger)).toEqual(['mid_turn'])
      expect(w.wait()?.reason).toMatchObject({ kind: 'tool', interruptible: false })
      expect(w.wait()?.offered).toBe(interrupt || undefined)
      w.controller.providerOwned(w.offers[0]!.batch.token)
      expect(w.wait()?.reason).toMatchObject({ kind: 'tool', interruptible: interrupt })
      expect(w.wait()?.offered).toBeUndefined()
    }
  })

  it('a question or a compaction after the click was shown makes it stale and not interruptible', async () => {
    for (const next of ['approval', 'compaction'] as const) {
      const w = world({ humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true })
      w.register()
      w.turn.tools = [TOOL_A]
      await w.steer('later')
      const shown = w.wait()!
      if (next === 'approval') w.turn.asking = true
      else w.controller.setCompacting(true)
      w.controller.wake()
      expect(w.wait()!.waitRev).toBeGreaterThan(shown.waitRev)
      expect(w.wait()!.reason.interruptible).toBe(false)
      expect(w.controller.interrupt(shown.waitRev)).toEqual({ ok: false, reason: 'stale' })
      expect(w.offers).toEqual([])
    }
  })

  it('an offer checks again right before an irreversible step (`canProceed`)', async () => {
    const w = world({ humanSteerMode: 'cut_on_announce', agentNoticeDelivery: 'native_background', interrupt: true })
    w.register()
    await w.steer('cut in')
    const batch = w.offers[0]!.batch
    expect(batch.canProceed()).toBe(true)
    // A tool starts before the adapter's abort: a person's cut no longer goes ahead.
    w.turn.tools = [TOOL_A]
    expect(batch.canProceed()).toBe(false)
    w.controller.rejected(batch.token)
    // Back in the queue, waiting for the tool (not closed for the turn: the refusal was the change's).
    expect(w.wait()?.reason.kind).toBe('tool')
    w.turn.tools = []
    w.controller.wake()
    expect(w.offers).toHaveLength(2)
  })
})

describe('one claim path, ownership by token', () => {
  it('a provider-owned batch releases the lock: the next message is offered with the owned one beside it, and each is read by its token', async () => {
    const w = world({ humanSteerMode: 'cut_on_announce', agentNoticeDelivery: 'native_background', interrupt: true })
    w.register()
    const note = await w.steer('a subagent finished', AGENT)
    const first = w.offers[0]!.batch
    // Pi queued the notice on its side.
    w.controller.providerOwned(first.token)
    expect(w.state(note.id)).toBe('provider_owned')
    // A person's steer arrives meanwhile.
    const mine = await w.steer('actually, stop')
    expect(w.offers).toHaveLength(2)
    const second = w.offers[1]!.batch
    expect(second.messages.map((message) => message.messageId)).toEqual([mine.id])
    expect(second.owned).toEqual([{ token: first.token, messages: [expect.objectContaining({ messageId: note.id })] }])
    expect(second.token).not.toBe(first.token)
    // The continuation carries both: each is reported by its own token.
    w.controller.consumed(first.token)
    w.controller.consumed(second.token)
    expect(w.consumed).toEqual([{ ids: [note.id], token: first.token }, { ids: [mine.id], token: second.token }])
    expect(w.queue.steersOf(THREAD, RUN)).toEqual([])
    // A late report of a settled token changes nothing.
    w.controller.consumed(first.token)
    expect(w.consumed).toHaveLength(2)
  })

  it('serializes offers: nothing more is offered while one waits for its report', async () => {
    const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'native_background', interrupt: true })
    w.register()
    await w.steer('one')
    await w.steer('two')
    expect(w.offers).toHaveLength(1)
    expect(w.offers[0]!.batch.messages).toHaveLength(1)
    w.controller.consumed(w.offers[0]!.batch.token)
    expect(w.offers).toHaveLength(2)
  })

  it('messages queued before the adapter registers go in one batch, in order, joined into one text', async () => {
    const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'native_background', interrupt: true })
    const a = await w.steer('first')
    const b = await w.steer('second')
    w.register()
    expect(w.offers).toHaveLength(1)
    expect(w.offers[0]!.batch.messages.map((message) => message.messageId)).toEqual([a.id, b.id])
    expect(w.offers[0]!.batch.text).toBe('first\nsecond')
  })

  it("a refusal while the offer could go ahead waits for the provider's turn end, then goes through `atBoundary`", async () => {
    const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'tool_boundary', interrupt: true })
    w.register()
    // Handed to the provider while a command runs: it would take it after the command.
    w.turn.tools = [TOOL_A]
    const item = await w.steer('with an image, say')
    const first = w.offers[0]!.batch
    expect(w.offers[0]!.trigger).toBe('mid_turn')
    w.controller.rejected(first.token)
    // Not offered again mid-turn: the provider would refuse it again. The person can still press Send now.
    expect(w.offers).toHaveLength(1)
    expect(w.state(item.id)).toBe('queued')
    expect(w.wait()?.reason).toEqual({ kind: 'tool', calls: [TOOL_A], interruptible: true })
    // The adapter's turn ends: the same claim path offers it as the next provider turn.
    w.register((batch, trigger) => { if (trigger === 'boundary') w.controller.providerOwned(batch.token) })
    const taken = await w.controller.atBoundary()
    expect(taken).toBe(true)
    expect(w.offers.at(-1)!.trigger).toBe('boundary')
    expect(w.state(item.id)).toBe('provider_owned')
    // Nothing waits at a boundary: false.
    w.controller.consumed(w.offers.at(-1)!.batch.token)
    expect(await w.controller.atBoundary()).toBe(false)
  })

  it('`until: turn_end` closes mid-turn delivery for the rest of the provider turn', async () => {
    const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'native_background', interrupt: true })
    w.register()
    await w.steer('one')
    w.turn.tools = [TOOL_A]
    w.controller.rejected(w.offers[0]!.batch.token, { until: 'turn_end' })
    await w.steer('two')
    expect(w.offers).toHaveLength(1)
    expect(w.wait()?.messageIds).toHaveLength(2)
  })

  // Codex may never answer a `turn/steer`: a notice is then queued again, but not into the same provider turn.
  it.each([['a notice', false], ["a person's answers", true]])('%s, hidden, whose fate is unknown is offered once per provider turn, not again and again', async (_what, person) => {
    const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'native_background', interrupt: true }, { isPerson: () => person })
    w.register((batch, trigger) => { if (trigger === 'boundary') w.controller.consumed(batch.token) })
    const item = await w.steer('The build is green.', undefined, true)
    expect(w.offers).toHaveLength(1)
    // Taken by the provider or not answered at all: the same.
    w.controller.providerOwned(w.offers[0]!.batch.token)
    w.controller.uncertain(w.offers[0]!.batch.token)
    await settle()
    w.controller.wake()
    expect(w.offers).toHaveLength(1)
    expect(w.state(item.id)).toBe('queued')
    expect(await w.controller.atBoundary()).toBe(true)
    expect(w.offers.map((offer) => offer.trigger)).toEqual(['mid_turn', 'boundary'])
  })

  it('a batch never settled is uncertain at the turn end; a Stop the provider confirmed holds it; one still queued stays for the orchestrator', async () => {
    const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'native_background', interrupt: true })
    w.register()
    const sent = await w.steer('in flight')
    w.controller.providerOwned(w.offers[0]!.batch.token)
    const held = await w.steer('confirmed unread')
    w.controller.held(w.offers[1]!.batch.token)
    w.turn.asking = true
    const waiting = await w.steer('never offered')
    w.controller.close()
    expect(w.state(sent.id)).toBe('uncertain')
    expect(w.state(held.id)).toBe('held')
    expect(w.state(waiting.id)).toBe('queued')
    expect(w.waits.at(-1)).toBeUndefined()
  })

  it('an offer that throws is a refusal: the batch is queued again', async () => {
    const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'native_background', interrupt: true })
    w.register(() => { throw new Error('process gone') })
    const item = await w.steer('x')
    expect(w.state(item.id)).toBe('queued')
  })
})

describe('a boundary and a Send now never answer a person or cut into a compaction', () => {
  it('a boundary offers nothing while a person is asked or the context compacts', async () => {
    const w = world({ humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true })
    w.register((batch, trigger) => { if (trigger === 'boundary') w.controller.providerOwned(batch.token) })
    // A command runs: the steer waits for it.
    w.turn.tools = [TOOL_A]
    const item = await w.steer('use pnpm')
    expect(w.offers).toEqual([])
    // An approval is still open when the provider's turn ends: the steer waits.
    w.turn.asking = true
    expect(await w.controller.atBoundary()).toBe(false)
    expect(w.offers).toEqual([])
    expect(w.state(item.id)).toBe('queued')
    w.turn.asking = false
    w.controller.setCompacting(true)
    expect(await w.controller.atBoundary()).toBe(false)
    expect(w.offers).toEqual([])
    w.controller.setCompacting(false)
    expect(await w.controller.atBoundary()).toBe(true)
    expect(w.offers.map((offer) => offer.trigger)).toEqual(['boundary'])
    expect(w.state(item.id)).toBe('provider_owned')
  })

  it("a boundary batch can no longer go ahead once a person is asked or a compaction starts", async () => {
    const w = world({ humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: true })
    w.register()
    w.turn.tools = [TOOL_A]
    await w.steer('use pnpm')
    const taken = w.controller.atBoundary()
    await settle()
    const batch = w.offers[0]!.batch
    expect(batch.canProceed()).toBe(true)
    w.turn.asking = true
    expect(batch.canProceed()).toBe(false)
    w.turn.asking = false
    w.controller.setCompacting(true)
    expect(batch.canProceed()).toBe(false)
    w.controller.setCompacting(false)
    expect(batch.canProceed()).toBe(true)
    w.controller.providerOwned(batch.token)
    expect(await taken).toBe(true)
  })

  it('a Send now goes ahead only while what it was clicked to stop still runs, and stays valid until reported read', async () => {
    const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'tool_boundary', interrupt: true })
    w.turn.tools = [TOOL_A]
    w.register((batch, trigger) => { if (trigger === 'mid_turn') w.controller.providerOwned(batch.token) })
    await w.steer('use pnpm')
    // The provider holds it; the wait is the tool.
    expect(w.wait()?.reason).toMatchObject({ kind: 'tool', interruptible: true })
    w.register((batch, trigger) => { if (trigger === 'interrupt') w.controller.providerOwned(batch.token) })
    expect(w.controller.interrupt(w.wait()!.waitRev)).toEqual({ ok: true })
    const click = w.offers.at(-1)!.batch
    expect(click.messages).toEqual([])
    // Its stop is decided later (a stop that failed falls back to an interrupt): checked then.
    expect(click.canProceed()).toBe(true)
    w.turn.tools = [TOOL_B]
    expect(click.canProceed()).toBe(false)
    w.turn.tools = []
    expect(click.canProceed()).toBe(false)
    w.turn.tools = [TOOL_A]
    expect(click.canProceed()).toBe(true)
    w.turn.asking = true
    expect(click.canProceed()).toBe(false)
    w.turn.asking = false
    w.controller.consumed(click.token)
    expect(click.canProceed()).toBe(false)
  })
})

describe('a message the provider works on and has not answered (`taken`)', () => {
  const native: Caps = { humanSteerMode: 'native', agentNoticeDelivery: 'native_background', interrupt: true }

  it('no longer waits, while its fate stays open; one sent after it is not taken with it', async () => {
    const w = world(native)
    w.register((batch) => w.controller.providerOwned(batch.token))
    w.turn.tools = [TOOL_A]
    const first = await w.steer('use pnpm')
    w.controller.taken(w.offers[0]!.batch.token)
    await settle()
    // The provider holds it, and gets to it once the call that runs ends.
    expect(w.wait()).toMatchObject({ messageIds: [first.id], reason: { kind: 'tool' } })
    w.turn.tools = []
    w.controller.wake()
    await settle()
    expect(w.wait()).toBeUndefined()
    expect(w.taken.at(-1)).toEqual([first.id])
    expect(w.consumed).toEqual([])
    expect(w.state(first.id)).toBe('provider_owned')
    const second = await w.steer('and lint')
    expect(w.state(second.id)).toBe('provider_owned')
    expect(w.taken.at(-1)).toEqual([first.id])
    w.controller.consumed(w.offers[0]!.batch.token)
    await settle()
    expect(w.taken.at(-1)).toEqual([])
    expect(w.consumed.map((entry) => entry.ids)).toEqual([[first.id]])
    expect(w.state(second.id)).toBe('provider_owned')
  })

  it('waits again while the context compacts or a person is asked', async () => {
    const w = world(native)
    w.register((batch) => w.controller.providerOwned(batch.token))
    const item = await w.steer('use pnpm')
    w.controller.taken(w.offers[0]!.batch.token)
    await settle()
    w.controller.setCompacting(true)
    await settle()
    expect(w.wait()).toMatchObject({ messageIds: [item.id], reason: { kind: 'compaction' } })
    expect(w.taken.at(-1)).toEqual([])
    w.controller.setCompacting(false)
    await settle()
    expect(w.wait()).toBeUndefined()
    expect(w.taken.at(-1)).toEqual([item.id])
  })

  it.each([['rejected', 'queued'], ['held', 'held'], ['uncertain', 'uncertain']] as const)('%s after it still settles it as %s: it is never lost, and never shown as read', async (report, state) => {
    const w = world(native)
    w.register((batch) => w.controller.providerOwned(batch.token))
    const item = await w.steer('use pnpm')
    const token = w.offers[0]!.batch.token
    w.controller.taken(token)
    await settle()
    w.controller[report](token)
    expect(w.state(item.id)).toBe(state)
    w.controller.close()
    expect(w.taken.at(-1)).toEqual([])
    expect(w.consumed).toEqual([])
  })
})

describe('person-equivalent agent messages', () => {
  it("a person's answer to a question, or an explicitly interrupting owner-bot note, is offered as a person's steer", async () => {
    const w = world({ humanSteerMode: 'cut_on_announce', agentNoticeDelivery: 'tool_boundary', interrupt: true }, {
      isPerson: (item) => !item.origin || item.content.startsWith('answer:')
    })
    w.register()
    w.turn.tools = [TOOL_A]
    await w.steer('answer: yes, deploy', AGENT)
    // Waits for the tool as a person's would, and can be interrupted for.
    expect(w.offers).toEqual([])
    expect(w.wait()?.reason.interruptible).toBe(true)
    expect(w.controller.interrupt(w.wait()!.waitRev)).toEqual({ ok: true })
    expect(w.offers[0]!.batch.person).toBe(true)
  })
})

describe("a bot turn's own notes (`BotTurnSteer`)", () => {
  it('wakes on `onChange`, offers the note, and marks it read once by its token', async () => {
    const listeners = new Set<() => void>()
    let waiting: string | undefined
    const accepted: string[] = []
    const handedBack: string[] = []
    let seq = 0
    const bot: BotTurnSteer = {
      attached: () => {},
      peek: () => waiting,
      take: () => {
        if (!waiting) return undefined
        const text = waiting
        waiting = undefined
        return { text, token: `bot-${++seq}` }
      },
      accepted: (token) => accepted.push(token),
      handedBack: (token) => handedBack.push(token),
      compacted: () => {},
      onChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    }
    const w = world({ humanSteerMode: 'native', agentNoticeDelivery: 'tool_boundary', interrupt: true }, { bot })
    w.register()
    expect(w.offers).toEqual([])
    waiting = 'owner: also check the logs'
    for (const listener of listeners) listener()
    await settle()
    expect(w.offers).toHaveLength(1)
    const batch = w.offers[0]!.batch
    expect(batch.text).toBe('owner: also check the logs')
    expect(batch.person).toBe(false)
    w.controller.consumed(batch.token)
    expect(accepted).toEqual(['bot-1'])
    // Handed back unread (a refusal), it goes back to the bot's engine, never to the thread's queue.
    waiting = 'second'
    for (const listener of listeners) listener()
    await settle()
    w.controller.rejected(w.offers[1]!.batch.token, { until: 'turn_end' })
    expect(handedBack).toEqual(['bot-2'])
    expect(w.queue.list(THREAD)).toEqual([])
    // Closed: the listener is gone.
    w.controller.close()
    expect(listeners.size).toBe(0)
  })
})
