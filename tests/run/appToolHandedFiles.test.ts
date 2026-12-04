/**
 * `files_attach` from a vendor turn over the Mousse MCP server (docs/plans/handed-files.md): the files that pass the
 * check land on the turn's reply as handed files, the model is told which and why the others didn't, and a turn that
 * fails after handing files still shows them.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { refusalOf } from './appToolsFixture'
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

  it('refuses a call that attaches nothing, and the reply holds no files', async () => {
    let result: ToolCallResult | undefined
    const vendor = new VendorAdapter(async ({ mcp }) => {
      result = await callTool(mcp!, 'files_attach', { files: [{ path: folder }] })
      return 'No file.'
    })
    d = await vendorDaemon([vendor])
    await d.send('Hand me the folder')

    expect(refusalOf(result!)).toMatchObject({ code: 'failed', message: expect.stringContaining('That is a folder') })
    expect(replies().at(-1)?.handedFiles).toBeUndefined()
  })

  it('shows the files of a turn that failed after handing them', async () => {
    const vendor = new VendorAdapter(async ({ mcp }) => {
      await callTool(mcp!, 'files_attach', { files: [{ path: report }] })
      throw new Error('The provider went away.')
    })
    d = await vendorDaemon([vendor])
    await d.send('Write the report')

    const holder = d.orch.getMessages(d.thread.id).find((message) => message.handedFiles?.length)
    expect(holder?.role).toBe('assistant')
    expect(holder?.handedFiles?.map((file) => file.path)).toEqual([report])
  })

  it('checks calls made at once one after the other, so the same file is never attached twice', async () => {
    let results: ToolCallResult[] = []
    const vendor = new VendorAdapter(async ({ mcp }) => {
      results = await Promise.all([1, 2].map((id) => callTool(mcp!, 'files_attach', { files: [{ path: report }] }, { id })))
      return 'Here is the report.'
    })
    d = await vendorDaemon([vendor])
    await d.send('Write the report')

    expect(results.filter((result) => !result.isError)).toHaveLength(1)
    expect(refusalOf(results.find((result) => result.isError)!)?.message).toContain('That file is already attached to this reply.')
    expect(replies().at(-1)?.handedFiles?.map((file) => file.path)).toEqual([report])
  })
})
