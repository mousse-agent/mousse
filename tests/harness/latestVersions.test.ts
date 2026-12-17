import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LatestVersionCache, type LatestVersionSource } from '../../src/mms/harness/latest'

const homes: string[] = []
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-latest-'))
  homes.push(dir)
  return dir
}

const claude: LatestVersionSource = { kind: 'npm', package: '@anthropic-ai/claude-code' }
const codex: LatestVersionSource = { kind: 'npm', package: '@openai/codex' }

function registry(versions: Record<string, unknown>) {
  const urls: string[] = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    urls.push(url)
    const name = decodeURIComponent(url.replace('https://registry.npmjs.org/', '').replace(/\/latest$/, ''))
    if (!(name in versions)) return new Response('not found', { status: 404 })
    return new Response(JSON.stringify(versions[name]), { status: 200 })
  })
  return { fetchImpl: fetchImpl as unknown as typeof fetch, urls, calls: fetchImpl }
}

describe('latest published versions', () => {
  it('survives a restart through its file, and a damaged file reads as empty', async () => {
    const dir = home()
    const now = Date.parse('2026-10-26T00:00:00Z')
    const { fetchImpl, calls } = registry({ '@anthropic-ai/claude-code': { version: '2.2.0' } })
    await new LatestVersionCache(dir, { fetchImpl, now: () => now }).refresh(claude)
    const stored = JSON.parse(readFileSync(join(dir, 'harness', 'latest-versions.json'), 'utf8'))
    expect(stored).toEqual({ version: 1, entries: { '@anthropic-ai/claude-code': { version: '2.2.0', checkedAt: new Date(now).toISOString() } } })

    const reopened = new LatestVersionCache(dir, { fetchImpl, now: () => now + 1_000 })
    expect(reopened.get(claude)).toBe('2.2.0')
    expect(await reopened.refresh(claude)).toBe(false)
    expect(calls).toHaveBeenCalledTimes(1)

    writeFileSync(join(dir, 'harness', 'latest-versions.json'), '{ not json')
    const damaged = new LatestVersionCache(dir, { fetchImpl })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(damaged.get(claude)).toBeUndefined()
    writeFileSync(join(dir, 'harness', 'latest-versions.json'), JSON.stringify({ version: 1, entries: { '@openai/codex': { version: 7 }, '@anthropic-ai/claude-code': { version: '2.3.0', checkedAt: 'x' } } }))
    expect(new LatestVersionCache(dir, { fetchImpl }).get(codex)).toBeUndefined()
    expect(new LatestVersionCache(dir, { fetchImpl }).get(claude)).toBe('2.3.0')
  })
})
