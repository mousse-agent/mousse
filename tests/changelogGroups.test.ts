/**
 * What the app's changelog says by build: a build without Groups (`VITE_MOUSSE_GROUPS_PREVIEW`) names them nowhere and
 * keeps every other line, also one that only uses the word; a build with them has CHANGELOG.md in full.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { buildChangelog } from '../scripts/changelog.mjs'

/** A line of CHANGELOG.md, and what a build without Groups shows of it: all of it, nothing, or other words. */
const UNRELEASED: [line: string, without: string | null][] = [
  ['A new message in a Group now shows a notification on your computer.', null],
  ['Groups from your other devices now show their real names.', null],
  ['Bots in a Group now show their own picture in lists.', null],
  ['The + beside Groups is now Create or Join.', null],
  ['With Group by status on, the open thread now leaves Working as soon as its work ends.', 'With Group by status on, the open thread now leaves Working as soon as its work ends.'],
  ['Group by status moved into the thread filter menu.', 'Group by status moved into the thread filter menu.'],
  ['Agent notes fold behind the turn summary and group into one row.', 'Agent notes fold behind the turn summary and group into one row.'],
  ['The local agent group chats are gone. Groups and your bots stay as they are.', 'The local agent group chats are gone. Your bots stay as they are.'],
  ['Messages in the corner no longer cover Stop, in threads, bot chats and Groups, where they could stay.', 'Messages in the corner no longer cover Stop, in threads and bot chats, where they could stay.'],
  ['Typing in a bot or Group chat no longer jumps the messages.', 'Typing in a bot chat no longer jumps the messages.']
]

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'changelog-groups-'))
  writeFileSync(join(root, 'CHANGELOG.md'), [
    '# Changelog', '', '## Unreleased', '', ...UNRELEASED.map(([line]) => `- ${line}`), '',
    '## 0.2.0 (2026-12-04)', '', '- Create a Group on your own server.', '',
    '## 0.1.0 (2026-08-11)', '', '- The sidebar can group threads by status.', '- A Group can be left.', ''
  ].join('\n'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const build = (groups: boolean) => buildChangelog({ root, version: '0.3.0', today: '2026-12-27', groups, git: () => { throw new Error('no history') } })

it('leaves Groups out of a build without them, and a version that had nothing else', () => {
  expect(build(false)).toEqual([
    { version: '0.3.0', date: '2026-12-27', items: UNRELEASED.flatMap(([, without]) => without ?? []) },
    { version: '0.1.0', date: '2026-08-11', items: ['The sidebar can group threads by status.'] }
  ])
})

it('has every line as written in a build with them', () => {
  const file = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  const shown = build(true)
  expect(shown.map((release) => release.version)).toEqual(['0.3.0', '0.2.0', '0.1.0'])
  expect(shown.flatMap((release) => release.items)).toEqual(file.split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2)))
})
