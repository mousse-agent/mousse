import { useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { GROUP_PICTURE_SIDE, type OwnGroupPicture } from '../../../shared/groupPictures'
import type { GroupInfo } from '../../../shared/groups'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import type { ProfileChat } from '../../stores/profileGroups'
import { PHOTO_TYPES, squarePhoto } from '../netEngine/photo'
import { showToast } from '../ui/Toast'
import { useOwnChoice } from './useFacePicture'

const UNREADABLE = 'That file can’t be read as a picture. Choose a PNG, JPEG or WebP.'
/** Why somebody's picture stays as it was. */
const REFUSED: Record<string, string> = {
  invalid_params: UNREADABLE,
  invalid_request: UNREADABLE,
  limit: 'That picture is too large for this Group. Choose another one.',
  unreachable: 'Mousse ID can’t be reached. Try again in a moment.'
}
const NOT_CHANGED = 'Your picture could not be changed. Try again.'

/**
 * What this person can do with their picture in one Group, on their own card and nowhere else. Undefined where they
 * can't: the Group's server is from before pictures, or was not heard yet. `size` changes when it takes another height.
 */
export function useOwnPicture({ group: { groupId } }: GroupView, chat: ProfileChat, me: GroupInfo['members'][number] | undefined) {
  const online = useGroupsStore((s) => s.online)
  // A server that gives its messages to this app knows pictures too.
  const heard = useStore(chat.store, (s) => s.read?.group.groupId === groupId)
  const main = useStore(chat.pictures.store, (s) => s.main)
  const own = useOwnChoice(groupId)
  const [problem, setProblem] = useState<string>()
  const file = useRef<HTMLInputElement>(null)
  const first = useRef<HTMLButtonElement>(null)
  const open = useRef(false)
  useEffect(() => {
    if (!me) return
    open.current = true
    void chat.pictures.readMain()
    return () => void (open.current = false)
    // As the card opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chat, !me])
  if (!me || !heard || !main) return undefined

  const has = own ? own.url !== null : me.picture !== undefined
  // Until it can be told whose picture it follows, it is not said to be another one.
  const isMain = own ? own.main : me.follows !== undefined && (main.mark === null || me.follows === main.mark)
  const back = !has || isMain ? undefined : main.mark === null ? 'none' : 'main'
  async function choose(picture: OwnGroupPicture | File) {
    setProblem(undefined)
    let why = UNREADABLE
    try {
      const made = picture instanceof File ? { data: await squarePhoto(picture, GROUP_PICTURE_SIDE, 0.8) } : picture
      why = NOT_CHANGED
      await chat.pictures.choose(groupId, made)
    } catch (error) {
      const said = REFUSED[(error as { code?: string } | null)?.code ?? ''] ?? why
      if (open.current) setProblem(said)
      else showToast({ key: 'groups.picture', tone: 'attention', message: said })
    }
  }
  return {
    size: `${back} ${problem}`,
    actions: (
      <div className="group-card-picture">
        <input
          ref={file}
          type="file"
          hidden
          accept={PHOTO_TYPES}
          onChange={({ currentTarget }) => {
            const [chosen] = currentTarget.files ?? []
            // The same file can be chosen again.
            currentTarget.value = ''
            if (chosen) void choose(chosen)
          }}
        />
        <button ref={first} type="button" className="settings-btn" disabled={!online} onClick={() => file.current!.click()}>
          {has ? 'Another picture for this Group' : 'Add a picture for this Group'}
        </button>
        {back && (
          <button
            type="button"
            className="settings-btn"
            disabled={!online}
            onClick={() => {
              // This one goes.
              first.current?.focus()
              void choose(back)
            }}
          >
            {back === 'main' ? 'Back to my main picture' : 'Remove picture'}
          </button>
        )}
        {problem && <p role="alert">{problem}</p>}
      </div>
    )
  }
}
