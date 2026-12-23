/**
 * Native browser tabs keep Electron's own User-Agent (docs/plans/native-browser.md, "Native tabs keep Electron's own
 * User-Agent"): Google refuses its sign-in to a plain Chrome identity in this app and accepts Electron's. Nothing in the
 * main process overrides it for the app or for a tab's session.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const MAIN = join(__dirname, '../src/main')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sources(path)
    return /\.(ts|tsx|mts|cts|js|mjs)$/.test(name) ? [path] : []
  })
}

describe("the native browser's User-Agent", () => {
  it('is never overridden in the main process, app-wide or for a session or tab', () => {
    const offenders = sources(MAIN).filter((path) => /userAgentFallback|setUserAgent\s*\(|\.userAgent\s*=|reducedChromeUserAgent/.test(readFileSync(path, 'utf8')))
    expect(offenders.map((path) => path.slice(MAIN.length + 1))).toEqual([])
  })
})
