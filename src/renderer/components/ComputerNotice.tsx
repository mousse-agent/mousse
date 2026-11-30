import { outdatedComputerName } from '../../shared/bridge/computerErrors'
import { openSettingsSection } from '../lib/settingsNavigation'
import { useComposerNotice, type ComposerNoticeProps } from './ComposerNotice'

/** What the composer says went wrong: its line, and the computer to update when that one is too old for the action. */
export interface ComposerFailure {
  message: string
  update?: string
}

/** A composer failure from its line and, for an "update needed" failure, the computer its details name. */
export function composerFailure(message: string, error?: unknown): ComposerFailure {
  const update = error === undefined ? undefined : outdatedComputerName(error)
  return { message, ...(update ? { update } : {}) }
}

/**
 * Why something did not go out, as the composer's notice. When the computer that runs the thread is too
 * old to do the action, it offers to open Devices, where its update steps are.
 */
export function computerNotice(failure: ComposerFailure, onDismiss?: () => void): ComposerNoticeProps {
  return {
    tone: 'error',
    title: failure.message,
    ...(failure.update ? { actions: [{ label: `Update ${failure.update}…`, onClick: () => openSettingsSection('connections') }] } : {}),
    ...(onDismiss ? { onDismiss } : {})
  }
}

export function ComputerNotice({ failure, onDismiss }: { failure: ComposerFailure; onDismiss?: () => void }) {
  useComposerNotice(computerNotice(failure, onDismiss))
  return null
}
