import { randomUUID } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import type { ChatResourceParticipant, ChatSharedFileWriteResult, ChatSharedTerminal } from '../../../shared/chatResources'
import type { MmsProfileServices } from '../../MmsProfileServices'
import { assertEpisodePath } from '../../agents/WorkspaceAccessPolicy'
import { atomicWriteFileSync } from '../../data/AtomicFs'
import { ThreadActionService } from '../../actions/ThreadActionService'
import { ThreadWorkspaceManager } from '../../workspace/ThreadWorkspaceManager'
import { releaseExecutionLeaseHandle, tryAcquireExecutionLease } from '../../queue/ThreadExecutionLease'
import { assertHeldThreadLease } from '../../actions/GitOperationCoordinator'
import { ChatResourceError, ChatResourceService, chatFileRevision, type ChatResourceHost, type TrustedChatResourceBinding } from './ChatResourceService'

export interface ChatGroupResourceBinding {
  profileId: string
  chatId: string
  threadId: string
  workspaceRoot: string
  participants: ChatResourceParticipant[]
}

/** Uses the group's trusted shared root and the existing backing thread writer lease. */
export function createMmsChatResourceService(services: MmsProfileServices, resolveGroup: (groupId: string) => ChatGroupResourceBinding | Promise<ChatGroupResourceBinding>): ChatResourceService {
  const profileId = services.profileId
  const dimensions = new Map<string, { columns: number; rows: number }>()
  const assertBinding = async (binding: TrustedChatResourceBinding): Promise<void> => {
    const fresh = await resolveGroup(binding.groupId)
    if (fresh.profileId !== profileId || fresh.threadId !== binding.threadId || fresh.workspaceRoot !== binding.workspaceRoot || !fresh.participants.some((participant) => participant.id === binding.participant.id)) throw new ChatResourceError('resource_binding_changed', 'Group resource membership or workspace changed')
    const manager = new ThreadWorkspaceManager(services.threads.getThreadDir(binding.threadId))
    const metadata = manager.load()
    if (metadata && (metadata.lifecycle !== 'ready' || await realpath(manager.workingFolder('', metadata)) !== binding.workspaceRoot)) throw new ChatResourceError('resource_owner_mismatch', 'Group workspace differs from the owned task workspace')
  }
  const terminal = (binding: TrustedChatResourceBinding, terminalId: string): ChatSharedTerminal => {
    const item = services.ptyManager.lookup(terminalId)
    if (!item.alive || item.threadId !== binding.threadId) throw new ChatResourceError('resource_not_found', 'Terminal is not owned by this group')
    return { id: terminalId, threadId: binding.threadId, title: 'Shared terminal', alive: true,
      ...(dimensions.get(terminalId) ?? { columns: 120, rows: 30 }) }
  }
  const read = async (binding: TrustedChatResourceBinding, path: string): Promise<string> => {
    await assertBinding(binding)
    const resolved = assertEpisodePath(binding.workspaceRoot, path)
    const info = await stat(resolved)
    if (!info.isFile() || info.size > 512 * 1024) throw new ChatResourceError('invalid_params', 'Choose a text file smaller than 512KB')
    return readFile(resolved, 'utf8')
  }
  const host: ChatResourceHost = {
    async admit(context) {
      const group = await resolveGroup(context.groupId)
      const participant = group.participants.find((item) => item.id === context.participantId)
      if (group.profileId !== profileId || group.chatId !== context.groupId || !participant) throw new ChatResourceError('membership_required', 'Participant is not a member of this group')
      const binding = { profileId, groupId: group.chatId, threadId: group.threadId, workspaceRoot: group.workspaceRoot, participant }
      await assertBinding(binding)
      return binding
    },
    terminal: {
      async list(binding) {
        await assertBinding(binding)
        return services.ptyManager.list(binding.threadId).map((item) => terminal(binding, item.ptyId))
      },
      async create(binding, columns, rows) {
        await assertBinding(binding)
        if (services.worktreeList.leaving(binding.workspaceRoot)) throw new ChatResourceError('resource_binding_changed', 'The group workspace is being put away')
        const id = services.ptyManager.create(`chat:${binding.groupId}`, binding.workspaceRoot, undefined, { threadId: binding.threadId })
        services.threadRuntimes.registerPty(binding.threadId, id)
        dimensions.set(id, { columns, rows })
        services.ptyManager.resize(id, columns, rows)
        return terminal(binding, id)
      },
      async output(binding, id, afterSequence) { await assertBinding(binding); terminal(binding, id); return services.ptyManager.getOutputSince(id, afterSequence) },
      async write(binding, id, data) { await assertBinding(binding); terminal(binding, id); services.ptyManager.write(id, data) },
      async resize(binding, id, columns, rows) { await assertBinding(binding); terminal(binding, id); services.ptyManager.resize(id, columns, rows); dimensions.set(id, { columns, rows }) },
      async close(binding, id) { await assertBinding(binding); terminal(binding, id); await services.ptyManager.killAndWait(id); dimensions.delete(id) }
    },
    file: {
      read,
      async write(binding, path, content, expectedRevision): Promise<ChatSharedFileWriteResult> {
        await assertBinding(binding)
        const directory = services.threads.getThreadDir(binding.threadId)
        const lease = tryAcquireExecutionLease(directory, { source: 'chat-shared-file' })
        if (!lease) throw new ChatResourceError('workspace_busy', 'The group workspace has another active writer')
        try {
          await assertBinding(binding)
          let current = ''
          try { current = await read(binding, path) }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          const revision = chatFileRevision(current)
          if (revision !== expectedRevision) return { status: 'conflict', file: { path, content: current, revision } }
          const mutate = () => {
            assertHeldThreadLease(directory, lease)
            const target = assertEpisodePath(binding.workspaceRoot, path)
            atomicWriteFileSync(target, content)
          }
          const metadata = new ThreadWorkspaceManager(directory).load()
          if (metadata) {
            const actions = new ThreadActionService(directory)
            const latest = actions.latest(metadata.conversationBranchId)
            await actions.runCheckpointedAction({ threadId: binding.threadId, turnId: randomUUID(), actor: { kind: 'user' },
              conversationBranchId: metadata.conversationBranchId, workspacePath: binding.workspaceRoot, heldThreadLease: lease,
              presentationMessageStart: latest?.presentationMessageEnd ?? 0, presentationMessageEnd: latest?.presentationMessageEnd ?? 0,
              conversationBoundary: latest?.conversationBoundary ?? { headEntryId: null }
            }, mutate)
          } else mutate()
          return { status: 'saved', file: { path, content, revision: chatFileRevision(content) } }
        } finally { releaseExecutionLeaseHandle(lease) }
      }
    }
  }
  return new ChatResourceService(profileId, host)
}
