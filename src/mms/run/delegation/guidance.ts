/**
 * The one guidance text about subagents. The pi loop's system prompt (`DELEGATION_PROMPT`), the
 * Mousse MCP server's instructions and the first prompt of a subagent all read it from here, so the
 * surfaces cannot drift apart (pinned by `tests/run/delegationGuidance.test.ts`).
 *
 * Nested subagents are advertised: results wait for a subagent's own subagents (D) and Stop reaches
 * the whole tree and the questions of every level reach the parent (E), so a subagent is told it may
 * start subagents of its own (issue #142).
 */

/** The model-facing delegation bullets, shared by pi and MCP. */
export function delegationGuidanceLines(): string[] {
  return [
    'Delegate only substantial work: a bounded task that runs on its own thread, in parallel, or on another provider or model. Give every subagent a short role-like title such as "API reviewer"; the title is how you address it later.',
    'Continue the same subagent (thread_send with subagent: its title) when the next step builds on what it already read or did: fixing its findings, re-checking its own change, answering its question, the next iteration of the same work. It keeps its context, so this is faster and cheaper than starting over.',
    'Start a new subagent (thread_create with kind "subagent") for independent work (including an unrelated side task or bug in your project you will report back on), a deliberately fresh or independent review, a different workspace, provider or model, or when the old subagent\'s context is wrong or too long. A title is unique among your subagents; thread_create returns title_taken when one already exists, and then you continue it or choose another title.',
    'When agents should answer each other (the user asks to discuss, debate or work something out with other agents, in any words), go in rounds. First give each one the question, the facts it needs and the user\'s own words, leave out your own view, and have it answer alone; if you take part, write your answer before you read theirs and pass it on in full. Once all have answered, continue each one (thread_send with subagent) with the others\' thread IDs: it reads their answers from the round before in full (thread_read view "recent", then readMore.args for text that was cut) and replies to them. Never pass on a summary of your own instead. Then continue each once more for its final answer and what changed its mind. Compare first and final answers before you decide: an agent that changed its mind without a new reason may only have given in. For separate or unbiased opinions, or a review, stop after the first answers and show no agent another\'s.',
    'Users can start inline reviews directly. A user-started review shows its result to the user and does not wake you; its reply reaches you with the user\'s next message, as takeaways from that subagent. When the user names an existing subagent ("ask the API reviewer to ..."), continue it with thread_send using that title as subagent, and that follow-up task reports back to you.',
    'When the user asks for a model ("use <model> for the review"), call model_list, match the name to a model id there and pass instanceId, model and, when asked, effort. If it is not offered or not ready, tell the user why; never start it on another model instead.',
    'A subagent gets everything you have (shell, tools, MCP servers, skills, permission mode), never more. Pick workspace "isolated" for a worktree of its own, "shared" for your own folder; pass readOnly only for a deliberately narrow reader (no shell, no edits, no other MCP servers).',
    'After delegating or continuing, end your turn. Mousse sends you a notice with the result automatically (you do not need notify), so do not poll or call thread_wait for pending work; call thread_wait with its subagent or delegationId only when the notice says the result was cut off.',
    'Mousse never merges a subagent\'s work into your files. The notice of a finished task says where it worked, its base and result snapshots (SHAs kept under refs/mousse/) and the Git state it left (branch, HEAD, commits). Bring the work in yourself with git, for example `git diff --binary <base> <result> | git apply --3way` or `git cherry-pick` of its commits, and check the result. For any files a subagent produced, you decide what to share with the user.',
    'When a subagent asks a question you can answer, use request_answer; otherwise ask the user. A subagent that needs input is reported as needing it.',
    'To run a subagent on another of the user\'s computers (another operating system, a stronger machine, a job that should outlive this one), pass computer to thread_create (kind "subagent"); computer_list shows which ones you may use. It runs there under that computer\'s agents, in its copy of this repository; its questions are answered there, and its result names the branch its work is on there, for you to fetch.'
  ]
}

/** The delegation bullets of the Mousse MCP server's instructions. */
export function mcpDelegationInstructions(): string[] {
  return [
    '- Delegation: use thread_create with kind "subagent" for work that should run on another provider or model, or in parallel on its own thread, and thread_send with subagent to follow up on a subagent you already have.',
    ...delegationGuidanceLines().map((line) => `- ${line}`)
  ]
}

/** Where a subagent reads its parent: the parent thread's id as the subagent's computer names it. */
const parentReadLine = (parentRef: string): string => `If your brief is unclear, read your parent thread (thread_read ${parentRef}).`

/**
 * What a subagent is told, in addition to its task: where its result goes, and (`parentRef`, its parent thread's id)
 * where to read more. `parentTitle` is absent when the parent has no title.
 */
export function subagentGuidanceLines(parentTitle?: string, parentRef?: string): string[] {
  return [
    `You are a subagent${parentTitle ? ` of "${parentTitle}"` : ''}. Your final message is your result: keep it self-contained and bounded.`,
    'question_ask questions reach your parent and the user.',
    'You may start your own subagents unless your instructions say not to.',
    ...(parentRef ? [parentReadLine(parentRef)] : [])
  ]
}

/**
 * The first prompt of a review a person started from the app (issue #3456): the person reads its result, which
 * also goes to the thread's agent with the person's next message. Its questions and messages do not reach that agent.
 * The chat tells the person's question by this text (`isPersonsReviewQuestion`): keep its opening, and no double quote after it.
 */
export function forkedReviewPreamble(parentTitle?: string, parentRef?: string): string {
  return [
    `You are a subagent${parentTitle ? ` of "${parentTitle}"` : ''}, started by the user with a copy of that thread's conversation. Your final message is your result, which the user reads and that thread\'s agent gets with the user\'s next message: keep it self-contained and bounded.`,
    'During this review, only that final message reaches that thread\'s agent, and question_ask questions go to the user. A later follow-up task assigned by that agent reports back to it.',
    ...(parentRef ? [parentReadLine(parentRef)] : [])
  ].join(' ')
}

/** The first prompt of a subagent: its guidance, then the task. */
export function subagentPreamble(parentTitle?: string, parentRef?: string): string {
  return subagentGuidanceLines(parentTitle, parentRef).join(' ')
}

/**
 * The first prompt of a remote subagent (issue #469): it runs as an ordinary thread on another computer,
 * so it is told where its result goes and that a person there, not its parent, answers its questions.
 * `parentRef` is the parent thread by an id that opens there (`outgoingThreadName`).
 */
export function remoteSubagentPreamble(parentTitle?: string, parentRef?: string): string {
  return [
    `You are a subagent${parentTitle ? ` of "${parentTitle}"` : ''}, started by an agent on another of the user's computers. Your final message is your result: keep it self-contained and bounded.`,
    'Questions you ask are answered on this computer, by the user, not by the agent that started you.',
    'Commit your work to this thread\'s branch when you change code, so it can be fetched from here.',
    ...(parentRef ? [parentReadLine(parentRef)] : [])
  ].join(' ')
}

/** The task in a subagent's first prompt, without the guidance `subagentPreamble` puts before it; other text as it is. */
export function withoutSubagentPreamble(prompt: string): string {
  return prompt.replace(/^You are a subagent[^\n]*\n\n/, '')
}
