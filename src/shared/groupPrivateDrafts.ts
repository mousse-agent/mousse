/** A locked composer follows only its author's devices. Never infer an open draft from missing readers. */
export type PrivateDraftBody = {
  locked: true
  text: string
  mentions: string[]
  memberIds: string[]
  botIds: string[]
  audienceVersion: number
  under?: string
  conversationId?: string
}

type Channel = { groupId: string; channelId: string }
export type PrivateDraft = { id: string; draft: PrivateDraftBody }
export type PrivateDraftEdit = Channel & {
  /** A new version. A retry uses this same id with exactly the same edit. */
  opId: string
  /** The one version this device edited. Null starts a separate draft. Sibling edits both survive. */
  replaces: string | null
  /** Null discards only the named version, never an unseen edit on another device. */
  draft: PrivateDraftBody | null
}

export type GroupDraftCalls = {
  'groups.private.drafts.list': [Channel, { drafts: PrivateDraft[] }]
  'groups.private.drafts.save': [PrivateDraftEdit, { drafts: PrivateDraft[] }]
}
