import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { BotTaskItem } from '../../src/shared/bots/personal/chat'
import { BotTasksButton, BotTasksList, botTaskEntries, splitBotTasks } from '../../src/renderer/components/bots/BotTasksButton'

const task = (id: string, stage: BotTaskItem['stage'], status: BotTaskItem['status']): BotTaskItem => ({ id, text: `item ${id}`, status, stage })

const mixed = [
  task('i1', 'done', 'completed'),
  task('i2', 'todo', 'pending'),
  task('i3', 'dropped', 'cancelled'),
  task('i4', 'building', 'in_progress'),
  task('i5', 'done', 'completed')
]

it('counts only open items: done and dropped ones do not count', () => {
  const { open, finished } = splitBotTasks(botTaskEntries(mixed))
  expect(open.map((entry) => entry.id)).toEqual(['i2', 'i4'])
  expect(finished.map((entry) => entry.id)).toEqual(['i1', 'i3', 'i5'])
})

it('shows the open count in the header, not done out of total', () => {
  const html = renderToStaticMarkup(createElement(BotTasksButton, { botId: 'b1', tasks: mixed }))
  expect(html).toContain('<span class="bot-header-tasks-count">2</span>')
  expect(html).toContain('title="Checklist · 2 open"')
  expect(html).not.toContain('/5')
})

it('hides the badge when nothing is open', () => {
  const finishedOnly = [task('i1', 'done', 'completed'), task('i2', 'dropped', 'cancelled')]
  expect(renderToStaticMarkup(createElement(BotTasksButton, { botId: 'b1', tasks: finishedOnly }))).toBe('')
  expect(renderToStaticMarkup(createElement(BotTasksButton, { botId: 'b1', tasks: [] }))).toBe('')
})

it('lists open items first and folds finished ones under a closed Done section', () => {
  const html = renderToStaticMarkup(createElement(BotTasksList, { entries: botTaskEntries(mixed) }))
  const doneAt = html.indexOf('<details class="bot-tasks-done">')
  expect(doneAt).toBeGreaterThan(-1)
  expect(html).not.toContain('<details class="bot-tasks-done" open')
  expect(html.indexOf('item i2')).toBeLessThan(doneAt)
  expect(html.indexOf('item i4')).toBeLessThan(doneAt)
  for (const id of ['i1', 'i3', 'i5']) expect(html.indexOf(`item ${id}`)).toBeGreaterThan(doneAt)
  expect(html).toContain('<span class="bot-tasks-done-count">3</span>')
})

it('leaves out the Done section when nothing is finished', () => {
  const html = renderToStaticMarkup(createElement(BotTasksList, { entries: botTaskEntries([task('i1', 'todo', 'pending')]) }))
  expect(html).not.toContain('bot-tasks-done')
})
