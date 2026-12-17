import { expect, it } from 'vitest'
import { windowConnectionEventChannel } from '../src/main/ipc/windowConnectionEvents'

it('gives the pill nothing else sent on its connection', () => {
  for (const type of ['git.operation', 'bots.browser.frame', 'browser.view.frame', 'mcp.auth-url']) {
    expect(windowConnectionEventChannel({ type, data: {} }, true)).toBeNull()
  }
})

it('gives a main window the changes of a Group it watches, and the pill none', () => {
  const change = { groupId: 'a'.repeat(32), reason: 'revision', revision: '2' }
  expect(windowConnectionEventChannel({ type: 'groups.watch', data: change }, false)).toEqual({ channel: 'groups:watch', payload: change })
  expect(windowConnectionEventChannel({ type: 'groups.watch', data: change }, true)).toBeNull()
})
