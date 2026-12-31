/**
 * What this computer learns of reporting lines from the owner's others. Inputs: one that is away, too old or refuses, an
 * answer that comes after another sign-in or pairing, a Group that is not hosted, and a change said while one is asked.
 */
import { beforeEach, expect, it, vi } from 'vitest'
import { ReportingElsewhere, type ReportingElsewhereDeps } from '../../../src/mms/groups/reporting/ReportingElsewhere'

type Reply = Awaited<ReturnType<ReportingElsewhereDeps['call']>>
const SAID = { seats: [], held: [] }
let state: { account: string | undefined; pairing: string; space: string | undefined }
let call: ReturnType<typeof vi.fn<ReportingElsewhereDeps['call']>>
let learned: ReturnType<typeof vi.fn<ReportingElsewhereDeps['learned']>>
let elsewhere: ReportingElsewhere
beforeEach(() => {
  state = { account: 'me', pairing: 'p1', space: 'space' }
  call = vi.fn<ReportingElsewhereDeps['call']>(async () => ({ ok: true, result: SAID }) as Reply)
  learned = vi.fn<ReportingElsewhereDeps['learned']>()
  elsewhere = new ReportingElsewhere({
    learned, call, groups: () => ['group'], account: () => state.account, computers: () => ['studio', 'stranger'],
    paired: (node) => (node === 'stranger' ? undefined : { device: 'dev-' + node, pairing: state.pairing }),
    spaceOf: () => state.space
  })
})

it('asks each computer of the same Mousse ID once, and again when it says that something changed', async () => {
  await elsewhere.refresh()
  await elsewhere.refresh()
  expect(call.mock.calls.map(([node, , params]) => [node, params])).toEqual([['studio', { spaceId: 'space' }]])
  expect(learned.mock.calls).toEqual([['me', 'group', 'dev-studio', SAID]])
  await elsewhere.refresh('studio')
  await elsewhere.refresh('stranger')
  expect(call).toHaveBeenCalledTimes(2)
})

it('learns nothing from one that is away, older or refuses, and asks it again', async () => {
  call.mockRejectedValueOnce(new Error('offline'))
  call.mockResolvedValueOnce({ ok: false, error: { code: 'not_available', message: '' } } as Reply)
  await elsewhere.refresh()
  await elsewhere.refresh()
  expect(learned).not.toHaveBeenCalled()
  await elsewhere.refresh()
  expect(learned).toHaveBeenCalledTimes(1)
})

it.each([{ account: 'other' }, { account: undefined }, { pairing: 'p2' }])('drops an answer that comes after %j', async (now) => {
  call.mockImplementationOnce(async () => (Object.assign(state, now), { ok: true, result: SAID }) as Reply)
  await elsewhere.refresh()
  expect(learned).not.toHaveBeenCalled()
})

it('never lets an earlier answer land on a later one', async () => {
  let answer!: (reply: Reply) => void
  call.mockImplementationOnce(() => new Promise<Reply>((resolve) => (answer = resolve)))
  const first = elsewhere.refresh('studio')
  const second = elsewhere.refresh('studio')
  await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1))
  answer({ ok: true, result: { seats: [], held: ['old'] } } as Reply)
  await Promise.all([first, second])
  expect(learned.mock.calls.map(([, , , said]) => said)).toEqual([{ seats: [], held: ['old'] }, SAID])
})
