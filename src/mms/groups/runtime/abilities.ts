import type { Harness } from '../../harness/gateway'
import type { McpManager } from '../../integrations/mcp/McpManager'
import { DomainRpcError } from '../../protocol/domainRegistry'
import {
  answerGroup, GroupPersonalBots, mcpCalendar, receiveAbility, runAbility,
  type AbilityWork, type AnswerWork, type CalendarBindings, type CalendarCall,
  type PersonalBotStore, type ReturnedAbility, type Fence, type Snapshot
} from '../abilities'
import { reservations, type ActionJournal } from '../abilities/reservations'
import { publication, type AbilityTransport } from '../abilities/publication'
import type { GroupPermissionHandlers } from '../registerPermissions'

export type { ActionJournal, ActionRecord } from '../abilities/reservations'
export type { AbilityTransport, AbilityMessage } from '../abilities/publication'
export { personalBotStore, type PersonalOwnerStream } from '../abilities/personal'

export interface AbilityPorts {
  profileId: string
  groupId: string
  /** Revoke permanently on logout, Group change, or loss of the verified privacy prerequisites. */
  lifetime: AbortSignal
  active(profileId: string, groupId: string): boolean
  harness: Pick<Harness, 'titleListing' | 'oneShot'>
  /** The Group work manager, never a personal tool catalogue. */
  manager: Pick<McpManager, 'lookupTool' | 'callTool'>
  isolatedProfileId: string
  bindings: CalendarBindings
  personal: PersonalBotStore
  journal: ActionJournal
  transport: AbilityTransport
  work: Pick<AnswerWork & AbilityWork, 'current' | 'record' | 'prompt' | 'confirmations'>
}

/** Additional constraints imposed by a signed dispatch, never a substitute for policy. */
export interface DispatchBinding {
  snapshot(current: Snapshot): void
  destination(fence: Fence): void
  action(digest: string): void
}

/** Construct only for verified Group work. No renderer entry point to run a tool or supply a prompt. */
export function groupAbilities(ports: AbilityPorts, binding?: DispatchBinding) {
  const { profileId, groupId, lifetime, work, harness, bindings, isolatedProfileId,
    personal: store, manager, journal, transport } = ports
  function check(group: string, signal: AbortSignal) {
    if (!profileId || !groupId || group !== groupId || signal.aborted || lifetime.aborted ||
        !ports.active(profileId, groupId))
      throw new DomainRpcError('cannot_check', 'Cannot check the readers.')
  }

  const handlers: GroupPermissionHandlers = {
    async 'groups.personal.list'(input, signal = lifetime) {
      check(input.groupId, signal)
      const result = await new GroupPersonalBots(store).list(input)
      check(input.groupId, signal)
      return result
    },
    async 'groups.personal.add'(input, signal = lifetime) {
      check(input.groupId, signal)
      const personal = new GroupPersonalBots({
        list: group => store.list(group),
        admit: (key, build) => store.admit(key, snapshot => {
          check(key.groupId, signal)
          return build(snapshot)
        })
      })
      const result = await personal.add(input)
      check(input.groupId, signal)
      return result
    }
  }

  function worker(signal: AbortSignal): AnswerWork & AbilityWork {
    const calendar = mcpCalendar(manager, {
      selected: (fence, kind, resource) => {
        check(fence.group, signal)
        binding?.destination(fence)
        return bindings.selected(fence, kind, resource)
      },
      assertCurrent(fence, kind, resource, pin) {
        check(fence.group, signal)
        binding?.destination(fence)
        if (!isolatedProfileId || isolatedProfileId === profileId || pin.profileId !== isolatedProfileId)
          throw new Error('Calendar profile unavailable')
        bindings.assertCurrent(fence, kind, resource, pin)
      },
      pause: pin => bindings.pause(pin)
    })
    const output = publication(transport, group => check(group, signal))
    const actions = reservations({
      async read(id) {
        check(groupId, signal)
        const row = await journal.read(id)
        check(groupId, signal)
        return row
      },
      async append(id, expected, next) {
        check(groupId, signal)
        const accepted = await journal.append(id, expected, next)
        check(groupId, signal)
        return accepted
      }
    })
    return {
      ...calendar,
      ...actions,
      reserve(key) {
        binding?.action(key.digest)
        return actions.reserve(key)
      },
      publish(fence, result) {
        binding?.destination(fence)
        return output.publish(fence, result)
      },
      pass(fence, to, call, confirmed) {
        binding?.destination(fence)
        return output.pass(fence, to, call, confirmed)
      },
      deliver(fence, data, item) {
        binding?.destination(fence)
        return output.deliver(fence, data, item)
      },
      async current(id) {
        check(groupId, signal)
        const snapshot = await work.current(id)
        check(snapshot.state.group, signal)
        check(snapshot.request.slip.group, signal)
        binding?.snapshot(snapshot)
        return snapshot
      },
      prompt(fence) {
        check(fence.group, signal)
        return work.prompt(fence)
      },
      harness: {
        oneShot(task) {
          check(groupId, signal)
          const { instanceId, model } = task.selection
          if (!harness.titleListing().entries.some(entry => entry.instanceId === instanceId &&
              entry.models.some(m => m.id === model && m.state === 'held')))
            throw new Error('Group model unavailable')
          return harness.oneShot(task)
        }
      },
      record(receipt) {
        check(receipt.group, signal)
        return work.record(receipt)
      },
      confirmations(snapshot) {
        check(snapshot.state.group, signal)
        return work.confirmations(snapshot)
      }
    }
  }

  return {
    handlers,
    answer(id: string, signal: AbortSignal, call?: Extract<CalendarCall, { ability: 'free_busy' }>) {
      const live = AbortSignal.any([lifetime, signal])
      return answerGroup(worker(live), id, live, call)
    },
    run(id: string, signal: AbortSignal, call: CalendarCall, to?: string) {
      const live = AbortSignal.any([lifetime, signal])
      return runAbility(worker(live), id, live, call, to)
    },
    receive(id: string, signal: AbortSignal, response: ReturnedAbility) {
      const live = AbortSignal.any([lifetime, signal])
      return receiveAbility(worker(live), id, live, {
        verified(snapshot) {
          check(snapshot.state.group, live)
          return response.verified(snapshot)
        },
        async open(fence) {
          check(fence.group, live)
          binding?.destination(fence)
          const data = await response.open(fence)
          check(fence.group, live)
          return data
        }
      })
    }
  }
}
