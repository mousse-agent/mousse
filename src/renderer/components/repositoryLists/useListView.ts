import { useState } from 'react'
import { profilePreferenceKey } from '../../lib/profilePreferences'
import { savedView, type ListView } from './repositoryListLogic'

/** What each project's lists showed last. The list and its filter outlast the app; the words searched for do not. */
const views = new Map<string, ListView>()

const PREFERENCE_NAME = 'gitHubLists'

function readSaved(profileId: string): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(profilePreferenceKey(profileId, PREFERENCE_NAME)) ?? '{}')
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

/** Where the lists of a project stand, still there after another tab, thread or start of the app. */
export function useListView(profileId: string, projectId: string | null): [ListView, (view: ListView) => void] {
  const key = `${profileId}\n${projectId ?? ''}`
  const [, drawAgain] = useState(0)
  let view = views.get(key)
  if (!view) views.set(key, view = savedView(projectId ? readSaved(profileId)[projectId] : null))
  return [view, (next) => {
    views.set(key, next)
    drawAgain((times) => times + 1)
    if (!projectId) return
    const { text: _text, ...saved } = next
    try {
      localStorage.setItem(profilePreferenceKey(profileId, PREFERENCE_NAME), JSON.stringify({ ...readSaved(profileId), [projectId]: saved }))
    } catch {
      // It is still kept while the app runs.
    }
  }]
}
