/**
 * A picture a reply shows by its file's path, read from another computer (`thread.replyImage`). The computer that runs
 * the thread hands over only a file the named reply's own text shows as an image, of a picture type by name and by
 * its first bytes, and nothing else of its disk.
 */
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { WebPictures } from '../../../../src/mms/webPictures/WebPictures'
import { REPLY_IMAGE_MAX_BYTES } from '../../../../src/shared/replyImages'
import { cleanup } from '../hub/fixture'
import { routedOwner } from './routedFixture'

let folder: string | undefined
afterEach(async () => {
  await cleanup()
  if (folder) await rm(folder, { recursive: true, force: true })
  folder = undefined
})

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of a picture')])
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.from('frames')])
/** How a Markdown renderer hands a Windows path on: backslashes and spaces percent-encoded. */
const rendered = (path: string) => path.replace(/\\/g, '%5C').replace(/ /g, '%20')

const WEB = 'https://pictures.example/tower.png'
const WEB_CODE = 'https://pictures.example/code.png'

async function owner() {
  const routed = await routedOwner()
  // A space in the folder's name, as a person's own folders often have.
  folder = await mkdtemp(join(tmpdir(), 'reply images '))
  const file = (name: string) => join(folder!, name)
  await writeFile(file('shot.png'), PNG)
  await writeFile(file('second.png'), PNG)
  await writeFile(file('anim.gif'), GIF)
  await writeFile(file('private.png'), PNG)
  await writeFile(file('fenced.png'), PNG)
  await writeFile(file('drafted.png'), PNG)
  await writeFile(file('drafted-code.png'), PNG)
  await writeFile(file('html.png'), PNG)
  await writeFile(file('reference.png'), PNG)
  await writeFile(file('commented.png'), PNG)
  await writeFile(file('fake.png'), 'not a picture at all')
  await writeFile(file('notes.txt'), 'secret notes')
  await writeFile(file('big.png'), PNG)
  await truncate(file('big.png'), REPLY_IMAGE_MAX_BYTES + 1)
  const t = routed.thread()
  routed.f.mms.orchestrator.getOrCreateSession(t.id).messages = [
    { id: 'm-0', role: 'user', content: `Look at ![mine](<${file('private.png')}>)` },
    {
      id: 'm-1',
      role: 'assistant',
      content: [
        `The page: ![shot](<${file('shot.png')}>)`,
        `As a URL: ![url](${pathToFileURL(file('anim.gif')).href})`,
        `![fake](<${file('fake.png')}>) ![notes](<${file('notes.txt')}>) ![big](<${file('big.png')}>)`,
        `![gone](<${file('gone.png')}>) ![relative](shot.png)`,
        `In HTML: <img src="${file('html.png')}" alt="html"> and by reference: ![ref][pic]`,
        `<!-- <img src="${file('commented.png')}"> -->`,
        '',
        `[pic]: <${file('reference.png')}>`,
        '```',
        `![fenced](<${file('fenced.png')}>)`,
        '```'
      ].join('\n')
    },
    {
      id: 'm-2',
      role: 'assistant',
      content: '',
      presentationParts: [{ type: 'text', text: `Between applets: ![second](<${file('second.png')}>)` }]
    },
    {
      id: 'm-3',
      role: 'assistant',
      // Drawn as the reply's own text, apart from the code block inside it.
      content: `It's in chat.\n\n\`\`\`\`chat-only\n![drafted](<${file('drafted.png')}>) ![web](${WEB})\n\n\`\`\`\n![code](<${file('drafted-code.png')}>) ![code](${WEB_CODE})\n\`\`\`\n\`\`\`\``
    }
  ].map((message, index) => ({ ...message, timestamp: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString() })) as never
  const fetched: string[] = []
  Object.defineProperty(routed.f.mms, 'webPictures', {
    value: new WebPictures({ folder: join(folder, 'web'), fetch: async (url) => { fetched.push(url); return { bytes: PNG, mimeType: 'image/png' } } })
  })
  return { ...routed, t, file, fetched }
}

describe('a picture a reply shows by its path, read from another computer', () => {
  it('comes back only for a file the named reply shows as an image, and only as a picture', async () => {
    const { ok, call, t, file, fetched } = await owner()
    const read = (messageId: string, src: string, extra: Record<string, unknown> = {}) =>
      call('thread.replyImage', { threadId: t.id, messageId, src, ...extra })
    const picture = async (messageId: string, src: string) => {
      const result = await ok('thread.replyImage', { threadId: t.id, messageId, src })
      return { mimeType: result.mimeType, bytes: Buffer.from(result.data as string, 'base64') }
    }

    // Shown by the reply: as the reply writes it, as a renderer hands it on, as a `file:` URL, between applets.
    expect(await picture('m-1', file('shot.png'))).toEqual({ mimeType: 'image/png', bytes: PNG })
    expect(await picture('m-1', rendered(file('shot.png')))).toEqual({ mimeType: 'image/png', bytes: PNG })
    expect(await picture('m-1', pathToFileURL(file('anim.gif')).href)).toEqual({ mimeType: 'image/gif', bytes: GIF })
    expect(await picture('m-2', file('second.png'))).toEqual({ mimeType: 'image/png', bytes: PNG })
    // An HTML picture and a reference-style one, as the chat draws them.
    expect(await picture('m-1', file('html.png'))).toEqual({ mimeType: 'image/png', bytes: PNG })
    expect(await picture('m-1', rendered(file('reference.png')))).toEqual({ mimeType: 'image/png', bytes: PNG })
    // In a `chat-only` block, a file and one from the web.
    expect(await picture('m-3', file('drafted.png'))).toEqual({ mimeType: 'image/png', bytes: PNG })
    expect(await picture('m-3', WEB)).toEqual({ mimeType: 'image/png', bytes: PNG })

    const refused: Array<[string, string, string, string]> = [
      // [why, message, src, code]
      ['a person’s prompt names it', 'm-0', file('private.png'), 'image_not_found'],
      ['another reply shows it', 'm-2', file('shot.png'), 'image_not_found'],
      ['the reply shows another file of the folder', 'm-1', file('private.png'), 'image_not_found'],
      ['only inside code', 'm-1', file('fenced.png'), 'image_not_found'],
      ['only in code inside a chat-only block', 'm-3', file('drafted-code.png'), 'image_not_found'],
      ['from the web, only in code inside a chat-only block', 'm-3', WEB_CODE, 'image_not_found'],
      ['only inside an HTML comment', 'm-1', file('commented.png'), 'image_not_found'],
      ['not a picture type by name', 'm-1', file('notes.txt'), 'image_not_found'],
      ['a relative path', 'm-1', 'shot.png', 'image_not_found'],
      ['no such reply', 'm-9', file('shot.png'), 'image_not_found'],
      ['a picture by name whose bytes are not one', 'm-1', file('fake.png'), 'not_an_image'],
      ['larger than another computer is handed', 'm-1', file('big.png'), 'image_too_large']
    ]
    for (const [why, messageId, src, code] of refused) {
      expect(await read(messageId, src), why).toMatchObject({ ok: false, error: { code } })
    }
    expect(await read('m-1', file('gone.png'))).toMatchObject({ ok: false })
    expect(fetched).toEqual([WEB])
  }, 120_000)
})
