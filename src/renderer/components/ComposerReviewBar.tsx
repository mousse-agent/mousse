import { useRef, useState } from 'react'
import { AtSign, ChevronDown, Reply, X } from '../lib/icons'
import type { ComposerReviewTarget } from '../lib/composerReview'
import type { ReviewModel, ReviewPick } from '../lib/modelReviewTargets'
import { ReviewModelMenu } from './ReviewModelMenu'
import '../styles/composerReview.css'

/** The model of `pick` among `models`: the one its account offers. */
export function reviewModelOf(models: readonly ReviewModel[], pick: Pick<ReviewPick, 'instanceId' | 'model'>): ReviewModel | undefined {
  return models.find((model) => model.model === pick.model && model.accounts.some((account) => account.instanceId === pick.instanceId))
}

/** The account name beside a model, with a dropdown of its other accounts when it has several. */
function AccountSwitch({ models, pick, onPick, label }: { models: readonly ReviewModel[]; pick: ReviewPick; onPick: (pick: ReviewPick) => void; label?: string }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const model = reviewModelOf(models, pick)
  if (!model || model.accounts.length < 2) return null
  const account = model.accounts.find((entry) => entry.instanceId === pick.instanceId)
  return (
    <>
      <span className="composer-review-sep" aria-hidden>·</span>
      <button
        ref={buttonRef}
        type="button"
        className="composer-review-account"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Account ${account?.label ?? pick.accountLabel ?? ''}, change account`}
        title="Change account"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="review-status-dot" data-status={account?.status ?? 'ready'} aria-hidden />
        <span>{label ?? account?.label ?? pick.accountLabel}</span>
        <ChevronDown size={12} aria-hidden />
      </button>
      {open && (
        <ReviewModelMenu
          anchorRef={buttonRef}
          models={models}
          accountsOf={model}
          selected={pick}
          placement="above-start"
          label={`${model.label} accounts`}
          onClose={() => setOpen(false)}
          onPick={(next) => {
            setOpen(false)
            onPick(next)
          }}
        />
      )}
    </>
  )
}

export interface ComposerReviewBarProps {
  target: ComposerReviewTarget
  models: readonly ReviewModel[]
  /** Another account (or model) for the target; its anchor and excerpt stay. */
  onPick: (pick: ReviewPick) => void
  /** × on the target: the next message goes to the thread again. */
  onRemove: () => void
  /** × on the excerpt or the anchored reply: the review then reads the conversation up to its latest finished turn. */
  onRemoveAnchor: () => void
  /** The refused review's way forward: run it without read-only. */
  onRunWithoutReadOnly: () => void
}

/**
 * The review the next message starts, above the composer's text box (issue #3456): `@Model · account`, the reply or
 * text it reviews, and why the last try was refused with what can be done. The model and account shown are exactly the
 * ones it runs on.
 */
export function ComposerReviewBar({ target, models, onPick, onRemove, onRemoveAnchor, onRunWithoutReadOnly }: ComposerReviewBarProps) {
  const anchorText = target.excerpt?.text ?? target.anchor?.text
  const refusal = target.refusal
  return (
    <div className="composer-review" data-find-ignore>
      <div className="composer-review-line" title={target.readOnly === false ? 'Starts a subagent with a copy of this conversation' : 'Starts a read-only subagent with a copy of this conversation'}>
        <AtSign size={13} strokeWidth={2} className="composer-review-icon" aria-hidden />
        <span className="sr-only">Review with </span>
        <span className="composer-review-model">{target.modelLabel}</span>
        <AccountSwitch models={models} pick={target} onPick={onPick} />
        <span className="composer-review-spacer" />
        <span className="composer-review-note">{target.readOnly === false ? 'Review' : 'Read-only review'}</span>
        <button type="button" className="composer-review-remove" aria-label={`Remove ${target.modelLabel}`} title="Send to this thread instead" onClick={onRemove}>
          <X size={14} strokeWidth={2} aria-hidden />
        </button>
      </div>
      {anchorText ? (
        <div className="composer-review-line composer-review-anchor">
          <Reply size={13} strokeWidth={2} className="composer-review-icon" aria-hidden />
          <span className="sr-only">{target.excerpt ? 'Reviewing the text: ' : 'Reviewing the reply: '}</span>
          <span className="composer-review-anchor-text" title={anchorText}>{target.excerpt ? `“${anchorText}”` : anchorText}</span>
          <button type="button" className="composer-review-remove" aria-label={target.excerpt ? 'Remove the excerpt' : 'Remove the reply'} title="Review the whole conversation instead" onClick={onRemoveAnchor}>
            <X size={14} strokeWidth={2} aria-hidden />
          </button>
        </div>
      ) : null}
      {refusal ? (
        <div className="composer-review-refusal" role="alert">
          <span className="composer-review-refusal-text">{refusal.message}</span>
          {refusal.remedy === 'without_read_only' ? (
            <button type="button" className="composer-review-remedy" onClick={onRunWithoutReadOnly}>Run without read-only</button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export interface ComposerAskHintProps {
  pick: ReviewPick
  models: readonly ReviewModel[]
  /** Tab, or a click on the hint: the draft's "ask <model>" opening becomes the review target. */
  onAccept: () => void
  /** Another account for the hint's model. */
  onPickAccount: (pick: ReviewPick) => void
}

/**
 * One muted line above the composer while the draft opens with "ask <model> …": the model and account a direct review
 * would run on, and Tab to make it one. Enter without Tab sends the draft to the thread as written.
 */
export function ComposerAskHint({ pick, models, onAccept, onPickAccount }: ComposerAskHintProps) {
  return (
    <div className="composer-ask-hint" data-find-ignore>
      <button type="button" className="composer-ask-main" title="Ask directly (Tab)" onMouseDown={(event) => event.preventDefault()} onClick={onAccept}>
        Ask <span className="composer-ask-model">{pick.modelLabel}</span> directly
      </button>
      <AccountSwitch models={models} pick={pick} onPick={onPickAccount} />
      <span className="composer-review-spacer" />
      <kbd className="composer-ask-key">Tab</kbd>
    </div>
  )
}
