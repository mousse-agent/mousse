// @vitest-environment jsdom
import { expect, it } from 'vitest'
import {
  READING_POSITION_LIMIT,
  noteReadingPosition,
  readingPositionOf,
} from '../../src/renderer/chat/components/agent-elements/thread-reading-position'
import { useAppStore } from '../../src/renderer/stores/appStore'

it('keeps the reading positions of the most recently read threads, and forgets them all on a profile switch', () => {
  useAppStore.setState({ profileId: 'first' })
  noteReadingPosition('kept', { pinned: false, turnKey: 'turn-3', offset: -40 })
  for (let index = 0; index < READING_POSITION_LIMIT; index++) noteReadingPosition(`thread-${index}`, { pinned: true })
  // The oldest one goes first; one read again is kept as the newest.
  expect(readingPositionOf('kept')).toBeNull()
  noteReadingPosition('thread-0', { pinned: false, turnKey: 'turn-1', offset: 12 })
  noteReadingPosition('overflow', { pinned: true })
  expect(readingPositionOf('thread-0')).toEqual({ pinned: false, turnKey: 'turn-1', offset: 12 })
  expect(readingPositionOf('thread-1')).toBeNull()

  useAppStore.setState({ profileId: 'second' })
  expect(readingPositionOf('thread-0')).toBeNull()
  expect(readingPositionOf('overflow')).toBeNull()
})
