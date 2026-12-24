import type { HeardPart } from '../../shared/heardReply'
import type { VoiceValues } from '../../shared/voiceAsk'
import type { PictureInfo } from '../../shared/pictureInfo'
import type { BotFolderListing } from '../../shared/bots/personal/remoteFiles'
import type {
  RemoteBotBrowserControl,
  RemoteBotBrowserControlParams,
  RemoteBotBrowserViewResult
} from '../../shared/bots/personal/remoteBrowser'
import type { BotChatGrantView, BotGrantApi, BotOfferApi } from '../../shared/bots/personal/offers'
import type { BotChatMessage, BotChip, BotDetail, BotSummary } from '../../shared/bots/personal/chat'
import type { BotLook } from '../../shared/bots/personal/look'
import type { BotMemoryEntry, BotMemoryListing } from '../../shared/bots/personal/memory'
import type { BotModelPick, BotModelSlots, BotSchedule } from '../../shared/bots/personal/definition'
import type { BotTalkUsageEvent } from '../../shared/bots/personal/talkUsage'
import type { BotCardAnswer } from '../../shared/bots/personal/questions'
import type { BotAskAnswer, BotChatAttachment, BotComputerChoice, BotElsewhereComputer, BotReplyEvent, BotsElsewhereApi, BotsElsewhereMethod, BotsPersonalV2EventData, BotsPersonalV2Method, BotsPersonalV2Params, BotsPersonalV2Result, BotWebPicturePiece } from '../../shared/bots/personal/methods'
import type { BotTransferResult } from '../../shared/bots/personal/transfer'
import type { PlatformRequestApi } from '../../shared/platform'
import type { BotDeviceAccess, BotDevicesView, NewBotAccess } from '../../shared/bots/personal/deviceAccess'
import type { BotMark, BotMarksApi, BotMarksByRef } from '../../shared/bots/personal/marks'
import type { NewBotSandbox } from '../../shared/bots/personal/sandbox'
import type { SecformExpiry, SecformValue, SecretShareView } from '../../shared/secform'

/**
 * The Bot UI's methods (`bots.personal.v2`, Bot Phase 1 §5.11) over the host's profile-bound
 * bridge. No result carries a model, apart from the Runs on pickers' (`bots.model.*`, #673).
 */
export interface PersonalBotsClient {
  list(): Promise<BotSummary[]>
  /**
   * The bots of the owner's other computers, as this computer lists them (`bots.remote.list`): qualified ids, each with
   * the computer it lives on (`lives`). Read from what this computer keeps; never waits on another one.
   */
  remoteList(): Promise<BotsElsewhereApi['bots.remote.list']['result']>
  /** Moves a personal bot from its current computer to `targetNode` (`'this_computer'` or another computer's node id). */
  transfer(botId: string, targetNode: string): Promise<BotTransferResult>
  /** This window shows (or no longer shows) the chat of a bot of another computer: its chat streams here while it does. */
  focus(botId: string, focused: boolean): Promise<void>
  /**
   * A file a bot of another computer's chat shows, by its place in that bot's files folder: its copy on this computer
   * (`bots.remote.file`), read from there when there is none or it changed. `hash`: the content hash its message gives;
   * a copy here with those bytes is answered without asking that computer. `width`: a picture to show in a box that
   * many device pixels wide: its copy drawn that wide, when that computer draws one. `messageId`: the message the file
   * is opened from; a copy read for another message is read again unless that computer says its bytes are the same.
   */
  remoteFile(botId: string, path: string, hash?: string, width?: number, messageId?: string): Promise<{ path: string; name: string; size: number; info?: PictureInfo; kept?: true }>
  /**
   * One folder of the files folder of a bot of another computer (`bots.remote.files`), read there: `path` is its place in
   * that folder, '' for the folder itself. Its files open with `remoteFile`. An older service lacks it and rejects.
   */
  remoteFolder(botId: string, path: string): Promise<BotFolderListing>
  /**
   * The picture of a remote bot's browser, once something is new (`bots.remote.browserView`). Never cached or stored.
   */
  remoteBrowserView(botId: string, tabId?: string): Promise<RemoteBotBrowserViewResult>
  /**
   * Ephemeral take/release/input on a remote bot's browser (`bots.remote.browserControl`). Never retried.
   */
  remoteBrowserControl(params: RemoteBotBrowserControlParams): Promise<RemoteBotBrowserControl>
  /**
   * A picture from the web a message of a bot of another computer shows, by the content hash that message gives: its
   * copy on this computer (`bots.remote.webPicture`), read from the bot's computer when there is none. An older service
   * lacks it and rejects.
   */
  remoteWebPicture(botId: string, messageId: string, src: string, hash?: string, width?: number): Promise<{ path: string; name: string; size: number; info?: PictureInfo }>
  /**
   * A piece of a picture from the web a message of the bot shows (`bots.chat.webPicture`), fetched and kept by the
   * bot's computer; a qualified id reads it from there. An older service lacks it and rejects.
   */
  webPicture(botId: string, messageId: string, src: string, offset: number, width?: number): Promise<BotWebPicturePiece>
  /** What this computer marks on the bots it lists (pin, hide, mute, marked unread), by bot ref. An older service lacks it. */
  marks(): Promise<BotMarksByRef>
  /** Sets or clears one mark on one bot, on this computer only; every bot's marks as they are now. */
  setMark(botId: string, mark: BotMark, on: boolean): Promise<BotMarksByRef>
  /**
   * `slots`: the four Talk and Work model rows picked on New bot (#673).
   * `image`: the Images row (#1088), sent only to a service whose choices carry `imageProviders`. `access`: the Devices
   * step (this computer alone when it is not shown), sent only to a service whose choices carry `reachOnCreate`.
   * `node`: made on that other computer (New bot's "Lives on"); its answer names the bot by a qualified id.
   */
  create(input: { look: BotLook; name?: string; description: string; clientRequestId: string; slots?: BotModelSlots; image?: BotModelPick; access?: NewBotAccess; sandbox?: NewBotSandbox; node?: string; extensions?: string[] }): Promise<BotSummary>
  get(botId: string): Promise<BotDetail>
  /** `description`: the bot's prompt, as the owner edits it in About; null resets it. An older service refuses it. */
  update(botId: string, change: { name?: string; look?: BotLook; description?: string | null }): Promise<BotSummary>
  pause(botId: string): Promise<BotSummary>
  resume(botId: string): Promise<BotSummary>
  /** Archives the bot now; its chat and memory are erased at `purgeAt`. */
  remove(botId: string): Promise<{ purgeAt: string }>
  messages(botId: string, page?: { beforeSeq?: number; limit?: number }): Promise<BotsPersonalV2Result<'bots.chat.list'>>
  send(botId: string, text: string, clientRequestId: string, attachments?: BotChatAttachment[], replyTo?: string, options?: { spoken?: true; questionId?: string }): Promise<BotChatMessage>
  /** Stops the turn the chat shows (`activationId`), or the owner's reply without it. */
  stop(botId: string, activationId?: string): Promise<void>
  /** Stops one piece of work; the chat goes on. */
  stopWork(botId: string, workId: string): Promise<void>
  /** Resumes bot work waiting on an explicit browser human-handoff ask, once. */
  resumeBrowserAsk(botId: string, workId: string, askId: string): Promise<void>
  markRead(botId: string, seq: number): Promise<void>
  /** The owner is typing to the bot: its messages wait until theirs lands, or a few seconds after they stop. */
  typing(botId: string): Promise<void>
  /** What was not heard of the bot's replies in voice chat, for its next turn. An older service lacks it and rejects. */
  noteHeard(botId: string, parts: HeardPart[]): Promise<void>
  /** Answers what the bot's voice tools asked the voice chat here (`voice.ask`). */
  voiceAnswer(botId: string, askId: string, values: VoiceValues): Promise<void>
  /** The owner's reaction on one of the bot's messages: an emoji, or `null` to remove it. The message as it is now. */
  react(botId: string, messageId: string, emoji: string | null): Promise<BotChatMessage>
  /** Undo on Mousse's line about settings the bot changed. The line as it is now. */
  undoSettings(botId: string, messageId: string): Promise<BotChatMessage>
  answer(botId: string, askId: string, answer: BotAskAnswer): Promise<BotChatMessage>
  snoozeReminder(botId: string, messageId: string, choice: import('../../shared/bots/personal/chat').BotSnoozeChoice): Promise<BotsPersonalV2Result<'bots.reminders.snooze'>>
  /**
   * The owner taps one of a question's answers: their reply, and the question's bubble as it is now. An older service
   * lacks it and rejects; the owner answers with Reply there.
   */
  answerAction(botId: string, actionId: string, digest: string, answer: 'send' | 'not_now'): Promise<BotsPersonalV2Result<'bots.actions.answer'>>
  /** The owner's Continue or Stop on what the bot holds past the limit between bots, by its batch (`BotSummary.chainHold`). */
  answerChainHold(botId: string, holdId: string, answer: 'continue' | 'stop'): Promise<BotsPersonalV2Result<'bots.chainHold.answer'>>
  /** A tap on one of a question's answers (`choice`), or the answers to a card of a thread's questions, sent together. */
  answerQuestion(botId: string, questionId: string, choice: string | BotCardAnswer[], clientRequestId: string): Promise<BotsPersonalV2Result<'bots.questions.answer'>>
  skipQuestion(botId: string, questionId: string): Promise<BotsPersonalV2Result<'bots.questions.skip'>>
  setPermission(botId: string, permissionId: string, enabled: boolean): Promise<BotDetail>
  revokePermission(botId: string, permissionId: string): Promise<BotDetail>
  addSchedule(botId: string, when: BotSchedule['when'], prompt: string, model?: string): Promise<BotDetail>
  /** The bot's model rows and the computers it can run on (#673). */
  model(botId: string): Promise<BotsPersonalV2Result<'bots.model.get'>>
  /** Bots of other computers the owner may tag in this bot's chat, and what became of those tags (this computer only). */
  reach(botId: string): Promise<BotsPersonalV2Result<'bots.reach.list'>>
  /**
   * Changes the bot's rows (#673) over the rows as they are now: the rows the owner picked, and Work null for Talk's
   * model. Only a service that sent `slots` has it.
   */
  setSlots(botId: string, slots: Partial<BotModelSlots>): Promise<BotSummary>
  /** The Images row (#1088): a model to make pictures with, or null, and Mousse chooses. Only a service that sent `imageProviders` has it. */
  setImage(botId: string, pick: BotModelPick | null): Promise<BotSummary>
  /** Adds or changes a custom slot (`pick`), or removes it (null). An older service lacks it and rejects. */
  setCustomSlot(botId: string, name: string, pick: BotModelPick | null, description?: string): Promise<BotSummary>
  /** Wipes the chat's messages; memory stays. An older service lacks it and rejects. */
  clearChat(botId: string): Promise<void>
  /** Forgets every memory entry, or (`keep: 'saved'`) the chat, its history and run notes only. */
  wipeMemory(botId: string, keep?: 'saved'): Promise<{ forgotten: number }>
  /** A fresh start: chat, memory, schedules and reminders go; name, look, permissions and models stay. */
  reset(botId: string): Promise<BotSummary>
  /** Saves the bot's face picture (a PNG in base64) drawn from `key`. Only a service whose summaries carry `facePicture` has it. */
  saveFacePicture(botId: string, key: string, png: string): Promise<{ path: string }>
  /**
   * What New bot's Runs on line offers before the bot exists; an older service lacks it and rejects. `node`: what that
   * other computer offers, for a bot made there ("Lives on").
   */
  modelChoices(node?: string): Promise<BotsPersonalV2Result<'bots.model.choices'>>
  removeSchedule(botId: string, scheduleId: string): Promise<BotDetail>
  /** Pause and Resume on an automation's row, for a bot here or on another computer. */
  setSchedulePaused(botId: string, scheduleId: string, paused: boolean): Promise<BotDetail>
  /** Cancels a waiting reminder; it never fires. */
  cancelReminder(botId: string, reminderId: string): Promise<BotDetail>
  /** Undo on a reminder's row: one cancelled a moment ago waits again. */
  restoreReminder(botId: string, reminderId: string): Promise<BotDetail>
  exportMemory(botId: string, dir: string): Promise<{ files: string[] }>
  /** What the bot remembers: the entries every turn carries. */
  memory(botId: string): Promise<BotMemoryListing>
  /** Forgets one entry (`m12`): the next turn no longer carries it. */
  forgetMemory(botId: string, id: string): Promise<void>
  /** New words for an entry (`ref`, the version shown): its next version. An older service lacks it and rejects. */
  editMemory(botId: string, ref: string, text: string): Promise<BotMemoryEntry>
  /** Which of the owner's devices reach the bot, and the devices to pick from. An older service lacks it and rejects. */
  devices(botId: string): Promise<BotDevicesView>
  /**
   * Saves which devices reach the bot; only this computer's window and command line may. `closeOffers`: Make private of a
   * bot of another computer, which takes no offered messages there either (when that computer takes the word).
   * `listed`: the devices the choice was made from; nothing of any other device changes.
   */
  setDevices(botId: string, access: BotDeviceAccess, options?: { closeOffers?: boolean; listed?: readonly string[] }): Promise<BotDevicesView>
  /** Opens or closes a bot of this computer to offered messages (About; Make private closes it). An older service rejects. */
  setOffers(botId: string, open: boolean): Promise<BotDevicesView>
  /** Send on a message a bot of another computer offered for a bot here (issue #2490): a person at this window only. */
  offerSend(input: BotOfferApi['bots.remote.offerSend']['params']): Promise<BotOfferApi['bots.remote.offerSend']['result']>
  /** The bots here an offered message may go to, and which offers of that bot's chat are kept here. */
  offerState(botId: string, offerIds: string[]): Promise<BotOfferApi['bots.remote.offerState']['result']>
  /** Allow for this chat: what that bot of another computer offers `recipients` is sent here with no Send (issue #2490). */
  grantOpen(botId: string, recipients: string[]): Promise<BotChatGrantView>
  /** End access: the chat's grant, opened in this window, ends. */
  grantEnd(botId: string): Promise<BotChatGrantView>
  /** The chat's grant as this window sees it. */
  grantState(botId: string): Promise<BotChatGrantView>
  /** The Mousse-written part of the bot's chat system text, and whether the owner's edit stands in for it. */
  systemInstructions(botId: string): Promise<BotsPersonalV2Result<'bots.systemInstructions.get'>>
  /** Keeps the owner's edit of it, or (null) goes back to Mousse's text. */
  /** `expectedRevision`: the revision the text was read at; a save from instructions changed since is refused as `stale`. */
  setSystemInstructions(botId: string, text: string | null, expectedRevision?: string): Promise<BotsPersonalV2Result<'bots.systemInstructions.set'>>
  /** The bot's command sandbox setting and what its commands run with now; `recheck` starts the sandbox again first. */
  sandbox(botId: string, recheck?: boolean): Promise<BotsPersonalV2Result<'bots.sandbox.get'>>
  /** Changes the sandbox or network switch (a Mousse window only). */
  setSandbox(botId: string, change: Omit<BotsPersonalV2Params<'bots.sandbox.set'>, 'botId'>): Promise<BotsPersonalV2Result<'bots.sandbox.set'>>
  /** The command that adds what the sandbox misses on the bot's computer, for a terminal there. */
  sandboxInstall(botId: string, entry?: string): Promise<BotsPersonalV2Result<'bots.sandbox.install'>>
  /** The bot's file access on its computer, and what its commands reach (Sandbox settings → Files). */
  fileAccess(botId: string): Promise<BotsPersonalV2Result<'bots.fileAccess.get'>>
  /** The owner's change of the bot's file access, or their answer to a folder ask's card (`askId`). */
  setFileAccess(botId: string, change: BotsPersonalV2Params<'bots.fileAccess.set'>['change'], expectedRevision: number, askId?: string): Promise<BotsPersonalV2Result<'bots.fileAccess.set'>>
  /** A kept background command's Allow once or Keep allowing (`BotSandboxCard.launch`). */
  sandboxLaunch(botId: string, launchId: string, answer: BotsPersonalV2Params<'bots.sandbox.launch'>['answer'], expectedRevision: number): Promise<BotsPersonalV2Result<'bots.sandbox.launch'>>
  /** Opens a server of the bot's sandbox to the owner, or closes one; `askId`: the server ask it answers. */
  sandboxForward(botId: string, change: BotsPersonalV2Params<'bots.sandbox.forward'>['change'], expectedRevision: number, askId?: string): Promise<BotsPersonalV2Result<'bots.sandbox.forward'>>
  /**
   * `/secform`'s Save securely for a bot, here or of another computer (over the encrypted link, by its qualified id): the
   * values are sent once, apart from their names, to that computer's secret store; the chip's view comes back, names only.
   */
  shareSecrets(botId: string, input: { fields: SecformValue[]; expiry: SecformExpiry; singleUse: boolean }): Promise<SecretShareView>
  /** The chips of what was shared with the bot. */
  secretShares(botId: string): Promise<SecretShareView[]>
  /** Revoke on a chip. */
  revokeSecretShare(botId: string, shareId: string): Promise<SecretShareView>
}

export function createPersonalBotsClient(transport: PlatformRequestApi): PersonalBotsClient {
  const call = <M extends BotsPersonalV2Method>(method: M, params: BotsPersonalV2Params<M>) =>
    transport.request<BotsPersonalV2Result<M>>(method, params)
  const elsewhere = <M extends BotsElsewhereMethod>(method: M, params: BotsElsewhereApi[M]['params']) =>
    transport.request<BotsElsewhereApi[M]['result']>(method, params)
  return {
    list: async () => (await call('bots.personal.list', {})).bots,
    remoteList: () => elsewhere('bots.remote.list', {}),
    transfer: (botId, targetNode) => elsewhere('bots.transfer', { botId, targetNode }),
    focus: async (botId, focused) => { await elsewhere('bots.focus', { botId, focused }) },
    remoteFile: (botId, path, hash, width, messageId) => elsewhere('bots.remote.file', {
      botId, path, ...(hash ? { hash } : {}), ...(width ? { width } : {}), ...(messageId ? { messageId } : {})
    }),
    remoteFolder: (botId, path) => elsewhere('bots.remote.files', { botId, path }),
    remoteBrowserView: (botId, tabId) => elsewhere('bots.remote.browserView', { botId, ...(tabId !== undefined ? { tabId } : {}) }),
    remoteBrowserControl: (params) => elsewhere('bots.remote.browserControl', params),
    remoteWebPicture: (botId, messageId, src, hash, width) => elsewhere('bots.remote.webPicture', { botId, messageId, src, ...(hash ? { hash } : {}), ...(width ? { width } : {}) }),
    webPicture: (botId, messageId, src, offset, width) => call('bots.chat.webPicture', { botId, messageId, src, ...(offset ? { offset } : {}), ...(width ? { width } : {}) }),
    marks: async () => (await transport.request<BotMarksApi['bots.marks.list']['result']>('bots.marks.list', {})).marks,
    setMark: async (botId, mark, on) => (await transport.request<BotMarksApi['bots.marks.set']['result']>('bots.marks.set', { botId, mark, on })).marks,
    create: async ({ look, name, description, clientRequestId, slots, image, access, sandbox, node, extensions }) =>
      (await call('bots.create', { look, description, clientRequestId, ...(name ? { name } : {}), ...(slots ? { slots } : {}), ...(image ? { image } : {}), ...(access ? { access } : {}), ...(sandbox ? { sandbox } : {}), ...(node ? { node } : {}), ...(extensions?.length ? { extensions } : {}) })).bot,
    get: (botId) => call('bots.get', { botId }),
    systemInstructions: (botId) => call('bots.systemInstructions.get', { botId }),
    setSystemInstructions: (botId, text, expectedRevision) => call('bots.systemInstructions.set', { botId, text, ...(expectedRevision ? { expectedRevision } : {}) }),
    sandbox: (botId, recheck) => call('bots.sandbox.get', { botId, ...(recheck ? { recheck: true } : {}) }),
    setSandbox: (botId, change) => call('bots.sandbox.set', { botId, ...change }),
    sandboxInstall: (botId, entry) => call('bots.sandbox.install', { botId, ...(entry !== undefined ? { entry } : {}) }),
    fileAccess: (botId) => call('bots.fileAccess.get', { botId }),
    setFileAccess: (botId, change, expectedRevision, askId) => call('bots.fileAccess.set', { botId, change, expectedRevision, ...(askId !== undefined ? { askId } : {}) }),
    sandboxLaunch: (botId, launchId, answer, expectedRevision) => call('bots.sandbox.launch', { botId, launchId, answer, expectedRevision }),
    sandboxForward: (botId, change, expectedRevision, askId) => call('bots.sandbox.forward', { botId, change, expectedRevision, ...(askId !== undefined ? { askId } : {}) }),
    shareSecrets: async (botId, { fields, expiry, singleUse }) => (await call('bots.secrets.share', {
      botId,
      fields: fields.map(({ name, label }) => ({ name, ...(label ? { label } : {}) })),
      values: fields.map((field) => field.value),
      expiry,
      ...(singleUse ? { singleUse: true } : {})
    })).share,
    secretShares: async (botId) => (await call('bots.secrets.list', { botId })).shares,
    revokeSecretShare: async (botId, shareId) => (await call('bots.secrets.revoke', { botId, shareId })).share,
    update: async (botId, change) => (await call('bots.update', { botId, ...change })).bot,
    pause: async (botId) => (await call('bots.personal.pause', { botId })).bot,
    resume: async (botId) => (await call('bots.personal.resume', { botId })).bot,
    remove: (botId) => call('bots.delete', { botId }),
    messages: (botId, page = {}) => call('bots.chat.list', { botId, ...page }),
    send: async (botId, text, clientRequestId, attachments, replyTo, options) =>
      (await call('bots.chat.send', { botId, text, clientRequestId, ...(attachments?.length ? { attachments } : {}), ...(replyTo ? { replyTo } : {}), ...(options?.spoken ? { spoken: true } : {}), ...(replyTo && options?.questionId ? { questionId: options.questionId } : {}) })).message,
    stop: async (botId, activationId) => { await call('bots.chat.stop', { botId, ...(activationId ? { activationId } : {}) }) },
    stopWork: async (botId, workId) => { await call('bots.work.stop', { botId, workId }) },
    resumeBrowserAsk: async (botId, workId, askId) => { await call('bots.browser.resumeAsk', { botId, workId, askId }) },
    markRead: async (botId, seq) => { await call('bots.chat.markRead', { botId, seq }) },
    typing: async (botId) => { await call('bots.chat.typing', { botId }) },
    noteHeard: async (botId, parts) => { await call('bots.chat.heard', { botId, parts }) },
    voiceAnswer: async (botId, askId, values) => { await call('bots.chat.voiceAnswer', { botId, askId, values }) },
    react: async (botId, messageId, emoji) => (await call('bots.chat.react', { botId, messageId, emoji })).message,
    undoSettings: async (botId, messageId) => (await call('bots.settings.undo', { botId, messageId })).message,
    answer: async (botId, askId, answer) => (await call('bots.asks.answer', { botId, askId, answer })).message,
    snoozeReminder: (botId, messageId, choice) => call('bots.reminders.snooze', { botId, messageId, choice }),
    answerAction: (botId, actionId, digest, answer) => call('bots.actions.answer', { botId, actionId, digest, answer }),
    answerChainHold: (botId, holdId, answer) => call('bots.chainHold.answer', { botId, holdId, answer }),
    answerQuestion: (botId, questionId, choice, clientRequestId) => call('bots.questions.answer', { botId, questionId, ...(Array.isArray(choice) ? { answers: choice } : { choice }), clientRequestId }),
    skipQuestion: (botId, questionId) => call('bots.questions.skip', { botId, questionId }),
    setPermission: (botId, permissionId, enabled) => call('bots.permissions.set', { botId, permissionId, enabled }),
    revokePermission: (botId, permissionId) => call('bots.permissions.revoke', { botId, permissionId }),
    addSchedule: (botId, when, prompt, model) => call('bots.schedules.add', { botId, when, prompt, ...(model ? { model } : {}) }),
    model: (botId) => call('bots.model.get', { botId }),
    reach: (botId) => call('bots.reach.list', { botId }),
    setSlots: async (botId, slots) => (await call('bots.model.setSlots', { botId, slots })).bot,
    setImage: async (botId, pick) => (await call('bots.model.setImage', { botId, pick })).bot,
    setCustomSlot: async (botId, name, pick, description) =>
      (await call('bots.model.setCustom', { botId, name, pick, ...(description ? { description } : {}) })).bot,
    clearChat: async (botId) => { await call('bots.chat.clear', { botId }) },
    wipeMemory: (botId, keep) => call('bots.memory.wipe', { botId, ...(keep ? { keep } : {}) }),
    reset: async (botId) => (await call('bots.reset', { botId })).bot,
    saveFacePicture: (botId, key, png) => call('bots.facePicture.save', { botId, key, png }),
    modelChoices: (node) => call('bots.model.choices', node ? { node } : {}),
    removeSchedule: (botId, scheduleId) => call('bots.schedules.remove', { botId, scheduleId }),
    setSchedulePaused: (botId, scheduleId, paused) => call('bots.schedules.setPaused', { botId, scheduleId, paused }),
    cancelReminder: (botId, reminderId) => call('bots.reminders.cancel', { botId, reminderId }),
    restoreReminder: (botId, reminderId) => call('bots.reminders.restore', { botId, reminderId }),
    exportMemory: (botId, dir) => call('bots.memory.export', { botId, dir }),
    memory: (botId) => call('bots.memory.list', { botId }),
    forgetMemory: async (botId, id) => { await call('bots.memory.forget', { botId, id }) },
    editMemory: async (botId, ref, text) => (await call('bots.memory.edit', { botId, id: ref, text })).entry,
    devices: (botId) => transport.request<BotDevicesView>('bots.devices.get', { botId }),
    setDevices: (botId, access, { closeOffers, listed } = {}) => transport.request<BotDevicesView>('bots.devices.set', { botId, access, ...(closeOffers ? { offers: false } : {}), ...(listed ? { listed } : {}) }),
    setOffers: (botId, open) => transport.request<BotDevicesView>('bots.devices.offers', { botId, open }),
    offerSend: (input) => transport.request<BotOfferApi['bots.remote.offerSend']['result']>('bots.remote.offerSend', input),
    offerState: (botId, offerIds) => transport.request<BotOfferApi['bots.remote.offerState']['result']>('bots.remote.offerState', { botId, offerIds }),
    grantOpen: async (botId, recipients) => (await transport.request<BotGrantApi['bots.remote.grantOpen']['result']>('bots.remote.grantOpen', { botId, recipients })).grant,
    grantEnd: async (botId) => (await transport.request<BotGrantApi['bots.remote.grantEnd']['result']>('bots.remote.grantEnd', { botId })).grant,
    grantState: async (botId) => (await transport.request<BotGrantApi['bots.remote.grantState']['result']>('bots.remote.grantState', { botId })).grant
  }
}

/** The preload's bot group: the events it forwards (`bots:changed`, `bots:message`, `bots:activity`, `bots:reply`, `bots:usage`) and a file's path. */
export interface PersonalBotsEvents {
  /**
   * `reread`: the window's service connection was opened again, so chats it holds may have missed rows; with `botId`,
   * that one bot's chat stream opened again (a bot of another computer). `remote`: the other computers' bots changed.
   */
  /** `marks`: only what this computer marks on bots changed (`bots.marks.set`, from any of its windows). */
  /** `grant`: only that chat's grant ("Allow for this chat") opened or ended; its bot's qualified id. */
  onChanged?(cb: (event: { botId?: string; reread?: boolean; remote?: boolean; marks?: boolean; grant?: string; reach?: boolean }) => void): () => void
  /** A bot of another computer writing its reply, while this window shows its chat. */
  onReply?(cb: (event: BotReplyEvent) => void): () => void
  /** The usage of the provider a bot of another computer talks on, while this window shows its chat. */
  onUsage?(cb: (event: BotTalkUsageEvent) => void): () => void
  onMessage?(cb: (event: BotsPersonalV2EventData['bots.message']) => void): () => void
  onActivity?(cb: (event: { botId: string; activationId: string; chip: BotChip | null; status?: string }) => void): () => void
  /** A composer file's path on this computer (see `attachmentPath`). */
  attachmentPath?(file: File): Promise<string>
}

/** The preload's bot events; a bridge that lacks one (an older preload) just never calls it. */
export function personalBotsEvents(): PersonalBotsEvents {
  return ((window.mousse as unknown as { personalBots?: PersonalBotsEvents } | undefined)?.personalBots) ?? {}
}

/**
 * A composer file's path on this computer, from the preload: where it is, or a temporary copy of a
 * pasted one. `bots.chat.send` names files by path; the service copies them for the bot.
 */
export function attachmentPath(file: File): Promise<string> {
  const bridge = personalBotsEvents()
  return bridge.attachmentPath ? bridge.attachmentPath(file) : Promise.reject(new Error('Restart Mousse to attach files to a bot message.'))
}

/**
 * The plain message of a failed request (RPC errors carry a code and a message). A refusal that crossed from another
 * computer can arrive with only its code's general wording; its `details.reason` says what it was, so that is shown.
 */
export function errorText(cause: unknown): string {
  const reason = (cause as { details?: { reason?: unknown } } | null)?.details?.reason
  if (reason === 'svg') return 'SVG files can’t be sent to another computer.'
  if (cause && typeof cause === 'object' && 'message' in cause) return String((cause as { message: unknown }).message)
  return String(cause)
}
