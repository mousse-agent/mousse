import {
  DEFAULT_PROFILE_DISPLAY_NAME,
  DEFAULT_PROFILE_SLUG
} from './ids'
import type { ProfileId } from './ids'
import {
  INSTALLATION_SCHEMA_VERSION,
  PROFILE_CONTRACT_ID,
  PROFILE_CONTRACT_VERSION,
  type InstallationManifest,
  type ProfileRecord
} from './types'

/** Frozen C1 fixture vectors. Consumers and tests must treat these as the contract examples. */

export const FIXTURE_PROFILE_A_ID = '7f1d3a2c-4b90-4e11-a8c3-0d5e6f7a8b9c' as ProfileId
export const FIXTURE_PROFILE_B_ID = 'e9c8b7a6-5544-4f33-b221-100998877665' as ProfileId
export const FIXTURE_DEFAULT_PROFILE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' as ProfileId

export const INVALID_PROFILE_IDS = [
  '',
  'default',
  'not-a-uuid',
  '7f1d3a2c4b904e11a8c30d5e6f7a8b9c',
  '../7f1d3a2c-4b90-4e11-a8c3-0d5e6f7a8b9c',
  '7f1d3a2c-4b90-4e11-a8c3-0d5e6f7a8b9c/../../etc',
  '00000000-0000-0000-0000-000000000000',
  '7f1d3a2c-4b90-1e11-a8c3-0d5e6f7a8b9c',
  '7f1d3a2c-4b90-4e11-c8c3-0d5e6f7a8b9c'
] as const

export const CANONICALIZABLE_PROFILE_ID = '7F1D3A2C-4B90-4E11-A8C3-0D5E6F7A8B9C'

export const INVALID_PROFILE_SLUGS = [
  '',
  'has space',
  '-leading',
  'bad_slug',
  '../escape',
  FIXTURE_PROFILE_A_ID,
  'a'.repeat(65)
] as const

export const FIXTURE_PROFILE_A: ProfileRecord = {
  id: FIXTURE_PROFILE_A_ID,
  slug: 'alice',
  displayName: 'Alice',
  color: '#4f46e5',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  revision: 1,
  status: 'active'
}

export const FIXTURE_PROFILE_B: ProfileRecord = {
  id: FIXTURE_PROFILE_B_ID,
  slug: 'bob',
  displayName: 'Bob',
  color: '#059669',
  createdAt: '2026-01-01T00:00:01.000Z',
  updatedAt: '2026-01-01T00:00:01.000Z',
  revision: 1,
  status: 'active'
}

export const FIXTURE_DEFAULT_PROFILE: ProfileRecord = {
  id: FIXTURE_DEFAULT_PROFILE_ID,
  slug: DEFAULT_PROFILE_SLUG,
  displayName: DEFAULT_PROFILE_DISPLAY_NAME,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  revision: 1,
  status: 'active'
}

export const FIXTURE_INSTALLATION_MANIFEST: InstallationManifest = {
  schemaVersion: INSTALLATION_SCHEMA_VERSION,
  contractId: PROFILE_CONTRACT_ID,
  contractVersion: PROFILE_CONTRACT_VERSION,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  defaultProfileId: FIXTURE_DEFAULT_PROFILE_ID,
  profiles: [
    {
      id: FIXTURE_DEFAULT_PROFILE_ID,
      slug: DEFAULT_PROFILE_SLUG,
      status: 'active',
      rootRelativePath: `profiles/${FIXTURE_DEFAULT_PROFILE_ID}`
    },
    {
      id: FIXTURE_PROFILE_A_ID,
      slug: 'alice',
      status: 'active',
      rootRelativePath: `profiles/${FIXTURE_PROFILE_A_ID}`
    }
  ]
}

export const FIXTURE_REVISION_CONFLICT = {
  profileId: FIXTURE_PROFILE_A_ID,
  expectedRevision: 1,
  actualRevision: 2
} as const
