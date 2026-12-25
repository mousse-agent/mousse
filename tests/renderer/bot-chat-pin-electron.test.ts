/**
 * A bot chat at its end in a real Chromium window, with the app's CSS: a worker's approvals read after the chat opened
 * show below it and take some of its height, and the newest reply stays in view; so does a reply that grows after it
 * was drawn. A fold the reader opens at the end opens where they are. A reader who scrolled up stays where they are when the approvals change.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { build, type Plugin } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'
import { build as viteBuild } from 'vite'
import { OFF_THE_DESKTOP } from '../support/offTheDesktop'

/** The composer's microphone loads noise-suppression audio files this test never plays: its module is left out, as in the jsdom chat tests. */
const NO_MICROPHONE: Plugin = { name: 'no-microphone', setup(builder) {
  // Reached from dictation itself and from voice chat (`../dictation/microphone`).
  builder.onResolve({ filter: /^\.\.?\/.*microphone(\.ts)?$/ }, ({ path, importer }) => (/[\\/]src[\\/]renderer[\\/]dictation[\\/]microphone(\.ts)?$/.test(join(dirname(importer), path)) ? { path: 'microphone', namespace: 'no-microphone' } : undefined))
  builder.onLoad({ filter: /.*/, namespace: 'no-microphone' }, () => ({ contents: 'export function openMicrophone() { throw new Error("no microphone in this test") }\nexport async function finishMicrophone() { return new Float32Array(0) }', loader: 'js' }))
} }

type View = { top: number; fromEnd: number; clientHeight: number; latestInView: boolean; replyHeight: number; cards: number; drawn: number }
type Evidence = { opened: View; approved: View; grown: View; folded: View; unfolded: View; scrolled: View; stayed: View; pageErrors: string[]; rendererErrors: string[] }

it('keeps a bot chat at its end when approvals load below it or its newest reply grows, and leaves a reader who scrolled up where they are', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-bot-chat-pin-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/bot-chat-pin/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-chat-pin/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, plugins: [NO_MICROPHONE], define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-chat-pin/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_BOT_CHAT_PIN_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Evidence
    const all = JSON.stringify(evidence)
    expect(evidence.pageErrors, all).toEqual([])

    // Opened at the end, with the newest reply in view and no approvals yet.
    expect(evidence.opened, all).toMatchObject({ cards: 0, latestInView: true })
    expect(evidence.opened.fromEnd, all).toBeLessThan(2)
    // The approvals took more of the chat's height than the short reply has, so a chat that kept its scroll would hide it.
    expect(evidence.opened.clientHeight - evidence.approved.clientHeight, all).toBeGreaterThan(evidence.opened.replyHeight)
    // Both wait; the needs-you slot draws one at a time.
    expect(evidence.approved, all).toMatchObject({ cards: 2, drawn: 1, latestInView: true })
    expect(evidence.approved.fromEnd, all).toBeLessThan(2)
    // The newest reply grew: the chat is still at its end.
    expect(evidence.grown.fromEnd, all).toBeLessThan(2)
    // A fold at the end keeps the chat at its end as it appears; opened by the reader, it opens where they are.
    expect(evidence.folded.fromEnd, all).toBeLessThan(2)
    expect(evidence.unfolded.top, all).toBe(evidence.folded.top)
    expect(evidence.unfolded.fromEnd, all).toBeGreaterThan(500)
    // Scrolled up, new approvals narrow the chat again and the reader stays where they were.
    expect(evidence.scrolled.top, all).toBe(200)
    expect(evidence.stayed, all).toMatchObject({ cards: 3, drawn: 1 })
    expect(evidence.stayed.clientHeight, all).toBeLessThan(evidence.scrolled.clientHeight)
    expect(evidence.stayed.top, all).toBe(200)
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected bot chat fixture cleanup path')
    if (!process.env.MOUSSE_BOT_CHAT_PIN_KEEP) rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 90000)
