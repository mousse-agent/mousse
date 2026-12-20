import type { IntegrationSecretAdapter } from './secrets'

export interface IntegrationArtifactAdapter {
  store(input: {
    bytes: Uint8Array
    mimeType: string
    name?: string
  }): Promise<{ artifactId: string; uri: string }>
}

export interface IntegrationRuntimeContext {
  profileId: string
  profileRoot: string
  projectPath?: string
  secrets: IntegrationSecretAdapter
  artifacts?: IntegrationArtifactAdapter
}
