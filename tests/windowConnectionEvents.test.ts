import { expect, it } from 'vitest'
import { windowConnectionEventChannel } from '../src/main/ipc/windowConnectionEvents'
import { SPEECH_REMOTE_PROGRESS_EVENT } from '../src/shared/speechRelay'

const clip = { requestId: 'sr_1', data: { type: 'audio', index: 0, data: 'AAAA' } }

it('gives the pill the audio of a remote speech call, so its voice chat can play replies read on another computer', () => {
  expect(windowConnectionEventChannel({ type: SPEECH_REMOTE_PROGRESS_EVENT, data: clip }, true))
    .toEqual({ channel: 'speech:remoteProgress', payload: clip })
})

it('gives the pill nothing else sent on its connection', () => {
  for (const type of ['git.operation', 'bots.browser.frame', 'browser.view.frame', 'mcp.auth-url']) {
    expect(windowConnectionEventChannel({ type, data: {} }, true)).toBeNull()
  }
})

it('gives a main window its own events as before', () => {
  expect(windowConnectionEventChannel({ type: SPEECH_REMOTE_PROGRESS_EVENT, data: clip }, false))
    .toEqual({ channel: 'speech:remoteProgress', payload: clip })
  expect(windowConnectionEventChannel({ type: 'git.operation', data: { event: 'line' } }, false))
    .toEqual({ channel: 'git:operation', payload: 'line' })
  expect(windowConnectionEventChannel({ type: 'bots.browser.frame', data: 1 }, false)).toEqual({ channel: 'bots:browserFrame', payload: 1 })
  expect(windowConnectionEventChannel({ type: 'browser.view.frame', data: 2 }, false)).toEqual({ channel: 'browser:viewFrame', payload: 2 })
  expect(windowConnectionEventChannel({ type: 'toString', data: 3 }, false)).toBeNull()
})

it('gives a main window the changes of a Group it watches, and the pill none', () => {
  const change = { groupId: 'a'.repeat(32), reason: 'revision', revision: '2' }
  expect(windowConnectionEventChannel({ type: 'groups.watch', data: change }, false)).toEqual({ channel: 'groups:watch', payload: change })
  expect(windowConnectionEventChannel({ type: 'groups.watch', data: change }, true)).toBeNull()
})
