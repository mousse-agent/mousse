import type { GroupMessage, GroupMessagePage, GroupMessagesEvent } from '../../../src/shared/groupMessages'

type Channel = { groupId: string; channelId: string }
/** When message 0 was written. Each number after it is a second later. */
export const WRITTEN = 1_790_000_000_000
const latest = (numbers: string[], floor = '0') => numbers.reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a), floor)

/** A message as the Group's client gives it. Its number says what is not given: its ID, when it was written, its clock. */
export const wireMessage = (given: Partial<GroupMessage> & { sequence: string }): GroupMessage => {
  const at = WRITTEN + Number(BigInt(given.sequence) % 1_000_000n) * 1000
  return {
    messageId: BigInt(given.sequence).toString(16).padStart(32, '0'), clock: given.sequence, memberId: 'b'.repeat(32), created: at, committed: at,
    text: 'Message ' + given.sequence, version: '0', ...given
  }
}
/** A page of a list: the newest one, or the one that was asked for with `asked`. Without `floor` nothing was removed yet. */
export function wirePage(channel: Channel, messages: GroupMessage[], more: Partial<GroupMessagePage> = {}, asked: { before?: string } = {}): GroupMessagePage {
  const head = more.head ?? latest(messages.map((m) => m.sequence), more.floor)
  return {
    groupId: channel.groupId, channelId: channel.channelId, clock: latest(messages.map((m) => m.clock), head), head,
    from: more.older && messages.length ? messages[0].sequence : String(BigInt(more.floor ?? '0') + 1n),
    to: asked.before === undefined ? head : String(BigInt(asked.before) - 1n), messages, ...more
  }
}
/** New or changed messages told live. */
export const wireEvent = ({ groupId, channelId }: Channel, ...messages: GroupMessage[]): Extract<GroupMessagesEvent, { reason: 'messages' }> => {
  const clock = latest(messages.map((m) => m.clock))
  return { groupId, channelId, reason: 'messages', place: 'at-' + clock, clock, messages }
}
