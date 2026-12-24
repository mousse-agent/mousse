import { isSpeechSpeed, type SpeechSpeed } from '../../../../shared/settings'
import { SPEECH_SPEEDS } from '../../../../shared/speechRelay'
import { END_OF_TURN_MS_RANGE, type VoiceAsk, type VoiceValues } from '../../../../shared/voiceAsk'
import type { BotAppToolDeps } from './bots'
import type { AppToolHost } from './host'
import { disabledInSettings, json, type Availability, type AppToolTurn, type MousseTool, type ToolCallContext, type ToolOutcome } from './types'

export const VOICE_SETTINGS_READ_TOOL = 'voice_settings_read'
export const VOICE_SETTINGS_SET_TOOL = 'voice_settings_set'
export const VOICE_CHAT_END_TOOL = 'voice_chat_end'
export const VOICE_TOOL_NAMES: readonly string[] = [VOICE_SETTINGS_READ_TOOL, VOICE_SETTINGS_SET_TOOL, VOICE_CHAT_END_TOOL]

export const VOICE_ONLY_REFUSAL = 'Voice settings tools are only available during voice chat.'
export const VOICE_END_ONLY_REFUSAL = 'voice_chat_end is only available during voice chat.'

/** Only a spoken turn (voice chat, or a spoken steer) has the voice settings tools. */
function spokenOnly(turn: AppToolTurn, name: string): Availability {
  if (!turn.spoken) return VOICE_ONLY_REFUSAL
  return turn.settingsEnabled(name) ? true : disabledInSettings(name)
}

/** Ending voice chat works in read-only modes too, since it does not edit files or settings; never a bot subagent or consult. */
function mayEndVoiceChat(turn: AppToolTurn): Availability {
  if (!turn.spoken) return VOICE_END_ONLY_REFUSAL
  if (turn.bot && turn.bot.role !== 'activation') return 'Only the bot itself can end voice chat, not a subagent or a consult.'
  return turn.settingsEnabled(VOICE_CHAT_END_TOOL) ? true : disabledInSettings(VOICE_CHAT_END_TOOL)
}

/** Works in read-only modes too, since changing voice chat settings does not touch project files; never a bot subagent or consult. */
function mayChangeVoiceSettings(turn: AppToolTurn): Availability {
  const spoken = spokenOnly(turn, VOICE_SETTINGS_SET_TOOL)
  if (spoken !== true) return spoken
  if (turn.bot && turn.bot.role !== 'activation') return 'Only the bot itself can change voice settings, not a subagent or a consult.'
  return true
}

function state(settings: VoiceValues): Record<string, unknown> {
  return { ...settings, availableSpeeds: [...SPEECH_SPEEDS] }
}

/** The speed one notch faster or slower along `SPEECH_SPEEDS`, or normal (1); `atLimit` when it cannot move. */
export function steppedSpeed(current: number, pace: 'faster' | 'slower' | 'normal'): { speed: SpeechSpeed; atLimit: boolean } {
  if (pace === 'normal') return { speed: 1, atLimit: false }
  const speeds = SPEECH_SPEEDS as readonly SpeechSpeed[]
  if (pace === 'faster') {
    const next = speeds.find((speed) => speed > current)
    return next === undefined ? { speed: speeds[speeds.length - 1], atLimit: true } : { speed: next, atLimit: false }
  }
  const lower = speeds.filter((speed) => speed < current)
  return lower.length === 0 ? { speed: speeds[0], atLimit: true } : { speed: lower[lower.length - 1], atLimit: false }
}

/**
 * `voice_settings_read` and `voice_settings_set`: during voice chat, the agent reads and changes how it speaks (read
 * aloud speed) and how voice chat listens (filler cues, end-of-turn pause), when the person asks ("speak
 * faster", "stop the filler"). `voice_chat_end` closes it. Each acts on the device whose words the turn answers, and
 * says what that device answered (`VoiceAsks`). Offered only on spoken turns.
 */
export function voiceTools(host: AppToolHost, bots?: () => BotAppToolDeps | undefined): MousseTool[] {
  const ask = (ctx: ToolCallContext, what: Pick<VoiceAsk, 'set' | 'end'>): Promise<VoiceValues> => {
    const asks = host.voice?.()
    if (!asks) throw new Error('Voice settings are not available in this profile.')
    const { threadId } = ctx.caller
    const botId = ctx.turn.bot ? host.botIdOf?.(threadId) : undefined
    return asks.ask(botId ? { botId } : { threadId }, what, ctx.turn.spoken?.node, ctx.signal)
  }
  const reportEndChip = (ctx: ToolCallContext, result: { status: string }): void => {
    if (!ctx.turn.bot) return
    const deps = bots?.()
    const at = deps?.host.activationOf(ctx.caller.threadId)
    if (at) deps?.activity?.onAppResult({ botId: at.botId, activationId: at.activationId, dispatchId: '' }, VOICE_CHAT_END_TOOL, result)
  }
  const speeds = SPEECH_SPEEDS.join(', ')
  return [
    {
      name: VOICE_SETTINGS_READ_TOOL,
      description:
        'Read the voice chat settings of the device the person is talking on: speed (read aloud speed), availableSpeeds, processingCues (short spoken fillers while a reply is slow), endOfTurnMs (pause that ends the person\'s turn). Voice chat only.',
      inputSchema: { type: 'object', properties: {} },
      access: 'reads',
      class: 'read',
      readOnlySafe: true,
      listed: () => Boolean(host.voice?.()),
      available: (turn) => spokenOnly(turn, VOICE_SETTINGS_READ_TOOL),
      describe: () => 'Read voice settings',
      handler: async (_args, ctx): Promise<ToolOutcome> => json(state(await ask(ctx, {})))
    },
    {
      name: VOICE_SETTINGS_SET_TOOL,
      description:
        `Change voice chat settings when the person asks ("speak faster", "speed up", "slower", "turn off the filler"). pace steps the speaking speed by 25% (faster, slower) or resets it (normal); or speed sets it exactly in 25% steps up to 300% (${speeds}). processingCues turns the short spoken fillers on or off; endOfTurnMs (${END_OF_TURN_MS_RANGE.min}-${END_OF_TURN_MS_RANGE.max}) is the pause that ends their turn. Applies at once on the device the person is talking on, and is kept there. Voice chat only.`,
      inputSchema: {
        type: 'object',
        properties: {
          speed: { type: 'number', enum: [...SPEECH_SPEEDS], description: 'Exact read aloud speed (25% steps up to 3x); 1 is normal. Not with pace.' },
          pace: { type: 'string', enum: ['faster', 'slower', 'normal'], description: 'One 25% step faster or slower (0.75x to 3x), or back to normal (1). Not with speed.' },
          processingCues: { type: 'boolean', description: 'Short spoken fillers while a reply is slow to start.' },
          endOfTurnMs: { type: 'integer', minimum: END_OF_TURN_MS_RANGE.min, maximum: END_OF_TURN_MS_RANGE.max, description: 'Silence, in ms, that ends the person\'s turn.' }
        }
      },
      // Voice chat is hands-free: never block on an on-screen approval dialog in Ask mode.
      access: 'actsAsCaller',
      class: 'read',
      listed: () => Boolean(host.voice?.()),
      available: mayChangeVoiceSettings,
      describe: (args) => (args.pace || args.speed !== undefined ? 'Change speaking speed' : 'Change voice settings'),
      handler: async (args, ctx): Promise<ToolOutcome> => {
        if (args.speed !== undefined && args.pace !== undefined) return { text: 'Pass speed or pace, not both.', isError: true }
        if (args.speed !== undefined && !isSpeechSpeed(args.speed)) return { text: `speed must be one of ${speeds}.`, isError: true }
        if (args.pace !== undefined && args.pace !== 'faster' && args.pace !== 'slower' && args.pace !== 'normal')
          return { text: 'pace must be faster, slower or normal.', isError: true }
        if (args.processingCues !== undefined && typeof args.processingCues !== 'boolean') return { text: 'processingCues must be true or false.', isError: true }
        if (args.endOfTurnMs !== undefined && !(Number.isInteger(args.endOfTurnMs) && (args.endOfTurnMs as number) >= END_OF_TURN_MS_RANGE.min && (args.endOfTurnMs as number) <= END_OF_TURN_MS_RANGE.max))
          return { text: `endOfTurnMs must be a whole number from ${END_OF_TURN_MS_RANGE.min} to ${END_OF_TURN_MS_RANGE.max}.`, isError: true }
        const patch: Partial<VoiceValues> = {}
        let before: VoiceValues | undefined
        let note: string | undefined
        if (args.speed !== undefined) patch.speed = args.speed as SpeechSpeed
        if (args.pace !== undefined) {
          before = await ask(ctx, {})
          const step = steppedSpeed(before.speed, args.pace as 'faster' | 'slower' | 'normal')
          patch.speed = step.speed
          if (step.atLimit) note = args.pace === 'faster' ? `Already at the fastest speed (${step.speed}x).` : `Already at the slowest speed (${step.speed}x).`
        }
        if (typeof args.processingCues === 'boolean') patch.processingCues = args.processingCues
        if (args.endOfTurnMs !== undefined) patch.endOfTurnMs = args.endOfTurnMs as number
        if (Object.keys(patch).length === 0) return { text: 'Pass at least one of speed, pace, processingCues or endOfTurnMs.', isError: true }
        const now = await ask(ctx, { set: patch })
        return json({ ...state(now), ...(before ? { before: { speed: before.speed } } : {}), ...(note ? { note } : {}) })
      }
    },
    {
      name: VOICE_CHAT_END_TOOL,
      description: 'End the active voice chat when the person asks to close it. It closes once your reply finishes speaking. Voice chat only.',
      inputSchema: { type: 'object', properties: {} },
      access: 'actsAsCaller',
      class: 'read',
      listed: () => Boolean(host.voice?.()),
      available: mayEndVoiceChat,
      describe: () => 'End voice chat',
      handler: async (_args, ctx): Promise<ToolOutcome> => {
        await ask(ctx, { end: true })
        const result = { status: 'closing', message: 'Voice chat closes once your reply finishes speaking.' }
        reportEndChip(ctx, result)
        return json(result)
      }
    }
  ]
}
