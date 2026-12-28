import { expect, it, vi } from 'vitest'
import { PhoneReviews } from '../../../src/mms/groups/runtime/phoneReviews'
import { phoneAuthority, phoneJournal } from '../../../src/mms/groups/runtime/phoneAuthority'
import { newId, type NodeId } from '../../../src/shared/net'

const groupId = 'a'.repeat(32)
const input = { groupId, channelId: 'b'.repeat(32), mousseBotId: 'bot', about: 'Original',
  snapshotId: 'c'.repeat(64), skills: ['plan'], abilities: [] }

function setup() {
  const node = newId('node') as NodeId
  const auth = phoneAuthority({ node, starter: node, user: 'owner', fullControl: true }, () => ({
    node, user: 'owner', kind: 'phone', computer: 'computer', profileId: 'profile', device: 'phone',
    pairing: 'pair', period: 'a'.repeat(32), login: 'login', memberId: 'member', stay: 'stay', signer: 'key', groupId
  }), false)
  const watch = new AbortController()
  const call = vi.fn().mockResolvedValue({ state: 'confirm_on_computer', expires: Date.now() + 600000 })
  const confirm = vi.fn().mockResolvedValue({ state: 'added', botId: 'f'.repeat(32) })
  const local = { auth, journal: phoneJournal(auth, call), lifetime: watch.signal, confirm }
  const sheet = { phone: 'Phone', botName: 'Pip', input: structuredClone(input),
    skills: [{ id: 'plan', name: 'Plan', version: '1', text: 'Original text' }] }
  const reviews = new PhoneReviews()
  const list = () => reviews.handlers['groups.phone.review.list']!({})
  const yes = reviews.handlers['groups.phone.review.confirm']!
  const end = reviews.handlers['groups.phone.review.end']!
  return { reviews, list, yes, end, watch, local, sheet, call, confirm }
}

it('queues nothing when the local review cannot account for every selected skill or the exact input', async () => {
  const { reviews, sheet, local, list, call } = setup()
  const skill = sheet.skills[0]!
  for (const skills of [[], [skill, skill], [{ ...skill, id: 'other' }], [{ ...skill, version: '' }],
    [{ ...skill, name: ' ' }], [{ ...skill, text: '' }]]) {
    await expect(reviews.offer(local, 'one', { ...sheet, skills })).rejects.toMatchObject({ code: 'not_available' })
  }
  const changed = { ...input, opId: 'different' }
  await expect(reviews.offer(local, 'one', { ...sheet, input: changed })).rejects.toMatchObject({ code: 'not_available' })
  expect(call).not.toHaveBeenCalled()
  expect((await list()).requests).toEqual([])
})

it('binds local consent to the reserved sheet and admits the original copy once', async () => {
  const { reviews, sheet, local, list, yes, confirm, call } = setup()
  await reviews.offer(local, 'one', sheet)
  const [shown] = (await list()).requests
  const { reviewId, digest } = shown!
  expect(call.mock.calls[0]![1].digest).toBe(digest)
  sheet.input.about = 'changed'
  shown!.skills[0]!.text = 'changed'
  await expect(yes({ groupId, reviewId, digest: '0'.repeat(64) })).rejects.toThrow()
  expect(confirm).not.toHaveBeenCalled()
  await Promise.all([yes({ groupId, reviewId, digest }), yes({ groupId, reviewId, digest })])
  expect(confirm).toHaveBeenCalledTimes(1)
  expect(confirm.mock.calls[0]![0]).toMatchObject({ input, skills: [{ text: 'Original text' }] })
})

it('closes immediately on watch replacement and withholds a late receipt', async () => {
  const { reviews, sheet, local, list, yes, watch, confirm, end } = setup()
  await reviews.offer(local, 'one', sheet)
  const { reviewId, digest } = (await list()).requests[0]!
  confirm.mockImplementationOnce(async () => {
    watch.abort()
    return { state: 'added', botId: 'd'.repeat(32) }
  })
  await expect(yes({ groupId, reviewId, digest })).rejects.toThrow()
  expect((await list()).requests).toEqual([])
  await expect(end({ groupId, reviewId })).rejects.toThrow()
})

it('keeps decline uncertain after a failed write and reconciles without retrying admission', async () => {
  const { reviews, sheet, local, list, end, confirm, call } = setup()
  await reviews.offer(local, 'one', sheet)
  const { reviewId } = (await list()).requests[0]!
  call.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce({ state: 'refused', reason: 'declined' })
  expect(await end({ groupId, reviewId })).toEqual({ state: 'unknown' })
  expect((await list()).requests[0]!.now).toEqual({ state: 'refused', code: 'not_confirmed' })
  expect(confirm).not.toHaveBeenCalled()
})
