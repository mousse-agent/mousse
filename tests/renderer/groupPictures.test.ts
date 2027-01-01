// @vitest-environment jsdom
/**
 * Pictures of people in Groups, as the window shows and changes them. What goes wrong silently: a letter that flashes where
 * a picture is at hand, a picture that is asked for again and again, a place that still has the letter, and a choice that
 * shows but was not kept.
 * Inputs: nobody, some and all with a picture; one kept on this computer, one to be read, one that can't be read, a new one;
 * this person with and without a Mousse ID picture, following it or with another one; a choice that works, waits, fails
 * and is followed by another; a file that is no picture; a server or a client from before pictures.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GroupCachedPage } from '../../src/shared/groups'
import { packCopy, withPage, emptyCopy } from '../../src/shared/groupCopy'
import { act } from './testAct'
import { api, box, channel, click, close, control, host, key, open, row, sample, settle, start, type, until, words } from './groupWindow'

const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const TALK = [
  { messageId: 'one', memberId: 'sam', text: 'The posters are here.' },
  { messageId: 'two', memberId: 'lee', text: '@Sam nice, thanks', people: ['sam'] },
  { messageId: 'mine', memberId: 'jo', text: 'Great' },
  { messageId: 'under', memberId: 'sam', text: 'I put them up', parentId: 'mine' }
]
const url = (data: string) => 'data:image/webp;base64,' + data
/** These people have these pictures. */
const give = (pictures: Record<string, string | undefined>, follows?: string) => {
  api.group.members = api.group.members.map(({ picture, follows: _follows, ...m }) => {
    const now = m.memberId in pictures ? pictures[m.memberId] : picture
    return { ...m, ...(now ? { picture: 'p:' + now } : {}), ...(m.memberId === 'jo' && follows ? { follows } : {}) }
  })
  for (const data of Object.values(pictures)) if (data) sample.pictures.data['p:' + data] = data
}
/** The Group's details are read again, as after a change, or as after the connection was gone. */
const reread = async (how: 'reread' | 'refresh' = 'reread') => {
  api.group.revision = (BigInt(api.group.revision) + 1n).toString()
  await act(() => useGroupsStore.getState()[how]())
  await settle()
}
/** What a face shows: its picture, or its letter. */
const face = (place: Element | null | undefined) => {
  const avatar = place?.querySelector('.chat-avatar')
  return avatar && (avatar.querySelector('img')?.getAttribute('src')?.replace(url(''), '') ?? words(avatar))
}
const faces = () => ['one', 'two', 'mine'].map((id) => face(row(id)))
/** The details of whoever was pressed. */
const details = () => document.querySelector<HTMLElement>('.group-agent')
const actions = () => [...details()!.querySelectorAll('.bot-about button')].map(words)
const openDetails = async (id = 'mine') => {
  if (details()) await key(details()!, 'Escape')
  await click(row(id).querySelector('.group-row-side button'))
  await settle()
}
/** Whether a face can be seen. */
let inSight: (face: Element) => boolean
let looking: Set<{ look(): void }>
/** Somebody scrolled. */
const scrolled = () => act(async () => looking.forEach((one) => one.look()))
beforeEach(() => {
  inSight = () => true
  looking = new Set()
  vi.stubGlobal('IntersectionObserver', class {
    private readonly of = new Set<Element>()
    constructor(private readonly tell: (seen: object[]) => void) {}
    observe(element: Element) {
      looking.add(this)
      this.of.add(element)
      queueMicrotask(() => this.look())
    }
    unobserve(element: Element) { this.of.delete(element) }
    disconnect() { this.of.clear() }
    look() { if (this.of.size) this.tell([...this.of].map((target) => ({ target, isIntersecting: inSight(target) }))) }
  })
})
afterEach(() => vi.unstubAllGlobals())
const CAT = 'Y2F0', DOG = 'ZG9n', ME = 'bWU='

it('shows letters until the pictures are there, and asks once for each, never for who has none', async () => {
  await open({ messages: TALK, prepare: () => (give({ sam: CAT }), (sample.pictures.reading = 'waits')) })
  expect(faces()).toEqual(['S', 'L', 'J'])
  expect(sample.pictures.asked).toEqual(['p:' + CAT])
  await settle(120)
  await act(async () => sample.release())
  await until(() => expect(faces()).toEqual([CAT, 'L', 'J']))
  expect(sample.pictures.asked).toEqual(['p:' + CAT])
  // The letter could be read already, so the picture comes softly.
  expect(row('one').querySelector('.chat-avatar img')!.className).toBe('is-late')
})

it('asks for a face only once it is in sight, and first for what somebody looks at now', async () => {
  inSight = (face) => !!row('one')?.contains(face)
  await open({ messages: TALK.map(({ people: _, ...m }) => m), prepare: () => give({ sam: CAT, lee: DOG, jo: ME }) })
  await until(() => expect(faces()).toEqual([CAT, 'L', 'J']))
  expect(sample.pictures.asked).toEqual(['p:' + CAT])
  inSight = (face) => !row('two').contains(face)
  await scrolled()
  await until(() => expect(faces()).toEqual([CAT, 'L', ME]))
  expect(sample.pictures.asked).toEqual(['p:' + CAT, 'p:' + ME])
})

it('has the pictures this computer keeps in the first frame with the messages', async () => {
  await open({ messages: TALK, prepare: () => give({ sam: CAT, lee: DOG }) })
  const where = { groupId: 'atlas', channelId: 'design' }
  const page = sample.world.ask('jo', 'groups.history', where)
  const kept: GroupCachedPage = { ...where, myMemberId: 'jo', members: api.group.members, bots: [], ...packCopy(withPage(emptyCopy(), page as never)), pictures: { ['p:' + CAT]: CAT, ['p:' + DOG]: DOG } }
  await close()
  const seen: (string | undefined | null)[][] = []
  const watch = new MutationObserver(() => row('one', host) && seen.push(faces()))
  watch.observe(host, { childList: true, subtree: true })
  const request = sample.request
  sample.request = (method, input) => (method === 'groups.cached' ? Promise.resolve({ page: kept }) : request(method, input))
  sample.pictures.asked.length = 0
  await start()
  watch.disconnect()
  expect(seen.length).toBeGreaterThan(0)
  expect(new Set(seen.map(String))).toEqual(new Set([String([CAT, DOG, 'J'])]))
  expect(sample.pictures.asked).toEqual([])
  expect(host.querySelector('.is-late')).toBeNull()
})

it.each(['reread', 'refresh'] as const)('keeps the picture from before until the new one is there, and goes back to the letter without one (%s)', async (how) => {
  await open({ messages: TALK, prepare: () => give({ sam: CAT }) })
  await until(() => expect(face(row('one'))).toBe(CAT))
  give({ sam: DOG })
  sample.pictures.reading = 'waits'
  await reread(how)
  expect(sample.pictures.asked).toEqual(['p:' + CAT, 'p:' + DOG])
  expect(face(row('one'))).toBe(CAT)
  await act(async () => sample.release())
  await until(() => expect(face(row('one'))).toBe(DOG))
  give({ sam: undefined })
  await reread(how)
  expect(face(row('one'))).toBe('S')
})

it('asks for one that can’t be read again only when the Groups were listed again', async () => {
  await open({ messages: TALK, prepare: () => (give({ sam: CAT }), (sample.pictures.reading = 'unavailable')) })
  await settle(60)
  expect(sample.pictures.asked).toHaveLength(1)
  expect(face(row('one'))).toBe('S')
  sample.pictures.reading = 'ok'
  await reread()
  await until(() => expect(face(row('one'))).toBe(CAT))
  expect(sample.pictures.asked).toHaveLength(2)
})

it('has them wherever a person has a face', async () => {
  await open({ messages: TALK, prepare: () => give({ sam: CAT }) })
  await until(() => expect(face(row('one'))).toBe(CAT))
  // Named in a message, under a message with replies, and in the replies.
  expect(face(row('two').querySelector('.bot-tag'))).toBe(CAT)
  expect(face(host.querySelector('.group-replies-faces'))).toBe(CAT)
  await openDetails('one')
  expect(face(details())).toBe(CAT)
  await key(details()!, 'Escape')
  // Whom `@` offers, and the name picked there.
  await type(box(), '@Sa')
  await until(() => expect(face(document.querySelector('.composer-suggestion-row'))).toBe(CAT))
  await key(box(), 'Enter')
  await until(() => expect(face(channel().querySelector('.composer-name'))).toBe(CAT))
  await click(host.querySelector('.group-replies-line'))
  await until(() => expect(face(row('under', host.querySelector('.group-replies-panel')))).toBe(CAT))
})

it('offers another picture in my own details alone, and the way back only from another one', async () => {
  const main = { mark: 'mark', data: ME }
  await open({ messages: TALK, prepare: () => (sample.pictures.main = main) })
  // Known before the details open: nothing comes into it later.
  sample.pictures.main = new Promise(() => {}) as never
  await openDetails()
  expect(actions()).toEqual(['Add a picture for this Group'])
  sample.pictures.main = main
  await openDetails('one')
  expect(actions()).toEqual([])
  await openDetails()
  expect(actions()).toEqual(['Add a picture for this Group'])
  give({ jo: ME }, 'mark')
  await reread()
  expect(actions()).toEqual(['Another picture for this Group'])
  give({ jo: CAT })
  await reread()
  expect(actions()).toEqual(['Another picture for this Group', 'Back to my main picture'])
  // Without a picture of a Mousse ID.
  sample.pictures.main = { mark: null }
  await openDetails()
  expect(actions()).toEqual(['Another picture for this Group', 'Remove picture'])
})

it('offers nothing where the client or the server is from before pictures', async () => {
  await open({ messages: TALK })
  await openDetails()
  expect(actions()).toEqual([])
  sample.pictures.main = { mark: null }
  await openDetails()
  expect(actions()).toEqual(['Add a picture for this Group'])
  // The channel's messages can't be read from its server.
  await act(async () => useGroupsStore.getState().chat!.store.setState({ read: undefined }))
  expect(actions()).toEqual([])
})

/** The person chooses a file of this size. Gives what was cut out of it, and how large it became. */
async function pick(width: number, height: number, data = CAT, why?: Error) {
  const drawn: number[][] = []
  vi.stubGlobal('createImageBitmap', async () => {
    if (why) throw why
    return { width, height, close: () => undefined }
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: (_: unknown, ...at: number[]) => void drawn.push(at) } as never)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => url(data))
  const field = details()!.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(field, 'files', { configurable: true, value: [new File(['x'], 'x.png', { type: 'image/png' })] })
  // The window takes no value for it but an empty one.
  Object.defineProperty(field, 'value', { configurable: true, writable: true, value: '' })
  await act(async () => void field.dispatchEvent(new Event('change', { bubbles: true })))
  await settle()
  return drawn[0]
}

it('takes the middle square of a file, and shows it everywhere before the Group has it', async () => {
  await open({ messages: TALK, prepare: () => ((sample.pictures.main = { mark: 'mark', data: ME }), give({ jo: ME }, 'mark')) })
  await openDetails()
  sample.pictures.choosing = 'waits'
  expect(await pick(1200, 800)).toEqual([200, 0, 800, 800, 0, 0, 256, 256])
  expect([face(row('mine')), face(details())]).toEqual([CAT, CAT])
  expect(actions()).toEqual(['Another picture for this Group', 'Back to my main picture'])
  // Back at once: the first is still on its way, and does not come out on top.
  await click(control('Back to my main picture', details()))
  expect(face(row('mine'))).toBe(ME)
  expect(actions()).toEqual(['Another picture for this Group'])
  expect(words(document.activeElement)).toBe('Another picture for this Group')
  await act(async () => sample.release())
  await settle()
  expect(face(row('mine'))).toBe(ME)
  await act(async () => sample.release())
  await reread()
  expect(face(row('mine'))).toBe(ME)
  expect(api.group.members[0]).toMatchObject({ picture: 'p:' + ME, follows: 'mark' })
  // Another device changes it later: what was chosen here is over.
  give({ jo: DOG })
  await reread()
  await until(() => expect(face(row('mine'))).toBe(DOG))
})

it('has the picture from before again when it could not be changed, and says why where that was', async () => {
  await open({ messages: TALK, prepare: () => ((sample.pictures.main = { mark: null }), give({ jo: DOG })) })
  await until(() => expect(face(row('mine'))).toBe(DOG))
  await openDetails()
  const problem = () => words(details()?.querySelector('[role="alert"]'))
  await pick(10, 10, CAT, new Error('no picture'))
  expect(problem()).toBe('That file can’t be read as a picture. Choose a PNG, JPEG or WebP.')
  for (const [code, words] of [['limit', 'too large'], ['unavailable', 'could not be changed']] as const) {
    sample.pictures.choosing = code
    await pick(10, 10)
    expect(problem()).toContain(words)
    expect(face(row('mine'))).toBe(DOG)
  }
  const { promise, reject } = Promise.withResolvers<never>()
  const request = sample.request
  sample.request = (method, input) => (method === 'groups.pictures.choose' ? promise : request(method, input))
  await click(control('Remove picture', details()))
  expect([problem(), face(row('mine'))]).toEqual([undefined, 'J'])
  // The details are closed before the answer.
  await key(details()!, 'Escape')
  await act(async () => reject(Object.assign(new Error(), { code: 'unavailable' })))
  await until(() => expect(document.body.textContent).toContain('Your picture could not be changed. Try again.'))
  expect([details(), face(row('mine'))]).toEqual([null, DOG])
})
