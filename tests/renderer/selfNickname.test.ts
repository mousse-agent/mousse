// @vitest-environment jsdom
/**
 * This computer's nickname as the window shows it (`readSelfNickname`): when two reads overlap, the answer of the
 * later one stays, whichever arrives last.
 */
import { afterEach, expect, it } from 'vitest'
import { readSelfNickname } from '../../src/renderer/lib/deviceNicknames'
import { useAppStore } from '../../src/renderer/stores/appStore'

afterEach(() => useAppStore.setState({ selfNickname: undefined }))

it('keeps the later read’s name when an earlier read answers last', async () => {
  const answers: Array<(value: unknown) => void> = []
  ;(window as unknown as { mousse: unknown }).mousse = {
    platformRequest: { request: () => new Promise((resolve) => answers.push(resolve)) }
  }
  const older = readSelfNickname()
  const newer = readSelfNickname()
  answers[1]!({ self: 'Home PC', nodes: {} })
  await newer
  answers[0]!({ nodes: {} })
  await older
  expect(useAppStore.getState().selfNickname).toBe('Home PC')
})
