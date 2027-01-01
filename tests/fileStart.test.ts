import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fileStart } from '../src/mms/files/fileStart'

let folder: string
beforeAll(() => { folder = mkdtempSync(join(tmpdir(), 'file-start-')) })
afterAll(() => rmSync(folder, { recursive: true, force: true }))

/** How a file of these bytes starts, as the computer that has it says. */
async function startOf(name: string, bytes: string | Uint8Array) {
  writeFileSync(join(folder, name), bytes)
  const file = await open(join(folder, name), 'r')
  try {
    return await fileStart(file, name, (await file.stat()).size)
  } finally {
    await file.close()
  }
}
const office = (parts: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)])))

describe('how a file starts', () => {
  it.each<[string, string | Uint8Array, unknown]>([
    ['plain.txt', 'One\n\nTwo\n', { text: 'One\nTwo' }],
    ['notes.md', '---\na: b\n---\n# Trip **plan**\n\n- [x] Visa\n- [ ] Sign [page 3](https://x.y)\n* *Pack*\n```\n| Day | Where |\n|---|---|\n', { title: 'Trip plan', text: '☑ Visa\n☐ Sign page 3\n• Pack\nDay · Where' }],
    ['page.html', '<title>Days</title><style>p{}</style><body><h1>Days</h1><p>Land &amp; rest</p><script>x()</script>', { title: 'Days', text: 'Land & rest' }],
    ['sheet.csv', 'Day,Place\n3,"Ueno, Tokyo"\n4,"Say ""hi"""\n', { text: 'Day\tPlace\n3\tUeno, Tokyo\n4\tSay "hi"' }],
    // A tab in code is its indent, never a table.
    ['run.go', 'func main() {\n\tgo()\n}', { text: 'func main() {\n  go()\n}', code: true }],
    ['old.txt', Buffer.from('Caf\xe9', 'latin1'), { text: 'Café' }],
    ['wide.txt', Buffer.from('\ufeffHi there', 'utf16le'), { text: 'Hi there' }],
    ['letter.docx', office({ 'word/document.xml': '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>To the officer</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Dear </w:t></w:r><w:r><w:t>Sir <!-- or -->&amp; Madam</w:t></w:r></w:p>' }), { title: 'To the officer', text: 'Dear Sir & Madam' }],
    ['deck.pptx', office({ 'ppt/slides/slide1.xml': '<a:p><a:r><a:t>Plan</a:t></a:r></a:p><a:p><a:r><a:t>Three steps</a:t></a:r></a:p>' }), { title: 'Plan', text: 'Three steps' }],
    // A date in a sheet is a number that only its style tells.
    ['bank.xlsx', office({
      'xl/sharedStrings.xml': '<sst><si><t>Date</t></si><si><t>Paid</t></si></sst>',
      'xl/styles.xml': '<numFmts><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/></cellXfs>',
      'xl/worksheets/sheet1.xml': '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" s="1" t="n"><v>46357</v></c><c r="B2"><v>0.30000000000000004</v></c></row><row r="3"><c r="B3"><v>0.001</v></c></row>'
    }), { text: 'Date\tPaid\n2026-12-01\t0.3\n\t0.001' }]
  ])('%s', async (name, bytes, expected) => {
    expect(await startOf(name, bytes)).toEqual(expected)
  })

  it('has no words for a file nobody reads as text, or one that is damaged', async () => {
    for (const [name, bytes] of [['app.bin', Buffer.from([1, 0, 2])], ['empty.txt', ''], ['form.pdf', '%PDF-1.7 words'], ['broken.docx', 'not a zip'], ['shot.png', 'words']] as const)
      expect(await startOf(name, bytes), name).toBeUndefined()
    expect(await startOf('odd.constructor', 'Hi')).toEqual({ text: 'Hi', code: true })
  })

  it('takes no longer for a file made to be slow: one that unpacks to very much, or whose marks never end', async () => {
    expect(await startOf('bomb.docx', zipSync({ 'word/document.xml': new Uint8Array(50e6) }))).toBeUndefined()
    expect(await startOf('open.docx', office({ 'word/document.xml': '<w:p>'.repeat(200_000) }))).toBeUndefined()
    const code = '['.repeat(500_000)
    expect(await startOf('styles.xlsx', office({ 'xl/styles.xml': `<numFmt formatCode="${code}"/>`, 'xl/worksheets/sheet1.xml': '<row><c><v>1</v></c></row>' }))).toEqual({ text: '1' })
    expect(await startOf('marks.md', '['.repeat(64_000))).toEqual({ text: '['.repeat(240) })
  })
})
