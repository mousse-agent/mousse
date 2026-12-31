import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { attachmentFileName } from '../../../shared/bots/personal/attachments'
import { isGroupPicture, type GroupDraftFile, type GroupFileInfo, type GroupMessageFile } from '../../../shared/groupFiles'
import { formatBytes } from '../../../shared/storage'
import { useImageGallery } from '../../chat/components/agent-elements/image-gallery'
import { Download, FileText, Loader2 } from '../../lib/icons'
import { SHOWN_BY_ITSELF, type BoxFile, type FileWarning, type GroupFiles, type PictureOf } from '../../stores/groupFiles'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import type { ProfileChat } from '../../stores/profileGroups'
import type { AttachedFile } from '../ChatComposer'
import { showToast } from '../ui/Toast'

/** What a channel's message box does with files. */
export type ComposerFiles = {
  /** This Group takes files now. */
  offered: boolean
  /** Says why a file pasted or dropped here was not taken. */
  refuse(): void
  held: readonly BoxFile[]
  set(next: AttachedFile[]): void
  retry(): void
}
const NONE: readonly BoxFile[] = []

export function useComposerFiles(chat: Pick<ProfileChat, 'store' | 'key' | 'files'>, view: GroupView): ComposerFiles {
  const { files, store } = chat
  const box = chat.key(view)
  const { groupId, revision } = view.group
  const { channelId } = view.channel
  const live = useStore(store, (s) => s.live)
  const read = useStore(store, (s) => s.read?.group.groupId === groupId && s.read.channel.channelId === channelId)
  // Asked once the channel's messages are there, and again when the Group or its connection changed: its server may be
  // another version.
  useEffect(() => {
    if (read) void files.ask(groupId)
  }, [files, groupId, revision, live, read])
  // While that is not known, it is asked again when something says that it may be answered now.
  useEffect(() => {
    if (!read) return
    const again = () => {
      if (!files.store.getState().offered.has(groupId)) void files.ask(groupId, true)
    }
    const stop = store.subscribe((now, before) => {
      if (now.revision !== before.revision) again()
    })
    const stopWords = useGroupsStore.subscribe((now, before) => {
      if (now.words !== before.words || now.openings !== before.openings) again()
    })
    return () => {
      stop()
      stopWords()
    }
  }, [files, store, groupId, read])
  const offered = useStore(files.store, (s) => s.offered.get(groupId) === true)
  const held = useStore(files.store, (s) => s.boxes.get(box) ?? NONE)
  return useMemo(() => {
    const place = { groupId, channelId }
    const owner = () => store.getState().owner
    const refuse = () => {
      const known = files.store.getState().offered.has(groupId)
      if (!known) void files.ask(groupId)
      showToast({
        key: 'groups.files',
        tone: 'attention',
        message: !files.can() ? 'Mousse can’t send files in Groups from this computer yet. Update Mousse here.'
          : known ? 'This Group can’t take pictures or files yet. Its server needs an update.'
          : 'Mousse is still checking whether this Group takes files. Try again in a moment.'
      })
    }
    return { offered, refuse, held, set: (next) => files.set(box, place, owner(), next), retry: () => files.retry(box, place, owner()) }
  }, [files, store, box, groupId, channelId, offered, held])
}

/** Why some files are not in the message, in one line. */
export function filesProblem(held: readonly BoxFile[]): string | undefined {
  const failures = held.flatMap((one) => (one.state === 'failed' ? [one] : []))
  if (!failures.length) return undefined
  const what = failures.length === 1 ? failures[0]!.attached.file.name : `${failures.length} files`
  const codes = new Set(failures.map((one) => one.code))
  if (codes.has('unprotected')) return 'This computer has no keyring to keep files safe until they are sent.'
  if (codes.has('storage_unavailable')) return `There was no room on this computer for ${what}.`
  if (codes.has('unreadable')) return `Mousse couldn’t read ${what}. It may have been moved or deleted.`
  if (codes.has('owner_unknown')) return `Mousse couldn’t confirm your account yet to add ${what}. Try again in a moment.`
  return `Mousse couldn’t add ${what} just now.`
}

/** What the person should know of the files before the message goes, and which ones it is about. */
export function filesWarnings(held: readonly BoxFile[]): { title: string; about: readonly BoxFile[] }[] {
  const of = (warning: FileWarning) => held.filter((one) => one.state === 'ready' && one.warning === warning)
  const keys = of('key')
  const photos = of('place')
  const what = photos.length === 1 ? photos[0]!.attached.file.name : `${photos.length} photos`
  return [
    { title: 'The pasted text looks like it holds a key. Whoever reads this message can use it.', about: keys },
    { title: `Mousse can’t take the location out of ${what}. Whoever reads this message may see where it was taken.`, about: photos }
  ].filter(({ about }) => about.length)
}

const wordsFor = (error: unknown) => {
  const code = (error as { code?: string } | null)?.code
  if (code === 'gone') return 'No longer there'
  if (code === 'access_denied') return 'You can’t open this any more'
  // Its bytes are not the ones its author sent. Reading it again gives the same.
  if (code === 'invalid_request' || code === 'trust_failed') return 'This file is damaged'
  return undefined
}

/** A message can name thousands of files. So many are drawn at first, and with each press on Show more: all at once would hold the window up. */
const AT_FIRST = 100
const AND_THEN = 500

type Shown = { info: GroupFileInfo; of?: PictureOf; preview?: string }

/**
 * The files of a message: pictures drawn in place, any other as its name and size with a download. A message written
 * here shows this window's own pictures until it is read back (`drafts`).
 */
export function GroupMessageFiles({ files, drafts, source, at, onSize }: {
  files?: readonly GroupMessageFile[]
  drafts?: readonly GroupDraftFile[]
  source: GroupFiles
  at: { groupId: string; channelId: string; messageId: string }
  /** A picture takes its room only once it is drawn. */
  onSize(): void
}) {
  const [most, setMost] = useState(AT_FIRST)
  const latest = useRef(onSize)
  latest.current = onSize
  const grown = useCallback(() => latest.current(), [])
  const count = (files ?? drafts ?? []).length
  if (!count) return null
  const left = count - most
  const starts = [0]
  for (let from = AT_FIRST; from < Math.min(count, most); from += AND_THEN) starts.push(from)
  return (
    <div className="group-files">
      {/* The browser styles every file again when something is put in after them, or taken away there. So new files come last
          in a box of their own, and the button is hidden once it has nothing more to show, never taken out. */}
      <div className="group-files-portion">
        {starts.map((from) => (
          <Portion key={from} files={files} drafts={drafts} source={source} {...at} from={from} to={from ? from + AND_THEN : AT_FIRST} onSize={grown} />
        ))}
      </div>
      {count > AT_FIRST && (
        <button type="button" className="settings-btn" style={left > 0 ? undefined : { display: 'none' }} onClick={() => setMost(most + AND_THEN)}>
          {left > AND_THEN ? `Show ${AND_THEN} more of ${left.toLocaleString('en-US')}` : left > 0 && `Show ${left} more`}
        </button>
      )}
    </div>
  )
}

/** Some of the files, one after the other. It is drawn again only when they changed, and not for the ones after it. */
const Portion = memo(function Portion({ files, drafts, source, groupId, channelId, messageId, from, to, onSize }: {
  files?: readonly GroupMessageFile[]
  drafts?: readonly GroupDraftFile[]
  source: GroupFiles
  groupId: string
  channelId: string
  messageId: string
  from: number
  to: number
  onSize(): void
}) {
  const shown: Shown[] = files
    ? files.slice(from, to).map((file) => ({ info: file, of: { groupId, channelId, messageId, file }, preview: drafts?.[file.index] && source.preview(drafts[file.index]!.fileId) }))
    : (drafts ?? []).slice(from, to).map((file) => ({ info: file, preview: source.preview(file.fileId) }))
  return (
    <div className="group-files-portion">
      {shown.map((one, index) =>
        isGroupPicture(one.info) && (one.of || one.preview)
          ? <Picture key={index} {...one} source={source} onSize={onSize} />
          : <FileRow key={index} {...one} source={source} />
      )}
    </div>
  )
})

function Picture({ info, of, preview, source, onSize }: Shown & { source: GroupFiles; onSize(): void }) {
  const frame = useRef<HTMLDivElement>(null)
  const gallery = useImageGallery()
  const [url, setUrl] = useState(preview ?? (of && source.shown(of)))
  const [problem, setProblem] = useState<{ words?: string }>()
  const [wanted, setWanted] = useState(Number(info.size) <= SHOWN_BY_ITSELF)
  const [seen, setSeen] = useState(typeof IntersectionObserver === 'undefined')
  const latest = useRef(of)
  latest.current = of
  const key = of && [of.groupId, of.channelId, of.messageId, of.file.index].join('/')
  // Only what is scrolled into sight is read.
  useEffect(() => {
    if (seen || !frame.current) return
    const observer = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && setSeen(true), { rootMargin: '200px' })
    observer.observe(frame.current)
    return () => observer.disconnect()
  }, [seen])
  const load = !url && !problem && wanted && seen && !!key
  useEffect(() => {
    if (!load) return
    let here = true
    source.picture(latest.current!).then(
      (address) => here && setUrl(address),
      (error: unknown) => here && setProblem({ words: wordsFor(error) })
    )
    return () => {
      here = false
    }
  }, [load, key, source])
  if (url)
    return (
      <button type="button" className="group-picture" title={info.name} aria-label={`Open ${info.name}`}
        onClick={() => {
          // It may have been let go of since it was drawn.
          if (!of || preview) return gallery?.open({ id: key ?? url, url, filename: info.name })
          void source.picture(of).then((address) => gallery?.open({ id: key!, url: address, filename: info.name }), () => undefined)
        }}>
        <img src={url} alt={info.name} onLoad={onSize} onError={() => (setUrl(undefined), setProblem({ words: 'Can’t be shown' }))} />
      </button>
    )
  if (problem?.words) return <FileRow info={info} of={of} source={source} note={problem.words} />
  return (
    <div ref={frame} className="group-picture is-waiting" role="group" aria-label={info.name}>
      {problem ? (
        <button type="button" className="settings-btn" onClick={() => setProblem(undefined)}>Couldn’t load it. Try again</button>
      ) : wanted ? (
        <Loader2 size={16} className="animate-spin" aria-label="Loading" role="img" />
      ) : (
        <button type="button" className="settings-btn" onClick={() => (setWanted(true), setSeen(true))}>Show picture · {formatBytes(Number(info.size))}</button>
      )}
    </div>
  )
}

function FileRow({ info, of, source, note }: Shown & { source: GroupFiles; note?: string }) {
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string>()
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => {
      here.current = false
    }
  }, [])
  // The name comes from another person: no folder and nothing a file system reads as more than a name.
  const name = attachmentFileName(info.name)
  const download = useCallback(async () => {
    setBusy(true)
    setProblem(undefined)
    try {
      const url = URL.createObjectURL(await source.download(of!, () => here.current))
      const link = document.createElement('a')
      link.href = url
      link.download = name
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
    } catch (error) {
      if (here.current) setProblem(wordsFor(error) ?? 'Couldn’t download it. Try again.')
    } finally {
      if (here.current) setBusy(false)
    }
  }, [of, name, source])
  return (
    <div className="group-file">
      <FileText size={16} aria-hidden />
      <span className="group-file-name" title={name}>{name}</span>
      <small role={problem ? 'alert' : undefined}>{problem ?? note ?? formatBytes(Number(info.size))}</small>
      {of && (
        <button type="button" className="settings-icon-btn" disabled={busy} title="Download" aria-label={`Download ${name}`} onClick={() => void download()}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
        </button>
      )}
    </div>
  )
}
