import { useEffect, useState } from 'react'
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

/** The picture of somebody in a Group. Until a new one is there it is the one from before, and undefined is their letter. */
export function useFacePicture(memberId: string, { groupId, myMemberId, members }: Omit<GroupPeople, 'bots'>): string | undefined {
  const pictures = usePictures()
  const picture = members.find((m) => m.memberId === memberId)?.picture
  const url = useStore(pictures.store, (s) => (picture === undefined ? undefined : s.urls.get(picture)))
  const missing = picture !== undefined && url === undefined
  useEffect(() => (missing ? pictures.want({ groupId, memberId, picture }) : undefined), [missing, pictures, groupId, memberId, picture])
  const [last, setLast] = useState(url)
  if (url !== undefined && url !== last) setLast(url)
  const own = useOwnChoice(memberId === myMemberId ? groupId : undefined)
  if (own) return own.url ?? undefined
  return missing ? last : url
}
