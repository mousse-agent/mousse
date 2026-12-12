import { useEffect, useRef, useState } from 'react'
import { Segmented } from '../settings/SettingsRow'

type Topic = 'Meetings' | 'Quotes' | 'Contracts'
const examples: Record<Topic, [message: string, reply: string][]> = {
  Meetings: [
    ['List the tasks in these notes. Sam will book the room. Ravi will propose a 10% travel cut on Friday.', 'Sam will book the room. Ravi will cut travel spending by 10% on Friday.'],
    ['Did we agree to cut spending? Check the notes.', 'No. The 10% cut is a proposal. Ravi will present it on Friday.'],
    ['Draft a short email with the corrected tasks.', 'Hi team, Sam will book the room. On Friday, Ravi will walk us through a proposal to cut travel spending by 10%.']
  ],
  Quotes: [
    ['Compare these quotes. A costs 12,400 and takes two weeks. B costs 11,900 and takes four weeks.', 'B costs 500 less. A arrives two weeks sooner.'],
    ['Show me how you worked out the saving.', '12,400 − 11,900 = 500.'],
    ['We need delivery in three weeks. Which one fits?', 'Only A meets the deadline. It costs 500 more than B.']
  ],
  Contracts: [
    ['Explain this clause in plain English. “Either party may terminate with sixty days’ written notice.”', 'Either side can end the agreement by giving 60 days’ notice in writing.'],
    ['Does it say we can send an email?', 'This clause only says “written notice”. It doesn’t say whether email counts.'],
    ['Draft a question for the supplier.', 'Could you confirm whether you accept notice by email and which address we should use?']
  ]
}
const topics = (Object.keys(examples) as Topic[]).map((value) => ({ value, label: value }))
const actions = ['Try message', 'Check the answer', 'Follow up']

/** A local rehearsal. Each turn reveals a fixed exchange without creating a thread or sending anything. */
export function ThreadExample() {
  const [topic, setTopic] = useState<Topic>('Meetings')
  const [sent, setSent] = useState(0)
  const send = useRef<HTMLButtonElement>(null)
  const turns = examples[topic]
  const next = turns[sent]
  useEffect(() => {
    if (sent) send.current?.scrollIntoView?.({ block: 'nearest' })
  }, [sent])

  return (
    <section className="onb-section" aria-label="Sample thread">
      <div className="onb-head">
        <h2 className="onb-title" tabIndex={-1}>Try a conversation</h2>
        <p className="onb-lead">A thread is a conversation about one task. Try the messages below to see how it works. Nothing here is sent.</p>
      </div>
      <Segmented ariaLabel="Example" value={topic} options={topics} onChange={(value) => { setTopic(value); setSent(0) }} />
      <div className="onb-log" role="log" aria-label="Example messages">
        {turns.slice(0, sent).map(([ask, reply]) => (
          <div key={ask} className="onb-turn">
            <p className="onb-question"><strong>You</strong>{ask}</p>
            <p><strong>AI</strong>{reply}</p>
          </div>
        ))}
      </div>
      <div className="onb-composer">
        <p>{next ? next[0] : 'In your own thread, type a task and press Send. Check the answer before you use it.'}</p>
        <button ref={send} type="button" className="settings-btn onb-btn" onClick={() => setSent(next ? sent + 1 : 0)}>
          {next ? actions[sent] : 'Replay'}
        </button>
      </div>
    </section>
  )
}
