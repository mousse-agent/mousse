import { normalizeShortcuts, parseBinding, reservedMatches, type CommandId, type ShortcutOverrides } from './commands'

export const PILL_SHORTCUT_ACTIONS = {
  'pill.quickChat': 'quick-chat',
  'pill.voiceChat': 'voice-chat',
  'pill.dictate': 'dictate',
  'pill.toggle': 'toggle-pill',
  'pill.meetingNotes': 'meeting-notes'
} as const satisfies Partial<Record<CommandId, string>>

export type PillShortcutCommand = keyof typeof PILL_SHORTCUT_ACTIONS
export type PillAction = (typeof PILL_SHORTCUT_ACTIONS)[PillShortcutCommand]
export const STOP_MEETING_RECORDING_MESSAGE = 'Stop the meeting recording first'
export type PillShortcutStatus = {
  /** Use system shortcuts in a Wayland session. */
  waylandFallback: boolean
  /** Append ` --pill=<action>` to this quoted command. Development commands run from the checkout. */
  launchCommand?: { command: string; isDevelopment: boolean }
  /** Entries exist for bound commands when desktop registration is in use. */
  bindings: Partial<Record<PillShortcutCommand, 'registered' | 'in-use' | 'duplicate' | 'unsupported'>>
}

export type PillSize = 'small' | 'medium' | 'large'
export type PillMeetingSource = 'microphone' | 'computerAudio'
export type SystemAudioAvailability = { available: true; reason: null } | { available: false; reason: string }

/** The bead's position in screen coordinates. Negative coordinates can be on a display. */
export type PillPosition = { x: number; y: number }

// Measurements are in the pill page's CSS pixels. Main sizes the window for the
// page's zoom. The bead's offset tells the renderer where to draw it inside the
// returned window size.
export type PillSizeRequest = {
  layout: 'bead' | 'composer' | 'toast' | 'menu'
  width: number
  height: number
  beadSize: number
}

export type PillContentBounds = {
  width: number
  height: number
  beadX: number
  beadY: number
  /** The side with room for the menu, returned for the menu layout. */
  menuSide?: 'above' | 'below'
}

export const PILL_BEAD_SIZE: Record<PillSize, number> = { small: 48, medium: 56, large: 64 }

/**
 * How far the pill's fixed window reaches past the bead's box on each side, in the page's CSS pixels. Sideways it holds
 * the 360 px composer and toasts beside the smallest bead, with their shadow. Up or down it holds Quick chat's
 * seven-line composer with a full reply toast, a bot list of a dozen bots, More and the meeting card.
 */
export const PILL_FRAME_REACH = { x: 336, y: 440 }

/** A part the pill draws, in the page's CSS pixels: the window takes clicks there and lets the rest through. */
export type PillShapeRect = { x: number; y: number; width: number; height: number }

export type PillSettings = {
  enabled?: boolean
  /** Null uses the built-in bot. */
  botId?: string | null
  size?: PillSize
  restOpacity?: number
  toastSeconds?: number
  /** Desktop shortcut overrides, kept here so builds that predate the pill preserve them. */
  shortcuts?: ShortcutOverrides
  /** Positions keyed by screen layout. */
  position?: Record<string, PillPosition>
  voice?: {
    endOfTurnMs?: number
    /** Short spoken updates, such as "Let me check that for you.", while a reply is slow to start. */
    processingCues?: boolean
  }
  meeting?: {
    sources?: PillMeetingSource[]
  }
}

export const DEFAULT_PILL_SETTINGS = {
  enabled: false,
  botId: null,
  size: 'medium',
  restOpacity: 0.75,
  toastSeconds: 8,
  voice: { endOfTurnMs: 800, processingCues: true },
  meeting: { sources: ['microphone'] }
} as const satisfies PillSettings

/** Keep valid saved fields or refuse an invalid update through the protocol's error callback. */
export function parsePillSettings(
  value: unknown,
  platform: string,
  invalid: (path: string, expected: string) => void = () => {}
): PillSettings | undefined {
  function object(item: unknown, path: string, keys?: readonly string[]): Record<string, unknown> | undefined {
    if (item === undefined) return undefined
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalid(path, 'must be an object')
      return undefined
    }
    if (keys) {
      for (const key of Object.keys(item)) if (!keys.includes(key)) invalid(`${path}.${key}`, 'is not allowed')
    }
    return item as Record<string, unknown>
  }

  function field<K extends string, T>(
    source: Record<string, unknown>, key: K, path: string, accepts: (item: unknown) => item is T, expected: string
  ): Partial<Record<K, T>> {
    const item = source[key]
    if (item === undefined) return {}
    if (accepts(item)) return { [key]: item } as Record<K, T>
    invalid(`${path}.${key}`, expected)
    return {}
  }

  const pill = object(value, 'pill', ['enabled', 'botId', 'size', 'restOpacity', 'toastSeconds', 'shortcuts', 'position', 'voice', 'meeting'])
  if (!pill) return undefined

  const bool = (item: unknown): item is boolean => typeof item === 'boolean'
  const inRange = (min: number, max: number, whole = false) => (item: unknown): item is number =>
    typeof item === 'number' && item >= min && item <= max && (!whole || Number.isInteger(item))

  const shortcuts = object(pill.shortcuts, 'pill.shortcuts')
  for (const [id, binding] of Object.entries(shortcuts ?? {})) {
    if (binding === null) continue
    if (typeof binding !== 'string' || !parseBinding(binding) || reservedMatches(binding, platform).some((entry) => entry.hard)) {
      invalid(`pill.shortcuts.${id}`, 'must be a valid shortcut binding or null')
    }
  }
  const position = object(pill.position, 'pill.position')
  const positions: [string, PillPosition][] = []
  for (const [layout, item] of Object.entries(position ?? {})) {
    const path = `pill.position.${layout}`
    if (!layout.trim() || layout.length > 256 || ['__proto__', 'constructor', 'prototype'].includes(layout)) {
      invalid(path, 'must use a screen layout key of 1 to 256 characters')
      continue
    }
    const point = object(item, path, ['x', 'y'])
    const { x, y } = point ?? {}
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isSafeInteger(x) || !Number.isSafeInteger(y)) {
      invalid(path, 'must have whole-number x and y coordinates')
      continue
    }
    positions.push([layout, { x, y }])
  }

  // Speaking over a reply always interrupts it now; profiles saved while that was a setting still have
  // `interruptByVoice`, which is accepted and dropped.
  const voice = object(pill.voice, 'pill.voice', ['endOfTurnMs', 'interruptByVoice', 'processingCues'])
  const meeting = object(pill.meeting, 'pill.meeting', ['sources'])
  return {
    ...field(pill, 'enabled', 'pill', bool, 'must be a boolean'),
    ...field(pill, 'botId', 'pill', (item): item is string | null =>
      item === null || (typeof item === 'string' && item.trim().length > 0 && item.length <= 256),
    'must be a bot id or null'),
    ...field(pill, 'size', 'pill', (item): item is PillSize =>
      item === 'small' || item === 'medium' || item === 'large', 'must be small, medium or large'),
    ...field(pill, 'restOpacity', 'pill', inRange(0.1, 1), 'must be between 0.1 and 1'),
    ...field(pill, 'toastSeconds', 'pill', inRange(1, 60, true), 'must be a whole number from 1 to 60'),
    ...(shortcuts ? { shortcuts: normalizeShortcuts(shortcuts, platform, 'global') } : {}),
    ...(position ? { position: Object.fromEntries(positions) } : {}),
    ...(voice ? {
      voice: {
        ...field(voice, 'endOfTurnMs', 'pill.voice', inRange(500, 1500, true), 'must be a whole number from 500 to 1500'),
        ...field(voice, 'processingCues', 'pill.voice', bool, 'must be a boolean')
      }
    } : {}),
    ...(meeting ? {
      meeting: {
        ...field(meeting, 'sources', 'pill.meeting', (item): item is PillMeetingSource[] =>
          Array.isArray(item) && item.length > 0 && new Set(item).size === item.length &&
          item.every((source) => source === 'microphone' || source === 'computerAudio'),
        'must list microphone, computerAudio or both, without duplicates')
      }
    } : {})
  }
}
