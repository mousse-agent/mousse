import { expect, it } from 'vitest'
import { settleArchiveWork } from '../../../../src/mms/spaces/archive/lifecycle'

it('aborts an archive wait without claiming the still-owned task settled', async () => {
  const controller = new AbortController()
  let release!: () => void,
    settled = false
  const task = new Promise<void>((resolve) => {
      release = () => {
        settled = true
        resolve()
      }
    }),
    waiting = settleArchiveWork([task], controller.signal)
  controller.abort()
  await expect(waiting).rejects.toMatchObject({ code: 'cancelled' })
  expect(settled).toBe(false)
  release()
  await task
  expect(settled).toBe(true)
})
