import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { NetEnginePlusPicture, NetEnginePlusProfile } from '../../../shared/netEngine/local'
import { errorText } from '../devices/useDaemonCall'

/** The default pictures as last read: the picker opens with them at once the next time, and reads them again. */
let knownPictures: NetEnginePlusPicture[] | undefined

/** How many places the picker keeps while the defaults are read (Plus offers 12). */
const PLACES = 12

const pictureName = (id: string) => id.charAt(0).toUpperCase() + id.slice(1)

/**
 * The Mousse ID picture picker under the Mousse ID row: the default pictures Plus offers, the current one marked
 * (an uploaded photo marks none). Choosing one saves it on the account through the helper; the daemon shows the
 * new profile at once, so the row, the sidebar footer and the account menu change together. Uploads and the
 * username stay on the dashboard.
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
  const [pictures, setPictures] = useState(knownPictures)
  const [choosing, setChoosing] = useState<string>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    window.mousse.platformRequest
      .request<{ pictures: NetEnginePlusPicture[] }>('netEngine.plus.pictures', {})
      .then((reply) => {
        if (!live) return
        knownPictures = reply.pictures
        setPictures(reply.pictures)
      })
      .catch((cause) => {
        if (live && !knownPictures) setError(errorText(cause))
      })
    return () => {
      live = false
    }
  }, [])
  // Opening the picker takes focus to the current picture (or the first), once the pictures are there.
  const grid = useRef<HTMLDivElement>(null)
  const focused = useRef(false)
  useEffect(() => {
    if (focused.current || !pictures?.length) return
    focused.current = true
    const options = grid.current?.querySelectorAll<HTMLButtonElement>('[role=radio]')
    const checked = grid.current?.querySelector<HTMLButtonElement>('[aria-checked=true]')
    ;(checked ?? options?.[0])?.focus()
  }, [pictures])
  const current = profile.avatarUrl ? pictures?.find((picture) => picture.url === profile.avatarUrl)?.id : undefined
  const choose = async (id: string) => {
    if (choosing || id === current) return
    setChoosing(id)
    setError('')
    try {
      await window.mousse.platformRequest.request('netEngine.plus.setPicture', { id })
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setChoosing(undefined)
      read()
    }
  }
  const close = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    event.stopPropagation()
    onClose()
  }
  return (
    <div className="plus-picture-picker" onKeyDown={close}>
      <div ref={grid} className="plus-picture-grid" role="radiogroup" aria-label="Picture" aria-busy={!pictures || !!choosing}>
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
                  className="plus-picture-option"
                  data-choosing={choosing === picture.id || undefined}
                  disabled={!!choosing && choosing !== picture.id}
                  onClick={() => void choose(picture.id)}
                >
                  <img src={picture.url} alt="" referrerPolicy="no-referrer" draggable={false} />
                </button>
              )
            })
          : !error && Array.from({ length: PLACES }, (_, index) => <span key={index} className="plus-picture-place" />)}
      </div>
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
