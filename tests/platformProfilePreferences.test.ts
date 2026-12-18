import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadLegacyModelFavorites as loadModelFavorites } from '../src/renderer/lib/modelFavorites'
import { migrateLegacyProfilePreferences, profilePreferenceKey } from '../src/renderer/lib/profilePreferences'

/** Favorites as older builds saved them; they now wait in localStorage only until the daemon import. */
const saveModelFavorites = (favorites: Set<string>, profileId: string) =>
  localStorage.setItem(profilePreferenceKey(profileId, 'modelFavorites'), JSON.stringify([...favorites]))

const values = new Map<string, string>()
beforeEach(() => {
  values.clear()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) }
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('profile-owned personal renderer preferences', () => {
  it('keeps favorites isolated when switching and reopening profiles', () => {
    saveModelFavorites(new Set(['provider:alice-model']), 'alice')
    expect([...loadModelFavorites('bob')]).toEqual([])
    saveModelFavorites(new Set([...loadModelFavorites('bob'), 'provider:bob-model']), 'bob')
    expect([...loadModelFavorites('alice')]).toEqual(['provider:alice-model'])
    expect([...loadModelFavorites('bob')]).toEqual(['provider:bob-model'])
  })

  it('migrates legacy preferences only to the default profile without overwriting its later edits', () => {
    values.set('mousse.modelFavorites', JSON.stringify(['legacy-model']))
    migrateLegacyProfilePreferences({ id: 'bob', isDefault: false })
    expect([...loadModelFavorites('bob')]).toEqual([])
    migrateLegacyProfilePreferences({ id: 'alice', isDefault: true })
    expect([...loadModelFavorites('alice')]).toEqual(['legacy-model'])
    saveModelFavorites(new Set(), 'alice')
    migrateLegacyProfilePreferences({ id: 'alice', isDefault: true })
    expect([...loadModelFavorites('alice')]).toEqual([])
  })
})
