declare const __MOUSSE_GROUPS_PREVIEW__: boolean | undefined

/**
 * Whether this build has Groups. Off for everybody until the first release of Groups is complete
 * (`docs/plans/groups-where-teams-work.md` §2), on for the team and the test bench: `docs/group-chats.md` says how.
 *
 * Off, no window shows or reads a Group and the service does nothing for one by itself. What is saved of Groups stays,
 * and is there again in a build that has it on.
 */
export const GROUPS_PREVIEW: boolean = typeof __MOUSSE_GROUPS_PREVIEW__ !== 'undefined' && __MOUSSE_GROUPS_PREVIEW__
