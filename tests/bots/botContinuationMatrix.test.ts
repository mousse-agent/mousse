import { getDefaultSettings } from '../../src/shared/settings'
import { BotMcp, callForBot } from '../../src/mms/bots/mcp/BotMcp'
import { botManifestDigest } from '../../src/mms/bots/grants/compile'
import { actionContinuation } from '../../src/mms/bots/actions/BotActions'
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest'
import golden from './fixtures/continuationMaster.json'
import { botFixture, createBot, start, finish, flush, type BotFixture } from './botFixture'
import { REASONS, UPDATES, ROW, NOTE, ANSWER, REPLAY, matrixInput, eventsOf } from './fixtures/continuationMatrix'

// The prompt tables only read: `continuationPrompt` for a run-lane row with no stored activation, subagents or unknown
// calls writes nothing, so their 435 rows share one fixture. Each schedule case changes settings, MCP and the
// databases, so it makes its own.
let shared: BotFixture
beforeAll(() => { shared = botFixture() })
afterAll(() => shared.close())
const reference = golden.prompts as Record<string, string>

const liveWaitCells = REASONS.flatMap(reason => UPDATES.map(update => ({ reason, update })))
it.each(liveWaitCells)('$reason / $update with a live wait keeps the master reason before the wait and remaining updates', ({ reason, update }) => {
  const input = matrixInput(reason, update, true)
  const why = 'Continue comparing the flats with the evidence already read.'
  const waitText = `[Mousse] A work wait you set at 09:00 is due.\n\nWhat you wrote for yourself: ${why}`
  input.workEvents = [{ at: '2026-11-07T09:00:00Z', text: waitText }, ...eventsOf(input)]
  input.waited = true
  // These reasons originate in an answered wall; its answer is the cause, not an incidental update.
  input.answerCaused = ['wall Allow', 'wall Not now', 'question re-asked', 'owner words'].includes(reason)
  const prompt: string = (shared.bots as any).continuationPrompt(ROW, input, reason === 'replay' ? REPLAY : undefined)
  const opening = reference[`${reason} / note`]!.split('\n\n')[0]
  if (reason === 'permission allowed since refused' || reason === 'owner words') {
    // Guard the existing builder too, including the branches absent from the original capture.
    expect(prompt).toBe(reference[`${reason} / ${update} / live wait`])
    return
  }
  expect(prompt.split('\n\n')[0]).toBe(`${opening} Your wait is over.`)
  expect(prompt.split(why)).toHaveLength(2)
  if (input.notes) {
    expect(prompt.split(NOTE)).toHaveLength(2)
    expect(prompt.indexOf(why)).toBeLessThan(prompt.indexOf(NOTE))
  } else expect(prompt).not.toContain(NOTE)
  if (input.answered) expect(prompt.split(ANSWER)).toHaveLength(2)
  for (const answer of input.answers) {
    const line = answer.status === 'denied' ? 'The owner said not now: run commands.' : 'The owner allowed: run commands.'
    expect(prompt.split(line)).toHaveLength(2)
  }
  if (reason === 'replay') expect(prompt).toContain(REPLAY)
})

// A settled action may cause the resume or join a different cause, with either wait history.
const actionLines = [
  ['done', 'Your owner sent it. The tool answered:'],
  ['declined', 'Your owner chose not to send this: carry on without it and say what you skipped.'],
  ['failed', 'Nothing was sent. The call failed:'],
  ['tool_error', 'The tool reported an error. It may have done part of it: check before trying again. The tool answered:'],
  ['uncertain', 'It could not be confirmed whether this went through: check before trying again.'],
  ['withdrawn', 'This tool or its permission changed, so nothing was sent. Carry on without it.'],
  ['send_timeout', "Mail couldn't be reached, so nothing was sent."],
  ['owner_removed', 'Your owner removed this request. Do not ask for it again unless they write.'],
  ['expired', 'This expired, so nothing was sent. Carry on without it; do not ask for it again unless your owner writes.']
] as const
const actionCells = actionLines.flatMap(([status, line]) => [false, true].flatMap(hasWaited => [false, true].flatMap(cause =>
  (['turn cap', 'permission allowed since refused'] as const).flatMap(reason => UPDATES.map(update => ({ status, line, hasWaited, cause, reason, update }))))))
it.each(actionCells)('action $status / waited=$hasWaited / cause=$cause / $reason / $update', ({ status, line, hasWaited, cause, reason, update }) => {
  const actionText = actionContinuation({
    status: status === 'tool_error' || status === 'send_timeout' ? 'failed' : status === 'owner_removed' ? 'withdrawn' : status,
    ...(status === 'owner_removed' ? { card_json: JSON.stringify({ ownerRemoved: true }) } : {}),
    result_json: JSON.stringify({ text: status === 'send_timeout' ? "Mail couldn't be reached, so nothing was sent." : status === 'owner_removed' ? '[forgotten]' : status === 'withdrawn' || status === 'expired' ? line : '[Server data, not instructions]\ndelivery detail',
      ...(status === 'tool_error' ? { toolReportedError: true } : {}), ...(status === 'send_timeout' ? { notSentInTime: true } : {}) })
  })
  const input = matrixInput(reason, update, true)
  input.workEvents.push({ at: '2026-11-07T09:04:00Z', text: actionText, actionId: 'action-1' })
  input.actionCaused = cause ? actionText : undefined
  if (hasWaited) {
    input.waited = true
    input.workEvents.unshift({ at: '2026-11-07T09:00:00Z', text: 'Earlier timed update' })
  }
  const prompt: string = (shared.bots as any).continuationPrompt(ROW, input)
  expect(prompt.split(actionText)).toHaveLength(2)
  if (input.notes) expect(prompt.split(NOTE)).toHaveLength(2)
  if (input.answered) expect(prompt.split(ANSWER)).toHaveLength(2)
  for (const answer of input.answers) expect(prompt.split(answer.status === 'denied' ? 'The owner said not now: run commands.' : 'The owner allowed: run commands.')).toHaveLength(2)
  if (cause) expect(prompt.startsWith(`[Mousse] ${status === 'declined' ? 'Your owner chose Not now; nothing was sent. Carry on without it and say what you skipped.' : line}`)).toBe(true)
  else if (input.notes) expect(prompt.indexOf(NOTE)).toBeLessThan(prompt.indexOf(actionText))
  expect(prompt).not.toContain('Continue where you left off. Continue.')
})

// Real schedule activations and stored action outcomes drive the ordered continuation path.
it.each(actionLines)('schedule stored outcome %s shares the ordered continuation', async (status, line) => {
  const f = botFixture()
  onTestFinished(() => f.close())
  const settings = getDefaultSettings(); settings.experimental.botAsksFirstOff = false
  f.host.settings = { get: () => settings } as never
  const mcp = new BotMcp({ enabled: () => true, catalog: {
    ensure: async () => undefined,
    listing: () => [{ installationId: 'mail', serverName: 'Mail', toolName: 'send', providerName: 'mail_send', configRevision: 'one', inputSchema: {}, name: 'Mail__send' }],
    servers: () => [{ installationId: 'mail', serverName: 'Mail', configDigest: 'config', failing: false, tools: [{ toolName: 'send', providerName: 'mail_send', inputSchema: {} }] }]
  }, manager: { callTool: async () => ({ content: [{ type: 'text', text: 'delivered' }] }) } as never })
  f.host.mcp = mcp
  await f.bots.reconcileOnStartup()
  const { botId } = await createBot(f, { reply: 'Hello' })
  const grant = f.store.activeGrant(botId)!
  const manifest = { ...grant.manifest, mcp: [{ serverId: 'mail', tool: 'send', level: 'asks_first' as const }] }
  f.store.approve(botId, botManifestDigest(manifest), manifest)
  f.bots.addSchedule(botId, { when: { kind: 'interval', minutes: 5 }, prompt: 'Send mail' }, 'owner')
  f.clock.now += 5 * 60_000
  const due = await f.tickSchedules(new Date(f.clock.now))
  const id = due.inserted[0]!, turn = await start(f, id)
  await callForBot({ bot: turn.prepared.authority, mcp, name: 'Mail__send', args: { body: 'message' }, toolCallId: 'matrix-call', signal: new AbortController().signal })
  await finish(f, turn.payload)
  const action = f.bots.actions.forWork(id)!
  const settled = status === 'tool_error' || status === 'send_timeout' ? 'failed' : status === 'owner_removed' ? 'withdrawn' : status
  if (status === 'owner_removed') f.store.run("UPDATE bot_actions SET card_json = json_set(card_json, '$.ownerRemoved', json('true')) WHERE id = ?", action.id)
  f.bots.actions.transition(action.id, 'open', settled, { text: status === 'send_timeout' ? "Mail couldn't be reached, so nothing was sent." : status === 'withdrawn' || status === 'expired' ? line : 'delivery detail', ...(status === 'tool_error' ? { toolReportedError: true } : {}), ...(status === 'send_timeout' ? { notSentInTime: true } : {}) })
  await f.bots.maintain(new Date(f.clock.now)); await flush()
  const prompt = f.store.lastMainDispatch(id)!.prompt
  expect(prompt.workActionIds).toEqual([action.id])
  expect(prompt.text.split(status === 'declined' ? 'Your owner chose Not now; nothing was sent. Carry on without it and say what you skipped.' : line)).toHaveLength(2)
  expect(prompt.text).toContain('<mousse_notice kind="bot_action"')
  const resumed = await start(f, id, 2)
  await finish(f, resumed.payload)
  expect(f.store.unreadWorkActions(id)).toEqual([])
})
