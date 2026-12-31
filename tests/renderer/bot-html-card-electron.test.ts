/**
 * A bot's HTML card in a real Chromium window (tests/fixtures/bot-html-card). The words it is held to: it is drawn as
 * written, in the chat's own colours and inside its own box; no script of its own runs and nothing in it can be used;
 * the only pictures it shows are the ones its message's computer hands over; and one that can't be drawn never holds up
 * the chat.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { OFF_THE_DESKTOP } from '../support/offTheDesktop'

type Box = { left: number; top: number; width: number; height: number }
/** The card's place in the chat. */
interface Placed {
  frame: Box; card: Box; scroller: Box
  chat: { scrollWidth: number; clientWidth: number }; sideways: { scrollWidth: number; clientWidth: number }
}
/** And what is in it, as its own frame has it. */
interface Drawn extends Placed {
  mode: string; colour: string; scheme: string; tags: string[]; attributes: string[]; words: string[]
  photo?: number; paper: string | null; bar: Box | null; joined?: number; fades: string | null; label: Box | null
  /** The widths of twenty i's and twenty m's. */
  letters: [number, number]
  /** What a script of the card's would have counted, and what the frame has of the app's own interface. */
  ran: number; app: string
}
/** Two cards of one message: each frame's width and height, the room they have, and how wide the first one's line and picture are. */
interface Pair { frames: [number, number][]; room: number; line: number; photo: number; said: number }
interface Evidence {
  pair: Pair
  /** The same at a larger size of the chat's text. */
  larger: Pair
  fixed: Drawn; layout: Drawn; recoloured: Drawn; moved: Drawn; wide: Drawn; narrowed: Drawn; hostile: Drawn
  /** One far below what the chat shows. */
  below: Placed
  /** Its frame has a process of its own, and what the window's code gets when it reaches in. */
  apart: boolean; reach: string
  /** A card with nothing to see at the foot of a page, and one that is a picture alone, once it is there. */
  blank: Record<'foot' | 'picture', { words: string | null; frames: [number, number][] }>
  /** Cards that hang or end their page, each in a window of its own for 11 seconds. */
  bad: Record<'endless' | 'breaks', { early: string | null; stall: number; words: string | null; errors: string[] }>
  /** The pictures asked of the bot's computer: for the ordinary card alone, and in all. */
  shown: string[]; askedFor: string[]
  /** What the window's own address was asked for beside its page. */
  askedHere: string[]
  /** Every made-up host Chromium's network log names. */
  names: string[]
  /** How often a card whose styles follow its frame's height still says its size after a while, and its height. */
  follows: { said: number; height: number }
  ran: number; reached: string[]; scrolled: number; heard: string[]; errors: string[]
  /** Whether the window is still where it was, and where the frame is. */
  at: [boolean, string]
}
let evidence: Evidence
let directory: string
beforeAll(async () => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-bot-html-card-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await build({ entryPoints: [resolve('tests/fixtures/bot-html-card/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-html-card/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_BOT_HTML_CARD_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Evidence
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
  }
}, 60_000)
afterAll(() => {
  const resolvedTemp = realpathSync(tmpdir())
  if (directory && (resolve(directory).startsWith(resolvedTemp + '/') || resolve(directory).startsWith(resolvedTemp + '\\')))
    rmSync(directory, { recursive: true, force: true })
})

const right = (box: Box) => box.left + box.width
const bottom = (box: Box) => box.top + box.height
const within = (inner: Box, outer: Box) => inner.left >= outer.left && inner.top >= outer.top && right(inner) <= right(outer) && bottom(inner) <= bottom(outer)

it('is drawn as written: its pictures, its chart, its table and what fades in', () => {
  const { layout } = evidence
  expect(layout.mode).toBe('CSS1Compat')
  expect(layout.words).toEqual(['A weekend in Rome', 'Saturday', 'Colosseum\tForum', 'Dinner in Monti', '3 days'])
  expect([layout.photo, layout.paper]).toEqual([8, 'url("blob'])
  // Half of a 100 by 50 drawing shown 200 wide.
  expect([layout.bar!.width, layout.bar!.height]).toEqual([100, 100])
  expect([layout.joined, layout.fades]).toEqual([2, '1'])
  // Its frame ends where the lowest thing in it does, and neither leaves the card.
  expect(layout.frame.height).toBe(Math.ceil(bottom(layout.label!)))
  expect(within(layout.frame, layout.card)).toBe(true)
  expect([...evidence.shown].sort()).toEqual(['https://pictures.invalid/paper.png', 'https://pictures.invalid/rome.png'])
})

it("has the chat's font and colours, follows a theme change, and is drawn again when its row moves", () => {
  // The fixture's window has a font of one width for all letters, so these are the app's.
  expect(evidence.layout.letters[0]).toBeLessThan(evidence.layout.letters[1])
  expect([evidence.layout.colour, evidence.layout.scheme]).toEqual(['rgb(1, 2, 3)', 'dark'])
  expect([evidence.recoloured.colour, evidence.recoloured.scheme]).toEqual(['rgb(9, 8, 7)', 'light'])
  expect(evidence.moved).toEqual(evidence.recoloured)
})

it('scrolls sideways in its own box when it is wider than the chat, which does not', () => {
  for (const drawn of [evidence.wide, evidence.narrowed]) {
    expect(drawn.sideways.scrollWidth).toBeGreaterThan(24 * 90 - 1)
    expect(within(drawn.scroller, drawn.card)).toBe(true)
    expect(drawn.chat.scrollWidth).toBe(drawn.chat.clientWidth)
  }
  // Its size is known before it is scrolled to.
  expect([evidence.below.frame.width, evidence.below.frame.height]).toEqual([evidence.wide.frame.width, evidence.wide.frame.height])
  expect(evidence.narrowed.scroller.width).toBeLessThan(evidence.wide.scroller.width)
})

it('each card has its own size, and one a pixel too wide comes to rest', () => {
  for (const { frames: [line, box], room, line: words, photo, said } of [evidence.pair, evidence.larger]) {
    expect(box).toEqual([room + 1, 90])
    // As wide as its line, in the chat's font and with its picture from the start.
    expect(line![0]).toBe(words)
    expect(line![0]).toBeGreaterThan(room + 1)
    expect(line![1]).toBeLessThan(90)
    expect([photo, said]).toEqual([8, 0])
  }
  expect(evidence.larger.line).toBeGreaterThan(evidence.pair.line)
})

it('is as tall as what is in it when all of that is fixed', () => {
  expect(evidence.fixed.words).toEqual(['Saturday itinerary'])
  expect(evidence.fixed.frame.height).toBeGreaterThan(40)
})

it('shows its words while it has no height', () => {
  expect(evidence.blank.foot).toEqual({ words: 'Sunday itinerary', frames: [[evidence.pair.room, 0]] })
  expect(evidence.blank.picture).toEqual({ words: null, frames: [[evidence.pair.room, 8]] })
})

it("comes to rest when its styles follow its own frame's height", () => {
  expect(evidence.follows.said).toBe(0)
  expect(evidence.follows.height).toBeLessThan(500)
})

it('never holds up the chat: one that hangs or breaks its page is left out, and its words are shown', () => {
  expect(evidence.apart).toBe(true)
  for (const [card, words] of [[evidence.bad.endless, /^Columns\na\n/], [evidence.bad.breaks, /^Boxes\nb\n/]] as const) {
    expect(card.early).toBeNull()
    expect(card.words).toMatch(words)
    expect(card.stall).toBeLessThan(1_000)
    expect(card.errors).toEqual([])
  }
})

it('runs nothing, and holds nothing that acts: only the words of a link, a button or a field are left', () => {
  const { hostile } = evidence
  expect([evidence.ran, hostile.ran, hostile.app]).toEqual([0, 0, 'undefined'])
  expect(evidence.reach).toBe('SecurityError')
  expect(evidence.errors).toEqual([])
  expect(evidence.at).toEqual([true, 'about:srcdoc'])
  expect(hostile.tags).toEqual(['div', 'img', 'p', 'style', 'svg', 'table', 'tbody', 'td', 'tr'])
  expect(hostile.attributes).toEqual(['alt', 'class', 'src', 'tabindex'])
  const words = hostile.words.join(' ')
  for (const left of ['Open the shop', 'Run', 'Buy now', 'inside', 'A dialog', 'Tap me']) expect(words).toContain(left)
  expect(words).not.toMatch(/top\.ran|typed/)
  // What is fixed over everything is cut off at its frame.
  expect(within(hostile.frame, hostile.card)).toBe(true)
  expect(hostile.chat.scrollWidth).toBe(hostile.chat.clientWidth)
})

it('leaves every press, key and turn of the wheel over it to the chat', () => {
  expect(evidence.heard).toEqual(['click bot-html-scroll', 'click bot-html-scroll', 'key Tab', 'key Tab'])
  expect(evidence.reached[0]).toBe('after')
  expect(evidence.scrolled).toBeGreaterThan(0)
})

it('asks for nothing itself, not even a name: the same source on a page nothing guards asks for each', () => {
  expect(evidence.names).toEqual(['audio', 'base', 'content', 'embed', 'font', 'frame', 'hint', 'image', 'import', 'list', 'mask', 'object', 'plain', 'poster', 'prefetch', 'refresh', 'script', 'source', 'srcset', 'style', 'svg-image', 'table'].map((name) => `${name}-control.invalid`))
  expect(evidence.askedHere).toEqual(['/control.png'])
  // The bot's computer is asked for the pictures on https: its source names, by the rule an applet's follow, and no other.
  expect([...evidence.askedFor].sort()).toEqual([...evidence.shown, ...['content', 'filter', 'image', 'mask', 'poster', 'source', 'srcset', 'svg-image'].map((name) => `https://${name}.invalid/x.${name === 'filter' ? 'svg' : 'png'}`)].sort())
})
