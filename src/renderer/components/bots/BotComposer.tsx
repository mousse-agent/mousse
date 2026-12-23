import type { ReactNode } from 'react'
import { ChatComposer, type AttachedFile, type ChatComposerProps, type VoiceMessage } from '../ChatComposer'
import { ComposerNoticeProvider } from '../ComposerNotice'
import { BotEmojiButton } from './BotEmoji'

const NO_VOICE: VoiceMessage[] = []
const NO_SKILLS: never[] = []
const NO_FILES: AttachedFile[] = []
const ignore = () => {}

export interface BotComposerProps extends Omit<
  ChatComposerProps,
  | 'attachedFiles'
  | 'onAttachedFilesChange'
  | 'enabledSkills'
  | 'disableSkillsPicker'
  | 'slashCommands'
  | 'voiceMessages'
  | 'onVoiceMessagesChange'
  | 'extraActions'
> {
  attachedFiles?: AttachedFile[]
  onAttachedFilesChange?: (files: AttachedFile[]) => void
  /** Finds this composer's textarea for the emoji picker. */
  field: () => HTMLTextAreaElement | null
  /** Optional controls rendered left of the emoji button (e.g. remote bot chat access grant). */
  leadingActions?: ReactNode
  /** Notices rendered above the composer pill, sharing the composer's notice dock. */
  notices?: ReactNode
  /** Whether to show the emoji picker button (default true). */
  showEmoji?: boolean
}

/**
 * Shared messenger composer shell used by personal bot chats and Group channels:
 * the flat pill `ChatComposer` with no thread run settings or skills, plus emoji and the notice dock.
 */
export function BotComposer({
  field,
  leadingActions,
  notices,
  showEmoji = true,
  attachedFiles = NO_FILES,
  onAttachedFilesChange = ignore,
  ...props
}: BotComposerProps) {
  return (
    <ComposerNoticeProvider>
      {notices}
      <ChatComposer
        {...props}
        attachedFiles={attachedFiles}
        onAttachedFilesChange={onAttachedFilesChange}
        voiceMessages={NO_VOICE}
        onVoiceMessagesChange={ignore}
        enabledSkills={NO_SKILLS}
        disableSkillsPicker
        slashCommands={false}
        extraActions={
          leadingActions || showEmoji ? (
            <>
              {leadingActions}
              {showEmoji && (
                <BotEmojiButton
                  field={field}
                  value={props.input}
                  onChange={props.onInputChange}
                />
              )}
            </>
          ) : undefined
        }
      />
    </ComposerNoticeProvider>
  )
}
