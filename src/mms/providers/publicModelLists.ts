import { join } from 'node:path'
import { PiCatalogOverlay } from './piCatalogOverlay'
import { OpenRouterVoices } from './voice/openRouterVoices'

/** Lists anyone can read without a key. One copy serves every profile of an installation. */
export interface PublicModelLists {
  catalog: PiCatalogOverlay
  voices: OpenRouterVoices
}

export function publicModelLists(home: string): PublicModelLists {
  return {
    catalog: new PiCatalogOverlay(join(home, 'pi-catalog-cache.json')),
    voices: new OpenRouterVoices(join(home, 'openrouter-voices.json'))
  }
}
