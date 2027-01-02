import type { BotGrantMethod, BotOfferMethod } from './bots/personal/offers'
import type { GroupMethod, HostedGroupMethod } from './groups'
import type { WorkflowRunMethod } from './workflowRunPlatform'
import type { NetLocalMethod } from './net/local'
import type { NetEngineLocalMethod } from './netEngine/local'
import type { BridgeHubLocalMethod } from './bridge/types'
import type { BridgeListsMethod } from './bridge/computerProjects'
import type { BotsElsewhereMethod, BotsPersonalV2Method } from './bots/personal/methods'
import type { BotMarkMethod } from './bots/personal/marks'
import type { AutomationsMethod } from './automations'
import type { SpeechHostMethod, SpeechRemoteMethod } from './speechRelay'
import type { SecretMethod } from './secretRequests'
import type { ComputerUseMethod } from './computerUse'
import type { SourceControlMethod } from './sourceControl'
import type { BugReportMethod } from './bugReports'
import type { VoiceLearningMethod } from './voiceLearning'
import type { RolloutMethod } from './updateRollout'
import type { AccessMethod } from './access'

export type PlatformRequestMethod = keyof import('./groupResponders').ResponderCalls | keyof import('./groupResponders').ResponderComputerCalls | keyof import('./groupRollups').RollupCalls | keyof import('./groupSchedules').ChannelScheduleCalls | import('./groupSetup').GroupSetupMethod | keyof import('./groupCreator').GroupCreatorCalls | import('./groupPermissions').GroupPermissionMethod | GroupMethod | 'groups.capabilities' | 'groups.watch' | 'groups.unwatch' | 'groups.away' | 'groups.cached' | import('./groups').GroupUnsentMethod | import('./groupChanges').GroupChangeMethod | import('./groupFiles').GroupFileMethod | import('./groupPictures').GroupPictureMethod | keyof import('./groups').GroupBotNotesCalls | import('./groupsComputerPersonal').GroupsComputerLocalMethod | HostedGroupMethod | WorkflowRunMethod | keyof import('./groupAccess').GroupAccessCalls | keyof import('./groupTools').GroupToolsCalls | keyof import('./groupHandoffs').GroupHandoffCalls
  | NetLocalMethod | NetEngineLocalMethod | BridgeHubLocalMethod | BridgeListsMethod | SpeechHostMethod | SpeechRemoteMethod
  | BotsPersonalV2Method | BotsElsewhereMethod | (typeof import('./bots/personal/remoteBrowser').REMOTE_THREAD_BROWSER_METHODS)[number] | BotMarkMethod | BotOfferMethod | BotGrantMethod
  | AutomationsMethod
  | RolloutMethod
  | AccessMethod
  | 'devices.read' | 'devices.way' | 'devices.answer' | 'devices.ask' | 'devices.update' | 'devices.updateStatus'
  | SecretMethod
  | ComputerUseMethod
  | SourceControlMethod | 'projects.setSettings' | 'links.preview' | 'projects.quickActions' | 'projects.open' | 'quickActions.get' | 'quickActions.change'
  | BugReportMethod
  | VoiceLearningMethod
  | 'workflows.list' | 'workflows.get' | 'workflows.getRevision' | 'workflows.create'
  | 'workflows.saveDraft' | 'workflows.publish' | 'workflows.archive' | 'workflows.unarchive'
  | 'workflows.duplicate' | 'workflows.importBundle' | 'workflows.exportBundle'
  | 'workflows.validate' | 'workflows.listRevisions' | 'workflows.restoreRevision'
  | 'agentDefinitions.list' | 'agentDefinitions.get' | 'agentDefinitions.create'
  | 'agentDefinitions.saveDraft' | 'agentDefinitions.publish' | 'agentDefinitions.archive' | 'agentDefinitions.unarchive'
  | 'agentDefinitions.duplicate' | 'agentDefinitions.importBundle'
  | 'agentDefinitions.exportBundle' | 'agentDefinitions.validate' | 'agentDefinitions.tryRun'
  | 'agentDefinitions.tryRunPending' | 'agentDefinitions.tryRunAnswer'
  | 'integrations.snapshot' | 'chatReferences.resolve' | 'refs.threadLink' | 'refs.openThread'
  | 'skills.create' | 'skills.update' | 'skills.editor' | 'skills.enable' | 'skills.archive'
  | 'skills.importPackage' | 'skills.exportPackage'
  | 'mcp.create' | 'mcp.update' | 'mcp.read' | 'mcp.enable' | 'mcp.delete'
  | 'mcp.testConnection' | 'mcp.beginAuth' | 'mcp.cancelAuth' | 'mcp.revokeAuth'
  | 'orchestrator.sendAccepted' | 'threads.noteHeard' | 'threads.voiceAnswer' | 'computers.threadFiles' | 'runs.resumeNow' | 'runs.cancelPause' | 'threads.goal' | 'threads.setHidden' | 'threads.setMute' | 'threads.setHide' | 'threads.chainHold' | 'threads.senders'
  | 'threads.dismissArchiveKept'
  | 'ownerAddress.set' | 'ownerAddress.shown'

export type PlatformRequestErrorShape = import('./errors').AppErrorShape

export type PlatformResponse<T> =
  | { ok: true; value: T }
  | { ok: false; error: PlatformRequestErrorShape }

export interface PlatformRequestApi {
  request<T = unknown>(method: PlatformRequestMethod, params?: unknown): Promise<T>
}
