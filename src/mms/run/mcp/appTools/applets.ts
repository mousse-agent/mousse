import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { Tool } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { APPLET_SOURCE_LIMIT, type AppletSubmission } from '../../../../shared/applets'
import { appletWebPictures } from '../../../../shared/appletPictures'
import { APPLET_APPEARANCE_TOKENS, type AppletAppearance } from '../../../../shared/appletAppearance'
import { DEFAULT_APPLET_APPEARANCE, LIGHT_APPLET_SURFACES } from '../../../../shared/appletAppearanceStyles'
import {
  APPLET_PREVIEW_DEFAULT_FRAMES,
  APPLET_PREVIEW_FRAME_NAMES,
  formatAppletLook,
  formatAppletPreview,
  type AppletPreviewFrameName,
  type AppletPreviewPicture,
  type AppletPreviewRequest
} from '../../../../shared/appletPreview'
import { buildAccentCssVars } from '../../../../shared/accentPalette'
import type { AppearanceSettings } from '../../../../shared/settings'
import { BOT_APPLET_TOOL, BOT_PREVIEW_APPLET_TOOL, BOT_READ_APPLET_TOOL } from '../../../../shared/bots/personal/manifest'
import type { AppletPreviewOutcome } from '../../../applets/preview/AppletPreviewService'
import type { WebPictures } from '../../../webPictures/WebPictures'
import { refused } from './refusal'
import { plainSchema, type AppToolTurn, type MousseTool, type SeenApplet } from './types'

/** `publish_applet`'s arguments, which `preview_applet` takes too. */
const PUBLISH_APPLET_ARGUMENTS = {
  schemaVersion: Type.Literal(1),
  title: Type.Optional(Type.String({ maxLength: 120, description: 'Required for a new applet; a revision with edits keeps its title when omitted.' })),
  description: Type.Optional(Type.String({ maxLength: 1000, description: 'Required for a new applet; a revision with edits keeps its description when omitted.' })),
  html: Type.Optional(Type.String({ description: 'Inline HTML. Omitted parts default to empty when creating a new applet.' })),
  css: Type.Optional(Type.String({ description: 'Inline CSS. Omitted parts default to empty when creating a new applet.' })),
  // The page's own calls: a bot that calls the tool before loading it is shown these arguments, not the description.
  js: Type.Optional(Type.String({ description: 'Inline JavaScript, with addEventListener (inline handlers are blocked). Omitted parts default to empty when creating a new applet. The page can\'t message you: on a click, window.mousseApplet.requestConversationInput(text) puts text in the message the person is writing, for them to send. window.mousseApplet.saveState({board}) after every change they make keeps it, and is how you see it later (read_applet); start from window.mousseApplet.state on load, which is that same object (no JSON.stringify or JSON.parse).' })),
  htmlPath: Type.Optional(Type.String({ description: "An HTML file in this thread's folder, instead of html." })),
  cssPath: Type.Optional(Type.String({ description: "A CSS file in this thread's folder, instead of css." })),
  jsPath: Type.Optional(Type.String({ description: "A JavaScript file in this thread's folder, instead of js." })),
  data: Type.Optional(Type.Unknown()),
  stateVersion: Type.Optional(Type.Integer({ minimum: 1 })),
  appletId: Type.Optional(Type.String({ description: 'For revising a published applet (with expectedRevision). Omit when creating a new applet.' })),
  expectedRevision: Type.Optional(Type.String({ description: 'For revising a published applet: the current revisionId of appletId (with appletId). Omit when creating a new applet.' })),
  edits: Type.Optional(Type.Array(Type.Object({
    part: Type.Union([Type.Literal('html'), Type.Literal('css'), Type.Literal('js')]),
    old_str: Type.String({ description: 'Text that occurs exactly once in the part.' }),
    new_str: Type.String({ description: 'Its replacement; empty deletes it.' })
  }), { description: 'Revise appletId at expectedRevision: applied in order, all or none. Not with html, css, js or their paths.' }))
}

/** `publish_applet`: stages an HTML/CSS/JS applet for the response (SPEC: applets). */
export const PUBLISH_APPLET_TOOL: Tool = {
  name: 'publish_applet',
  description:
    'Publish a complete HTML/CSS/JS illustration or interactive dashboard in this thread. It shows right under your reply. Give each part inline (html, css, js) or as a file in this thread\'s folder (htmlPath, cssPath, jsPath); when the page is already on disk, prefer the path over retyping it. To revise a published applet, give its appletId and expectedRevision with edits (exact old_str/new_str replacements in its stored parts, read with read_applet) instead of resending the source; fields not given keep their values.',
  parameters: Type.Object(PUBLISH_APPLET_ARGUMENTS)
}

/**
 * `read_applet`: the applets of the conversation, one as the person left it (part `screen`), or one bounded page of its
 * stored source, so revising never needs it in context.
 */
export const READ_APPLET_TOOL: Tool = {
  name: 'read_applet',
  description:
    'See an applet of this conversation as the person left it, or read its stored source. Without appletId: lists the applets here, the one something was last saved in first. With part "screen": a picture of it, its text and what was saved in it, drawn from what it last saved (saveState), on whichever device that was; use it whenever the person asks about or wants help with an applet they are using, instead of asking them to describe it. Without appletId it shows the one used last. With part html, css, js or data: up to limit characters of the source from offset (default 16384, at most 65536, and at most 64 KiB), with nextOffset for the next page, or with search the lines that contain that text, to revise it with publish_applet edits. With appletId alone: the sizes of its parts. Reads the latest revision this conversation shows, or an earlier one it shows by revisionId.',
  parameters: Type.Object({
    appletId: Type.Optional(Type.String({ description: 'Omit to list the applets here, or with part "screen" to see the one used last.' })),
    revisionId: Type.Optional(Type.String()),
    part: Type.Optional(Type.Union([Type.Literal('screen'), Type.Literal('html'), Type.Literal('css'), Type.Literal('js'), Type.Literal('data')], { description: 'screen: how it looks now, as the person left it.' })),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 65536 })),
    search: Type.Optional(Type.String({ description: 'Text to find in the part; returns the lines that contain it, with line numbers.' }))
  })
}

/** The frame a look draws an applet in: as the chat shows it, so the whole page is in the picture. */
const LOOK_FRAME: AppletPreviewFrameName = 'chat'

const FRAME = Type.Union(APPLET_PREVIEW_FRAME_NAMES.map((name) => Type.Literal(name)))

/** `preview_applet`: renders an applet before it is published and reports what is wrong with it; publishes nothing. */
export const PREVIEW_APPLET_TOOL: Tool = {
  name: 'preview_applet',
  description:
    'Optional check before publish_applet: renders the applet off screen in the same host, sandbox and frames the app uses, in the profile\'s light or dark theme, and returns a short text report: each frame\'s height, findings (! lines: overflow, clipped, zero-size or off-screen elements, resize loops and height jitter, script errors, blocked loads) and an outline of the page with its visible text. Takes publish_applet\'s arguments (inline parts, file paths, or appletId, expectedRevision and edits) and publishes nothing; the page starts from fresh state, without what the owner saved in it. frames: chat (736 px inline), panel (440 px side panel) or narrow (320 px); default chat and panel. Ask for a screenshot of one frame only when the report is not enough. Never required: publish anyway when it is unavailable.',
  parameters: Type.Object({
    ...PUBLISH_APPLET_ARGUMENTS,
    frames: Type.Optional(Type.Array(FRAME, { minItems: 1, maxItems: 3, description: 'The frames to render in; default chat and panel.' })),
    screenshot: Type.Optional(Type.Union(APPLET_PREVIEW_FRAME_NAMES.map((name) => Type.Literal(name)), { description: 'Also return an image of the page in this frame.' }))
  })
}

/** What `preview_applet` renders with; absent when this service cannot render previews. */
export interface AppletPreviewer {
  preview(request: AppletPreviewRequest, signal?: AbortSignal): Promise<AppletPreviewOutcome>
}

/** How long a preview waits for its pictures from the web, all together. */
const PREVIEW_PICTURES_MS = 15_000

/** Whether a draft's pictures may be read for its preview: a turn that may not use `web_fetch` reads none, as nobody asked to see it yet. */
const mayReadDraftPictures = (turn: AppToolTurn): boolean => turn.settingsEnabled('web_fetch') && (!turn.bot || turn.bot.appTools.has('web_fetch'))

/**
 * The pictures from the web an applet shows, kept with the thread it is (or will be) published in, and why each other
 * one can't be read (`missing`). Without `pictures`, none is read.
 */
async function previewPictures(submission: AppletSubmission, threadId: string, pictures: WebPictures | undefined, signal?: AbortSignal): Promise<{ pictures: AppletPreviewPicture[]; missing: Map<string, string> }> {
  const found: AppletPreviewPicture[] = []
  const missing = new Map<string, string>()
  const addresses = appletWebPictures(submission)
  if (!addresses.length) return { pictures: found, missing }
  if (!pictures) {
    for (const address of addresses) missing.set(address, 'Not read for a preview here:')
    return { pictures: found, missing }
  }
  for (const address of addresses) missing.set(address, 'Took too long to load:')
  const reads = addresses.map((address) => pictures.get({ kind: 'thread', id: threadId }, address).then(
    (kept) => { found.push({ address, path: kept.path, mimeType: kept.mimeType }); missing.delete(address) },
    (error: unknown) => { missing.set(address, error instanceof Error ? error.message : 'The picture could not be read.') }
  ))
  let stop!: () => void
  const waited = new Promise<void>((resolve) => { stop = resolve })
  const timer = setTimeout(stop, PREVIEW_PICTURES_MS)
  signal?.addEventListener('abort', stop, { once: true })
  await Promise.race([Promise.all(reads), waited])
  clearTimeout(timer)
  signal?.removeEventListener('abort', stop)
  // Later reads are kept for the published applet; this preview is drawn with what came in time.
  return { pictures: [...found], missing: new Map(missing) }
}

/**
 * The appearance a preview renders with, from the profile's settings: light or dark surfaces and the accent colour.
 * The app's exact values are resolved from a window's styles, which the service does not have, so a theme other than
 * light or dark is named as approximated, and a user theme's own colours are not followed.
 */
export function previewAppearance(settings: Pick<AppearanceSettings, 'theme' | 'accentColor'> | undefined): { appearance: AppletAppearance; label: string } {
  const theme = settings?.theme ?? 'dark'
  const light = theme === 'light'
  // Whole token sets, so a page's script reads the same colours its CSS draws (`mousseApplet.appearance`).
  const tokens: AppletAppearance['tokens'] = { ...DEFAULT_APPLET_APPEARANCE.tokens, ...(light ? LIGHT_APPLET_SURFACES : {}) }
  if (settings?.accentColor && /^#[0-9a-f]{6}$/i.test(settings.accentColor))
    for (const [name, value] of Object.entries(buildAccentCssVars(settings.accentColor)))
      if ((APPLET_APPEARANCE_TOKENS as readonly string[]).includes(name)) tokens[name as keyof AppletAppearance['tokens']] = value
  return {
    appearance: { ...DEFAULT_APPLET_APPEARANCE, theme: light ? 'light' : 'dark', colorScheme: light ? 'light' : 'dark', tokens },
    label: `${light ? 'light' : 'dark'}${theme === 'light' || theme === 'dark' ? '' : theme === 'system' ? ' (the system theme is not followed)' : ` (approximating ${theme})`}`
  }
}

const PARTS = ['html', 'css', 'js'] as const

/**
 * The applet's arguments with each part a path names read from the thread's folder (#761), or why a part cannot be:
 * a part given both inline and as a path, a folder the turn has none of, a path outside the folder (a link that leads
 * out included), a file that is not there, or one over the applet source limit. A part given neither way is empty.
 * Arguments that name no path are returned as they are, so an inline call is unchanged.
 */
export function appletFromFiles(args: Record<string, unknown>, folder: string | undefined): { args: Record<string, unknown> } | { refused: string } {
  if (!PARTS.some((part) => args[`${part}Path`] !== undefined)) return { args }
  const out: Record<string, unknown> = { ...args }
  for (const part of PARTS) {
    const key = `${part}Path`
    const given = args[key]
    delete out[key]
    if (given === undefined) {
      if (out[part] === undefined) out[part] = ''
      continue
    }
    if (args[part] !== undefined) return { refused: `Give ${part} or ${key}, not both.` }
    if (typeof given !== 'string' || !given.trim()) return { refused: `${key} must be a file path.` }
    if (!folder) return { refused: `This thread has no folder to read ${key} from; give ${part} inline.` }
    let root: string
    let file: string
    try {
      root = realpathSync.native(folder)
      file = realpathSync.native(resolve(folder, given))
    } catch {
      return { refused: `There is no file at ${key} ${given} in this thread's folder.` }
    }
    const inside = relative(root, file)
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return { refused: `${key} ${given} is outside this thread's folder; only its own files can be published.` }
    const stat = statSync(file)
    if (!stat.isFile()) return { refused: `${key} ${given} is not a file.` }
    if (stat.size > APPLET_SOURCE_LIMIT) return { refused: `${key} ${given} is ${Math.ceil(stat.size / 1024)} KiB; an applet's source is at most ${APPLET_SOURCE_LIMIT / 1024} KiB.` }
    out[part] = readFileSync(file, 'utf8')
  }
  return { args: out }
}

/**
 * Validates creation vs revision arguments before reading files or staging:
 * - Creation (no `appletId`, `expectedRevision`, or `edits`): reads `*Path` files and fills omitted `html`/`css`/`js`
 *   with empty strings.
 * - Revision (`appletId`, `expectedRevision`, or `edits` present): requires both `appletId` and `expectedRevision`,
 *   rejects `edits` combined with inline parts or paths, and does not default omitted parts to empty strings.
 */
export function prepareAppletArgs(
  args: Record<string, unknown>,
  folder: string | undefined
): { args: Record<string, unknown>; mode: 'create' | 'revision' } | { refused: string } {
  const hasId = args.appletId !== undefined
  const hasRev = args.expectedRevision !== undefined
  const hasEdits = args.edits !== undefined
  if (hasEdits) {
    if (!hasId || !hasRev)
      return { refused: 'Revising an applet with edits requires both appletId and expectedRevision. To create a new applet, omit appletId, expectedRevision and edits.' }
    for (const part of PARTS) {
      if (args[part] !== undefined) return { refused: `Give edits or ${part}, not both: edits change the stored parts.` }
      if (args[`${part}Path`] !== undefined) return { refused: `Give edits or ${part}Path, not both: edits change the stored parts.` }
    }
    return { args, mode: 'revision' }
  }
  if (hasId || hasRev) {
    if (!hasId || !hasRev)
      return { refused: 'To revise a published applet, pass both appletId and expectedRevision. To create a new applet, omit both.' }
    const read = appletFromFiles(args, folder)
    return 'refused' in read ? read : { args: read.args, mode: 'revision' }
  }
  const read = appletFromFiles(args, folder)
  if ('refused' in read) return read
  const out: Record<string, unknown> = { ...read.args }
  for (const part of PARTS) if (out[part] === undefined) out[part] = ''
  return { args: out, mode: 'create' }
}

/**
 * The turn stages applets (`AppToolTurn.onPublishApplet`): a thread's turns when applets are on, whatever runtime runs
 * them, a subagent's included (its applet shows in its own thread, docs/plans/tool-api.md §1.5). A personal bot's turn publishes as a thread's does when it
 * holds the tool (its main turns, never a consult: `compileBotThread`); its chat shows them (`replyApplets`).
 */
export function appletTools(host: { appletPreview?(): AppletPreviewer | undefined; webPictures?(): WebPictures | undefined; appearance?(): { get(): AppearanceSettings } | undefined } = {}): MousseTool[] {
  return [{
    name: PUBLISH_APPLET_TOOL.name,
    description: PUBLISH_APPLET_TOOL.description,
    inputSchema: plainSchema(PUBLISH_APPLET_TOOL),
    definition: () => PUBLISH_APPLET_TOOL,
    access: 'actsAsCaller',
    class: 'read',
    listed: (listing) => !listing.botRole || (listing.botRole === 'activation' && Boolean(listing.botTurnTools?.has(BOT_APPLET_TOOL))),
    available: (turn) => (turn.onPublishApplet && (!turn.bot || turn.bot.appTools.has(BOT_APPLET_TOOL)) ? true : 'Applets are off for this turn.'),
    offered: (turn) => Boolean(turn.onPublishApplet) && (!turn.bot || turn.bot.appTools.has(BOT_APPLET_TOOL)),
    describe: (args) => `${args.appletId !== undefined || args.edits !== undefined ? 'Revise' : 'Publish'} applet${typeof args.title === 'string' ? ` ${args.title}` : ''}`,
    handler: (args, ctx) => {
      const publish = ctx.turn.onPublishApplet
      if (!publish) throw new Error('Unknown tool: publish_applet')
      const prepared = prepareAppletArgs(args, ctx.turn.projectPath)
      if ('refused' in prepared) return refused('invalid_arguments', prepared.refused)
      try {
        const raw = publish(prepared.args)
        const out = raw && typeof raw === 'object' && !Array.isArray(raw)
          ? {
              ...raw,
              operation: prepared.mode,
              ...(prepared.mode === 'revision' ? { appletId: args.appletId, expectedRevision: args.expectedRevision } : {})
            }
          : raw
        return { text: JSON.stringify(out) }
      } catch (error) {
        return refused('invalid_arguments', error instanceof Error ? error.message : 'Invalid applet.')
      }
    }
  }, {
    name: READ_APPLET_TOOL.name,
    description: READ_APPLET_TOOL.description,
    inputSchema: plainSchema(READ_APPLET_TOOL),
    definition: () => READ_APPLET_TOOL,
    access: 'reads',
    class: 'read',
    // A bot's main turn reads the applets its own thread shows, as it publishes them there.
    listed: (listing) => !listing.botRole || (listing.botRole === 'activation' && Boolean(listing.botTurnTools?.has(BOT_READ_APPLET_TOOL))),
    available: (turn) => (turn.onReadApplet && (!turn.bot || turn.bot.appTools.has(BOT_READ_APPLET_TOOL)) ? true : 'Applets are off for this turn.'),
    offered: (turn) => Boolean(turn.onReadApplet) && (!turn.bot || turn.bot.appTools.has(BOT_READ_APPLET_TOOL)),
    describe: (args) => `Read applet${typeof args.appletId === 'string' ? ` ${args.appletId}` : ''}`,
    handler: async (args, ctx) => {
      const read = ctx.turn.onReadApplet
      const see = ctx.turn.onSeeApplet
      if (!read || !see) throw new Error('Unknown tool: read_applet')
      let seen: SeenApplet
      try {
        if (args.part !== 'screen') return { text: JSON.stringify(read(args)) }
        seen = see(args)
      } catch (error) {
        return refused('invalid_arguments', error instanceof Error ? error.message : 'The applet could not be read.')
      }
      const { source, look } = seen
      const previewer = host.appletPreview?.()
      // Its chat shows these pictures already, so drawing them here tells the web nothing new.
      const { pictures } = previewer ? await previewPictures(source, seen.threadId, host.webPictures?.(), ctx.signal) : { pictures: [] }
      const outcome: AppletPreviewOutcome = previewer
        ? await previewer.preview({
            source: { html: source.html, css: source.css, js: source.js, ...(source.data !== undefined ? { data: source.data } : {}) },
            appearance: previewAppearance(host.appearance?.()?.get()).appearance,
            frames: [LOOK_FRAME],
            text: true,
            ...(look.saved ? { state: look.saved.state } : {}),
            ...(pictures.length ? { pictures } : {}),
            ...(ctx.turn.toolImages ? { screenshot: LOOK_FRAME } : {})
          }, ctx.signal)
        : { unavailable: 'This computer cannot draw applets here.' }
      const image = 'result' in outcome && ctx.turn.toolImages ? outcome.result.image : undefined
      return { text: formatAppletLook(look, outcome, ctx.turn.toolImages ? 'asked' : 'unreadable'), ...(image ? { images: [{ data: image.png, mimeType: 'image/png' }] } : {}) }
    }
  }, {
    name: PREVIEW_APPLET_TOOL.name,
    description: PREVIEW_APPLET_TOOL.description,
    inputSchema: plainSchema(PREVIEW_APPLET_TOOL),
    definition: () => PREVIEW_APPLET_TOOL,
    // Declared as publish_applet is, so it is held exactly where publish_applet is (a read-only subagent lacks both); a
    // bot's applet grant gives both (`compileBotThread`).
    access: 'actsAsCaller',
    class: 'read',
    listed: (listing) => !listing.botRole || (listing.botRole === 'activation' && Boolean(listing.botTurnTools?.has(BOT_PREVIEW_APPLET_TOOL))),
    available: (turn) => (turn.onPrepareApplet && (!turn.bot || turn.bot.appTools.has(BOT_PREVIEW_APPLET_TOOL)) ? true : 'Applets are off for this turn.'),
    offered: (turn) => Boolean(turn.onPrepareApplet) && (!turn.bot || turn.bot.appTools.has(BOT_PREVIEW_APPLET_TOOL)),
    describe: (args) => `Preview applet${typeof args.title === 'string' ? ` ${args.title}` : ''}`,
    handler: async (args, ctx) => {
      const prepare = ctx.turn.onPrepareApplet
      if (!prepare) throw new Error('Unknown tool: preview_applet')
      const { frames: framesArg, screenshot, ...candidate } = args
      const frames = framesArg === undefined ? [...APPLET_PREVIEW_DEFAULT_FRAMES] : framesArg
      if (!Array.isArray(frames) || !frames.length || frames.length > 3 || !frames.every((name) => (APPLET_PREVIEW_FRAME_NAMES as unknown[]).includes(name)))
        return refused('invalid_arguments', `frames must name one to three of ${APPLET_PREVIEW_FRAME_NAMES.join(', ')}.`)
      if (screenshot !== undefined && !(APPLET_PREVIEW_FRAME_NAMES as unknown[]).includes(screenshot))
        return refused('invalid_arguments', `screenshot must be one of ${APPLET_PREVIEW_FRAME_NAMES.join(', ')}.`)
      const names = [...new Set([...(frames as AppletPreviewFrameName[]), ...(screenshot ? [screenshot as AppletPreviewFrameName] : [])])]
      // The same reading and checks as publishing, so a draft refused here is refused there with the same words.
      const prepared = prepareAppletArgs(candidate, ctx.turn.projectPath)
      if ('refused' in prepared) return refused('invalid_arguments', prepared.refused)
      let submission: AppletSubmission
      try {
        submission = prepare(prepared.args)
      } catch (error) {
        return refused('invalid_arguments', error instanceof Error ? error.message : 'Invalid applet.')
      }
      const previewer = host.appletPreview?.()
      if (!previewer) return { text: 'Preview is not available here. Publish without it.' }
      const { appearance, label } = previewAppearance(host.appearance?.()?.get())
      const { pictures, missing } = await previewPictures(submission, ctx.turn.threadId, mayReadDraftPictures(ctx.turn) ? host.webPictures?.() : undefined, ctx.signal)
      const outcome = await previewer.preview({
        source: { html: submission.html, css: submission.css, js: submission.js, ...(submission.data !== undefined ? { data: submission.data } : {}) },
        appearance,
        frames: names,
        ...(pictures.length ? { pictures } : {}),
        ...(screenshot && ctx.turn.toolImages ? { screenshot: screenshot as AppletPreviewFrameName } : {})
      }, ctx.signal)
      if ('unavailable' in outcome) return { text: outcome.applet ? outcome.unavailable : `${outcome.unavailable} Publish without it.` }
      const report = formatAppletPreview(outcome.result, { title: submission.title, theme: label, missing })
      // A model that cannot read images still gets the report, and is told why there is no picture.
      const image = outcome.result.image
      const text = screenshot === undefined ? report
        : !ctx.turn.toolImages ? `${report}\nscreenshot: none, this model cannot read images in tool results`
        : image ? report : `${report}\nscreenshot: none, it could not be taken`
      return { text, ...(image && screenshot !== undefined && ctx.turn.toolImages ? { images: [{ data: image.png, mimeType: 'image/png' }] } : {}) }
    }
  }]
}
