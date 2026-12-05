import { RefreshCw } from '../../lib/icons'

/** Retry on a picture that could not be read: an icon button in its box. */
export function PictureRetry({ name, onRetry }: { name: string; onRetry(): void }) {
  return <button type="button" className="bot-picture-retry" aria-label={`Try loading ${name} again`} title="Try again" onClick={onRetry}><RefreshCw size={14} aria-hidden /></button>
}
