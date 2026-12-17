/**
 * An agent ticks custom checkboxes, radios, a switch and a file input in Mousse's own Chrome
 * (`fixtures/browser/customControls.ts` on `site/custom-controls.html`): real inputs the page made invisible, laid over
 * the box they draw (`opacity: 0`) or kept 1px and clipped with a label the person clicks. Controls under a modal,
 * `visibility: hidden`, disabled, or 1px with no label stay refused. The sidebar runs the same steps in
 * `attachedFormFixes-electron.test.ts`.
 */
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { browserUploadsFolder } from '../src/mms/browser/uploads'
import type { BrowserSessionRecord } from '../src/shared/browser/types'
import { tickCustomControls, type ControlStep, type ControlStepName } from './fixtures/browser/customControls'
import { CUSTOM_CONTROL_CLAIMS } from './fixtures/browser/customControlClaims'
import { createInProcessBroker, ensureManagedChrome, startFixtureSite, workerRequest } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()

describe.skipIf(!chrome.ok)("an agent ticks custom controls in Mousse's own Chrome", () => {
  let steps: Record<ControlStepName, ControlStep>
  let close: () => Promise<void> = async () => undefined
  const profile = 'profile_custom_controls'

  beforeAll(async () => {
    const site = await startFixtureSite()
    const { broker, roots } = await createInProcessBroker()
    close = async () => { await broker.close(); await site.close() }
    const opened = await broker.call(workerRequest(profile, 'session.open', { url: `${site.origin}/custom-controls.html` }))
    if (!opened.ok) throw new Error(JSON.stringify(opened.error))
    steps = await tickCustomControls((request) => broker.call(request), (method, params) => workerRequest(profile, method, params),
      opened.result as { session: BrowserSessionRecord }, async (sessionId) => {
        const path = join(browserUploadsFolder(roots.artifactRoot, profile, sessionId), 'upload_1', 'avatar.txt')
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, 'avatar')
        return { artifactId: 'upload_1', path, byteLength: 6, displayName: 'avatar.txt', mediaType: 'text/plain' }
      })
  }, 180_000)
  afterAll(() => close())

  it.each(CUSTOM_CONTROL_CLAIMS)('%s', (_claim, check) => check(steps))
})
