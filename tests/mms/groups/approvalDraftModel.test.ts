import { expect, it, vi } from 'vitest'
import type { TitleModelListing } from '../../../src/shared/settings'
import type { OneShotRequest } from '../../../src/mms/harness/gateway'
import { approvalDraftModel } from '../../../src/mms/groups/runtime/approvalDraftModel'

function fixture() {
  const stop = new AbortController()
  const row: TitleModelListing = { state: 'held', route: 'codex:direct' }
  const input = {
    selection: { instanceId: 'pinned', model: 'chosen', extra: 'private configuration' },
    question: 'When is lunch?', notes: ['Lunch at noon.'], still: () => true,
    chat: ['private history'], profile: 'owner profile'
  }
  const oneShot = vi.fn(async (_request: OneShotRequest) => ({ text: 'At noon.' }))
  const draft = approvalDraftModel({
    titleListing: () => ({ entries: [
      { instanceId: 'other', driver: 'codex', label: 'Other', models: [
        { id: 'chosen', label: 'Chosen', state: 'held', route: 'codex:direct' }
      ] },
      { instanceId: 'pinned', driver: 'codex', label: 'Pinned', models: [
        { id: 'chosen', label: 'Chosen', ...row }, { id: 'default', label: 'Default', ...row }
      ] }
    ] }),
    oneShot
  })
  return { run: () => draft(input, stop.signal), stop, input, row, oneShot }
}

it.each(['authority', 'model', 'route', 'abort'])('drops a late answer after a change to %s', async change => {
  const { run, input, stop, row, oneShot } = fixture()
  let finish!: (result: { text: string }) => void
  oneShot.mockImplementationOnce(() => new Promise<{ text: string }>(resolve => { finish = resolve }))
  const pending = run()
  expect(oneShot).toHaveBeenCalledOnce()
  if (change === 'authority') input.still = () => false
  if (change === 'model') input.selection.model = 'different'
  if (change === 'route') row.route = 'pi:direct'
  if (change === 'abort') stop.abort()
  finish({ text: 'Stale answer' })
  expect(await pending).toBe('not_found')
  if (change !== 'route') expect(await run()).toBe('not_found')
  expect(oneShot).toHaveBeenCalledOnce()
})

it('never resolves a default alias into a different model', async () => {
  const { run, input, oneShot } = fixture()
  input.selection.model = 'default'
  expect(await run()).toBe('not_found')
  expect(oneShot).not.toHaveBeenCalled()
})

it.each([
  { state: 'best_effort' }, { route: undefined }, { route: 'cursor:sdk' },
  { route: 'opencode:sealed' }, { runsAs: 'another-model' }
])('never sends the notes on an unverified or substituted route %j', async patch => {
  const { run, row, oneShot } = fixture()
  Object.assign(row, patch)
  expect(await run()).toBe('not_found')
  expect(oneShot).not.toHaveBeenCalled()
})

it('starts fresh after a provider failure and sends only the approved input once per request', async () => {
  const { run, oneShot, input, stop } = fixture()
  oneShot.mockRejectedValueOnce(new Error('provider echoed private text'))
  expect(await run()).toBe('not_found')
  expect(oneShot).toHaveBeenCalledOnce()
  expect(await run()).toEqual({ text: 'At noon.', files: [] })
  expect(oneShot).toHaveBeenCalledTimes(2)
  const [first, second] = oneShot.mock.calls.map(([request]) => request)
  expect(second.system).not.toBe(first.system)
  expect(second.system).not.toContain(input.profile)
  expect(second.system).not.toContain(input.chat[0])
  expect(second).toEqual({
    selection: { instanceId: 'pinned', model: 'chosen' }, purpose: 'title', op: 'group_reply',
    system: expect.any(String), prompt: JSON.stringify({ question: input.question, notes: input.notes }),
    maxChars: 8001, signal: stop.signal
  })
})

it('never offers missing, hidden or truncated words for approval', async () => {
  const { run, input, oneShot } = fixture()
  for (const text of ['NOT_FOUND', '  ', 'hidden\u202e', 'x'.repeat(4001)]) {
    oneShot.mockResolvedValueOnce({ text })
    expect(await run()).toBe('not_found')
  }
  input.notes = []
  expect(await run()).toBe('not_found')
  expect(oneShot).toHaveBeenCalledTimes(4)
})

it('accepts drafts past 4,000 characters and lifts maxChars only when uncapped is true', async () => {
  const { input, oneShot } = fixture()
  const longText = 'x'.repeat(4001)
  oneShot.mockResolvedValueOnce({ text: longText })
  const draft = approvalDraftModel({
    titleListing: () => ({ entries: [
      { instanceId: 'pinned', driver: 'codex', label: 'Pinned', models: [
        { id: 'chosen', label: 'Chosen', state: 'held', route: 'codex:direct' }
      ] }
    ] }),
    oneShot
  })
  expect(await draft({ ...input, uncapped: true }, new AbortController().signal)).toEqual({ text: longText, files: [] })
  expect(oneShot.mock.calls[0]![0].maxChars).toBe(32_769)
})
