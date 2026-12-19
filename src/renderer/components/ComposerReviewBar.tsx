import { useRef, useState } from 'react'
import { ChevronDown, Reply, X } from '../lib/icons'
import { targetPick, type ComposerReviewTarget } from '../lib/composerReview'
import { noteReviewEffort, reviewAccountOf, type ReviewModel, type ReviewPick } from '../lib/modelReviewTargets'
import { reasoningLevelLabel } from '../../shared/modelVariants'
import { ReviewEffortMenu, ReviewModelMenu } from './ReviewModelMenu'
import '../styles/composerReview.css'

/** The model of `pick` among `models`: the one its account offers. */
export function reviewModelOf(models: readonly ReviewModel[], pick: Pick<ReviewPick, 'instanceId' | 'model'>): ReviewModel | undefined {
  return reviewAccountOf(models, pick)?.model
}

/**
 * The account name of a model several accounts offer, with a dropdown of the others. The level picked stays when the
 * other account offers it too.
 */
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
            const kept = pick.effort && reviewAccountOf(models, next)?.account.efforts.includes(pick.effort)
            onPick(kept ? { ...next, effort: pick.effort } : next)
          }}
        />
      )}
    </>
  )
}

/**
 * The reasoning level a review runs at, with a dropdown of the others its account offers for the model: shown only when
 * it offers some. A level picked is the one the next review of this model and account starts at too. Picking one, or
 * Escape in the list, gives focus back (`focusInput`), so typing goes on in the text box.
 */
function EffortSwitch({ models, pick, onPick, focusInput }: { models: readonly ReviewModel[]; pick: ReviewPick; onPick: (pick: ReviewPick) => void; focusInput?: () => void }) {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const account = reviewAccountOf(models, pick)?.account
  if (!account?.efforts.length) return null
  const current = pick.effort && account.efforts.includes(pick.effort) ? pick.effort : account.defaultEffort
  const label = current ? reasoningLevelLabel(current) : 'Default'
  return (
    <>
      <span className="composer-review-sep" aria-hidden>·</span>
      <button
        ref={buttonRef}
        type="button"
        className="composer-review-account composer-review-effort"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Effort ${label}, change effort`}
        title="Change effort"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => setOpen((value) => !value)}
      >
        <span>{label}</span>
        <ChevronDown size={12} aria-hidden />
      </button>
      {open && (
        <ReviewEffortMenu
          anchorRef={buttonRef}
          levels={account.efforts}
          {...(current ? { selected: current } : {})}
          label="Effort"
          {...(focusInput ? { returnFocus: focusInput } : {})}
          onClose={() => setOpen(false)}
          onPick={(effort) => {
            setOpen(false)
            noteReviewEffort(pick.instanceId, pick.model, effort)
            onPick({ ...pick, effort })
            focusInput?.()
          }}
        />
      )}
    </>
  )
}

export interface ComposerReviewBarProps {
  target: ComposerReviewTarget
  models: readonly ReviewModel[]
  /** Another account or level for the target; its anchor and excerpt stay. */
  onPick: (pick: ReviewPick) => void
  /** × on the target: the next message goes to the thread again. */
  onRemove: () => void
  /** × on the excerpt or the anchored reply: the review then reads the conversation up to its latest finished turn. */
  onRemoveAnchor: () => void
  /** The refused review's way forward: run it without read-only. */
  onRunWithoutReadOnly: () => void
  /** Focus back to the text box, after a level is picked or its list is closed with Escape. */
  focusInput?: () => void
}

/** What the review starts, said on hover. */
function reviewLineTitle(target: ComposerReviewTarget): string {
  if (target.isolated) return `${target.modelLabel} cannot be held read-only here, so it reviews in a workspace of its own, with a copy of this conversation`
  return target.readOnly === false ? 'Starts a subagent with a copy of this conversation' : 'Starts a read-only subagent with a copy of this conversation'
}

/**
 * The review the next message starts, above the composer's text box (issues #3456, #3496). The model is the chip in the
 * text, where it was tagged; this line holds what is chosen beside it: the account (when several offer the model) and
 * the reasoning level (when it offers levels), then the reply or text it reviews, and why the last try was refused with
 * what can be done.
 */
export function ComposerReviewBar({ target, models, onPick, onRemove, onRemoveAnchor, onRunWithoutReadOnly, focusInput }: ComposerReviewBarProps) {
  const anchorText = target.excerpt?.text ?? target.anchor?.text
  const refusal = target.refusal
  const pick = targetPick(target)
  return (
    <div className="composer-review" data-find-ignore>
      <div className="composer-review-line" title={reviewLineTitle(target)}>
        <span className="sr-only">Review with {target.modelLabel}</span>
        <span className="composer-review-note">{target.isolated ? 'Isolated review' : target.readOnly === false ? 'Review' : 'Read-only review'}</span>
        <AccountSwitch models={models} pick={pick} onPick={onPick} />
        <EffortSwitch models={models} pick={pick} onPick={onPick} {...(focusInput ? { focusInput } : {})} />
        <span className="composer-review-spacer" />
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
  /** A level the draft names (`ask opus xhigh …`), said beside the model. */
  effort?: string
}

/**
 * One muted line above the composer while the draft opens with "ask <model> …": the model and account a direct review
 * would run on, and Tab to make it one. Enter without Tab sends the draft to the thread as written.
 */
export function ComposerAskHint({ pick, models, onAccept, onPickAccount, effort }: ComposerAskHintProps) {
  return (
    <div className="composer-ask-hint" data-find-ignore>
      <button type="button" className="composer-ask-main" title="Ask directly (Tab)" onMouseDown={(event) => event.preventDefault()} onClick={onAccept}>
        Ask <span className="composer-ask-model">{pick.modelLabel}{effort ? ` · ${reasoningLevelLabel(effort)}` : ''}</span> directly
      </button>
      <AccountSwitch models={models} pick={pick} onPick={onPickAccount} />
      <span className="composer-review-spacer" />
      <kbd className="composer-ask-key">Tab</kbd>
    </div>
  )
}
