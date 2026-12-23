/**
 * Which release file a Mousse with no desktop app takes, from where, and when it refuses: the rules that keep an
 * unverified, wrong or older build from ever being installed.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { downloadVerified, DownloadError, fetchText } from '../../src/mms/updates/selfInstall/download'
import { allowedUrl, checksumFor, linuxAssetName, newestRelease, releaseFeed } from '../../src/mms/updates/selfInstall/releaseAssets'

const HASH = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)

describe('release files', () => {
  it('names the files the release workflow publishes for each Linux build', () => {
    // As listed on v0.1.5-nightly.20261130.195.
    const v = '0.1.5-nightly.20261130.195'
    expect(linuxAssetName(v, 'cli', 'x64')).toBe(`mousse-cli-${v}-linux-x86_64.AppImage`)
    expect(linuxAssetName(v, 'cli', 'arm64')).toBe(`mousse-cli-${v}-linux-arm64.AppImage`)
    expect(linuxAssetName(v, 'full', 'x64')).toBe(`Mousse-${v}.AppImage`)
    expect(linuxAssetName(v, 'full', 'arm64')).toBe(`Mousse-${v}-arm64.AppImage`)
  })

  it.each([
    ['one line naming the file', `${HASH}  f.AppImage\n${OTHER}  g.AppImage\n`, HASH],
    ['a binary-mode line and CRLF endings', `${HASH.toUpperCase()} *f.AppImage\r\n`, HASH],
    ['no line for it', `${OTHER}  g.AppImage\n`, undefined],
    ['a longer name that starts with it', `${HASH}  f.AppImage.blockmap\n`, undefined],
    ['two lines for it, even with one hash', `${HASH}  f.AppImage\n${HASH}  f.AppImage\n`, undefined],
    ['a short hash', `${HASH.slice(1)}  f.AppImage\n`, undefined],
    ['a path instead of the name', `${HASH}  dist/f.AppImage\n`, undefined]
  ])('takes a checksum only from exactly one line: %s', (_case, sums, expected) => {
    expect(checksumFor(sums, 'f.AppImage')).toBe(expected)
  })

  it('finds the newest release on the channel, never a draft or a release candidate', () => {
    const list = [
      { tag_name: 'v0.1.6-nightly.20261201.1', prerelease: true },
      { tag_name: 'v0.1.7', draft: true },
      { tag_name: 'v0.1.6-rc.1', prerelease: true },
      { tag_name: 'v0.1.5' },
      { tag_name: 'not-a-version' }
    ]
    expect(newestRelease(list, 'stable')).toBe('0.1.5')
    expect(newestRelease(list, 'nightly')).toBe('0.1.6-nightly.20261201.1')
    expect(newestRelease({}, 'stable')).toBeUndefined()
  })

  it('passes over a release without the file this computer needs', () => {
    const mac = (version: string) => `Mousse-${version}-arm64-mac.zip`
    const release = (version: string, files: string[]) => ({ tag_name: `v${version}`, prerelease: true, assets: files.map((name) => ({ name })) })
    const [older, newer] = ['0.1.6-nightly.20261201.1', '0.1.6-nightly.20261202.2']
    const list = [release(newer, [linuxAssetName(newer, 'full', 'x64')]), release(older, [linuxAssetName(older, 'full', 'x64'), mac(older)])]
    expect(newestRelease(list, 'nightly', mac)).toBe(older)
    expect(newestRelease(list, 'nightly', (version) => linuxAssetName(version, 'full', 'x64'))).toBe(newer)
    expect(newestRelease(list, 'nightly', (version) => `Mousse.Setup.${version}.exe`)).toBeUndefined()
  })

  it('downloads over HTTPS only, or plain HTTP from this computer', () => {
    expect(allowedUrl('https://github.com/mousse-agent/mousse/releases/download/v1.0.0/x')).toBe(true)
    expect(allowedUrl('http://127.0.0.1:8080/x')).toBe(true)
    expect(allowedUrl('http://example.com/x')).toBe(false)
    expect(allowedUrl('https://user:pass@example.com/x')).toBe(false)
    expect(allowedUrl('file:///etc/passwd')).toBe(false)
    expect(releaseFeed({}).fileUrl('1.0.0', 'a b')).toBe('https://github.com/mousse-agent/mousse/releases/download/v1.0.0/a%20b')
    expect(() => releaseFeed({ MOUSSE_UPDATE_RELEASES_URL: 'http://example.com' })).toThrow(/https/)
  })
})

describe('a verified download', () => {
  const body = Buffer.from('mousse release bytes '.repeat(5000))
  const sha = createHash('sha256').update(body).digest('hex')
  let server: Server
  let base = ''
  let dir = ''

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === '/file') {
        res.writeHead(200, { 'content-length': body.length })
        res.end(body)
      } else if (req.url === '/redirect-out') {
        res.writeHead(302, { location: 'http://example.com/file' })
        res.end()
      } else if (req.url === '/redirect-in') {
        res.writeHead(302, { location: '/file' })
        res.end()
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    dir = mkdtempSync(join(tmpdir(), 'mousse-download-'))
  })
  afterAll(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the file when its SHA-256 matches, following a redirect on the same host', async () => {
    const destination = join(dir, 'ok')
    const seen: number[] = []
    await downloadVerified({ url: `${base}/redirect-in`, destination, sha256: sha, maxBytes: 1e7, onProgress: (p) => seen.push(p) })
    expect(readFileSync(destination).equals(body)).toBe(true)
    expect(seen.at(-1)).toBe(100)
  })

  it('removes the file and says so when the checksum does not match', async () => {
    const destination = join(dir, 'bad')
    await expect(downloadVerified({ url: `${base}/file`, destination, sha256: OTHER, maxBytes: 1e7 })).rejects.toThrow(/Checksum mismatch/)
    expect(existsSync(destination)).toBe(false)
  })

  it('refuses a file larger than allowed, a redirect off HTTPS, and reports a missing file as missing', async () => {
    await expect(downloadVerified({ url: `${base}/file`, destination: join(dir, 'big'), sha256: sha, maxBytes: 10 })).rejects.toThrow(/larger/)
    expect(existsSync(join(dir, 'big'))).toBe(false)
    await expect(fetchText(`${base}/redirect-out`, 1000)).rejects.toThrow(/only HTTPS/)
    const missing = await fetchText(`${base}/nothing`, 1000).catch((error: unknown) => error)
    expect(missing).toBeInstanceOf(DownloadError)
    expect((missing as DownloadError).missing).toBe(true)
  })
})
