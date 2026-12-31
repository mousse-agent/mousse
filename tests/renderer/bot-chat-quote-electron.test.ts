/**
 * A quote of selected text in a bot's chat, in a real Chromium window: clicking it takes the reader to the very words it
 * was made of, which blink, also when the chat says them many times (twice in that message, again in a nearer one), when
 * their message is not loaded yet, and when they are under a long message's fold. The pills look the same and
 * the words sent are the same; where each was selected goes beside them, for the bot.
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

type View = { words: string | null; message: string | null; before: string | null; inView: boolean; lit: Array<string | null>; top: number; toast: boolean }
type Evidence = { draft: string; sent: unknown[]; second: View; again: View; first: View; other: View; nearEnd: View; near: View; older: View; settled: View; oldest: View; folded: View; resting: View; visible: View; before: View; missing: View; still: View; pageErrors: string[]; rendererErrors: string[] }

it('takes a quote of selected text in a bot chat to the exact words it was made of', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-bot-chat-quote-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/bot-chat-quote/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-chat-quote/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, plugins: [NO_MICROPHONE], define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-chat-quote/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_BOT_CHAT_QUOTE_DIRECTORY: directory }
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

    // The three quotes look alike in the composer and in the message's words. Where each is from is sent beside them:
    // its message, its place in the text as shown (UTF-16, so the rocket counts twice) and the words around it.
    const pill = '\u2003\u00a0“retry\u00a0the\u00a0build”'
    expect(evidence.draft, all).toBe(`${pill} this one? ${pill} ${pill} `)
    expect(evidence.sent[0], all).toEqual({
      text: '> retry the build\n\nthis one?\n\n> retry the build\n\n> retry the build',
      quotes: [
        { quote: 0, messageId: 'm140', part: 0, start: 69, end: 84, before: 'First 🚀 do not retry the build yet. Once the disk is clean, you can ', after: ' and it passes.' },
        { quote: 1, messageId: 'm140', part: 0, start: 16, end: 31, before: 'First 🚀 do not ', after: ' yet. Once the disk is clean, you can retry the build and it passes.' },
        { quote: 2, messageId: 'm156', part: 0, start: 18, end: 33, before: 'Say so and I will ', after: ' tonight.' }
      ]
    })

    // Each goes to its own place: the same words twice in m140, and in the nearer m156.
    const there = { words: 'retry the build', inView: true, lit: [] }
    expect(evidence.second, all).toMatchObject({ ...there, message: 'm140', before: 'an, you can ' })
    expect(evidence.again, all).toMatchObject({ ...there, message: 'm140', before: 'an, you can ' })
    expect(evidence.first, all).toMatchObject({ ...there, message: 'm140', before: 't 🚀 do not ' })
    expect(evidence.other, all).toMatchObject({ ...there, message: 'm156', before: ' and I will ' })

    // On screen already, away from the middle: they light and the chat stays.
    expect(evidence.near, all).toMatchObject({ ...there, message: 'm156', before: ' and I will ', top: evidence.nearEnd.top })

    expect(evidence.older, all).toMatchObject({ words: 'paper boat', message: 'm90', inView: true })
    expect(evidence.settled, all).toMatchObject({ words: 'paper boat', message: 'm90', inView: true })
    expect(evidence.oldest, all).toMatchObject({ words: 'copper kettle', message: 'm2', inView: true })
    expect(evidence.folded, all).toMatchObject({ words: 'silver lantern', message: 'm120', inView: true })
    // A quote of a whole message lights the message, here one on screen already: the chat does not move.
    expect(evidence.visible, all).toMatchObject({ words: null, lit: ['m164'], top: evidence.resting.top })
    expect(evidence.missing, all).toMatchObject({ words: null, lit: [], top: evidence.before.top, toast: true })
    expect(evidence.still, all).toMatchObject({ ...there, message: 'm140', before: 'an, you can ' })
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected bot chat fixture cleanup path')
    if (!process.env.MOUSSE_BOT_CHAT_QUOTE_KEEP) rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 90000)
