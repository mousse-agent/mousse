import { useEffect, useRef, type RefObject } from 'react'
import { useStore } from 'zustand'
import { createGroupPictures, type OwnPicture } from '../../stores/groupPictures'
import { useGroupsStore } from '../../stores/groupsStore'
import type { GroupPeople } from './GroupWho'

/** For the moment in which no profile is attached. */
const NOBODYS = createGroupPictures(() => Promise.reject(new Error('offline')))
const usePictures = () => useGroupsStore((s) => s.chat?.pictures) ?? NOBODYS

/** What this person just made of their own picture in a Group, until the Group's details say it. Without a Group nothing. */
export function useOwnChoice(groupId: string | undefined): OwnPicture | undefined {
  const own = useStore(usePictures().store, (s) => (groupId === undefined ? undefined : s.own.get(groupId)))
  const told = useGroupsStore(({ view }) => own?.revision !== undefined && view?.group.groupId === groupId && BigInt(view!.group.revision) >= BigInt(own.revision))
  return told ? undefined : own
}

/** The picture of somebody in a Group, for the face at `ref`. Until a new one is there it is the one from before, and undefined is their letter. */
export function useFacePicture(memberId: string, { groupId, myMemberId, members }: Omit<GroupPeople, 'bots'>): { picture?: string; ref: RefObject<HTMLSpanElement | null> } {
  const ref = useRef<HTMLSpanElement>(null)
  const pictures = usePictures()
  const picture = members.find((m) => m.memberId === memberId)?.picture
  const url = useStore(pictures.store, (s) => (picture === undefined ? undefined : s.urls.get(picture)))
  const missing = picture !== undefined && url === undefined
  useEffect(() => {
    if (missing) return pictures.want({ groupId, memberId, picture }, ref.current!)
    pictures.shown(groupId, memberId, url)
  }, [missing, pictures, groupId, memberId, picture, url])
  const own = useOwnChoice(memberId === myMemberId ? groupId : undefined)
  return { ref, picture: own ? (own.url ?? undefined) : missing ? pictures.before(groupId, memberId) : url }
}
