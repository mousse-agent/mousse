import { readFileSync } from 'node:fs'
import type { BotSandboxPackage } from '../../../shared/bots/personal/sandbox'

/**
 * Install what's missing (docs/plans/bot-sandbox-setting.md): the command that adds a Linux sandbox's packages with
 * this distribution's own package manager, read from `/etc/os-release`. The app types it in an owner's terminal on the
 * bot's computer, where the owner signs in to `sudo` themselves; Mousse never runs it. Mousse's Linux packages ship
 * bubblewrap and socat (`linuxHelpers.ts`), so this is for a computer where those are missing, such as a build without
 * them. Undefined when the distribution is not one Mousse knows the package manager of.
 */
export function sandboxInstallCommand(missing: readonly BotSandboxPackage[], osRelease: () => string = () => readFileSync('/etc/os-release', 'utf8')): string | undefined {
  let text: string
  try {
    text = osRelease()
  } catch {
    return undefined
  }
  const field = (name: string): string[] => {
    const match = new RegExp(`^${name}=(.*)$`, 'm').exec(text)
    return match ? match[1]!.replace(/^["']|["']$/g, '').toLowerCase().split(/\s+/).filter(Boolean) : []
  }
  const ids = [...field('ID'), ...field('ID_LIKE')]
  const packages = [...new Set(missing.length ? missing : (['socat', 'bubblewrap'] as const))].join(' ')
  if (ids.some((id) => ['debian', 'ubuntu'].includes(id))) return `sudo apt-get install -y ${packages}`
  if (ids.some((id) => ['fedora', 'rhel', 'centos'].includes(id))) return `sudo dnf install -y ${packages}`
  if (ids.some((id) => ['arch', 'archlinux'].includes(id))) return `sudo pacman -S --needed ${packages}`
  if (ids.some((id) => id.startsWith('opensuse') || id === 'suse' || id === 'sles')) return `sudo zypper install -y ${packages}`
  return undefined
}
