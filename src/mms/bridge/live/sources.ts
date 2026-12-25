import type { LiveSubject } from '../../../shared/bridge/live'
import type { NodeId } from '../../../shared/net'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { DeviceLimits } from '../../access/deviceLimits'
import { DevicesRevision, PeopleHost } from '../../access/people'
import type { SqlitePeople } from '../../net/store/people'
import { botTerminalOwner } from '../../../shared/bots/personal/terminal'
import { botTalkUsages } from '../remote/botTalkUsage'
import { MmsRemoteBackend } from '../remote/MmsBackend'
import { ModelListRevision } from '../remote/modelListRevision'
import { DevicesHost } from '../routed/devicesHost'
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
  people: Pick<SqlitePeople, 'personOf' | 'onChange'>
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
  const page = [services.people ?? new PeopleHost(services), new DevicesHost(services)]
  const digest = async () => (await Promise.all(page.map((host) => host.digest()))).join('.')
  const devices = new DevicesRevision({ digest }, { people, events: services.events })
  const policy = new DeviceLimits(people)
  const limits: ConstructorParameters<typeof ThreadSource>[3] = {
    of: (reader) => policy.get(reader).maxPermissionMode,
    onChange: (listener) => policy.onChange(listener)
  }

  return (subject: LiveSubject, reader: NodeId) => {
    switch (subject.kind) {
      case 'lists':
        return { source: new ListsSource(services as unknown as ListsServices, { models, devices, groups: services.groupsMark, messages: services.orchestrator.parentMessages }) }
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
