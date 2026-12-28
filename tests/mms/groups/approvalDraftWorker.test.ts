import { expect, it, vi } from 'vitest'
import { approvalDraftWorker } from '../../../src/mms/groups/runtime/approvalDraftWorker'

function fixture() {
  const session = new AbortController()
  const binding = new AbortController()
  const choice = { instanceId: 'provider', model: 'first' }
  const route = vi.fn(() => choice)
  const model = vi.fn<Parameters<typeof approvalDraftWorker>[1]>(async () => ({ text: 'private answer', files: [] }))
  const selected = {
    question: 'question', notes: ['excerpt'], localBotId: 'local',
    lifetime: AbortSignal.any([session.signal, binding.signal]),
    still: vi.fn(() => true), recheck: vi.fn(async () => {})
  }
  const source = vi.fn(async () => selected)
  const run = approvalDraftWorker(route, model)
  const supply = vi.fn<Parameters<typeof run>[1]['supply']>(async () => {})
  const start = (id = 'one') => run(id, { signal: session.signal, source, supply })
  return { start, session, binding, choice, route, model, selected, source, supply }
}

it('coalesces simultaneous notices and fences the supply even after it enters the queue', async () => {
  const f = fixture()
  await Promise.all([f.start(), f.start()])
  expect(f.route).toHaveBeenCalledWith('local')
  expect(f.source).toHaveBeenCalledTimes(1)
  expect(f.model).toHaveBeenCalledTimes(1)
  expect(f.selected.recheck).toHaveBeenCalledTimes(1)
  expect(f.supply).toHaveBeenCalledTimes(1)
  const [answer, guard] = f.supply.mock.calls[0]
  expect(answer).toEqual({ text: 'private answer', files: [] })
  expect(guard()).toBe(true)
  f.choice.model = 'second'
  expect(guard()).toBe(false)
  f.choice.model = 'first'
  expect(guard()).toBe(false)
})

it.each(['session', 'binding', 'model', 'notes'] as const)('discards late drafts after a change to %s', async change => {
  const f = fixture()
  f.model.mockImplementationOnce(async () => {
    if (change === 'model') f.choice.model = 'second'
    else if (change === 'notes') f.selected.still.mockReturnValue(false)
    else f[change].abort()
    return { text: 'late', files: [] }
  })
  await f.start()
  expect(f.supply).not.toHaveBeenCalled()
})

it('never offers words after a failed authority recheck or exposes the error', async () => {
  const f = fixture()
  f.selected.recheck.mockRejectedValueOnce(new Error('secret excerpt'))
  await f.start()
  expect(f.supply).toHaveBeenCalledWith({ text: '', files: [], nothing: 'failed' }, expect.any(Function))
})

it('skips a model without notes and never retries a lost acknowledgement', async () => {
  const f = fixture()
  f.selected.notes = []
  f.supply.mockRejectedValueOnce(new Error('lost'))
  await f.start()
  expect(f.model).not.toHaveBeenCalled()
  expect(f.supply).toHaveBeenCalledTimes(1)
  expect(f.supply.mock.calls[0][0].nothing).toBe('not_found')
  f.selected.notes = ['new']
  await f.start('next')
  expect(f.model).toHaveBeenCalledTimes(1)
  expect(f.supply.mock.calls[1][0].text).toBe('private answer')
})
