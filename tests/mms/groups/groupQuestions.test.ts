import { describe, expect, it } from 'vitest'
import {
  answersQuestion, ASKED, askedAs, botWordsAlone, groupAnswerText, groupQuestionOf, groupQuestionText, groupSettlementText,
  readGroupAnswer, readGroupQuestion, readGroupSettlement
} from '../../../src/shared/groupQuestions'

const question = { question: 'Which colour?', choices: [{ label: 'Blue' }, { label: 'Red', detail: 'As "last" year' }], other: true }

describe('Group question messages', () => {
  it('are plain words for an app that does not know them, and read back as written', () => {
    const text = groupQuestionText(question, 'Sure.\n\nOne thing:')
    expect(text).toBe('Sure.\n\nOne thing:\n\nWhich colour?\n1. Blue\n2. Red\n   As "last" year\nTo answer, mention me with one of these or your own words.')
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
    ['labels that differ only in a dash', { question: 'When \u2013 roughly?', choices: [{ label: 'A \u2013 B', detail: 'or \u2013 C' }, { label: 'A - B', detail: '3. D' }], other: false }],
    ['five choices, each with a detail', { question: 'Which?', choices: ['A', 'B', 'C', 'D', 'E'].map((label) => ({ label, detail: `1. ${label}` })), other: true }],
    ['lines that look like its own', { question: '1. Blue', choices: [{ label: '2. Red' }, { label: '> Which?', detail: 'x: y' }], other: true }],
    ['only own words', { question: '> What is it called?', choices: [], other: true }]
  ])('read back with %s', (_name, asks) => {
    const kept = groupQuestionOf(asks)
    expect(kept.choices).toHaveLength(asks.choices.length)
    for (const lead of ['', 'Sure.', '> Which?\n\nAnswered: x']) expect(readGroupQuestion(groupQuestionText(kept, lead))).toEqual({ question: kept, lead })
    expect(readGroupSettlement(groupQuestionText(kept))).toBeUndefined()
  })

  it.each([
    ['another number', (t: string) => t.replace('1. Blue', '2. Blue')],
    ['a choice twice', (t: string) => t.replace('Red', 'Blue')],
    ['two details', (t: string) => t.replace('   As', '   Or\n   As')],
    ['a detail before any choice', (t: string) => t.replace('1. Blue', '   Blue\n1. Blue')],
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
    const asked = { count: 0, words: [] as string[] }
    const ask = (words: string) => {
      const as = askedAs(groupQuestionOf({ ...question, question: words }).question, asked.count, (as) => asked.words.includes(as))
      asked.words = [...asked.words, as].slice(-ASKED)
      asked.count++
      return as
    }
    const first = [1, 2, 3].map(() => ask('Which colour?'))
    expect(first).toEqual(['Which colour?', 'Which colour? (asked again)', 'Which colour? (asked again, time 3)'])
    // Also when the bot writes that itself, and once more were asked than are remembered.
    const all = [...first, ...['Which colour? (asked again)', 'Which colour? (question 257)', 'Which colour? (asked again) (question 9)'].map(ask), ...Array.from({ length: 2 * ASKED }, (_, i) => ask(i % 2 ? 'Which colour?' : `Which ${i}?`)), ask('Which colour?')]
    expect(new Set(all).size).toBe(all.length)
    expect(all.at(-1)).toBe(`Which colour? (question ${all.length})`)
    expect(readGroupQuestion(groupQuestionText({ ...question, question: askedAs('x'.repeat(600), 1e9, () => false) }))).toBeDefined()
  })

  it('are never what a bot wrote itself', () => {
    for (const text of [groupQuestionText(question, 'Sure.'), groupSettlementText({ question: 'Which colour?' }), groupSettlementText({ question: 'Which colour?', by: { name: 'Ben', answer: 'Blue' } }), '> > > Which colour?\n\nAnswered by Eve: Red']) {
      const words = botWordsAlone(text)
      expect(readGroupQuestion(words)).toBeUndefined()
      expect(readGroupSettlement(words)).toBeUndefined()
    }
    for (const text of ['Hello.', '> quoted\n\nI agree.', 'Which?\n1. A\n2. B']) expect(botWordsAlone(text)).toBe(text)
  })
})

it('is still read as a question once a forgotten password was taken out of it', () => {
  const cut = (text: string) => text.replaceAll('hunter2', '[removed at your request]').replaceAll('letmein', '[removed at your request]')
  const label = (text: string) => ({ label: cut(text), detail: cut(`${'d'.repeat(110)} hunter2`) })
  const made = groupQuestionOf({
    question: cut(`${'q'.repeat(590)} hunter2`),
    choices: [label('Use this account with hunter2'), label('hunter2'), label('letmein'), { label: 'Neither 🙂' }],
    other: false
  })
  expect(made.choices.map((choice) => choice.label)).toEqual(['Use this account with [removed at your…', '[removed at your request]', 'Neither 🙂'])
  expect(readGroupQuestion(groupQuestionText(made))?.question).toEqual(made)
  // Made again from the bot's record, it is the same question.
  expect(groupQuestionOf(made)).toEqual(made)
})
