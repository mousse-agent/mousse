/** Personal renderer preferences always use the bound profile identity. */
export function profilePreferenceKey(profileId: string, name: string): string {
  if (!profileId) throw new Error('A profile is required for personal preferences')
  return `mousse-profile-${encodeURIComponent(profileId)}-${name}`
}
