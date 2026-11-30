export const INPUT_HELPER_REFUSAL_REASONS = [
  'accessibility',
  'wayland',
  'no-target',
  'target-changed',
  'modifiers-held',
  'elevated-window',
  'input-unavailable',
] as const

type KeyReason = typeof INPUT_HELPER_REFUSAL_REASONS[number] | 'helper-missing' | 'unsupported-platform'

export type KeyFailure =
  | { reason: 'accessibility'; openSettings: string }
  | { reason: Exclude<KeyReason, 'accessibility'>; openSettings?: never }

export type UndoHandle = { readonly target: string }

export type NonEmptyPaste =
  | { status: 'sent'; undo: UndoHandle; clipboard: 'restored' | 'restore-skipped' | 'changed' | 'restore-failed' }
  | ({ status: 'copied' } & KeyFailure)
  | { status: 'failed'; reason: 'clipboard-write-failed' | 'clipboard-read-failed' | 'clipboard-changed' }

export type PasteResult =
  | (NonEmptyPaste & { text: string })
  | { status: 'empty' }

export type UndoResult =
  | { status: 'sent' }
  | ({ status: 'refused' } & (KeyFailure | { reason: 'expired-undo' }))
