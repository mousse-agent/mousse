/**
 * A picture copied as an image is pasted as its original when the clipboard has it (src/main/clipboardOriginalImage.ts):
 * the file the clipboard names, or the JPEG bytes beside the bitmap, byte for byte. A bitmap alone has no original;
 * the composer writes it as lossless WebP (src/renderer/lib/pastedBitmap.ts), which a real Chromium canvas keeps
 * pixel for pixel in less space than the PNG. A real Electron app and the real system clipboard, put back after.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'
import { OFF_THE_DESKTOP } from '../support/offTheDesktop'

type Found = { name: string; type: string; sha256: string } | null

it('reads a copied picture\'s own file and JPEG bytes from the real clipboard, and WebP at quality 1 keeps every pixel', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-clipboard-original-'))
  let child: ChildProcess | undefined
  try {
    await build({ entryPoints: [resolve('tests/fixtures/clipboard-original/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_CLIPBOARD_ORIGINAL_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    const code = await new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(code, output).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as {
      jpeg: string; file: Found; jpegBytes: Found; bitmap: Found
      webp: { type: string; pngBytes: number; webpBytes: number; samePixels: boolean }
    }
    expect(evidence.file).toEqual({ name: 'IMG 2041.jpg', type: 'image/jpeg', sha256: evidence.jpeg })
    expect(evidence.jpegBytes).toEqual({ name: '', type: 'image/jpeg', sha256: evidence.jpeg })
    expect(evidence.bitmap).toBeNull()
    expect(evidence.webp.type).toBe('image/webp')
    expect(evidence.webp.samePixels).toBe(true)
    expect(evidence.webp.webpBytes).toBeLessThan(evidence.webp.pngBytes * 0.9)
  } finally {
    if (child && child.exitCode === null) child.kill()
    rmSync(directory, { recursive: true, force: true })
  }
}, 60000)
