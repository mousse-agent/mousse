/** A project as an agent is told of it. */
interface NamedProject { id: string; name?: string }

/**
 * The project an agent means by `ref`: the one with that ID, else every one with exactly that name, case and the spaces
 * around it aside. One is the answer; none or several is for the caller to refuse. A similar name never counts.
 */
export function projectsNamed<P extends NamedProject>(projects: readonly P[], ref: string): P[] {
  const wanted = ref.trim()
  const byId = projects.find((project) => project.id === wanted)
  if (byId) return [byId]
  return projects.filter((project) => project.name?.trim().toLowerCase() === wanted.toLowerCase())
}

/** What an agent is told when `ref` is not one project here: the ones that share the name, else all there are. */
export function noSuchProject(projects: readonly NamedProject[], ref: string): string {
  const same = projectsNamed(projects, ref)
  const choices = (same.length ? same : projects).map((project) => `"${project.name}" (${project.id})`).join(', ')
  return `${same.length > 1 ? `${same.length} projects are named "${ref.trim()}"` : `No project has the ID or the exact name "${ref.trim()}"`}. ${
    choices ? `Give projectId the ID of the one meant: ${choices}; or null for No project.` : 'There are no projects here: give projectId null for No project.'} No thread was created.`
}
