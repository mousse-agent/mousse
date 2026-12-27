import { readGroupQuestion, readGroupSettlement, type GroupQuestion } from '../../../shared/groupQuestions'
import type { GroupPage } from '../../../shared/groups'

type Message = GroupPage['messages'][number]
/** What the channel says of the questions bots asked in it, by the message that asks. Only the bot that asked settled its question. */
export type GroupQuestions = {
  /** What the bot said became of each: whose answer counted, or that none did. */
  settled: ReadonlyMap<string, string>
  /** The messages that say so, which their question shows instead. */
  told: ReadonlySet<string>
}

export function groupQuestionsOf(messages: readonly Message[]): GroupQuestions {
  const settled = new Map<string, string>()
  const told = new Set<string>()
  /** The last message in which each bot asked these words: a bot that lost what it asked may have asked them again. */
  const askedIn = new Map<string, Map<string, string>>()
  for (const { botId, messageId, text } of messages) {
    if (!botId) continue
    const question = readGroupQuestion(text)?.question.question
    if (question) {
      const earlier = askedIn.get(question)?.get(botId)
      // An answer went to the later one.
      if (earlier && !settled.has(earlier)) settled.set(earlier, 'Asked again below.')
      askedIn.set(question, new Map(askedIn.get(question)).set(botId, messageId))
    }
    const settlement = readGroupSettlement(text)
    const asks = settlement && askedIn.get(settlement.question)?.get(botId)
    if (!asks) continue
    told.add(messageId)
    if (!settled.has(asks)) settled.set(asks, settlement.words)
  }
  return { settled, told }
}

/** A question a bot asked in a Group channel, in the bot's own message: its choices and what became of it, to read. */
export function GroupQuestionCard({ question, botName, settlement }: {
  question: GroupQuestion
  botName: string
  /** The bot's word on whose answer counted, or that none did. */
  settlement?: string
}) {
  return (
    <section className="group-question" aria-label={`Question from ${botName}`} data-status={settlement ? 'answered' : 'open'}>
      <p className="bot-needs-you-words group-message-text" dir="auto">{question.question}</p>
      {!!question.choices.length && (
        <ul className="group-question-choices">
          {question.choices.map(({ label, detail }) => (
            <li key={label} dir="auto">
              {label}
              {detail && <span>{detail}</span>}
            </li>
          ))}
        </ul>
      )}
      {settlement && <p className="bot-question-settled" role="status">{settlement}</p>}
    </section>
  )
}
