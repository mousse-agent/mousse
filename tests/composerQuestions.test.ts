// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ComposerQuestionModal, type QuestionCardHandle } from '../src/renderer/components/ComposerQuestionModal'
import type { ChatImageAttachment, UserQuestion, UserQuestionAnswers, UserQuestionAttachments } from '../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const single: UserQuestion = {
  id: 'scope',
  prompt: 'Which area?',
  options: [
    { id: 'ui', label: 'UI' },
    { id: 'api', label: 'API' }
  ]
}

const multi: UserQuestion = {
  id: 'areas',
  prompt: 'Which areas?',
  allowMultiple: true,
  options: [
    { id: 'ui', label: 'UI' },
    { id: 'api', label: 'API' },
    { id: 'db', label: 'Database' }
  ]
}

const third: UserQuestion = {
  id: 'size',
  prompt: 'How big?',
  options: [
    { id: 's', label: 'Small' },
    { id: 'l', label: 'Large' }
  ]
}

describe('ComposerQuestionModal', () => {
  let root: Root
  let host: HTMLElement
  let submitted: UserQuestionAnswers[]
  let submittedImages: UserQuestionAttachments[]
  let dismissed: number
  let skippedAndSent: number

  beforeEach(() => {
    vi.useFakeTimers()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    submitted = []
    submittedImages = []
    dismissed = 0
    skippedAndSent = 0
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
  })

  let card: { current: QuestionCardHandle | null }
  let submits: boolean[]
  const open = (questions: UserQuestion[], options: { composerHasMessage?: boolean } = {}) => {
    card = { current: null }
    submits = []
    act(() => root.render(createElement(ComposerQuestionModal, {
      pending: { requestId: 'r1', questions },
      onSubmit: (answers, attachments) => {
        submitted.push(answers)
        submittedImages.push(attachments)
      },
      onDismiss: () => { dismissed += 1 },
      ...(options.composerHasMessage ? { onSkipAndSend: () => { skippedAndSent += 1 } } : {}),
      handleRef: card,
      onComposerSubmitsChange: (value) => submits.push(value)
    })))
  }
  const sendFromComposer = (message: string, images: ChatImageAttachment[] = []) => {
    let result: { answers: UserQuestionAnswers; attachments: UserQuestionAttachments } | null = null
    act(() => { result = card.current!.answerWithMessage(message, images) })
    return result
  }
  const prompts = () => [...host.querySelectorAll('.composer-question-prompt')].map((node) => node.textContent)
  const footer = () => [...host.querySelectorAll<HTMLButtonElement>('.composer-question-modal-footer button')]
    .map((button) => button.textContent + (button.disabled ? ' (disabled)' : ''))
  const option = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('.composer-question-option')]
    .find((button) => button.textContent === label)!
  const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((entry) => entry.textContent === label)!
  const dots = () => [...host.querySelectorAll<HTMLButtonElement>('.composer-question-dot')]
  const click = (element: HTMLElement) => act(() => element.click())
  const key = (element: Element, name: string) =>
    act(() => { element.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true })) })

  it('the last open question answered from the composer gives every answer once, each its own', () => {
    open([single, multi, third])
    expect(sendFromComposer('Start with the reader')).toBeNull()
    click(option('Database'))
    expect(submits.at(-1)).toBe(false)
    expect(sendFromComposer('And the API')).toBeNull()
    expect(prompts()).toEqual(['How big?'])
    expect(submits.at(-1)).toBe(true)
    expect(sendFromComposer('Small for now')).toEqual({
      answers: { scope: 'Start with the reader', areas: ['db', 'And the API'], size: 'Small for now' },
      attachments: {}
    })
    // The caller submits those answers; the card does not submit them a second time.
    expect(submitted).toEqual([])
  })

  it('images from the composer answer the shown question, alone or with text, and each question keeps its own', () => {
    const screen = { name: 'screen.png', mimeType: 'image/png', data: 'AAAA' }
    const header = { name: 'header.png', mimeType: 'image/png', data: 'BBBB' }
    open([single, multi, third])
    // An image with no text is an answer: the card moves on and fills the dot.
    expect(sendFromComposer('', [screen])).toBeNull()
    expect(prompts()).toEqual(['Which areas?'])
    expect(dots().map((dot) => dot.className.includes('is-answered'))).toEqual([true, false, false])
    expect(sendFromComposer('The header', [header])).toBeNull()
    expect(sendFromComposer('Small')).toEqual({
      answers: { scope: '', areas: ['The header'], size: 'Small' },
      attachments: { scope: [screen], areas: [header] }
    })
  })

  it('a question named like a built-in object key is unanswered until it gets an answer of its own', () => {
    const constructorQuestion: UserQuestion = { ...single, id: 'constructor' }
    const screen = { name: 'screen.png', mimeType: 'image/png', data: 'AAAA' }
    open([constructorQuestion, third])
    expect(dots().map((dot) => dot.className.includes('is-answered'))).toEqual([false, false])
    expect(sendFromComposer('', [screen])).toBeNull()
    expect(sendFromComposer('Small')).toEqual({ answers: { constructor: '', size: 'Small' }, attachments: { constructor: [screen] } })
  })

  // Refusing ends the workflow, so only its own button does it: no Skip, no Escape, no message of the composer's.
  it('a workflow step is allowed or refused with its two buttons', () => {
    const step: UserQuestion = { id: 'step', prompt: 'Workflow “N” wants to run a script (step s).', options: [{ id: 'allow', label: 'Allow' }, { id: 'refuse', label: 'Refuse' }], workflow: 'allow' }
    open([step], { composerHasMessage: true })
    expect(host.querySelector('[role=dialog]')!.getAttribute('aria-label')).toBe('A workflow waits for you')
    expect(footer()).toEqual(['Refuse', 'Allow'])
    key(host.querySelector('.composer-question-modal')!, 'Escape')
    expect(dismissed).toBe(0)
    click(button('Refuse'))
    click(button('Allow'))
    expect(submitted).toEqual([{ step: 'refuse' }, { step: 'allow' }])
  })

  it('a workflow question takes one of its choices, or typed text when it has none', () => {
    const step: UserQuestion = { id: 'step', prompt: 'Workflow “N” asks (step q): Which?', options: [{ id: '0', label: 'May' }, { id: '1', label: 'June' }], workflow: 'ask' }
    open([step])
    expect([...host.querySelectorAll('.composer-question-option')].map((node) => node.textContent)).toEqual(['May', 'June'])
    click(option('June'))
    click(button('Submit'))
    act(() => root.unmount())
    root = createRoot(host)
    open([{ ...step, options: [] }])
    const field = host.querySelector<HTMLInputElement>('input')!
    expect(document.activeElement).not.toBe(field)
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'July')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    click(button('Submit'))
    expect(submitted).toEqual([{ step: '1' }, { step: 'July' }])
    click(button('Stop workflow'))
    expect(dismissed).toBe(1)
  })
})
