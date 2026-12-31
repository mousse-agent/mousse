import { createStore } from 'zustand/vanilla'
import type { GroupPictureCalls, OwnGroupPicture } from '../../shared/groupPictures'

type Call = <M extends keyof GroupPictureCalls>(method: M, input: GroupPictureCalls[M][0]) => Promise<GroupPictureCalls[M][1]>
/** Whose picture, and which one they have. */
export type PictureOf = GroupPictureCalls['groups.pictures.read'][0]
/** This person's own picture as they just made it. `url`: null for none. `revision`: the Group's details say it from there on. */
export type OwnPicture = { url: string | null; main: boolean; revision?: string }

/** Asked for together. The service reads those it does not have one after the other. */
const AT_ONCE = 4
/** So far out of sight a face is asked for already, so that it is there when somebody scrolls. */
const CLOSE = '400px'
/** Those read last stay for as long as the window. */
const KEPT = 1_000

/** An address that is drawn in the same frame it is put on the page. */
const urlOf = (data: string) => 'data:image/webp;base64,' + data

/** The pictures of people in one profile's Groups, by their fingerprint, and what this person makes of their own. */
export function createGroupPictures(call: Call) {
  const store = createStore(() => ({
    urls: new Map<string, string>(),
    own: new Map<string, OwnPicture>(),
    /** What this person's Mousse ID gives their pictures (`groups.pictures.main`). Undefined where nobody can have one. */
    main: undefined as GroupPictureCalls['groups.pictures.main'][1] | undefined
  }))
  /** What each person's face showed last, until their new picture is there. */
  const last = new Map<string, string>()
  /** The faces on the page without their picture. */
  const wanted = new Map<Element, PictureOf>()
  /** Those of them that are in sight or close to it, and since when: what somebody looks at now is asked for first. */
  const near = new Map<Element, number>()
  const asked = new Map<string, 'waits' | 'failed'>()
  let looks = 0
  let asking = 0
  let watch: IntersectionObserver | undefined
  let choices: Promise<unknown> = Promise.resolve()

  function put(pictures: Record<string, string>) {
    const urls = new Map(store.getState().urls)
    for (const [picture, data] of Object.entries(pictures)) if (!urls.has(picture)) urls.set(picture, urlOf(data))
    while (urls.size > KEPT) urls.delete(urls.keys().next().value!)
    store.setState({ urls })
  }
  function own(groupId: string, picture: OwnPicture | undefined) {
    const own = new Map(store.getState().own)
    if (picture) own.set(groupId, picture)
    else own.delete(groupId)
    store.setState({ own })
  }

  function next() {
    while (asking < AT_ONCE) {
      const { urls } = store.getState()
      let first: { of: PictureOf; since: number } | undefined
      for (const [face, since] of near) {
        const of = wanted.get(face)!
        if (!asked.has(of.picture) && !urls.has(of.picture) && since > (first?.since ?? 0)) first = { of, since }
      }
      if (!first) return
      const { of } = first
      asked.set(of.picture, 'waits')
      asking++
      void call('groups.pictures.read', of)
        .then(({ data }) => (put({ [of.picture]: data }), asked.delete(of.picture)), () => asked.set(of.picture, 'failed'))
        .finally(() => {
          asking--
          next()
        })
    }
  }
  function look(faces: IntersectionObserverEntry[]) {
    looks++
    for (const { target, isIntersecting } of faces) if (isIntersecting && wanted.has(target)) near.set(target, looks)
      else near.delete(target)
    next()
  }
  /** This Groups client is from before pictures: only a card that opens asks again. */
  let without = false
  async function readMain() {
    const main = await call('groups.pictures.main', {}).catch(() => undefined)
    without = !main
    store.setState({ main })
  }

  return {
    store,
    /** Pictures that came with something else. */
    put,
    shown(groupId: string, memberId: string, url: string | undefined) {
      if (url === undefined) last.delete(groupId + memberId)
      else last.set(groupId + memberId, url)
    },
    before: (groupId: string, memberId: string) => last.get(groupId + memberId),
    /** This face on the page needs a picture, once it is seen. Returns what to call when it does not any more. */
    want(of: PictureOf, face: Element): () => void {
      watch ??= new IntersectionObserver(look, { scrollMargin: CLOSE } as IntersectionObserverInit)
      wanted.set(face, of)
      watch.observe(face)
      return () => {
        watch!.unobserve(face)
        wanted.delete(face)
        near.delete(face)
      }
    },
    /** The Groups were listed again: what could not be read before may be there now. */
    again() {
      for (const [picture, how] of asked) if (how === 'failed') asked.delete(picture)
      next()
      // Known before a card is opened, so that it opens with what can be done there.
      if (!without && !store.getState().main?.mark) void readMain()
    },
    readMain,
    /** It shows at once wherever this person has a face there. If the Group does not take it, what was there is back. */
    async choose(groupId: string, picture: OwnGroupPicture) {
      const main = picture === 'main'
      const data = main ? store.getState().main?.data : picture === 'none' ? undefined : picture.data
      const chosen = { url: data === undefined ? null : urlOf(data), main }
      own(groupId, chosen)
      // Another one may be chosen meanwhile. They go out in their order, and the last one shows.
      const end = (picture?: OwnPicture) => {
        if (store.getState().own.get(groupId) === chosen) own(groupId, picture)
      }
      const set = choices.then(() => call('groups.pictures.choose', { groupId, picture }))
      choices = set.catch(() => undefined)
      try {
        const { picture, revision } = await set
        if (picture !== null && data !== undefined) put({ [picture]: data })
        end({ url: picture === null ? null : chosen.url, main, revision })
      } catch (error) {
        end()
        throw error
      }
    },
    /** Another account signed in, or nobody can say whose Groups these are. */
    forget() {
      last.clear()
      without = false
      store.setState({ urls: new Map(), own: new Map(), main: undefined })
    }
  }
}
export type GroupPictures = ReturnType<typeof createGroupPictures>
