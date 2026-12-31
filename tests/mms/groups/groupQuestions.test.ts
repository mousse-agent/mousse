import { describe, expect, it } from 'vitest'
import { groupQuestionText, readGroupQuestion, readGroupSettlement } from '../../../src/shared/groupQuestions'

const question = { question: 'Which colour?', choices: [{ label: 'Blue' }, { label: 'Red', detail: 'As "last" year' }], other: true }
/** As a bot posted it, word for word. */
const ASKED = 'Which colour?\n1. Blue\n2. Red\n   As "last" year\nTo answer, mention me with one of these or your own words.'

describe('questions bots asked a Group', () => {
  it('are read back from its history, with what was said before them', () => {
    expect(groupQuestionText(question)).toBe(ASKED)
    expect(readGroupQuestion(ASKED)).toEqual({ question, lead: '' })
    expect(readGroupQuestion(`Sure.\n\nOne thing:\n\n${ASKED}`)).toEqual({ question, lead: 'Sure.\n\nOne thing:' })
  })

  it.each([
    ['labels that differ only in a dash', { question: 'When \u2013 roughly?', choices: [{ label: 'A \u2013 B', detail: 'or \u2013 C' }, { label: 'A - B', detail: '3. D' }], other: false }],
    ['five choices, each with a detail', { question: 'Which?', choices: ['A', 'B', 'C', 'D', 'E'].map((label) => ({ label, detail: `1. ${label}` })), other: true }],
    ['lines that look like its own', { question: '1. Blue', choices: [{ label: '2. Red' }, { label: '> Which?', detail: 'x: y' }], other: true }],
    ['only own words', { question: '> What is it called?', choices: [], other: true }],
    ['words saying it was asked again', { question: `${'x'.repeat(600)} (question 1000000000)`, choices: [], other: true }],
    // Far above the old caps of 5 choices, 40 and 120 characters a line, and 640 for the question.
    ['many long choices', {
      question: `${'q'.repeat(5_000)}?`,
      choices: Array.from({ length: 60 }, (_, i) => ({ label: `${i} ${'l'.repeat(500)}`, detail: `${'d'.repeat(2_000)} ${i}` })),
      other: true
    }]
  ])('are read back with %s', (_name, asks) => {
    for (const lead of ['', 'Sure.', '> Which?\n\nAnswered: x']) expect(readGroupQuestion(groupQuestionText(asks, lead))).toEqual({ question: asks, lead })
    expect(readGroupSettlement(groupQuestionText(asks))).toBeUndefined()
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
    expect(readGroupQuestion(change(ASKED))).toBeUndefined()
  })

  it('are followed by whose answer counted, or that none did', () => {
    for (const words of ['Answered by Ben: Blue', 'Answered: Blue', 'Closed without an answer.'])
      expect(readGroupSettlement(`> Which colour?\n\n${words}`)).toEqual({ question: 'Which colour?', words })
    const long = `${'w'.repeat(5_000)}?`
    expect(readGroupSettlement(`> ${long}\n\nAnswered: Blue`)).toEqual({ question: long, words: 'Answered: Blue' })
    for (const text of ['Hello.', '> quoted\n\nI agree.', '> Which colour?', 'Which colour?\n\nAnswered: Blue', '> > Which colour?\nand\n\nAnswered: Blue', '> Which colour?\n\nAnswered by Ben: Blue\nand more'])
      expect(readGroupSettlement(text)).toBeUndefined()
  })
})
