import { createContext, useContext, useLayoutEffect, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'

const OwnLines = createContext<Dispatch<SetStateAction<number>> | null>(null)

/**
 * Pictures with no words between them share their line, as many as fit (`.an-md-pictures`), once each says it takes a
 * line of its own (`useOwnLine`); a row with a badge or a link in it is words, and keeps no box. Counted here, since a
 * stylesheet that asks what a row holds makes Chromium restyle the whole transcript whenever anything is added to it.
 */
export function PictureRow({ count, children }: { count: number; children: ReactNode }) {
  const [ownLines, setOwnLines] = useState(0)
  return <OwnLines.Provider value={setOwnLines}><span className={ownLines === count ? 'an-md-pictures' : undefined}>{children}</span></OwnLines.Provider>
}

/** Tells the row a picture is in, if any, whether its box (`pictureFrame`) takes a line of its own. */
export function useOwnLine(className: string | undefined): void {
  const setOwnLines = useContext(OwnLines)
  const own = !!className && !className.includes('is-in-line')
  useLayoutEffect(() => {
    if (!own || !setOwnLines) return
    setOwnLines((count) => count + 1)
    return () => setOwnLines((count) => count - 1)
  }, [own, setOwnLines])
}
