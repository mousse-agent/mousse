// A draft in the mailbox: its card, and the way to the chat it was written in. Nothing runs until it is turned on.
import { useState } from 'react'
import type { AutomationItem } from '../../../../shared/automations'
import { selectThread } from '../../../lib/threadActions'
import { closeRailPages } from '../../../lib/railPages'
import { useAppStore } from '../../../stores/appStore'
import { useChatsStore } from '../../../stores/chatsStore'
import { NewBotDialog } from '../../bots/NewBotDialog'
import { DraftCard, NEW_BOT_KEY } from '../DraftCard'
import type { BotChoice } from '../whoDo'
import { answerDraft, discardDraft, draftThreadId, setDraftProject, setDraftWhen, setDraftWho, turnOnDraft } from './draftActions'
import type { MailRow } from './inboxModel'
import { openEdit, useInboxStore } from './inboxStore'
import { PaneBar } from './RunPane'

export function DraftPane({ row, item, bots, onBotMade }: { row: MailRow; item: AutomationItem; bots: BotChoice[]; onBotMade: () => void }) {
  const projects = useAppStore((state) => state.projects).filter((project) => !project.node)
  const context = useInboxStore((state) => state.inbox?.meta.find((meta) => meta.jobId === item.id)?.context)
  const [newBot, setNewBot] = useState(false)
  const botId = item.draft?.botId
  const threadId = draftThreadId(item)
  const open = () => {
    if (!botId) return void selectThread(threadId!, { newChat: true })
    closeRailPages()
    void useChatsStore.getState().openBot(botId)
  }
  return (
    <>
      <PaneBar row={row} {...(botId || threadId ? { go: { label: 'Continue where it was written', open } } : {})} />
      <div className="mail-scroll">
        <div className="mail-read">
          <DraftCard
            item={item}
            {...(context ? { context } : {})}
            projects={projects}
            bots={bots}
            now={new Date()}
            onWhen={(schedule) => setDraftWhen(item.id, schedule)}
            onWho={(key) => { if (key === NEW_BOT_KEY) setNewBot(true); else void setDraftWho(item.id, key) }}
            onProject={(projectId) => setDraftProject(item.id, projectId)}
            onTurnOn={() => turnOnDraft(item.id)}
            onEditDetails={() => openEdit(item.id)}
            onDiscard={() => discardDraft(item.id)}
            onAnswer={(answer) => void answerDraft(item, answer)}
          />
        </div>
      </div>
      {newBot ? (
        <NewBotDialog
          initialDescription={item.name}
          onCreated={(bot) => { setNewBot(false); onBotMade(); void setDraftWho(item.id, `bot:${bot.id}`) }}
          onClose={() => setNewBot(false)}
        />
      ) : null}
    </>
  )
}
