import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PLATFORM_REQUEST_METHODS } from '../../../src/main/ipc/registerGuiIpc'
import { GROUP_CONSENT_METHODS } from '../../../src/shared/groupPermissions'

/**
 * The app passes on only the requests of its own list. One that is missing there works in every test that stands in for the
 * app, and never in the app: the setup card and the settings of work between channels were both lost that way.
 */
const files = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((one) => one.isDirectory() ? files(join(folder, one.name)) : /\.tsx?$/.test(one.name) ? [join(folder, one.name)] : [])

it('the app passes on every Groups request that a window makes', () => {
  const asked = new Set<string>()
  for (const file of files('src/renderer'))
    for (const [, method] of readFileSync(file, 'utf8').matchAll(/\brequest(?:<[^()]*>)?\(\s*'(groups\.[\w.]+)'/g)) asked.add(method!)
  // It finds the requests it is about.
  for (const method of ['groups.setup.list', 'groups.setup.approve', 'groups.creator.end', 'groups.reporting.read']) expect(asked).toContain(method)
  expect([...asked].filter((method) => !PLATFORM_REQUEST_METHODS.has(method))).toEqual([])
})

it('the app passes on every change that needs the system’s check', () => {
  expect([...GROUP_CONSENT_METHODS].filter((method) => !PLATFORM_REQUEST_METHODS.has(method))).toEqual([])
})
