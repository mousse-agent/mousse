/**
 * Owner check `phase1a.private-streams`: one owner paired with two callers. The first caller follows a thread and a
 * terminal, has a durable answer sent as an artifact and a staged value on the owner. The second caller, which the owner
 * lets view threads and not use terminals, asks for the terminal, the artifact's blob and the staged value of the first,
 * and for a thread the owner keeps to itself. Every request is refused, before and after the first caller is removed.
 *
 * `scripts/net-engine-check.mjs phase1a.private-streams` runs it and prints the marker. With `--route relay`
 * (three links in `MOUSSE_RELAY_TEST_LINKS`), the pairings are set up direct and every connection after setup
 * goes through the relays.
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { LiveSubject } from '../../../src/shared/bridge/live'
import { newId, type BlobId, type NodeId, type StreamId } from '../../../src/shared/net'
import { parseQualifiedId } from '../../../src/shared/threadRef'
import { PROJECT_SHELL_AGENT_ID } from '../../../src/shared/types'
import { readView } from '../watchedView'
import { codeOf, eventually, Fabric, refused, step, type Computer, type Crossed } from './harness'

describe('phase1a.private-streams', () => {
  const fabric = new Fabric()
  let owner: Computer, first: Computer, second: Computer
  let firstOnOwner: NodeId, ownerOnFirst: NodeId, ownerOnSecond: NodeId
  /** What the first caller opened on the owner, as the fake network saw it cross. */
  const opened = {
    views: [] as LiveSubject[],
    blobs: [] as Array<{ stream: StreamId; blob: BlobId }>,
    stage: '',
    bytes: Buffer.from(JSON.stringify('staged content'))
  }

  beforeAll(async () => {
    owner = await fabric.computer('owner')
    first = await fabric.computer('first')
    second = await fabric.computer('second')
    ;({ callerOnOwner: firstOnOwner, ownerOnCaller: ownerOnFirst } = await fabric.pair(owner, first))
    ;({ ownerOnCaller: ownerOnSecond } = await fabric.pair(owner, second))
    // The end of setup: in a relay run, everything from here goes through the relays.
    await fabric.settle()
    fabric.shells(owner)
    await fabric.connect(first, ownerOnFirst)
    await fabric.connect(second, ownerOnSecond)
    await owner.dispatch('bridge.policy', { node: firstOnOwner, terminal: true }, true)
  }, 300_000)
  afterAll(() => fabric.close(), 60_000)

  const fromFirst = (row: Crossed) => row.from === first.endpoint
  const fromOwner = (row: Crossed) => row.from === owner.endpoint
  const terminal = () => opened.views.find((view) => view.kind === 'terminal')!
  const thread = () => opened.views.find((view) => view.kind === 'thread')!

  it('the first caller opens a thread, a terminal, an artifact answer and a staged write', async () => {
    const node = ownerOnFirst
    const from = fabric.crossed.length
    const project = await step(undefined, () => first.dispatch('projects.open', { node, path: fabric.folder() }))
    const created = await step(undefined, () =>
      first.dispatch('threads.create', { node, name: 'Private', projectId: (project.project ?? project).id })
    )
    // The router answers ids qualified with the computer they live on.
    const threadId = (created.thread ?? created).id as string
    await step(undefined, () => first.dispatch('thread.snapshot', { threadId }))
    await step(undefined, () => first.dispatch('pty.create', { threadId, agentId: `${PROJECT_SHELL_AGENT_ID}:tab-1` }))
    // An answer over a reply's size comes back as an artifact; a message over a request's size is staged.
    await step(undefined, () => first.dispatch('tasks.create', { threadId, description: 'd'.repeat(40 * 1024) }))
    const client = first.mms.netEngine.client(ownerOnFirst)
    const blob = `blb_${createHash('sha256').update(opened.bytes).digest('hex')}`
    const id = newId('rpc')
    const staged = await client.rpc('routed.send.open', {
      send: `snd_${'1'.repeat(32)}`,
      method: 'orchestrator.send',
      items: [{ size: opened.bytes.length, blob }]
    }, { id, idem: id, deadlineMs: 20_000 }) as { ok: boolean; result: { items: [{ stage: string }] } }
    expect(staged.ok).toBe(true)
    opened.stage = staged.result.items[0].stage
    await eventually(() => {
      opened.views.length = 0
      opened.blobs.length = 0
      for (const row of fabric.crossed.slice(from)) {
        const h = row.header as Record<string, any>
        if (fromFirst(row) && row.label === 'mousse.sub' && h.t === 'view')
          opened.views.push({ kind: h.kind, ...(h.threadId ? { threadId: h.threadId } : {}), ...(h.ptyId ? { ptyId: h.ptyId } : {}) })
        if (fromOwner(row) && row.label === 'mousse.rpc' && h.t === 'result' && h.result?.kind === 'bridge.artifact.result.v1')
          opened.blobs.push({ stream: h.result.artifact.stream, blob: h.result.artifact.blob })
      }
      expect(opened.blobs.length).toBeGreaterThan(0)
      expect(terminal()?.ptyId).toBeTruthy()
      expect(thread()?.threadId).toBe(parseQualifiedId(threadId)?.id ?? threadId)
    })
  }, 120_000)

  /** Refused by the owner with one of `codes` (not a timeout, nor this side's own checks). */
  async function ownerRefused(reason: string, codes: string[], work: () => Promise<unknown>): Promise<void> {
    expect(codes).toContain(codeOf(await refused(reason, work)))
  }

  async function nothingServed(): Promise<void> {
    const client = () => second.mms.netEngine.client(ownerOnSecond)
    await ownerRefused('foreign_read', ['terminal_off'], () => readView(client(), terminal()))
    for (const { stream, blob } of opened.blobs)
      await ownerRefused('foreign_read', ['forbidden', 'policy_denied'], () => client().getBlob(stream, blob))
    const error = await refused('foreign_write', () => client().putStaged(opened.stage, 0, opened.bytes))
    expect(error).toMatchObject({ code: 'conflict', details: { reason: 'stage_not_found' } })
  }

  it('the second caller cannot read, fetch blobs from or write to any of them', async () => {
    await nothingServed()
    const client = first.mms.netEngine.client(ownerOnFirst)
    await expect(client.putStaged(opened.stage, 0, opened.bytes)).resolves.toBe(opened.bytes.length)
  }, 120_000)

  it('neither caller reads a thread the owner keeps to itself, nor another terminal through a thread it may read', async () => {
    const kept = owner.mms.threads.createThread('Kept here', undefined, undefined, { started: true, localOnly: true })
    for (const [caller, node] of [[first, ownerOnFirst], [second, ownerOnSecond]] as const)
      await ownerRefused('foreign_read', ['stream_unknown'], () =>
        readView(caller.mms.netEngine.client(node), { kind: 'thread', threadId: kept.id })
      )
    const other = owner.mms.threads.createThread('Another', undefined, undefined, { started: true })
    await ownerRefused('foreign_read', ['stream_unknown'], () =>
      readView(first.mms.netEngine.client(ownerOnFirst), { ...terminal(), threadId: other.id })
    )
    // The control: a thread both may read is read.
    await expect(readView(second.mms.netEngine.client(ownerOnSecond), thread())).resolves.toMatchObject({
      thread: { id: thread().threadId }
    })
  }, 120_000)

  it('nor after the first caller is removed', async () => {
    await step(undefined, () => owner.dispatch('netEngine.remove', { node: firstOnOwner }, true))
    expect(owner.mms.netEngine.peerRows().find((row) => row.localId === firstOnOwner)?.state).toBe('removed')
    await nothingServed()
  }, 120_000)
})
