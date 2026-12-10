// @vitest-environment jsdom
/** The panel divider measures the conversation on screen: in Chats, beside a bot's browser, that is the chats pane. */
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { conversationRow } = await import('../../src/renderer/App')

const box = (element: HTMLElement, left: number, width: number) => {
  element.getBoundingClientRect = () => ({ left, width, right: left + width, top: 0, bottom: 0, height: 0, x: left, y: 0, toJSON: () => ({}) })
}

describe('the conversation row', () => {
  it('measures the chats pane when the thread conversation is hidden', () => {
    const row = document.createElement('div')
    const aside = document.createElement('aside'); box(aside, 0, 0)
    const chats = document.createElement('div'); chats.className = 'keep-mounted-pane'; box(chats, 0, 900)
    const main = document.createElement('main'); main.className = 'main-area'; box(main, 900, 440)
    row.append(aside, chats, main)
    expect(conversationRow(aside)).toEqual({ right: 1340, width: 1340, mainWidth: 440 })
  })

  it('measures the thread conversation when it shows', () => {
    const row = document.createElement('div')
    const aside = document.createElement('aside'); box(aside, 0, 700)
    const main = document.createElement('main'); main.className = 'main-area'; box(main, 700, 440)
    row.append(aside, main)
    expect(conversationRow(aside)).toEqual({ right: 1140, width: 1140, mainWidth: 440 })
  })
})
