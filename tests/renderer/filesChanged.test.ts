// @vitest-environment jsdom
/**
 * What this window asks the service to watch, and when its views are told to read again.
 *
 * A view relies on: its folder is named once however many views show it; nothing is named while the window is hidden or
 * once the view is gone; and whatever may have been missed (before the watch was up, while hidden, while the connection
 * was down) is read again once.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { followFolder, forgetFollowedFolders, searchedFolders } from '../../src/renderer/lib/filesChanged'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { qualifyId } from '../../src/shared/threadRef'
import type { FilesChangedEvent, FollowedFolder } from '../../src/shared/types'

const initial = useAppStore.getState()
const follow = vi.fn(async (_folders: FollowedFolder[]) => undefined)
let changed: (event: FilesChangedEvent) => void
let reconnected: () => void
let hidden = false
const settle = () => new Promise((done) => setTimeout(done, 60))
const named = () => follow.mock.lastCall?.[0]
const show = (visible: boolean) => { hidden = !visible; document.dispatchEvent(new Event('visibilitychange')) }

beforeEach(() => {
  hidden = false
  follow.mockClear()
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  useAppStore.setState({ profileReady: true })
  ;(window as unknown as { mousse: unknown }).mousse = {
    fs: { follow, onChanged: (listener: typeof changed) => { changed = listener; return () => undefined } },
    app: { onWindowReconnected: (listener: typeof reconnected) => { reconnected = listener; return () => undefined } }
  }
})

afterEach(() => {
  forgetFollowedFolders()
  Reflect.deleteProperty(document, 'hidden')
  useAppStore.setState(initial, true)
})

it('names a folder once with all its views want of it, and drops it with the last of them', async () => {
  const stopCard = followFolder({ threadId: 't', files: false }, () => undefined)
  const stopTree = followFolder({ threadId: 't', files: true }, () => undefined)
  await settle()
  expect(named()).toEqual([{ threadId: 't', files: true }])
  stopTree()
  await settle()
  expect(named()).toEqual([{ threadId: 't', files: false }])
  stopCard()
  await settle()
  expect(named()).toEqual([])
})

it('tells a view everything changed once its folder is watched, then only what the service says about it', async () => {
  const told: string[] = []
  followFolder({ threadId: 't', files: true }, (kinds) => told.push([...kinds].join('+')))
  await settle()
  expect(told).toEqual(['files+git+search'])
  changed({ threadId: 't', projectId: 'p', changed: ['git'] })
  changed({ threadId: 'other', projectId: 'p', changed: ['files'] })
  expect(told).toEqual(['files+git+search', 'git'])
})

it('tells a search in a thread of another computer once, when that thread works in its project folder', async () => {
  const [threadId, projectId] = [qualifyId('nod_0123456789abcdefghjkmnpqrs', 't'), qualifyId('nod_0123456789abcdefghjkmnpqrs', 'p')]
  const told = vi.fn()
  for (const folder of searchedFolders(threadId, projectId)) followFolder(folder, told)
  await settle()
  told.mockClear()
  changed({ threadId, projectId, changed: ['files'] })
  expect(told).toHaveBeenCalledOnce()
})

it('watches nothing while the window is hidden, and reads everything again when it shows', async () => {
  const told = vi.fn()
  followFolder({ projectId: 'p', files: true }, told)
  await settle()
  told.mockClear()
  show(false)
  await settle()
  expect(named()).toEqual([])
  expect(told).not.toHaveBeenCalled()
  show(true)
  await settle()
  expect(named()).toEqual([{ projectId: 'p', files: true }])
  expect(told).toHaveBeenCalledTimes(1)
})

it('looks at its folders again and reads them once when the window comes back to the front', async () => {
  const told = vi.fn()
  followFolder({ threadId: 't', files: true }, told)
  await settle()
  expect(follow.mock.lastCall).toEqual([[{ threadId: 't', files: true }], false])
  follow.mockClear()
  told.mockClear()
  // As it comes back from being hidden: it shows, gets focus and has its connection back.
  show(true)
  window.dispatchEvent(new Event('focus'))
  reconnected()
  await settle()
  expect(follow.mock.calls).toEqual([[[{ threadId: 't', files: true }], true]])
  expect(told).toHaveBeenCalledTimes(1)
})

it('names its folders again and reads them after a reconnect, those of another computer too', async () => {
  const [here, there] = [vi.fn(), vi.fn()]
  followFolder({ threadId: 't', files: true }, here)
  followFolder({ threadId: qualifyId('nod_0123456789abcdefghjkmnpqrs', 't'), files: true }, there)
  await settle()
  // Another computer's thread is told of on its own stream: this computer has no folder to watch for it.
  expect(named()).toEqual([{ threadId: 't', files: true }])
  for (const each of [follow, here, there]) each.mockClear()
  reconnected()
  await settle()
  expect(named()).toEqual([{ threadId: 't', files: true }])
  expect(here).toHaveBeenCalledTimes(1)
  expect(there).toHaveBeenCalledTimes(1)
})
