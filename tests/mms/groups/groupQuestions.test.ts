import { describe, expect, it } from 'vitest'
import {
  answersQuestion, groupAnswerText, groupMessageWords, groupQuestionText, groupSettlementText,
  readGroupAnswer, readGroupQuestion, readGroupSettlement
} from '../../../src/shared/groupQuestions'

const id = (c: string) => c.repeat(32)
const question = { questionId: id('a'), question: 'Which\ncolour?', choices: [{ label: 'Blue' }, { label: 'Red', detail: 'As "last" year' }], other: true }

describe('Group question messages', () => {
  it('read back as written, and say it all in words for an app that does not know them', () => {
    const text = groupQuestionText(question, 'Sure.\n\nOne thing:')
    expect(readGroupQuestion(text)).toEqual({ question, lead: 'Sure.\n\nOne thing:' })
    expect(groupMessageWords(text)).toBe('Sure.\n\nOne thing:\n\nWhich\ncolour?\n1. Blue\n2. Red: As "last" year\nOr answer in your own words.')
    const answer = { questionId: id('a'), answer: 'Teal\n\nplease', own: true }
    expect(readGroupAnswer(groupAnswerText(answer))).toEqual(answer)
    expect(groupMessageWords(groupAnswerText(answer))).toBe('Teal\n\nplease')
    const settlement = { questionId: id('a'), by: { memberId: id('b'), messageId: id('c'), answer: 'Blue' } }
    expect(readGroupSettlement(groupSettlementText(settlement))).toEqual(settlement)
    expect(readGroupSettlement(groupSettlementText({ questionId: id('a') }))).toEqual({ questionId: id('a') })
    const long = groupSettlementText({ ...settlement, by: { ...settlement.by, answer: '😀'.repeat(900) } })
    expect(Array.from(readGroupSettlement(long)!.by!.answer)).toHaveLength(300)
  })

  it.each([
    ['words that say something else', (t: string) => t.replace('1. Blue', '1. Green')],
    ['text after the mark', (t: string) => `${t} and more`],
    ['a field it does not know', (t: string) => t.replace('"other":true', '"other":true,"x":1')],
    ['a bad id', (t: string) => t.replace(id('a'), 'nope')],
    ['a broken mark', (t: string) => t.slice(0, -1)]
  ])('are plain text with %s', (_name, change) => {
    const text = change(groupQuestionText(question))
    expect(readGroupQuestion(text)).toBeUndefined()
    expect(groupMessageWords(text)).toBe(text)
  })

  it('take an offered choice, or own words only where offered', () => {
    const takes = (answer: string, own: boolean, other = true) => answersQuestion({ ...question, other }, { questionId: id('a'), answer, own })
    expect([takes('Blue', false), takes('Green', false), takes('Green', true), takes('Green', true, false)]).toEqual([true, false, true, false])
  })
})
