import { Type, type Tool } from '@earendil-works/pi-ai'

export type QuickActionKind = 'send-current' | 'send-new-chat' | 'bash'

export interface StagedQuickAction {
  label: string
  kind: QuickActionKind
  payload: string
}

export interface CreatedQuickAction extends StagedQuickAction {
  id: string
  createdAt: string
  updatedAt: string
}

export const QUICK_ACTION_KINDS: QuickActionKind[] = ['send-current', 'send-new-chat', 'bash']

export function describeQuickActionKind(kind: QuickActionKind): string {
  if (kind === 'send-new-chat') return 'new chat + send'
  if (kind === 'bash') return 'terminal command'
  return 'send here'
}

/** Shared with the renderer (`src/renderer/lib/quickActions.ts`) — keep limits in sync. */
export function validateStagedQuickAction(input: Record<string, unknown>): string | undefined {
  const { label, kind, payload } = input
  if (typeof label !== 'string' || !label.trim()) {
    return 'A non-empty label is required.'
  }
  if (label.trim().length > 60) {
    return 'Label must be 60 characters or fewer.'
  }
  if (kind !== 'send-current' && kind !== 'send-new-chat' && kind !== 'bash') {
    return `Kind must be one of: ${QUICK_ACTION_KINDS.join(', ')}.`
  }
  if (typeof payload !== 'string' || !payload.trim()) {
    return kind === 'bash'
      ? 'A shell command is required.'
      : 'The message to send is required.'
  }
  if (payload.length > 4000) {
    return 'Content must be 4000 characters or fewer.'
  }
  return undefined
}

/**
 * Where a created action went: the Actions list of the calling thread's project (kept by the computer that holds the
 * project, so every computer that shows the project lists it), or, with no project, this computer's windows.
 */
export type QuickActionPlace = { project: string } | void

export class QuickActionTools {
  /**
   * `projectOf`: the name of the project a thread's new action would go to, or undefined when it would go to this
   * computer's windows. Read before the call to say so in its ask, and to ask unless the run has Full access.
   */
  constructor(
    private publishCreated: (action: CreatedQuickAction, threadId?: string) => QuickActionPlace,
    readonly projectOf: (threadId: string) => string | undefined = () => undefined
  ) {}

  getToolDefinitions(): Tool[] {
    return [
      {
        name: 'create_quick_action',
        description:
          'Create a reusable quick-action button in the Actions list of the thread side card ' +
          "(the thread's project's Actions list, on every computer that shows the project; with no project, this computer's). " +
          'Call only when the user asks for a reusable action, shortcut, or button. ' +
          'It asks the user first unless the permission mode allows edits; ' +
          'never claim the action exists until the tool result confirms it was created. ' +
          'Kinds: send-current (send the message in the current chat), ' +
          'send-new-chat (open a new chat and send the message there), ' +
          'bash (open a new terminal tab and run the shell command).',
        parameters: Type.Object({
          label: Type.String({ description: 'Button label shown in the Actions list (max 60 chars).' }),
          kind: Type.String({
            description: 'One of: send-current, send-new-chat, bash.'
          }),
          payload: Type.String({
            description: 'For send kinds: the chat message. For bash: the shell command.'
          })
        })
      }
    ]
  }

  isQuickActionTool(name: string): boolean {
    return name === 'create_quick_action'
  }

  /**
   * Creates the quick action. Whether to ask first is decided before this runs, by the run's permission mode (or a
   * personal bot's grant). `signal`: the call was abandoned (its turn stopped, its request closed); nothing is created after it.
   * `threadId`: the calling thread, whose project gets the action; absent, the action goes to this computer's windows.
   */
  async execute(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    threadId?: string
  ): Promise<{ text: string; isError: boolean }> {
    try {
      if (name !== 'create_quick_action') {
        return { text: `Unknown quick-action tool: ${name}`, isError: true }
      }
      const validationError = validateStagedQuickAction(args)
      if (validationError) {
        return { text: validationError, isError: true }
      }
      const staged: StagedQuickAction = {
        label: String(args.label).trim(),
        kind: args.kind as QuickActionKind,
        payload: String(args.payload)
      }
      if (signal?.aborted) return { text: `Quick action "${staged.label}" was not created — the call was cancelled.`, isError: true }
      const timestamp = new Date().toISOString()
      const created: CreatedQuickAction = {
        ...staged,
        id: crypto.randomUUID(),
        createdAt: timestamp,
        updatedAt: timestamp
      }
      const place = this.publishCreated(created, threadId)
      return {
        text:
          `Quick action created: "${created.label}" (${describeQuickActionKind(created.kind)}). ` +
          (place
            ? `It is now in the Actions list of the project "${place.project}" on every computer that has this project, ` +
              `in the side card of its threads, and runs on whichever of them it is pressed.`
            : `It is now available in the thread side card's Actions list.`),
        isError: false
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      return { text: message, isError: true }
    }
  }
}
