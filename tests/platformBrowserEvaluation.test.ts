import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { certifiedInstallDir, certifiedMetadataPath } from '../src/browser-worker/binary/resolver'
import { createEvaluationRuntime, inspectChromeSource, startEvaluationSite } from './fixtures/browser/evaluation'

function readOnlyTreeSnapshot(root: string): string[] {
  const visit = (directory: string, prefix = ''): string[] => readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    const stat = lstatSync(path)
    const digest = !stat.isDirectory() && name === 'metadata.json'
      ? `:${createHash('sha256').update(readFileSync(path)).digest('hex')}` : ''
    const key = `${prefix}${name}:${stat.isDirectory() ? 'd' : 'f'}:${stat.size}${digest}`
    return stat.isDirectory() ? [key, ...visit(path, `${prefix}${name}/`)] : [key]
  })
  return visit(root).sort()
}

const chrome = inspectChromeSource()

describe.skipIf(!chrome.ok)('Q03 evaluation against the production executor', () => {
  const runtimes: Array<{ close(): Promise<void> }> = []
  let site: Awaited<ReturnType<typeof startEvaluationSite>> | undefined

  afterAll(async () => {
    while (runtimes.length) await runtimes.pop()!.close()
    await site?.close()
  })

  it('uses a unique browser root and does not add files to the sibling core cache', async () => {
    if (!chrome.ok) throw new Error(chrome.message)
    const sourceRoot = realpathSync(chrome.browserRoot)
    const certifiedRoot = realpathSync(certifiedInstallDir(sourceRoot))
    const before = readOnlyTreeSnapshot(certifiedRoot)
    const metadataBefore = readFileSync(certifiedMetadataPath(sourceRoot))
    site = site ?? await startEvaluationSite()
    const runtime = await createEvaluationRuntime()
    runtimes.push(runtime)
    expect(realpathSync(runtime.home).startsWith(sourceRoot)).toBe(false)
    const after = readOnlyTreeSnapshot(certifiedRoot)
    expect(after).toEqual(before)
    expect(readFileSync(certifiedMetadataPath(sourceRoot))).toEqual(metadataBefore)
    expect(chrome.ok && chrome.version).toBeTruthy()
  }, 60_000)
})
