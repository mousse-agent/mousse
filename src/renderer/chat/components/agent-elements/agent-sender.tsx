import { useContext, useEffect } from "react";
import { THIS_COMPUTER_NAME, UNKNOWN_COMPUTER_NAME, botIdHere, threadIdHere, useComputersStore, useSelfNode } from "../../../lib/computers";
import { useAppStore } from "../../../stores/appStore";
import { useBotsStore } from "../../../stores/botsStore";
import { useChatsStore } from "../../../stores/chatsStore";
import { openLinkedThread } from "../../../utils/chatLinks";
import { BotFace } from "../../../components/bots/face/BotFace";
import { threadLink } from "../../../../shared/threadLink";
import { parseQualifiedId } from "../../../../shared/threadRef";
import type { AgentOrigin } from "../../../../shared/types";
import type { BotSummary } from "../../../../shared/bots/personal/chat";
import { normalizeBotLook, type BotLook } from "../../../../shared/bots/personal/look";
import { TranscriptThread } from "./thread-images";

/**
 * The computer an agent's message came from: the sender's (`from.node`), else that of the sending thread (`threadId`,
 * qualified when the message is read from a thread of another computer). Undefined for a thread of this one.
 */
function originNode(origin: AgentOrigin): string | undefined {
  return origin.from?.node ?? parseQualifiedId(origin.threadId)?.node;
}

/**
 * The owner's bot behind a message, among the bots this window lists: the one the origin names (`AgentOrigin.bot`, by
 * its id on the computer it lives on, which the Bots list names `<node>:<botId>` for another computer), else, for a
 * message stored before it named one, the bot whose chat thread sent it. A bot not listed (deleted, or on a computer this
 * one cannot reach) is none.
 */
function botOfOrigin<T extends { id: string; homeThreadId?: string }>(origin: AgentOrigin, bots: readonly T[], self: string | undefined): T | undefined {
  if (origin.bot) {
    const id = botIdHere(originNode(origin), origin.bot.id, self);
    return bots.find((bot) => bot.id === id);
  }
  return origin.threadId ? bots.find((bot) => bot.homeThreadId === origin.threadId) : undefined;
}

/**
 * Who a message's row names. `listed`: a bot this window lists, which this device can open, shown as it is now.
 * `saved`: a bot it does not list (deleted, or on a computer this one cannot reach), shown by the name and face saved
 * with its message, with nothing to open. `agent`: any other agent.
 */
export type MessageSender =
  | { kind: "listed"; bot: BotSummary }
  | { kind: "saved"; name: string; look?: BotLook }
  | { kind: "agent" };

function messageSender(origin: AgentOrigin, bot: BotSummary | undefined): MessageSender {
  if (bot) return { kind: "listed", bot };
  if (origin.bot) return { kind: "saved", name: origin.bot.name, ...(origin.bot.look ? { look: normalizeBotLook(origin.bot.look) } : {}) };
  return { kind: "agent" };
}

/**
 * Who sent an agent's message (`MessageSender`). A window that has not read its bots yet reads them (once), so a bot's
 * message shows its face and opens its chat.
 */
export function useMessageSender(origin: AgentOrigin): MessageSender {
  // A bot of a sender on another computer is that computer's, unless that computer is this one.
  const self = useSelfNode(Boolean(origin.bot && origin.from));
  const bot = useBotsStore((state) => botOfOrigin(origin, state.bots, self));
  const unread = useBotsStore((state) => !state.loaded);
  const read = !bot && unread;
  useEffect(() => {
    if (read) void useBotsStore.getState().refresh();
  }, [read]);
  return messageSender(origin, bot);
}

/** The face a bot sender's row leads with: the listed bot's now, else the one saved with its message; none for an agent. */
export function BotSenderFace({ sender }: { sender: MessageSender }) {
  const look = sender.kind === "listed" ? sender.bot.look : sender.kind === "saved" ? sender.look : undefined;
  return look ? <BotFace look={look} state="idle" size={15} view="head" still /> : null;
}

/** The computer a message came from, when that is not the computer of the thread it is in. */
function useSenderComputer(origin: AgentOrigin): string | undefined {
  const transcript = useContext(TranscriptThread);
  const threadId = useAppStore((state) => transcript ?? state.activeThreadId);
  const node = originNode(origin);
  const self = useSelfNode(Boolean(node));
  const name = useComputersStore((state) => state.devices.find((device) => device.node === node)?.name);
  if (!node || node === (parseQualifiedId(threadId)?.node ?? self)) return undefined;
  return name ?? (node === self ? THIS_COMPUTER_NAME : UNKNOWN_COMPUTER_NAME);
}

/**
 * A sender's name in its row: `Agent “<sending thread>”`, the title opening that thread, or a bot's name, which opens its
 * chat; then its computer when that is another one. A sender that is not listed here shows the title it had when it sent,
 * with nothing to open.
 */
export function SenderName({ origin, sender }: { origin: AgentOrigin; sender: MessageSender }) {
  const computer = useSenderComputer(origin);
  // A sender on another computer (`origin.from`) names its thread by its id there: this computer's own thread when the
  // sender is here (a message in a thread of another computer), else that computer's row.
  const self = useSelfNode(Boolean(origin.from));
  const localId = origin.from ? threadIdHere(origin.from.node, origin.from.thread, self) : origin.threadId;
  const live = useAppStore((state) => (localId ? state.threads.find((thread) => thread.id === localId)?.name : undefined));
  const title = live || origin.from?.title || origin.title;
  const on = computer ? <> on {computer}</> : null;
  if (sender.kind === "listed") {
    const { id, name } = sender.bot;
    return (
      <>
        <button type="button" className="agent-message-link" title={`Open ${name}'s chat`} onClick={() => void useChatsStore.getState().openBot(id)}>{name}</button>
        {on}
      </>
    );
  }
  if (sender.kind === "saved") return <>{sender.name}{on}</>;
  if (!title) return <>Agent{on}</>;
  return (
    <>
      Agent “{live && localId ? (
        <a
          href={threadLink(localId)}
          className="agent-message-link"
          title={`Open ${title}`}
          onClick={(event) => {
            event.preventDefault();
            openLinkedThread(localId);
          }}
        >
          {title}
        </a>
      ) : title}”{on}
    </>
  );
}

/** One key per sender, to tell whether several messages came from the same one. */
function senderKey(origin: AgentOrigin): string {
  return JSON.stringify(origin.bot ? ["bot", originNode(origin), origin.bot.id] : ["thread", origin.from?.node, origin.from?.thread ?? origin.threadId]);
}

/** Who several agent messages came from: the one sender's name, or how many there are. */
export function SendersName({ origins }: { origins: readonly AgentOrigin[] }) {
  const sender = useMessageSender(origins[0]!);
  const senders = new Set(origins.map(senderKey)).size;
  return senders === 1 ? <SenderName origin={origins[0]!} sender={sender} /> : <>{senders} senders</>;
}
