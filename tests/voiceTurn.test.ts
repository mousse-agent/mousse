import { expect, it } from 'vitest'
import { QUIET, VOICE_TURN_TABLE, VoiceTurn, voiceTurnChange, voiceTurnState, type VoiceTurnEvent, type VoiceTurnFacts, type VoiceTurnState } from '../src/renderer/voice/voiceTurn'

/** Every event, with two utterances that can overlap and both answers to whether a reply is still owed. */
const EVENTS: VoiceTurnEvent[] = [
  { type: 'hear' }, { type: 'unhear' }, { type: 'no-words' }, { type: 'some-words' }, { type: 'late' }, { type: 'sound' }, { type: 'stop' }, { type: 'card-open' }, { type: 'ended' }, { type: 'stalled' },
  ...['a', 'b'].flatMap((id): VoiceTurnEvent[] => [
    { type: 'pause', id }, { type: 'nothing', id }, { type: 'words', id }, { type: 'saved', id }, { type: 'stop', id },
    { type: 'refused', id, awaiting: true }, { type: 'refused', id, awaiting: false }
  ]),
  { type: 'quiet', awaiting: true }, { type: 'quiet', awaiting: false },
  { type: 'card-closed', awaiting: true }, { type: 'card-closed', awaiting: false }
]

it('makes exactly the changes in the table: none it does not list, and every one it lists', () => {
  const keyOf = (facts: VoiceTurnFacts) => JSON.stringify({ ...facts, utterances: [...facts.utterances].sort() })
  const seen = new Set([keyOf(QUIET)])
  const open = [QUIET]
  const found = new Set<string>()
  while (open.length) {
    const facts = open.pop()!
    for (const event of EVENTS) {
      const after = voiceTurnChange(facts, event)
      if (!after) continue
      found.add(`${voiceTurnState(facts)} ${event.type} ${voiceTurnState(after)}`)
      if (seen.has(keyOf(after))) continue
      seen.add(keyOf(after))
      open.push(after)
    }
  }
  const listed = Object.entries(VOICE_TURN_TABLE).flatMap(([from, events]) =>
    Object.entries(events).flatMap(([type, outcomes]) => outcomes.map((to) => `${from} ${type} ${to}`)))
  expect([...found].sort()).toEqual(listed.sort())
})

const hear: VoiceTurnEvent = { type: 'hear' }
const pause: VoiceTurnEvent = { type: 'pause', id: 'a' }
const words: VoiceTurnEvent = { type: 'words', id: 'a' }
const saved: VoiceTurnEvent = { type: 'saved', id: 'a' }
const nothing: VoiceTurnEvent = { type: 'nothing', id: 'a' }
const sound: VoiceTurnEvent = { type: 'sound' }
const card: VoiceTurnEvent = { type: 'card-open' }

it.each<[string, VoiceTurnEvent[], VoiceTurnState[]]>([
  ['words, saved and answered', [hear, pause, words, saved, sound, { type: 'quiet', awaiting: false }],
    ['hearing', 'deciding', 'sending', 'waiting', 'speaking', 'listening']],
  ['an "okay" while an answer is awaited', [hear, pause, words, saved, hear, pause, nothing],
    ['hearing', 'deciding', 'sending', 'waiting', 'hearing', 'deciding', 'waiting']],
  ['refused words', [hear, pause, words, { type: 'refused', id: 'a', awaiting: false }], ['hearing', 'deciding', 'sending', 'listening']],
  ['noise over a reply', [sound, hear, pause, nothing], ['speaking', 'held', 'held', 'speaking']],
  ['noise that goes on over a reply', [sound, hear, { type: 'no-words' }, pause, nothing], ['speaking', 'held', 'hearing', 'deciding', 'speaking']],
  ['words after a while of noise over a reply', [sound, hear, { type: 'no-words' }, { type: 'some-words' }, pause, words], ['speaking', 'held', 'hearing', 'held', 'held', 'sending']],
  ['words over a reply that speech to text was late with', [sound, hear, pause, { type: 'late' }, words], ['speaking', 'held', 'held', 'deciding', 'sending']],
  ['real words over a reply', [sound, hear, pause, words], ['speaking', 'held', 'held', 'sending']],
  ['a bare stop over a reply', [sound, hear, pause, { type: 'stop', id: 'a' }], ['speaking', 'held', 'held', 'listening']],
  ['a card while an answer is awaited, then answered on screen', [hear, pause, words, saved, card, { type: 'card-closed', awaiting: true }],
    ['hearing', 'deciding', 'sending', 'waiting', 'needs-you', 'waiting']],
  ['words said while a card is open', [card, hear, pause, words, saved], ['needs-you', 'hearing', 'deciding', 'sending', 'needs-you']],
  ['a card over a reply, then speech over what still plays', [sound, card, hear, pause, nothing], ['speaking', 'needs-you', 'held', 'held', 'needs-you']],
  ['an answer that will not come soon', [hear, pause, words, saved, { type: 'stalled' }, sound], ['hearing', 'deciding', 'sending', 'waiting', 'listening', 'speaking']]
])('goes through its states in order: %s', (_name, events, states) => {
  const turn = new VoiceTurn()
  expect(events.map((event) => {
    expect(turn.apply(event)).toBe(true)
    return turn.state
  })).toEqual(states)
})

it.each<[string, VoiceTurnEvent[], VoiceTurnEvent]>([
  ['a sound of the old reply after new words are on their way', [sound, hear, pause, words], sound],
  ['words saved twice', [hear, pause, words, saved], saved],
  ['words sent twice', [hear, pause, words], words],
  ['noise that would take back words already on their way', [hear, pause, words], nothing],
  ['the end of a turn nobody waits for', [], { type: 'ended' }],
  ['a card closed that was not open', [hear], { type: 'card-closed', awaiting: false }]
])('refuses, and changes nothing: %s', (_name, before, event) => {
  const turn = new VoiceTurn()
  for (const step of before) expect(turn.apply(step)).toBe(true)
  const { state } = turn
  expect(turn.apply(event)).toBe(false)
  expect(turn.state).toBe(state)
})
