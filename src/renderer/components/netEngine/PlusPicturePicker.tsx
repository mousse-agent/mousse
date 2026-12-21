import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  PICTURE_NOT_OFFERED,
  type NetEnginePlusPicture,
  type NetEnginePlusProfile
} from '../../../shared/netEngine/local'
import { errorText } from '../devices/useDaemonCall'

/** How many places the picker keeps while the defaults are read (Plus offers 12). */
const PLACES = 12

/** The keys that move between pictures, and where each one goes from `index` of `count`. */
const MOVES: Record<string, (index: number, count: number) => number> = {
  ArrowRight: (index, count) => (index + 1) % count,
  ArrowDown: (index, count) => (index + 1) % count,
  ArrowLeft: (index, count) => (index - 1 + count) % count,
  ArrowUp: (index, count) => (index - 1 + count) % count,
  Home: () => 0,
  End: (_, count) => count - 1
}

const pictureName = (id: string) => id.charAt(0).toUpperCase() + id.slice(1)

/**
 * The Mousse ID picture picker under the Mousse ID row: the default pictures Plus offers, read each time it opens,
 * with the current one marked (an uploaded photo marks none). Choosing one saves it on the account through the
 * helper; the daemon shows the new profile at once, so the row, the sidebar footer and the account menu change
 * together. Uploads and the username stay on the dashboard.
 *
 * Keyboard: the grid is one tab stop (the marked picture, else the first); the arrow keys, Home and End move between
 * pictures without saving; Enter or Space chooses; Escape closes.
 */
export function PlusPicturePicker({
  profile,
  onClose,
  read
}: {
  profile: NetEnginePlusProfile
  onClose: () => void
  read: () => void
}) {
  const [pictures, setPictures] = useState<NetEnginePlusPicture[]>()
  const [choosing, setChoosing] = useState<string>()
  const [error, setError] = useState('')
  /** The picture the grid's tab stop is on, once the arrow keys moved it. */
  const [stop, setStop] = useState<string>()
  useEffect(() => {
    let live = true
    window.mousse.platformRequest
      .request<{ pictures: NetEnginePlusPicture[] }>('netEngine.plus.pictures', {})
      .then((reply) => {
        if (live) setPictures(reply.pictures)
      })
      .catch((cause) => {
        if (live) setError(errorText(cause))
      })
    return () => {
      live = false
    }
  }, [])
  const current = profile.avatarUrl ? pictures?.find((picture) => picture.url === profile.avatarUrl)?.id : undefined
  const tabStop = pictures?.some((picture) => picture.id === stop) ? stop : (current ?? pictures?.[0]?.id)
  // Opening the picker takes focus to its tab stop, once the pictures are there.
  const grid = useRef<HTMLDivElement>(null)
  const focused = useRef(false)
  useEffect(() => {
    if (focused.current || !pictures?.length) return
    focused.current = true
    grid.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus()
  }, [pictures])
  const save = (id: string) => window.mousse.platformRequest.request('netEngine.plus.setPicture', { id })
  const choose = async (id: string) => {
    if (choosing || id === current) return
    setChoosing(id)
    setError('')
    try {
      try {
        await save(id)
      } catch (cause) {
        // A daemon or helper that restarted since the list was read offers nothing yet: read the list again, once, and
        // save again when it still offers this picture. The grid keeps its pictures and mark meanwhile.
        if (errorText(cause) !== PICTURE_NOT_OFFERED) throw cause
        const reply = await window.mousse.platformRequest.request<{ pictures: NetEnginePlusPicture[] }>(
          'netEngine.plus.pictures',
          {}
        )
        setPictures(reply.pictures)
        if (!reply.pictures.some((picture) => picture.id === id)) throw cause
        await save(id)
      }
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setChoosing(undefined)
      read()
    }
  }
  const keyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      onClose()
      return
    }
    const pick = event.key === 'Enter' || event.key === ' '
    const move = MOVES[event.key]
    if (!pick && !move) return
    // While a picture is saved the others are disabled: neither a move nor another pick happens until it is done.
    if (choosing) {
      event.preventDefault()
      return
    }
    // Enter or Space chooses the focused picture here; preventDefault stops the button's own click, so it is chosen once.
    const focusedPicture = (event.target as HTMLElement).dataset?.picture
    if (pick) {
      if (!focusedPicture) return
      event.preventDefault()
      void choose(focusedPicture)
      return
    }
    if (!move || !pictures?.length) return
    event.preventDefault()
    const at = Math.max(0, pictures.findIndex((picture) => picture.id === tabStop))
    const next = pictures[move(at, pictures.length)]!
    setStop(next.id)
    grid.current?.querySelector<HTMLButtonElement>(`[data-picture="${next.id}"]`)?.focus()
  }
  return (
    <div className="plus-picture-picker" onKeyDown={keyDown}>
      {!error || pictures ? (
        <div
          ref={grid}
          className="plus-picture-grid"
          role="radiogroup"
          aria-label="Picture"
          aria-busy={(!pictures && !error) || !!choosing}
        >
          {pictures
            ? pictures.map((picture) => {
                const name = pictureName(picture.id)
                return (
                  <button
                    key={picture.id}
                    type="button"
                    role="radio"
                    aria-checked={picture.id === current}
                    aria-label={name}
                    title={name}
                    tabIndex={picture.id === tabStop ? 0 : -1}
                    className="plus-picture-option"
                    data-picture={picture.id}
                    disabled={!!choosing && choosing !== picture.id}
                    onFocus={() => setStop(picture.id)}
                    onClick={() => void choose(picture.id)}
                  >
                    <img src={picture.url} alt="" referrerPolicy="no-referrer" draggable={false} />
                  </button>
                )
              })
            : Array.from({ length: PLACES }, (_, index) => <span key={index} className="plus-picture-place" />)}
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="chat-error devices-error">
          {error}
        </p>
      ) : (
        <p className="settings-muted plus-picture-note">Upload a photo or change your username in the dashboard.</p>
      )}
    </div>
  )
}
