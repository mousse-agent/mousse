import type { BotGrantMethod, BotOfferMethod } from './bots/personal/offers'
import type { ChatMethod } from './chats'
import type { GroupMethod, HostedGroupMethod } from './groups'
import type { ChatResourceMethod } from './chatResources'
import type { WorkflowRunMethod } from './workflowRunPlatform'
import type { BrowserGuiMethod } from './browser/host'
import type { BrowserSetupMethod } from './browser/setup'
import type { BrowserTabRequestMethod } from './browser/tabRequests'
import type { ChatNetworkMethod } from './chatsNetwork'
import type { NetLocalMethod } from './net/local'
import type { NetEngineLocalMethod } from './netEngine/local'
import type { BridgeHubLocalMethod } from './bridge/types'
import type { BridgeActivityMethod } from './bridge/deviceActivity'
import type { BridgeListsMethod } from './bridge/computerProjects'
import type { SpacesLocalMethod } from './spaces/local'
import type { BotsLocalMethod } from './bots/space/local'
import type { BotsElsewhereMethod, BotsPersonalV2Method } from './bots/personal/methods'
import type { BotsBrowserMethod } from './bots/personal/browser'
import type { BotDeviceLocalMethod } from './bots/personal/deviceAccess'
import type { BotMarkMethod } from './bots/personal/marks'
import type { BROWSER_VIEW_CLOSE_METHOD, BrowserViewMethod } from './browser/threadView'
import type { AutomationsMethod } from './automations'
import type { SpaceArchiveMethod } from './spaces/archive'
import type { SpeechHostMethod, SpeechRemoteMethod } from './speechRelay'
import type { SecretMethod } from './secretRequests'
import type { ComputerUseMethod } from './computerUse'
import type { SourceControlMethod } from './sourceControl'
import type { BugReportMethod } from './bugReports'
import type { RolloutMethod } from './updateRollout'
import type { RemoteDevicesMethod } from './bridge/remoteDevices'

export type PlatformRequestMethod = ChatMethod | GroupMethod | 'groups.capabilities' | 'groups.watch' | 'groups.unwatch' | keyof import('./groups').GroupBotBindingCalls | HostedGroupMethod | ChatResourceMethod | WorkflowRunMethod | BrowserGuiMethod | BrowserSetupMethod | BrowserTabRequestMethod
  | ChatNetworkMethod | NetLocalMethod | NetEngineLocalMethod | BridgeHubLocalMethod | BridgeActivityMethod | BridgeListsMethod | SpacesLocalMethod | BotsLocalMethod | SpaceArchiveMethod | SpeechHostMethod | SpeechRemoteMethod
  | BotsPersonalV2Method | BotsElsewhereMethod | BotMarkMethod | BotDeviceLocalMethod | BotOfferMethod | BotGrantMethod | BotsBrowserMethod | BrowserViewMethod | typeof BROWSER_VIEW_CLOSE_METHOD
  | AutomationsMethod
  | RolloutMethod
  | RemoteDevicesMethod
  | SecretMethod
  | ComputerUseMethod
  | SourceControlMethod | 'projects.setSettings' | 'projects.quickActions' | 'projects.open' | 'quickActions.get' | 'quickActions.change'
  | BugReportMethod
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
  | 'orchestrator.sendAccepted' | 'computers.threadFiles' | 'runs.resumeNow' | 'runs.cancelPause' | 'threads.goal' | 'threads.setHidden' | 'threads.chainHold'
  | 'threads.dismissArchiveKept'
  | 'ownerAddress.set' | 'ownerAddress.shown'

export type PlatformRequestErrorShape = import('./errors').AppErrorShape

export type PlatformResponse<T> =
  | { ok: true; value: T }
  | { ok: false; error: PlatformRequestErrorShape }

export interface PlatformRequestApi {
  request<T = unknown>(method: PlatformRequestMethod, params?: unknown): Promise<T>
}
