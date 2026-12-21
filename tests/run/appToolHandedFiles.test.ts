/**
 * `files_attach` from a vendor turn over the Mousse MCP server (docs/plans/handed-files.md): the files that pass the
 * check land on the turn's reply as handed files, the model is told which and why the others didn't, and a turn that
 * fails after handing files still shows them.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { callTool, listTools, VendorAdapter, vendorDaemon, type ToolCallResult, type VendorDaemon } from './appToolVendorFixture'

const folder = mkdtempSync(join(tmpdir(), 'mousse-handed-turn-'))
afterAll(() => rmSync(folder, { recursive: true, force: true }))
const report = join(folder, 'report.md')
writeFileSync(report, '# Report\n')

describe('files_attach from a vendor turn', () => {
  let d: VendorDaemon | undefined
  afterEach(async () => {
    await d?.dispose()
    d = undefined
  })

  const replies = () => d!.orch.getMessages(d!.thread.id).filter((message) => message.role === 'assistant')

  it('puts the files that pass on the turn\'s reply and tells the model about the rest', async () => {
    let listed: string[] = []
    let result: ToolCallResult | undefined
    const vendor = new VendorAdapter(async ({ mcp }) => {
      listed = await listTools(mcp!)
      result = await callTool(mcp!, 'files_attach', { files: [{ path: report, caption: 'This week' }, { path: join(folder, 'gone.md') }] })
      return 'Here is the report.'
    })
    d = await vendorDaemon([vendor])
    await d.send('Write the report')

    expect(listed).toContain('files_attach')
    expect(result?.isError).toBeUndefined()
    const answer = JSON.parse(result!.text!)
    expect(answer.attached).toEqual([{ id: expect.stringMatching(/^hf_/), name: 'report.md', size: 9 }])
    expect(answer.refused).toEqual([{ path: join(folder, 'gone.md'), reason: 'There is no file at that path.' }])
    expect(answer.note).toMatch(/don't paste their paths/)

    const reply = replies().at(-1)!
    expect(reply.content).toBe('Here is the report.')
    expect(reply.handedFiles).toEqual([expect.objectContaining({ id: answer.attached[0].id, name: 'report.md', path: report, caption: 'This week', type: 'text' })])
  })

  it('auto-attaches user-facing artifacts reported by the runtime at turn end without duplicating explicit files_attach calls', async () => {
    const artifact = join(folder, 'writeup.md')
    writeFileSync(artifact, '# Writeup v1\n')
    const explicit = join(folder, 'explicit.md')
    writeFileSync(explicit, '# Explicit\n')
    let explicitResult: ToolCallResult | undefined
    const vendor = new VendorAdapter(async ({ mcp, sink }) => {
      sink.artifact?.({ path: artifact, caption: 'First draft' })
      // Editing the same artifact later in the turn should attach the final version once.
      writeFileSync(artifact, '# Writeup v2 final\n')
      sink.artifact?.({ path: artifact, caption: 'Theory-focused write-up' })
      // If the agent also explicitly calls files_attach for a user-facing artifact, files_attach must succeed and not duplicate.
      sink.artifact?.({ path: explicit, caption: 'Auto caption' })
      explicitResult = await callTool(mcp!, 'files_attach', { files: [{ path: explicit, name: 'Custom.md', caption: 'Explicit caption' }] })
      return 'Saved both.'
    })
    d = await vendorDaemon([vendor])
    await d.send('Write the write-up')

    expect(explicitResult?.isError).toBeUndefined()
    const reply = replies().at(-1)!
    expect(reply.handedFiles).toHaveLength(2)
    expect(reply.handedFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: explicit, name: 'Custom.md', caption: 'Explicit caption' }),
      expect.objectContaining({ path: artifact, name: 'writeup.md', caption: 'Theory-focused write-up', size: '# Writeup v2 final\n'.length })
    ]))
  })
})
