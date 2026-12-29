/**
 * Files in Group channels (docs/plans/groups-files.md). The wire shapes are those of `docs/groups-files-reactions.md` in
 * mousse-spaces, which the owner has not approved yet: a Group offers files only once its server and client both do.
 * Private conversations carry none.
 */

/** The most bytes one request carries, here and to the Group's client. A file has no limit of its own. */
export const GROUP_FILE_CHUNK = 128 * 1024

/** What every member can read of a file. `size`: bytes, as a decimal string like a sequence. */
export type GroupFileInfo = { name: string; type: string; size: string }
/** A file in a message box, or of a message not sent yet: its bytes are sealed on this computer under `fileId`. */
export type GroupDraftFile = GroupFileInfo & { fileId: string }
/** A file of a message, read by the message and its place in it, never by a hash or a path. */
export type GroupMessageFile = GroupFileInfo & { index: number; sha256: string }

type Channel = { groupId: string; channelId: string }
/** Local windows only. The bytes come from the window in order, so no path of this computer is ever asked for. */
export type GroupFileCalls = {
  /** Whether this Group takes files now. */
  'groups.files.offered': [{ groupId: string }, { offered: boolean }]
  /** `owner`: whose Groups these are, as for `groups.unsent.save`. Fails with `unprotected` without an OS vault. */
  'groups.files.stage': [Channel & GroupFileInfo & { owner: string }, { fileId: string }]
  /** The next `GROUP_FILE_CHUNK` bytes in base64; only the last piece is shorter. The same piece can be sent again. */
  'groups.files.write': [{ fileId: string; offset: string; data: string }, { offset: string; complete: boolean }]
  'groups.files.unstage': [{ fileId: string }, Record<string, never>]
  /** Uploads the files of a message this window has kept, for a few seconds at a time, before it is sent. */
  'groups.files.upload': [{ clientMessageId: string }, { sent: string; size: string; done: boolean }]
  'groups.files.read': [
    Channel & { messageId: string; index: number; offset: string },
    { offset: string; size: string; sha256: string; data: string; more: boolean }
  ]
}
export type GroupFileMethod = keyof GroupFileCalls
export const GROUP_FILE_METHODS = [
  'groups.files.offered',
  'groups.files.stage',
  'groups.files.write',
  'groups.files.unstage',
  'groups.files.upload',
  'groups.files.read'
] as const satisfies readonly GroupFileMethod[]

/** What the Group's client does with files. MMS alone calls these. */
export const GROUP_FILE_OPS = ['groups.files.begin', 'groups.files.part', 'groups.files.read'] as const
export type GroupFileOp = (typeof GROUP_FILE_OPS)[number]

/** Pictures drawn in place. Anything else, also SVG and HTML, is only ever downloaded. */
const PICTURES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
export const isGroupPicture = ({ type }: Pick<GroupFileInfo, 'type'>) => PICTURES.has(type.toLowerCase())

const utf8 = new TextEncoder()
export const isGroupFileName = (v: unknown): v is string =>
  typeof v === 'string' && !!v && !/[/\\\p{Cc}\p{Cs}]/u.test(v) && utf8.encode(v).length <= 255
/** As the server takes it (`valid_type` in mousse-spaces): a stricter rule here would make a page with an odd one unreadable. */
export const isGroupFileType = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 127 && /^[!-~]+$/.test(v) && /^[^/;]+\/[^/;]+$/.test(v)
/** A size that a number holds exactly. */
export const isGroupFileSize = (v: unknown): v is string =>
  typeof v === 'string' && /^(0|[1-9]\d{0,15})$/.test(v) && Number.isSafeInteger(Number(v))
