import { useState } from 'react'
import type { PullRequestFileContent } from '../../../shared/pullRequestFiles'
import { formatBytes } from '../review/reviewModel'

/** A changed picture, before and after. */
export function PictureSides({ sides, images, onRetry }: { sides: PullRequestFileContent; images: NonNullable<PullRequestFileContent['images']>; onRetry: () => void }) {
  const [failed, setFailed] = useState<string | null>(null)
  // An address is new with each read, so a failure belongs to the ones it was seen with.
  const addresses = `${images.original}\n${images.modified}`
  if (failed === addresses) {
    return (
      <div className="changes-card-note" role="alert">
        Couldn't load this picture
        <button type="button" className="changes-link" onClick={onRetry}>Retry</button>
      </div>
    )
  }
  const both = sides.original !== null && sides.modified !== null
  return (
    <div className="pr-pictures" data-both={both || undefined}>
      {([['Before', images.original, sides.original], ['After', images.modified, sides.modified]] as const).map(([label, address, side]) => address && side && (
        <Picture key={label} label={both ? label : sides.original ? 'Deleted' : 'New'} address={address} size={side && 'size' in side ? side.size : 0} onError={() => setFailed(addresses)} />
      ))}
    </div>
  )
}

function Picture({ label, address, size, onError }: { label: string; address: string; size: number; onError: () => void }) {
  const [pixels, setPixels] = useState<string | null>(null)
  return (
    <figure className="pr-picture">
      <figcaption>{label}<span className="pr-picture-facts">{[pixels, formatBytes(size)].filter(Boolean).join(', ')}</span></figcaption>
      <img
        src={address}
        alt={label}
        referrerPolicy="no-referrer"
        onLoad={(event) => setPixels(`${event.currentTarget.naturalWidth} × ${event.currentTarget.naturalHeight}`)}
        onError={onError}
      />
    </figure>
  )
}
