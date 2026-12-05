import { useSyncExternalStore } from 'react'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { pastedSecretShape, pastedSecretValue, missingAwsSecret } from '../../../shared/secretShapes'
import { SECRET_KEEPS, secretKeepLabel, secretKeepLine, type SecretKeep } from '../../../shared/secretRequests'
import { botsClient, useBotsStore } from '../../stores/botsStore'
import { privateBotDraft, subscribePrivateBotDrafts, updatePrivateBotDraft, changePrivateBotDraft, savedPrivateBotDraft, admitPrivateBotDraft, sentPrivateBotDraft } from './privateBotDrafts'

/**
 * How long a bot of another computer keeps a pasted key: it goes to that computer's secret store as `/secform` sends
 * one (`bots.secrets.share`), which has no thread to keep it with, and is revoked from its chip in the chat.
 */
const REMOTE_KEEPS: readonly SecretKeep[] = ['day', 'saved']
const remoteKeepLabel = (keep: SecretKeep) => (keep === 'saved' ? 'Until revoked' : '24 hours')
const remoteKeepLine = (keep: SecretKeep, computer: string, botName: string) =>
  `Kept in Mousse's secret store on ${computer} for ${botName} only, ${keep === 'saved' ? 'until you revoke it from its chip in the chat' : 'for 24 hours'}. ${botName} can use it but never shows it in the chat.`

/** A private paste survives unmounts, but lives only in this window's in-memory draft map. */
export function usePastedBotSecret(bot: BotSummary, storedDraft: string) {
  const held=useSyncExternalStore(subscribePrivateBotDrafts,()=>privateBotDraft(bot.id))
  const draft=held.text??storedDraft
  const shape=pastedSecretShape(draft)
  // A bot of another computer keeps it there: sent once over the link between the two, never in the chat.
  const lives=bot.lives
  const keeps=lives?REMOTE_KEEPS:SECRET_KEEPS
  const keep=keeps.includes(held.keep)?held.keep:'day'
  const change=(text:string)=>changePrivateBotDraft(bot.id,text)
  const save=async()=>{
    if(!shape || privateBotDraft(bot.id).busy) return
    const value=draft.slice(shape.start,shape.end)
    // An answer that comes after a profile switch belongs to the profile left: nothing of it is kept.
    const profile=useBotsStore.getState().profileId
    const current=()=>useBotsStore.getState().profileId===profile
    updatePrivateBotDraft(bot.id,{busy:true,error:undefined})
    try {
      const name=lives
        ? (await botsClient().shareSecrets(bot.id,{fields:[{name:shape.name,value:pastedSecretValue(value)}],expiry:keep==='saved'?'never':'1d',singleUse:false})).names[0]??shape.name
        : (await window.mousse.platformRequest.request<{name:string}>('secrets.keepPasted',{botId:bot.id,value,keep})).name
      // Even an unmounted bot's answer updates its retained draft and announces the granted name on return.
      if(current()) savedPrivateBotDraft(bot.id,value,name,keep)
    } catch (failure) {
      if(!current()) return
      const error=failure && typeof failure==='object' ? failure as {code?:unknown;message?:unknown} : undefined
      const message=typeof error?.message==='string'?error.message:''
      const safe=message && !message.includes(pastedSecretValue(value)) && !pastedSecretShape(message)
      updatePrivateBotDraft(bot.id,{error:error?.code==='forbidden'
        ? `${bot.name} can't keep secrets yet; remove it before sending.`
        : safe ? message : "Couldn't keep it. Nothing was saved."})
    }
    finally { if(current()) updatePrivateBotDraft(bot.id,{busy:false}) }
  }
  const beforeSend=()=>{
    const current=privateBotDraft(bot.id)
    if(current.busy) return false
    const currentShape=pastedSecretShape(current.text??useBotsStore.getState().drafts[bot.id]??'')
    if(currentShape && !current.dismissed && !current.highlighted) {updatePrivateBotDraft(bot.id,{highlighted:true});return false}
    if(current.text!==undefined) admitPrivateBotDraft(bot.id,current.text)
    sentPrivateBotDraft(bot.id)
    return true
  }
  const offer=<>
    {!shape && missingAwsSecret(draft) && <p role="status" className="secret-request-keep-line">That is an access key ID; paste its secret access key too.</p>}
    {held.notice && <p role="status" className="secret-request-keep-line">{held.notice}</p>}
    {shape && !held.dismissed && <div className="composer-question-modal bot-pasted-secret secret-request-card is-inline" role={held.highlighted?'alert':'status'}>
      <p className="composer-question-prompt">This looks like a key. {held.error??'Keep it as a secret?'}</p>
      <div className="bot-pasted-secret-controls">
      <div className="secret-request-keep" role="radiogroup" aria-label="Keep it for">
        {keeps.map(option=><button key={option} type="button" role="radio" aria-checked={keep===option} className={`secret-request-keep-option${keep===option?' is-selected':''}`} disabled={held.busy} onClick={()=>updatePrivateBotDraft(bot.id,{keep:option})}>{lives?remoteKeepLabel(option):secretKeepLabel(option)}</button>)}
      </div>
      <div className="bot-pasted-secret-actions">
        <button type="button" className="composer-question-btn is-primary" disabled={held.busy} onClick={()=>void save()}>Keep as secret</button>
        <button type="button" className="composer-question-btn is-quiet" disabled={held.busy} onClick={()=>updatePrivateBotDraft(bot.id,{dismissed:true})}>Send as text</button>
      </div>
      </div>
      <p className="composer-question-reason secret-request-keep-line">{lives?remoteKeepLine(keep,lives.name,bot.name):secretKeepLine(keep)}</p>
    </div>}
  </>
  return {draft,change,beforeSend,offer}
}
