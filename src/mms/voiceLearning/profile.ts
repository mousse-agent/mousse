import type { MmsProfileServices } from '../MmsProfileServices'
import { threadSharing } from '../data/localOnlyThreads'
import type { VoiceLearningModelOption } from '../../shared/voiceLearning'
import { isSpeechModel } from '../../shared/voiceModels'
import { collectConversations } from './conversations'
import { VoiceLearningService } from './VoiceLearningService'

const ANSWER_CHARS = 20_000
const ANSWER_MS = 3 * 60_000
/** The most of a bot's newest messages one look reads. */
const BOT_MESSAGES = 2_000

/** Voice Learning over one profile's threads, bots and models. Built with the profile; everything is read when it runs. */
export function profileVoiceLearning(services: MmsProfileServices, homeDir: string): VoiceLearningService {
  const models = (): VoiceLearningModelOption[] =>
    (services.harness?.listedLlmProviders({ kind: 'device' }) ?? []).flatMap(({ instanceId, label, models: listed }) =>
      instanceId
        // It answers in writing: a model that only listens or speaks cannot.
        ? listed.filter((model) => !isSpeechModel(model) && services.harness?.admitsOneShot?.(instanceId, model.id, 'voice_learning')).map((model) => ({ providerId: instanceId, providerLabel: label, modelId: model.id, label: model.label }))
        : [])
  const service = new VoiceLearningService({
    homeDir,
    now: () => Date.now(),
    models,
    collect: (after, behind, signal) => {
      const sharing = threadSharing(services.threads)
      return collectConversations({
        threads: services.threads,
        // Private threads, those below one, and bots' own threads (a bot's chat is read below) are left out.
        readable: (thread) => !thread.incognito && sharing(thread.id, thread) === 'shared',
        bots: () => services.personalBots?.chats(BOT_MESSAGES) ?? []
      }, after, behind, signal)
    },
    ask: async (model, system, prompt, signal) =>
      (await services.harness!.oneShot({
        selection: { instanceId: model.providerId, model: model.modelId },
        purpose: 'title',
        task: 'voice_learning',
        system,
        prompt,
        maxChars: ANSWER_CHARS,
        deadlineMs: ANSWER_MS,
        signal
      })).text
  })
  service.onChange(() => services.events.emit({ channel: 'protocol:event', data: { type: 'voiceLearning.changed', data: {} } }))
  return service
}
