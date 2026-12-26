import { outdatedComputerName } from '../../shared/bridge/computerErrors'
import { ASK_FULL, askForFull, refusedBy, useAskFull, type AskFull } from '../lib/askAccess'
import { openDevice, openSettingsSection } from '../lib/settingsNavigation'
import { useComposerNotice, type ComposerNoticeProps } from './ComposerNotice'

/** What the composer says went wrong: its line, the computer to update when that one is too old for the action, and the one whose owner refused it. */
export interface ComposerFailure {
  message: string
  update?: string
  refusedBy?: string
}

/** A composer failure from its line and the computer its details name, to update or to ask. */
export function composerFailure(message: string, error?: unknown): ComposerFailure {
  const update = error === undefined ? undefined : outdatedComputerName(error)
  const node = refusedBy(error)
  return { message, ...(update ? { update } : {}), ...(node ? { refusedBy: node } : {}) }
}

/**
 * Why something did not go out, as the composer's notice. When the computer that runs the thread is too
 * old to do the action, it offers to open Devices, where its update steps are; when its owner refused, to ask for Full.
 */
export function computerNotice(failure: ComposerFailure, onDismiss?: () => void, full?: AskFull): ComposerNoticeProps {
  const node = failure.refusedBy
  return {
    tone: 'error',
    title: failure.message,
    ...(failure.update ? { actions: [{ label: `Update ${failure.update}…`, onClick: () => openSettingsSection('connections') }] } : {}),
    ...(node && full === 'ask' ? { actions: [{ label: ASK_FULL, onClick: () => void askForFull(node) }] } : {}),
    ...(node && full === 'waiting' ? { actions: [{ label: 'Asked · waiting', onClick: () => openDevice(node) }] } : {}),
    ...(onDismiss ? { onDismiss } : {})
  }
}

export function ComputerNotice({ failure, onDismiss }: { failure: ComposerFailure; onDismiss?: () => void }) {
  useComposerNotice(computerNotice(failure, onDismiss, useAskFull(failure.refusedBy)))
  return null
}
