/**
 * How long a device's terminal lives on the owner, and who can see it: Net or Bridge turned off, a block that lands
 * while a shell is starting, and what the owner's own windows are told.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dispatchMethod } from '../../../../src/mms/protocol/handlers'
import { OwnerRoutes } from '../../../../src/mms/bridge/routed/OwnerRoutes'
import { routedNetMethod } from '../../../../src/shared/bridge/routed'
import { PROJECT_SHELL_AGENT_ID } from '../../../../src/shared/types'
import { cleanup, resources } from '../hub/fixture'
import { cleanupAll } from './routerFixture'
import { fakeShells } from './terminalFixture'
import { repo, routedOwner } from './routedFixture'

afterEach(async () => {
  vi.restoreAllMocks()
  await cleanup()
  await cleanupAll()
})

type Owner = Awaited<ReturnType<typeof routedOwner>>

const agentId = `${PROJECT_SHELL_AGENT_ID}:tab`
function folderThread(o: Owner) {
  const path = repo()
  const project = o.f.mms.projects.openProject(path)
  return o.thread('Terminal thread', project.id, path)
}
const create = (o: Owner, threadId: string) => o.call('pty.create', { threadId, agentId })
async function another(o: Owner) {
  const t = folderThread(o)
  const reply = await create(o, t.id)
  if (!reply.ok) throw new Error(`pty.create refused: ${reply.error.code}`)
  return { t, ptyId: (reply.result as { ptyId: string }).ptyId }
}
const closes = (o: Owner) =>
  o.audit.recent(50, o.f.callerNode).filter((row) => row.method === 'pty.close')
const window = (o: Owner, method: string, params: Record<string, unknown>) =>
  dispatchMethod(
    {
      mms: o.f.mms,
      globalSequence: () => 0,
      connection: {
        id: 'window-1',
        clientType: 'gui',
        capabilities: new Set(),
        binding: { profileId: o.f.mms.getProfileId(), epoch: 1 },
        lifetime: new AbortController().signal
      }
    },
    method,
    params
  )

describe('turning Net or Bridge off', () => {
  it('ends every device shell, writes its close row, and leaves a true count behind', async () => {
    const o = await routedOwner()
    const spawned = fakeShells(o.f.mms.ptyManager, resources)
    o.policy.set(o.f.callerNode, { terminal: true })
    const first = await another(o)
    await another(o)
    expect(o.routes.terminals.count(o.f.callerNode)).toBe(2)

    await o.routes.close()
    expect(spawned.every((shell) => shell.pty.killed)).toBe(true)
    expect(closes(o).map((row) => row.outcome.split(';')[0])).toEqual(['net_off', 'net_off'])
    // The port is gone with the routes; the owner can still open a terminal there.
    expect(o.f.mms.routedTerminals).toBeUndefined()
    const own = (await window(o, 'pty.create', { threadId: first.t.id, agentId })) as { ptyId: string }
    expect(own.ptyId).toBeTruthy()

    // Net comes back: a fresh set of routes counts from zero, and that is true, because nothing of the old is running.
    const again = new OwnerRoutes({
      services: o.f.mms,
      rpc: { register: () => undefined, methods: () => [], dispatch: async () => null, authorizedMethod: () => undefined },
      policy: o.policy,
      audit: o.audit,
      track: (work) => work
    })
    expect(again.terminals.count(o.f.callerNode)).toBe(0)
    await again.close()
  }, 240_000)
})

describe('a block that lands while a shell is starting', () => {
  it('stops the shell as it appears, refuses the call, and never hands it back after Unblock', async () => {
    const o = await routedOwner()
    const spawned = fakeShells(o.f.mms.ptyManager, resources, () => {
      // The owner blocks the device while its shell is being made.
      o.policy.set(o.f.callerNode, { blocked: true })
      // As the bridge does at a block (`revokePerson`).
      o.routes.terminals.end('blocked', o.f.callerNode)
    })
    o.policy.set(o.f.callerNode, { terminal: true })
    const t = folderThread(o)
    const handle = vi.spyOn(o.f.targetRpc.methodInfo(routedNetMethod('pty.create'))!, 'handle')
    // A blocked device gets no answer, not even this refusal: only that the outcome is not known.
    await expect(create(o, t.id)).rejects.toMatchObject({ code: 'outcome_uncertain' })
    expect(await handle.mock.results[0].value).toMatchObject({ ok: false, error: { code: 'terminal_ended' } })
    expect(spawned[0].pty.killed).toBe(true)
    expect(closes(o)).toEqual([expect.objectContaining({ outcome: expect.stringMatching(/^blocked;/) })])
    expect(o.routes.terminals.count(o.f.callerNode)).toBe(0)
    o.policy.set(o.f.callerNode, { blocked: false })
    expect(o.routes.terminals.heldBy(o.f.callerNode)).toEqual([])
    expect((await o.ok('pty.list', { threadId: t.id })).ptys).toEqual([])
  }, 240_000)
})
