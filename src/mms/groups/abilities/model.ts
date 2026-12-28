import type { Harness } from '../../harness/gateway'
import { isGroupMessageText } from '../../../shared/groups'
import type { Slot } from './calendar'

export type GroupModel = {
  instanceId: string
  model: string
  name: string
  about: string
  skills: readonly { text: string }[]
}

/** One invocation, no working directory, provider conversation, session key or personal bot runtime. */
export async function isolatedReply(harness: Pick<Harness, 'oneShot'>, profile: GroupModel,
  question: string, slots: Slot[] | undefined, signal: AbortSignal): Promise<string> {
  const { instanceId, model, name, about, skills } = profile
  if (signal.aborted || !instanceId || !model || !isGroupMessageText(question))
    throw new Error('Group reply unavailable')
  const { text } = await harness.oneShot({
    selection: { instanceId, model }, op: 'group_reply', purpose: 'title',
    system: [
      'Answer this Group question briefly. You have no tools or other conversations.',
      name, about, ...skills.map(skill => skill.text)
    ].join('\n'),
    prompt: JSON.stringify({
      question,
      availability: slots?.map(({ start, end, state }) => ({
        start: new Date(start).toISOString(), end: new Date(end).toISOString(), state
      }))
    }),
    maxChars: 4000, signal
  })
  if (signal.aborted || !isGroupMessageText(text)) throw new Error('Group reply unavailable')
  return text
}
