/**
 * A bot chat's scroll in a real Chromium window, with the app's CSS (useBotTranscriptScroll.ts): a streaming reply
 * taller than the chat stops at its first line, and keeps that place once posted, as the same bubble; folding a long
 * reply from below brings it back into view; the reader's wheel stops Go to latest and a landing on their way; an older
 * page and a new reply arriving together leave the row the reader looks at where it was; with motion off Go to latest
 * is at the end at once, and there only the newest rows are drawn again; a folded message full of quotes leaves no empty
 * space under it; a new reply at the end glides the chat to it, never back down on the way; a reply posted while its
 * bubble still grows never fades, and a bubble measured on the way never takes the chat back down; a message sent from
 * the end takes the chat to it, and one sent while scrolled up leaves the reader where they are, as does the answer.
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

type View = { top: number; fromEnd: number; jump: string | null; rows: number; lit: string[] }
type Reply = { same: boolean; top: number | null }
type Sent = { place: number | null; view: View }
type SentFrom = { before: number; sent: Sent; typing: Sent; answered: Sent }
type Evidence = {
  opened: View; tall: Array<{ top: number | null }>; stopped: View; posted: Reply; postedView: View; readInto: Reply; folded: Reply; foldedLater: Reply
  heading: View; stoppedEnd: View; stayedEnd: View; before: { id: string; top: number } | null; after: number | null; both: View
  landed: View; landing: { jumping: View; lit: boolean }; stayedLanding: View; reduced: View; windowed: View; landedAtEnd: View; followedAfterLanding: View; stepsOpen: { reply: number; time: number; end: number; chat: number }; stepsClosed: View; failedAtEnd: View; followedAfterFailed: View; belowReply: number; belowQuotes: number; typedWrap: View; typedWrapHeight: number; glided: number[]; glidedView: View; grown: Array<{ shows: number; top: number }>; measured: { tops: number[]; measured: number }; sent: number[]; boxed: number[]; sentScrolledUp: SentFrom; sentNearEnd: SentFrom; sentAsItGrew: SentFrom; typedOnThreeLines: View; pageErrors: string[]; rendererErrors: string[]
}

it('keeps a bot chat where its scroll controller puts it: a tall reply at its first line, a fold from below, the reader\'s wheel over Go to latest and a landing, a page above and a reply below together', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-bot-chat-scroll-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/bot-chat-scroll/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-chat-scroll/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, plugins: [NO_MICROPHONE], define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-chat-scroll/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_BOT_CHAT_SCROLL_DIRECTORY: directory }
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
    expect(evidence.opened.fromEnd, all).toBeLessThan(2)

    // The tall reply stopped with its first line near the chat's top, frame after frame as it kept growing.
    for (const spot of evidence.tall) expect(Math.abs(spot.top! - 16), all).toBeLessThanOrEqual(2)
    expect(evidence.stopped.fromEnd, all).toBeGreaterThan(500)
    expect(evidence.stopped.jump, all).toBe('Go to latest')
    // Posted, it is the same bubble, in the same place.
    expect(evidence.posted.same, all).toBe(true)
    expect(evidence.postedView.jump, all).toBe('Go to latest')
    expect(Math.abs(evidence.posted.top! - evidence.tall.at(-1)!.top!), all).toBeLessThanOrEqual(2)
    // Folded from below, it comes back with its first line near the top, and its first line stays in view as its bubble
    // eases shorter (the chat's end then holds it lower).
    expect(evidence.readInto.top, all).toBeLessThan(-800)
    expect(evidence.folded.same, all).toBe(true)
    expect(evidence.foldedLater.top, all).toBeGreaterThanOrEqual(14)
    expect(evidence.foldedLater.top, all).toBeLessThan(400)
    expect(Math.abs(evidence.folded.top! - 16), all).toBeLessThanOrEqual(2)

    // Go to latest was on its way; the wheel stopped it, and the chat stayed where the reader took it.
    expect(evidence.heading.jump, all).toBeNull()
    expect(evidence.heading.fromEnd, all).toBeGreaterThan(0)
    expect(evidence.stoppedEnd.top, all).toBeLessThan(evidence.heading.top)
    expect(evidence.stoppedEnd.fromEnd, all).toBeGreaterThan(100)
    expect(evidence.stoppedEnd.jump, all).toBe('Go to latest')
    expect(evidence.stayedEnd.top, all).toBe(evidence.stoppedEnd.top)

    // The older page drew above and the new reply below; the row the reader looked at did not move, and the new reply
    // says so on the button.
    expect(evidence.before, all).not.toBeNull()
    expect(Math.abs(evidence.after! - evidence.before!.top), all).toBeLessThanOrEqual(1)
    expect(evidence.both.jump, all).toBe('New message')

    // The landing was stopped by the wheel before it lit the message, and the chat stays where the reader left it.
    expect(evidence.landing.jumping.top, all).not.toBe(evidence.both.top)
    expect(evidence.landing.lit, all).toBe(false)
    expect(evidence.landed.lit, all).toEqual([])
    expect(evidence.landed.top, all).toBeLessThan(evidence.landing.jumping.top)
    expect(evidence.landed.fromEnd, all).toBeGreaterThan(100)
    expect(evidence.stayedLanding.top, all).toBe(evidence.landed.top)

    // Motion off: at the end within two frames; there the window is cut back to the newest rows.
    expect(evidence.reduced.fromEnd, all).toBeLessThan(2)
    expect(evidence.windowed.fromEnd, all).toBeLessThan(2)
    expect(evidence.windowed.rows, all).toBeLessThanOrEqual(62)
    expect(evidence.both.rows, all).toBeGreaterThan(90)

    // A landing at the end, on a message already in view or on one that is gone, leaves the chat following its end.
    for (const at of [evidence.landedAtEnd, evidence.failedAtEnd]) {
      expect(at.fromEnd, all).toBeLessThan(2)
      expect(at.jump, all).toBeNull()
    }
    for (const next of [evidence.followedAfterLanding, evidence.followedAfterFailed]) {
      expect(next.fromEnd, all).toBeLessThan(2)
      expect(next.jump, all).toBeNull()
    }

    // A new reply that is taller than the chat with its steps open: the steps are in view, and so is the time they are under.
    expect(evidence.stepsOpen.reply, all).toBeLessThan(0)
    expect(evidence.stepsOpen.time, all).toBeGreaterThanOrEqual(0)
    expect(evidence.stepsOpen.end, all).toBeLessThanOrEqual(evidence.stepsOpen.chat)
    expect(evidence.stepsClosed.fromEnd, all).toBeLessThan(2)
    expect(evidence.stepsClosed.jump, all).toBeNull()

    // Folded, a message full of quotes leaves no empty space to scroll over under it.
    expect(Math.abs(evidence.belowQuotes - evidence.belowReply), all).toBeLessThanOrEqual(8)

    // Typing past two lines and continuing on line three keeps the chat pinned to its end (no transient composer collapse).
    expect(evidence.typedWrapHeight, all).toBeGreaterThanOrEqual(80)
    for (const typed of [evidence.typedWrap, evidence.typedOnThreeLines]) {
      expect(typed.fromEnd, all).toBeLessThan(2)
      expect(typed.jump, all).toBeNull()
    }

    // A new reply at the end moves the chat up to it over several frames, and never back down on the way.
    const steps = evidence.glided.slice(1).map((top, index) => top - evidence.glided[index]).filter((step) => step !== 0)
    expect(steps.length, all).toBeGreaterThan(3)
    expect(Math.max(...steps), all).toBeLessThan(1)
    const moved = evidence.glided[0] - evidence.glided.at(-1)!
    expect(moved, all).toBeGreaterThan(40)
    // It starts softly: no frame, a late one included, takes more than an eighth of the way.
    expect(Math.min(...steps), all).toBeGreaterThan(-moved * 0.2)
    expect(evidence.glidedView.fromEnd, all).toBeLessThan(2)

    // Posted as its bubble grows: at no frame fainter, or the chat lower, than on the one before.
    expect(evidence.grown[0].shows, all).toBeLessThan(0.9)
    expect(evidence.grown.at(-1)!.shows, all).toBeGreaterThan(0.99)
    for (const [index, { shows, top }] of evidence.grown.slice(1).entries()) {
      expect(shows, all).toBeGreaterThanOrEqual(evidence.grown[index].shows)
      expect(top, all).toBeLessThanOrEqual(evidence.grown[index].top + 0.5)
    }

    // The browser moved the chat down as the bubble was measured; the chat went on from where it was in the same frame. The
    // oldest row drawn left as the reply came, and the glide still started from where the chat was.
    expect(evidence.measured.measured, all).toBeGreaterThan(5)
    // So does the chat drawn again in the very frame the message box takes one more line.
    for (const tops of [evidence.measured.tops, evidence.sent, evidence.boxed]) {
      const way = tops[0] - tops.at(-1)!
      expect(way, all).toBeGreaterThan(40)
      for (const [index, top] of tops.slice(1).entries()) {
        expect(top, all).toBeLessThanOrEqual(tops[index] + 0.5)
        expect(tops[index] - top, all).toBeLessThan(way * 0.2)
      }
    }

    // Sent while scrolled up: the row the owner was reading stays put as it is sent, as the bot types and as it answers.
    const up = evidence.sentScrolledUp
    for (const at of [up.sent, up.typing, up.answered]) {
      expect(Math.abs(at.place! - up.before), all).toBeLessThanOrEqual(1)
      expect(at.view.fromEnd, all).toBeGreaterThan(700)
    }
    expect(up.sent.view.jump, all).toBe('Go to latest')
    expect(up.answered.view.jump, all).toBe('New message')
    // Sent from near the end, also when the chat grew there: the chat goes to it, and follows the answer.
    for (const at of [evidence.sentNearEnd, evidence.sentAsItGrew].flatMap(({ sent, typing, answered }) => [sent, typing, answered])) {
      expect(at.view.fromEnd, all).toBeLessThan(2)
      expect(at.view.jump, all).toBeNull()
    }
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected bot chat fixture cleanup path')
    if (!process.env.MOUSSE_BOT_CHAT_SCROLL_KEEP) rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 120000)
