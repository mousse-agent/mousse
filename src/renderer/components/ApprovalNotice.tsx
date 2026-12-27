import { formatBinding, type CommandId } from '../../shared/commands'
import { COMPOSER_SELECTOR } from '../commands/commandContext'
import { useCommand, useCommandBindings } from '../commands/commandRegistry'
import { permissionIcon, permissionSummary } from '../chat/components/agent-elements/tools/permission-request'
import type { CurrentPermissionRequest } from '../hooks/usePermissionRequests'
import { scrollToMessage } from '../stores/chatNavigationStore'
import { useAppStore } from '../stores/appStore'
import { useComposerNotice, type ComposerNoticeProps } from './ComposerNotice'
import { queuedMessageFocused, steerKeyRecently } from '../lib/steerKey'

/** Why Deny and Approve wait while this window cannot reach the background service. */
export const APPROVAL_OFFLINE_REASON = "Can't answer until Mousse's background service reconnects"

/** What sending does while an approval waits, for the send button's tooltip and accessible name: it never answers it. */
export const SEND_AFTER_ANSWER_LABEL = 'Send: goes in once you answer'

function composerFocused(): boolean {
  const active = typeof document === 'undefined' ? null : document.activeElement
  return Boolean(active?.closest(COMPOSER_SELECTOR))
}

/**
 * The thread's waiting permission request at the composer. While its inline row is out of view (or
 * the composer holds text, which waits for the answer), the notice slot names the request with Deny and
 * Approve and a jump to the row. `approval.allow` (Ctrl/Cmd+Enter while the composer is empty) and
 * `approval.deny` (palette only by default) answer it from anywhere in the thread. The row and this
 * notice share the request's chosen answer, so it is sent once. While this window cannot reach the
 * background service, that notice shows on its own line above this one, and Deny and Approve stay
 * in place but wait, with the reason in their tooltips.
 */
export function ApprovalNotice({
  request,
  from,
  composerHasText,
  placed,
  isShown,
  keysActive = () => true,
  serviceLost = false
}: {
  request: CurrentPermissionRequest | null
  /** The device its turn came from, when that is another one. */
  from?: string | undefined
  composerHasText: boolean
  /** The request's row is in the transcript, so the jump can reach it. */
  placed: boolean
  /** False while this chat is kept mounted but not in view: its commands must not answer. */
  isShown: () => boolean
  keysActive?: () => boolean
  /** This window cannot reach the background service, so an answer would not reach the agent. */
  serviceLost?: boolean
}) {
  const bindings = useCommandBindings()
  const platform = useAppStore((state) => state.appInfo?.platform) ?? ''
  const controls = request?.controls ?? null
  const chosen = controls?.chosen ?? null
  const answerable = () => Boolean(controls && !chosen && !serviceLost && isShown() && keysActive())

  useCommand('approval.allow', () => controls?.onAnswer(controls.options.allow), () =>
    // From the composer with text in it the same key sends the message, which waits for the answer. On a queued message
    // it sends that message now (Steer).
    answerable() && !(composerHasText && composerFocused()) && !queuedMessageFocused() && !steerKeyRecently()
  )
  useCommand('approval.deny', () => controls?.onAnswer(controls.options.deny), answerable)

  const withKey = (label: string, id: CommandId) => {
    const binding = bindings[id]
    return binding ? `${label} (${formatBinding(binding, platform)})` : label
  }

  let notice: ComposerNoticeProps | null = null
  if (request && controls && (!request.inView || composerHasText)) {
    const summary = permissionSummary(request.prompt, request.action)
    const Icon = permissionIcon(summary.verb)
    const answer = (optionId: string) => () => controls.onAnswer(optionId)
    notice = {
      tone: 'warning',
      priority: 'approval',
      icon: <Icon size={14} strokeWidth={1.8} aria-hidden="true" />,
      // A message never answers it: what is typed waits for the answer.
      title: composerHasText ? 'Your message waits for this' : from ? `Approval for work from ${from}` : 'Approval',
      detail: `${summary.verb} ${summary.target}`,
      tooltip: request.prompt,
      label: 'Waiting approval',
      actions: [
        {
          label: 'Deny',
          title: serviceLost ? APPROVAL_OFFLINE_REASON : withKey('Deny', 'approval.deny'),
          blocked: chosen !== null || serviceLost,
          busy: chosen === controls.options.deny,
          onClick: answer(controls.options.deny)
        },
        {
          label: 'Approve',
          title: serviceLost ? APPROVAL_OFFLINE_REASON : withKey('Approve', 'approval.allow'),
          blocked: chosen !== null || serviceLost,
          busy: chosen === controls.options.allow,
          onClick: answer(controls.options.allow)
        }
      ],
      ...(placed ? { onJump: () => scrollToMessage(`permission:${request.requestId}`), jumpLabel: 'Show request' } : {})
    }
  }
  useComposerNotice(notice)
  return null
}
