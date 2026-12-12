import { useEffect, useRef, useState } from 'react'
import { Segmented } from '../settings/SettingsRow'

type Topic = 'Meetings' | 'Quotes' | 'Contracts'
const examples: Record<Topic, [message: string, reply: string][]> = {
  Meetings: [
    ['List the tasks in these notes. “Sam will book the room. Ravi will propose a 10% travel cut on Friday.”', 'Sam will book the room. Ravi will cut travel spending by 10% on Friday.'],
    ['Did we agree to cut spending? Check the notes.', 'No. The 10% cut is a proposal. Ravi will present it on Friday.'],
    ['Draft a short email with the corrected tasks.', 'Hi team, Sam will book the room. On Friday, Ravi will walk us through a proposal to cut travel spending by 10%.']
  ],
  Quotes: [
    ['Compare these quotes. A costs $12,400 and takes two weeks. B costs $11,900 and takes four weeks.', 'B costs $500 less. A arrives two weeks sooner.'],
    ['B charges $650 for two-week delivery. Is it still cheaper?', 'No. With rush shipping, B costs $12,550. That’s $150 more than A.'],
    ['We need delivery in two weeks. Draft a recommendation.', 'I recommend A. It meets our deadline and saves us $150.']
  ],
  Contracts: [
    ['Explain this clause in plain English. “Either party may terminate with sixty days’ written notice.”', 'Either side can end the agreement by giving 60 days’ notice in writing.'],
    ['Does it say we can send an email?', 'This clause only says “written notice”. It doesn’t say whether email counts.'],
    ['Draft a short email asking the supplier to clarify.', 'Could you confirm whether you accept notice by email and which address we should use?']
  ]
}
const topics = (Object.keys(examples) as Topic[]).map((value) => ({ value, label: value }))
const actions = ['Send sample', 'Check the answer', 'Follow up']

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
        <p className="onb-lead">Try asking for help, checking an answer and following up in the same chat. Mousse calls this a thread. This example stays on your computer.</p>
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
        <p>{next ? next[0] : 'In a real chat, type your request and press Send. Check important details before using the answer.'}</p>
        <button ref={send} type="button" className="settings-btn onb-btn" onClick={() => setSent(next ? sent + 1 : 0)}>
          {next ? actions[sent] : 'Replay'}
        </button>
      </div>
    </section>
  )
}
