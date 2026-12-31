/**
 * A Group's list too large for one answer on the connection between the app and its service
 * (`MMS_PROTOCOL_MAX_ENVELOPE_BYTES`). The service keeps the one answer it made, and the app reads its JSON text in
 * parts, so what is joined is one state of the Group. An app asks for this with `GROUP_LARGE_REPLIES`; any other is
 * answered as before.
 */
export const GROUP_LARGE_REPLIES = 'groups.large-replies.v1'
export const GROUP_REPLY_PART = 'groups.reply.part'
/** UTF-16 units in one part: at most three bytes each, escaped or not, so a part always fits one answer. */
export const GROUP_REPLY_PART_SIZE = 8 * 1024 * 1024

/** What the service answers instead of a list it keeps: read parts 0 to `parts` - 1, in order. */
export type GroupLargeReply = { largeReply: { id: string; parts: number } }

/** The whole answer: `value` itself, or what its parts make. A part that cannot be read fails it all. */
export async function wholeGroupReply(value: unknown, part: (input: { id: string; n: number }) => Promise<{ part: string }>): Promise<unknown> {
  const held = (value as Partial<GroupLargeReply> | null | undefined)?.largeReply
  if (!held) return value
  let text = ''
  for (let n = 0; n < held.parts; n++) text += (await part({ id: held.id, n })).part
  return JSON.parse(text)
}
