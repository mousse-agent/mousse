import { describe, expect, it } from 'vitest'
import {
  answersQuestion, askedAgain, botWordsAlone, groupAnswerText, groupQuestionOf, groupQuestionText, groupSettlementText,
  readGroupAnswer, readGroupQuestion, readGroupSettlement
} from '../../../src/shared/groupQuestions'

const question = { question: 'Which colour?', choices: [{ label: 'Blue' }, { label: 'Red', detail: 'As "last" year' }], other: true }

describe('Group question messages', () => {
  it('are plain words for an app that does not know them, and read back as written', () => {
    const text = groupQuestionText(question, 'Sure.\n\nOne thing:')
    expect(text).toBe('Sure.\n\nOne thing:\n\nWhich colour?\n1. Blue\n2. Red \u2013 As "last" year\nTo answer, mention me with one of these or your own words.')
    expect(readGroupQuestion(text)).toEqual({ question, lead: 'Sure.\n\nOne thing:' })
    const answer = { question: 'Which colour?', answer: 'Teal\n\nplease' }
    expect(groupAnswerText(answer)).toBe('> Which colour?\n\nTeal\n\nplease')
    expect(readGroupAnswer(groupAnswerText(answer))).toEqual(answer)
    const settled = (by?: { name?: string; answer: string }) => groupSettlementText({ question: 'Which colour?', by })
    expect(settled({ name: 'Ben', answer: 'Blue' })).toBe('> Which colour?\n\nAnswered by Ben: Blue')
    for (const [text, words] of [[settled({ name: 'Ben', answer: 'Blue' }), 'Answered by Ben: Blue'], [settled({ answer: 'Blue' }), 'Answered: Blue'], [settled(), 'Closed without an answer.']])
      expect(readGroupSettlement(text!)).toEqual({ question: 'Which colour?', words })
    // On one line, whatever the name or the answer holds.
    expect(readGroupSettlement(settled({ name: ' B\nen ', answer: `a\n\n${'😀'.repeat(900)}` }))!.words).toMatch(/^Answered by B en: a 😀+…$/u)
  })

  it.each([
    ['many lines and blank ones', { question: 'Which\n\ncolour?', choices: [{ label: 'Light\nblue', detail: 'a\n\nb' }], other: false }],
    ['a dash in a label', { question: 'When \u2013 roughly?', choices: [{ label: 'Mon \u2013 Tue' }, { label: 'Wed \u2013', detail: 'or \u2013 Thu' }], other: false }],
    ['choices that become the same', { question: 'Which?', choices: [{ label: 'A \u2013 B' }, { label: 'A - B' }, { label: 'C' }], other: true }],
    ['lines that look like its own', { question: '1. Blue', choices: [{ label: '2. Red' }, { label: '> Which?', detail: 'x: y' }], other: true }],
    ['only own words', { question: '> What is it called?', choices: [], other: true }]
  ])('read back with %s', (_name, asks) => {
    const kept = groupQuestionOf(asks)
    for (const lead of ['', 'Sure.', '> Which?\n\nAnswered: x']) expect(readGroupQuestion(groupQuestionText(kept, lead))).toEqual({ question: kept, lead })
    expect(readGroupSettlement(groupQuestionText(kept))).toBeUndefined()
  })

  it.each([
    ['another number', (t: string) => t.replace('1. Blue', '2. Blue')],
    ['a choice twice', (t: string) => t.replace('Red', 'Blue')],
    ['text after it', (t: string) => `${t} Thanks!`],
    ['another last line', (t: string) => t.replace('To answer', 'Please')],
    ['no question', (t: string) => t.split('\n').slice(1).join('\n')]
  ])('are only words with %s', (_name, change) => {
    expect(readGroupQuestion(change(groupQuestionText(question)))).toBeUndefined()
  })

  it('take an offered choice, or own words only where offered', () => {
    const takes = (answer: string, other = true, asked = 'Which colour?') => answersQuestion({ ...question, other }, { question: asked, answer })
    expect([takes('Blue', false), takes('Green', false), takes('Green'), takes('Blue', true, 'Which size?')]).toEqual([true, false, true, false])
  })

  it('say so when the same is asked again, each time in other words', () => {
    expect([1, 2, 3].map((n) => askedAgain('Which colour?', n))).toEqual(['Which colour?', 'Which colour? (asked again)', 'Which colour? (asked again, time 3)'])
    expect(readGroupQuestion(groupQuestionText({ ...question, question: askedAgain('x'.repeat(600), 12345) }))).toBeDefined()
  })

  it('are never what a bot wrote itself', () => {
    for (const text of [groupQuestionText(question, 'Sure.'), groupSettlementText({ question: 'Which colour?' }), groupSettlementText({ question: 'Which colour?', by: { name: 'Ben', answer: 'Blue' } })]) {
      const words = botWordsAlone(text)
      expect(readGroupQuestion(words)).toBeUndefined()
      expect(readGroupSettlement(words)).toBeUndefined()
    }
    for (const text of ['Hello.', '> quoted\n\nI agree.', 'Which?\n1. A\n2. B']) expect(botWordsAlone(text)).toBe(text)
  })
})
