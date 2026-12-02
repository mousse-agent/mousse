import { checkoutLinkOf } from '../../shared/projectCheckoutLink'
import type { Project } from '../../shared/types'
import { ensureQualified } from '../../shared/threadRef'
import { useAppStore } from '../stores/appStore'

export async function registerProjectCheckout(source: Project, node: string, path: string): Promise<Project> {
  const checkoutLink = checkoutLinkOf(source)
  const { project } = await window.mousse.platformRequest.request<{ project: Project }>('projects.open', {
    path,
    checkoutLink,
    ...(node ? { node } : {})
  })
  const checkout = node ? { ...project, id: ensureQualified(node, project.id), node } : project
  if (checkout.checkoutOf !== checkoutLink.id && checkout.id !== source.id) {
    throw new Error('Update Mousse on that computer to link checkouts.')
  }
  return checkout
}

export async function attachCheckout(source: Project, node: string, path: string): Promise<void> {
  const profileId = useAppStore.getState().profileId
  const checkout = await registerProjectCheckout(source, node, path)
  const state = useAppStore.getState()
  if (state.profileId !== profileId) return
  const listed = state.projects.some((entry) => entry.id === checkout.id)
    ? state.projects.map((entry) => entry.id === checkout.id ? { ...entry, ...checkout } : entry)
    : [...state.projects, checkout]
  state.setProjects(listed)
}
