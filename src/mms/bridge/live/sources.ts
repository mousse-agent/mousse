import type { LiveSubject } from '../../../shared/bridge/live'
import type { NodeId } from '../../../shared/net'
import type { MmsProfileServices } from '../../MmsProfileServices'
import type { SqliteNodePolicy } from '../../net/store/nodePolicy'
import { botTerminalOwner } from '../../../shared/bots/personal/terminal'
import { botTalkUsages } from '../remote/botTalkUsage'
import { MmsRemoteBackend } from '../remote/MmsBackend'
import { ModelListRevision } from '../remote/modelListRevision'
import { DevicesRevision, type DevicesHost } from '../routed/devicesHost'
import { botsFeedSource, botStreamSource } from './bots'
import { ListsSource, type ListsServices } from './lists'
import type { LiveViewsOptions } from './LiveViews'
import { TerminalSource, TERMINAL_LIMITS } from './terminal'
import { ThreadSource } from './thread'

/** Every view kept listens to the same few services: room for the ones read and the idle ones (`LiveViews`). */
const LISTENERS = 256

/** Where each kind of live view of this profile comes from. */
export function liveSources(
  services: MmsProfileServices,
  policy: Pick<SqliteNodePolicy, 'get' | 'saved' | 'list' | 'onChange'>,
  /** What answers `devices.read`, whose revision the lists carry. */
  host: Pick<DevicesHost, 'digest'>
): LiveViewsOptions['source'] {
  const emitters: Array<{ getMaxListeners(): number; setMaxListeners(count: number): unknown } | undefined> = [
    services.orchestrator,
    services.questions,
    services.threads,
    services.threadRuntimes,
    services.pullRequestWatch,
    services.ptyManager,
    services.personalBots?.events
  ]
  for (const emitter of emitters) if (emitter && emitter.getMaxListeners() < LISTENERS) emitter.setMaxListeners(LISTENERS)
  services.events.setMaxListeners(LISTENERS)

  const threads = new MmsRemoteBackend(services)
  const models = new ModelListRevision({ harness: services.harness, settings: services.settings })
  const bots = {
    onChange: (listener: () => void) => {
      const events = services.personalBots?.events
      events?.on('changed', listener)
      const offReach = services.botReach?.onChange(listener)
      return () => {
        events?.off('changed', listener)
        offReach?.()
      }
    }
  }
  const devices = new DevicesRevision(host, { policy, bots, events: services.events })
  const limits: ConstructorParameters<typeof ThreadSource>[3] = {
    of: (reader) => policy.get(reader).maxPermissionMode,
    onChange: (listener) => policy.onChange(listener)
  }

  return (subject: LiveSubject, reader: NodeId) => {
    switch (subject.kind) {
      case 'lists':
        return { source: new ListsSource(services as unknown as ListsServices, { models, devices, groups: services.groupsMark, voiceLearning: services.voiceLearning.mark, messages: services.orchestrator.parentMessages }) }
      case 'thread':
        return { source: new ThreadSource(services, threads, subject.threadId!, limits) }
      case 'terminal':
        return {
          source: new TerminalSource(services, subject.botId ? botTerminalOwner(subject.botId) : subject.threadId!, subject.ptyId!),
          limits: TERMINAL_LIMITS
        }
      case 'bots':
        return { source: botsFeedSource(services, reader, models), key: `bots\n${reader}` }
      case 'bot':
        return {
          source: botStreamSource(services, reader, subject.botId!, botTalkUsages(services, models)),
          key: `bot\n${subject.botId}\n${reader}`
        }
    }
  }
}
