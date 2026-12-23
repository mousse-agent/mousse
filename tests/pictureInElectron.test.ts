/**
 * Mousse's service runs inside Electron, which has the system's glib loaded beside the one Sharp brings. Without a
 * display, the first picture there ended the service with a segmentation fault (#3797). The other picture tests run in
 * plain Node, where only Sharp's glib is loaded and nothing fails. The crash needs a new glib on the system (2.84 does
 * not crash, 2.88 does): on an older one the first case passes without the fix too.
 */
import { execFile } from 'node:child_process'
import electron from 'electron'
import { describe, expect, it } from 'vitest'
import { crashChild } from './support/build'

async function pictureInElectron(...args: string[]): Promise<unknown> {
  const entry = await crashChild('tests/fixtures/pictureInElectron.ts', { format: 'esm', packages: 'external' })
  return new Promise((resolve, reject) => {
    execFile(electron as unknown as string, [entry, ...args], {
      env: { ...process.env, DISPLAY: undefined, WAYLAND_DISPLAY: undefined, ELECTRON_RUN_AS_NODE: '1' }, timeout: 60_000
    }, (error, stdout, stderr) =>
      error ? reject(new Error(`Electron ended with ${error.signal ?? error.code}: ${stderr}`)) : resolve(JSON.parse(stdout)))
  })
}

describe.skipIf(process.platform !== 'linux')('a picture inside Electron on Linux without a display', () => {
  it('has its colour read and is drawn smaller', async () => {
    expect(await pictureInElectron()).toEqual({ insideElectron: true, colour: '#ce23f6', thumbnail: [1, 1], fitted: [1, 1] })
  }, 90_000)

  it('is left as it is, and the process goes on, when the system GObject can not be started first', async () => {
    expect(await pictureInElectron('no-koffi')).toEqual({ insideElectron: true, colour: null, thumbnail: null, fitted: null })
  }, 90_000)
})
