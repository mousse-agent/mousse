import { Children, memo, useContext, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { BotFilesContext, reason, resolveInBotFolder, type BotFilesHost } from './botFilesHost'
import type { Components } from 'streamdown'
import { FileText, FolderOpen, Image as ImageIcon, X } from '../../lib/icons'
import { Markdown, restoreMousseHref, type MarkdownImages } from '../../chat/components/agent-elements/markdown'
import { LinkLabel, threadLinkLabel } from '../../chat/components/agent-elements/link-label-view'
import { ThreadChip } from '../ThreadChip'
import { BotTag } from './BotTag'
import { classifyLink, routeLink } from '../../utils/chatLinks'
import { isBinaryContent, isDocumentView, viewKindForPath, type DocumentViewKind } from '../../utils/fileEditor'
import { fileLocation, isAbsolutePath } from '../../utils/filesBrowse'
import { DocumentViewer } from '../documents/DocumentViewer'
import { FullScreenButton, useFileViewRegion } from '../fileViewer/FileViewRegion'
import { ImageViewer } from '../fileViewer/ImageViewer'
import { VideoPlayer } from '../media/VideoPlayer'
import { showChatOnly } from '../../../shared/chatOnly'
import { parseMousseFileLink } from '../../../shared/chatReferences'
import type { BotChatMessage } from '../../../shared/bots/personal/chat'
import { BotMarkdownImage, BotPicturesContext, BotWebPictureContext, useFileImage, type BotWebPictureSource } from './BotImages'
import { botPathLabel, joinCodeToPunctuation, linkBotPaths, pathName } from './botPaths'
import { ownerChipMarkdown, type OwnerFile } from './ownerChips'
import { MathInline } from '../../markdown/math/MathView'
import { readMathClass } from '../../markdown/math/math-markup'
import { parseQualifiedId, qualifyId, unqualifyId } from '../../../shared/threadRef'
import { parseRef } from '../../../shared/ref'
import { useAppStore } from '../../stores/appStore'
import { useBotsStore } from '../../stores/botsStore'
import { openNativeWebTab } from '../../stores/nativeBrowserStore'
import { botIdHere, useSelfNode } from '../../lib/computers'
import { openBotMessage } from '../../lib/botMessageLink'
import { botFileKind } from './botFileKinds'

/**
 * Files a bot names in its chat: each path is a chip with the file's name (its full path on hover). A click opens it
 * in the Files pane beside the chat; Show in folder opens its folder in the computer's file manager.
 */

export { reason, useBotFiles } from './botFilesHost'

export function BotFilesProvider({ botId, open, failed, openBrowser, remote, computer, filesFolder, children }: BotFilesHost & { children: ReactNode }) {
  // Kept while its parts are the same: every link, file chip and picture of the chat reads it, and draws again when it changes.
  const value = useMemo<BotFilesHost>(() => ({ botId, open, ...(failed ? { failed } : {}), ...(openBrowser ? { openBrowser } : {}), ...(remote ? { remote } : {}), ...(computer ? { computer } : {}), ...(filesFolder ? { filesFolder } : {}) }), [botId, open, failed, openBrowser, remote, computer, filesFolder])
  return <BotFilesContext.Provider value={value}>{children}</BotFilesContext.Provider>
}

const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp)$/i
/** Inline code this long or shorter, without spaces, never breaks inside. */
const WHOLE_CODE = 40

/**
 * The actions on a file of this computer (localFiles in the preload): Show in folder selects it in File Explorer,
 * Finder or the Files app; Save as… copies it where the owner picks. A refusal ("Can't find notes.md. It may have
 * been moved or deleted.") is said through `failed`. `open` is a chip's click on a full path: a file goes to `show`
 * (the Files pane), a folder opens in the file manager.
 */
export const fileActions = {
  open: (path: string, show: (path: string) => void, failed?: (message: string) => void) => {
    // A short name is read from the chat's own folder by the pane.
    if (!isAbsolutePath(path)) return show(path)
    void window.mousse.localFiles.open(path).then((kind) => { if (kind === 'file') show(path) }).catch((error) => failed?.(reason(error)))
  },
  showInFolder: (path: string, failed?: (message: string) => void) => { void window.mousse.localFiles.showInFolder(path).catch((error) => failed?.(reason(error))) },
  saveAs: (path: string, failed?: (message: string) => void) => { void window.mousse.localFiles.saveCopy(path).catch((error) => failed?.(reason(error))) }
}

/** One file the bot named: its name, a click to open it here, and Show in folder. A picture also shows above the reply. */
export function BotPathChip({ path, label: named }: { path: string; label?: string }) {
  const host = useContext(BotFilesContext)
  // `label`: the name the owner's message gives its own file (the saved copy's name may differ).
  const label = named || botPathLabel(path, host?.botId)
  // A path of another computer: its words only, never opened or shown in a folder here.
  if (host?.remote) return <span className="bot-path-text" title={path}>{label}</span>
  const Icon = IMAGE_FILE.test(path) ? ImageIcon : FileText
  const open = () => (host ? host.open(path) : routeLink(`mousse-file://open?path=${encodeURIComponent(path)}`))
  return <span className="bot-path">
    <span className="bot-path-chip">
      <button type="button" className="bot-path-open" title={path} aria-label={`Open ${label}`} onClick={open}>
        <Icon size={13} aria-hidden /><span>{label}</span>
      </button>
      <button type="button" className="bot-path-folder" title="Show in folder" aria-label={`Show ${label} in folder`} onClick={() => fileActions.showInFolder(path, host?.failed)}>
        <FolderOpen size={13} aria-hidden />
      </button>
    </span>
  </span>
}

/**
 * Keys and their values as a small card: a facts card (`show_card`). `title`: the card's title, above its rows. A list
 * of bold keys in a reply ("- **Left:** …") stays a plain list: only a card the bot attached is drawn as one.
 */
export function KeyValueRows({ rows, title }: { rows: ReadonlyArray<{ key: string | number; label: ReactNode; value: ReactNode }>; title?: string }) {
  return <dl className="bot-kv" {...(title ? { 'aria-label': title } : {})}>
    {title && <div className="bot-kv-title">{title}</div>}
    {rows.map((row) => <div key={row.key} className="bot-kv-row"><dt>{row.label}</dt><dd>{row.value}</dd></div>)}
  </dl>
}

/** The path a link opens, when it names a file of this computer by its full path. */
function linkedPath(href: string | undefined): string | undefined {
  if (!href) return undefined
  const restored = restoreMousseHref(href)
  const file = parseMousseFileLink(restored)
  // A short path is read against the bot's files folder (`BotLink`), never opened as written.
  if (file) return isAbsolutePath(file.path) ? file.path : undefined
  const route = classifyLink(restored)
  return route.kind === 'relative-file' && isAbsolutePath(route.path) ? route.path : undefined
}

/**
 * The bot chat's image rule, on every Markdown of a bot's chat (the owner's messages included): a reply can be shaped by
 * what the bot read on the web, so a web picture is a link and never loads, SVG never shows, a `<picture>`'s sources are
 * dropped, and its blocks are cached apart from a thread's (`MarkdownImages`, `BotMarkdownImage`).
 */
export const BOT_IMAGES: MarkdownImages = { Image: BotMarkdownImage }

/**
 * A bot message's Markdown elements that differ from a thread's: a file link is the file's chip, and short inline
 * code stays whole. Its images follow `BOT_IMAGES`, which no element here replaces.
 * Kept for the module's life (see `Markdown`).
 */
/**
 * The thread a link in a chat's message names, as this window names it. A bot of another computer names that
 * computer's threads by their own ids there (`<bot's node>:<id>` here); a link it already qualified keeps its computer,
 * this one's included, which the chip reads as this computer's thread. A plain id is not always one of its computer's,
 * though: a bot also writes the plain id of a thread it read on another computer, this one included. So a plain id this
 * window lists (`listed`) on no thread of the bot's computer but on another one (thread ids are unique on every
 * computer) names that one; an id it lists nowhere is the bot's computer's, which is asked for it. The owner's own
 * message (`byOwner`) keeps its links as written: a plain id there names a thread of this computer. A reference
 * (`cmp_<computer>:<id>`) is kept as written by anyone.
 */
export function chatThreadId(threadId: string, botId: string | undefined, remote: boolean, byOwner: boolean, listed: readonly { id: string }[] = []): string {
  // A reference (`cmp_<computer>:<id>`) names its computer itself, the same on every device: never qualified again.
  if (!remote || byOwner || !botId || parseQualifiedId(threadId) || parseRef(threadId)) return threadId
  const node = parseQualifiedId(botId)?.node
  if (!node) return threadId
  const there = qualifyId(node, threadId)
  if (listed.some((thread) => thread.id === there)) return there
  return listed.find((thread) => unqualifyId(thread.id) === threadId)?.id ?? there
}

/** `chatThreadId` against the threads this window lists, kept current as they change. */
export function useChatThreadId(threadId: string | undefined, botId: string | undefined, remote: boolean, byOwner: boolean): string | undefined {
  return useAppStore((state) => (threadId === undefined ? undefined : chatThreadId(threadId, botId, remote, byOwner, state.threads)))
}

/**
 * The bot an id in a chat's message names (a link to a bot or one of its messages, the sender of a bot's message), as
 * this window names it. A bot of another computer writes the bots of its computer by their own ids there, which are
 * `<bot's node>:<id>` here; an id that names its computer keeps it, and this computer's is named by its plain id. The
 * owner's own message (`byOwner`) keeps its plain ids: the owner wrote them here, for this computer's bots.
 */
export function chatBotId(botId: string, chatBot: string | undefined, remote: boolean, byOwner: boolean, self: string | undefined): string {
  const named = parseQualifiedId(botId)
  if (named) return botIdHere(named.node, named.id, self)
  const node = remote && !byOwner && chatBot ? parseQualifiedId(chatBot)?.node : undefined
  return node ? botIdHere(node, botId, self) : botId
}

/** `chatBotId` with this computer's node, read only for a chat of another computer's bot or a qualified id. */
export function useChatBotId(botId: string | undefined, chatBot: string | undefined, remote: boolean, byOwner: boolean): string | undefined {
  const self = useSelfNode(botId !== undefined && (remote || parseQualifiedId(botId) !== undefined))
  return botId === undefined ? undefined : chatBotId(botId, chatBot, remote, byOwner, self)
}

/**
 * A link in a bot's message: a file of this computer is its chip, a thread its chip too, a link the app refuses is
 * plain text. `byOwner`: the owner wrote it, not the bot.
 */
export function BotLink({ href: written, children, byOwner = false, ...props }: { href?: string; children?: ReactNode; byOwner?: boolean } & Record<string, unknown>) {
  const host = useContext(BotFilesContext)
  const path = linkedPath(written)
  const href = written && restoreMousseHref(written)
  const route = !path && href ? classifyLink(href) : undefined
  const threadId = useChatThreadId(route?.kind === 'thread' ? route.threadId : undefined, host?.botId, host?.remote === true, byOwner)
  const botId = useChatBotId(route?.kind === 'bot' ? route.botId : undefined, host?.botId, host?.remote === true, byOwner)
  if (path) return <BotPathChip path={path} />
  if (!href || !route || route.kind === 'reject') return <span>{children}</span>
  // A bot of another computer links no file here.
  if (host?.remote && (route.kind === 'file' || route.kind === 'relative-file')) return <span>{children}</span>
  // A file link never leaves the bot's chat: a short path opens from its files folder, any other one stays text.
  if (route.kind === 'file' || route.kind === 'relative-file') {
    const inFolder = isAbsolutePath(route.path) ? route.path : resolveInBotFolder(host?.filesFolder, route.path)
    return inFolder ? <BotPathChip path={inFolder} /> : <span>{children}</span>
  }
  // A thread link is the same chip a thread's reply shows: the thread's title and live status.
  if (route.kind === 'thread') return <ThreadChip {...(host?.botId ? { botId: host.botId } : {})} threadId={threadId ?? route.threadId} label={threadLinkLabel(href, children)} />
  // One of the owner's bots tagged in it: that bot's face and name, which open its chat.
  if (route.kind === 'bot' && !route.messageId) return <BotTag botId={botId ?? route.botId}>{children}</BotTag>
  // One message of a bot's chat: that bot as this window names it.
  if (route.kind === 'web') {
    const open = (event: MouseEvent<HTMLAnchorElement>) => {
      event.preventDefault()
      if (!event.metaKey && !event.ctrlKey && host?.openBrowser && !host.remote) {
        // A web link opens as a new tab of the bot's own native browser, which its side panel then shows.
        const homeThreadId = useBotsStore.getState().bots.find((entry) => entry.id === host.botId)?.homeThreadId
        if (homeThreadId) {
          const shown = host.openBrowser
          void openNativeWebTab(homeThreadId, route.url).then(() => shown(), (error: unknown) => {
            const message = (error as { message?: unknown } | null)?.message
            host.failed?.(typeof message === 'string' && message ? message : 'The bot’s browser could not open this link')
          })
          return
        }
      }
      window.open(route.url, '_blank', 'noopener,noreferrer')
    }
    return <a {...props} href={href} className="an-md-link" onClick={open}>
      <LinkLabel href={href}>{children}</LinkLabel>
    </a>
  }
  const follow = route.kind === 'bot' && route.messageId ? () => void openBotMessage(botId ?? route.botId, route.messageId!) : () => routeLink(href)
  return <a {...props} href={href} className="an-md-link" onClick={(event) => { event.preventDefault(); follow() }}>
    <LinkLabel href={href}>{children}</LinkLabel>
  </a>
}

const botMarkdownComponents: Partial<Components> = {
  a: ({ href, children, node: _node, ...props }) => <BotLink href={href} {...props}>{children}</BotLink>,
  // Inline code stays inline, so the punctuation after it stays with it. A short piece without spaces never breaks
  // inside (a file name or a flag reads whole); a longer one wraps anywhere. Inline math is drawn as a thread draws it.
  inlineCode: ({ children, node: _node, ...props }) => {
    const math = readMathClass(props.className)
    const text = Children.toArray(children).join('')
    if (math) return <MathInline tex={text} display={math.display} delimiter={math.delimiter} />
    return <code {...props} className={`an-md-code${text.length <= WHOLE_CODE && !/\s/.test(text) ? ' is-whole' : ''}`}>{children}</code>
  }
}

const ownerMarkdownComponents: Partial<Components> = {
  // A file of the message is its chip, under the name the owner sent it with (`ownerChipMarkdown`).
  a: ({ href, children, node: _node, ...props }) => {
    const path = linkedPath(href)
    return path ? <BotPathChip path={path} label={Children.toArray(children).join('')} /> : <BotLink href={href} {...props} byOwner>{children}</BotLink>
  }
}

/**
 * The owner's message in its bubble: its Markdown, with each file the text names (`[image: shot.png]`) drawn as that
 * file's chip in place, as a thread's prompt draws it.
 */
export const OwnerMarkdown = memo(function OwnerMarkdown({ text, files, className }: { text: string; files: readonly OwnerFile[]; className?: string }) {
  return <Markdown content={ownerChipMarkdown(text, files)} className={className} images={BOT_IMAGES} components={ownerMarkdownComponents} person />
})

/** A bot message's text, drawn as a thread's reply is (headings, lists, tables, code), with its paths as chips. */
// Memoized: a bubble that renders again for its corner alone (its time moving to a later message) leaves its words alone.
export const BotMarkdown = memo(function BotMarkdown({ text, className, streaming, messageId, pictures }: { text: string; className?: string; streaming?: boolean; messageId?: string; pictures?: BotChatMessage['pictures'] }) {
  // `streaming`: a reply being written, whose new words fade in as they show (`useFlowingText`). Its pictures from the
  // web wait for the posted message, which names them (`messageId`): the bot's computer hands over only what a stored
  // message shows.
  const markdown = <Markdown content={joinCodeToPunctuation(linkBotPaths(showChatOnly(text, { live: streaming })))} className={className} images={BOT_IMAGES} components={botMarkdownComponents} {...(streaming ? { streaming: true, revealWords: true } : {})} />
  const source: BotWebPictureSource = messageId ? { messageId } : streaming ? 'pending' : null
  // What the message says its pictures are, so each box has the picture's size before its bytes come. Always there,
  // described or not, so a description that comes later keeps the pictures drawn (and their boxes) where they are.
  const sized = <BotPicturesContext.Provider value={pictures}>{markdown}</BotPicturesContext.Provider>
  return source ? <BotWebPictureContext.Provider value={source}>{sized}</BotWebPictureContext.Provider> : sized
})

/** The language a file's code block is highlighted as, from its name. */
const LANGUAGES: Record<string, string> = {
  py: 'python', ts: 'ts', tsx: 'tsx', js: 'js', mjs: 'js', cjs: 'js', jsx: 'jsx', json: 'json', svg: 'xml', xml: 'xml',
  html: 'html', css: 'css', sh: 'bash', ps1: 'powershell', yml: 'yaml', yaml: 'yaml', toml: 'toml', sql: 'sql', rs: 'rust', go: 'go'
}
/** What the pane reads of a long file. */
const MAX_TEXT = 200_000

/** A text file as the pane shows it: Markdown as a reply, anything else as one code block. */
export function filePreviewMarkdown(path: string, text: string): string {
  const extension = /\.([^.\\/]+)$/.exec(path)?.[1]?.toLowerCase() ?? ''
  if (extension === 'md' || extension === 'markdown') return text
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((run) => run[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}${LANGUAGES[extension] ?? 'text'}\n${text}\n${fence}`
}

type TextRead = { state: 'loading' } | { state: 'failed' } | { state: 'read'; text: string; cut: boolean }

function useFileText(path: string, enabled: boolean): TextRead {
  const [read, setRead] = useState<TextRead>({ state: 'loading' })
  useEffect(() => {
    if (!enabled) return
    let live = true
    setRead({ state: 'loading' })
    const at = fileLocation(path)
    window.mousse.fs.readFile(at.path, undefined, null, at.root)
      .then(({ content: text }) => { if (live) setRead({ state: 'read', text: text.slice(0, MAX_TEXT), cut: text.length > MAX_TEXT }) })
      .catch(() => { if (live) setRead({ state: 'failed' }) })
    return () => { live = false }
  }, [path, enabled])
  return read
}

function ImagePreview({ path }: { path: string }) {
  const image = useFileImage(path)
  if (image?.failed) return <p className="bot-file-state bot-file-state-pad">Can't show this picture.</p>
  if (!image?.url) return <p className="bot-file-state bot-file-state-pad">Opening…</p>
  return <ImageViewer src={image.url} alt={pathName(path)} compact />
}

type DocumentRead =
  | { state: 'loading' }
  | { state: 'failed'; message: string }
  | { state: 'ready'; data: Uint8Array }

function DocumentPreview({ path, kind }: { path: string; kind: DocumentViewKind }) {
  const [read, setRead] = useState<DocumentRead>({ state: 'loading' })
  useEffect(() => {
    let live = true
    setRead({ state: 'loading' })
    const at = fileLocation(path)
    window.mousse.fs.readAsset(at.path, undefined, null, at.root)
      .then((asset) => {
        if (!live) return
        const bytes = asset.data instanceof Uint8Array
          ? new Uint8Array(asset.data.buffer, asset.data.byteOffset, asset.data.byteLength)
          : Uint8Array.from(asset.data)
        setRead({ state: 'ready', data: bytes })
      })
      .catch((error) => {
        if (live) setRead({ state: 'failed', message: reason(error) || "Can't open this file." })
      })
    return () => { live = false }
  }, [path])
  if (read.state === 'loading') return <p className="bot-file-state bot-file-state-pad">Opening…</p>
  if (read.state === 'failed') return <p className="bot-file-state bot-file-state-pad">{read.message}</p>
  return <DocumentViewer key={path} kind={kind} path={path} data={read.data} compact />
}

type VideoOpen = { state: 'loading' } | { state: 'failed' } | { state: 'ready'; url: string }

/**
 * A video, played from the file in byte ranges (the Files panel's stream) in the side panels' player (`VideoPlayer`).
 * Its stream is released when the pane closes or opens another file. One that can't be played says why and offers its
 * folder, to open it in another app.
 */
function VideoPreview({ path }: { path: string }) {
  const host = useContext(BotFilesContext)
  const [open, setOpen] = useState<VideoOpen>({ state: 'loading' })
  useEffect(() => {
    const fs = window.mousse.fs
    const release = (url: string) => { void fs.releaseMediaUrl(url).catch(() => undefined) }
    let live = true
    let url: string | undefined
    setOpen({ state: 'loading' })
    const at = fileLocation(path)
    fs.openMediaUrl(at.path, undefined, null, at.root).then((media) => {
      if (!live) return release(media.url)
      url = media.url
      setOpen({ state: 'ready', url: media.url })
    }, () => { if (live) setOpen({ state: 'failed' }) })
    return () => {
      live = false
      if (url) release(url)
    }
  }, [path])
  return <VideoPlayer
    url={open.state === 'ready' ? open.url : open.state === 'failed' ? null : undefined}
    label={pathName(path)}
    {...(host?.remote ? {} : { actions: <button type="button" className="settings-btn" onClick={() => fileActions.showInFolder(path, host?.failed)}>Show in folder</button> })}
  />
}

/** A sound, played from the file in byte ranges, with the player's own controls. */
function AudioPreview({ path }: { path: string }) {
  const [open, setOpen] = useState<VideoOpen>({ state: 'loading' })
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const fs = window.mousse.fs
    let live = true
    let url: string | undefined
    const at = fileLocation(path)
    fs.openMediaUrl(at.path, undefined, null, at.root).then((media) => {
      if (!live) { void fs.releaseMediaUrl(media.url).catch(() => undefined); return }
      url = media.url
      setOpen({ state: 'ready', url: media.url })
    }, () => { if (live) setOpen({ state: 'failed' }) })
    return () => {
      live = false
      if (url) void fs.releaseMediaUrl(url).catch(() => undefined)
    }
  }, [path])
  if (open.state === 'failed' || failed) return <p className="bot-file-state">This sound can't be played here.</p>
  if (open.state === 'loading') return <p className="bot-file-state">Opening…</p>
  return <audio className="bot-file-audio-player" src={open.url} controls preload="metadata" aria-label={pathName(path)} onError={() => setFailed(true)} />
}

function TextPreview({ path }: { path: string }) {
  const read = useFileText(path, true)
  if (read.state === 'loading') return <p className="bot-file-state">Opening…</p>
  if (read.state === 'failed') return <p className="bot-file-state">Can't open this file.</p>
  if (isBinaryContent(read.text)) return <p className="bot-file-state">Binary files can't be previewed here.</p>
  return <>
    <BotMarkdown text={filePreviewMarkdown(path, read.text)} className="bot-markdown bot-file-text" />
    {read.cut && <p className="bot-file-state">Showing the start of this file.</p>}
  </>
}

/** The Files pane beside a bot's chat: the file a chip opened, with Show in folder and Close. */
export function BotFilePane({ botId, path, onClose }: { botId: string; path: string; onClose(): void }) {
  const label = botPathLabel(path, botId)
  const host = useContext(BotFilesContext)
  const kind = viewKindForPath(path)
  const isImage = IMAGE_FILE.test(path)
  const isDocument = isDocumentView(kind)
  const isVideo = kind === 'video'
  const isAudio = !isImage && botFileKind(path) === 'audio'
  // A sound's player gains nothing from the whole window.
  const region = useFileViewRegion(!isAudio)
  return <aside ref={region.ref} tabIndex={-1} className={`bot-file-pane file-view-region${region.fullScreen ? ' is-file-full-screen' : ''}`} aria-label={`File ${label}`} onKeyDown={region.onKeyDown}>
    <header className="bot-file-head">
      <span className="bot-file-name" title={path}>{label}</span>
      {/* A bot of another computer's file is a copy here: its folder is on that computer, not here. */}
      {!region.fullScreen && !host?.remote && <button type="button" className="bot-file-button" title="Show in folder" aria-label="Show in folder" onClick={() => fileActions.showInFolder(path, host?.failed)}><FolderOpen size={15} aria-hidden /></button>}
      {!isAudio && <FullScreenButton region={region} className="bot-file-button" size={15} />}
      {!region.fullScreen && <button type="button" className="bot-file-button" title="Close" aria-label="Close file" onClick={onClose}><X size={15} aria-hidden /></button>}
    </header>
    <div className={`bot-file-body${isDocument || isImage ? ' is-document' : isVideo ? ' is-video' : ''}`}>
      <region.Provider>
        {isImage ? <ImagePreview key={path} path={path} />
          : isDocument ? <DocumentPreview key={path} path={path} kind={kind} />
          : isVideo ? <VideoPreview key={path} path={path} />
          : isAudio ? <AudioPreview key={path} path={path} />
          : <TextPreview key={path} path={path} />}
      </region.Provider>
    </div>
  </aside>
}
