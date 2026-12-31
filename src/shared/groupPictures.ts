/**
 * Pictures of people in Groups: each member may put one small picture of themselves into a Group. Their row in
 * `groups.info` names it by the SHA-256 of its bytes (`picture`), and who has none shows as their letter.
 */

/** What a Group takes: a still WebP with sides of the same length, at most this large. */
export const GROUP_PICTURE_SIDE = 256
export const GROUP_PICTURE_BYTES = 100 * 1024

/** What a person makes their picture in one Group: another one there alone, the one of their Mousse ID again, or none. */
export type OwnGroupPicture = { data: string } | 'main' | 'none'

type Group = { groupId: string }
/** Local windows only. Pictures are WebP in base64. */
export type GroupPictureCalls = {
  /** Kept on this computer, or else from the Group. `gone`: they have another one by now, or left. */
  'groups.pictures.read': [Group & { memberId: string; picture: string }, { data: string }]
  /**
   * The picture of this person's Mousse ID, which they have in every Group without doing anything. `mark` is what
   * `follows` in their own row says where they do. Null when there is none, or nobody is signed in. `data` is absent
   * while it can't be loaded. `unsupported`: this Groups client is from before pictures.
   */
  'groups.pictures.main': [Record<string, never>, { mark: string | null; data?: string }]
  /** `revision`: the Group's, from which on their row names `picture`. */
  'groups.pictures.choose': [Group & { picture: OwnGroupPicture }, { revision: string; picture: string | null }]
}
export type GroupPictureMethod = keyof GroupPictureCalls
export const GROUP_PICTURE_METHODS = ['groups.pictures.read', 'groups.pictures.main', 'groups.pictures.choose'] as const satisfies readonly GroupPictureMethod[]

/** What the Group's client does with them. They come together. MMS alone calls these. */
export const GROUP_PICTURE_OPS = ['groups.picture.read', 'groups.picture.set'] as const
export type GroupPictureOp = (typeof GROUP_PICTURE_OPS)[number]
