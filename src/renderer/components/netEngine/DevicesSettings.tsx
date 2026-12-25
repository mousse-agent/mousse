import { useEffect, useState } from 'react'
import type { ComputerProjectList } from '../../../shared/bridge/computerProjects'
import { isComputer, type Device } from '../../lib/netDevices'
import { useComputerProjectsStore } from '../../lib/computerProjects'
import { useComputersStore } from '../../lib/computers'
import { ComputerPicker, type PickerComputer } from '../settings/ComputerPicker'
import { EngineDevicesSection } from './EngineDevicesSection'
import { levelThere } from '../../lib/levelThere'
import { RemoteDevicesSection } from './RemoteDevicesSection'

/** Whether that computer has this page for others, from what its lists said already; `update`: its Mousse is too old for it. */
export function devicesSupport(list: ComputerProjectList | undefined): 'yes' | 'update' | 'denied' | 'unknown' {
  if (!list) return 'unknown'
  if (list.kind === 'failed') return list.failure === 'denied' ? 'denied' : list.failure === 'update' ? 'update' : 'unknown'
  if (list.devices) return 'yes'
  return list.kind === 'ready' && list.live ? 'update' : 'unknown'
}

/**
 * The other computers this one uses, as the picker lists them, from what is already known of each: its status, and
 * what its lists said (`devicesSupport`). One that refuses this computer is left out until its lists come back; one
 * whose Mousse has no Devices page for others is listed "needs update", disabled, and asked nothing.
 */
export function devicesComputers(
  devices: readonly Device[],
  lists: Readonly<Record<string, ComputerProjectList>>
): PickerComputer[] {
  return devices
    .filter((device) => !device.self && !device.revoked && isComputer(device))
    .filter((device) => device.computerStatus?.kind !== 'not_used' && device.computerStatus?.kind !== 'denied')
    .filter((device) => devicesSupport(lists[device.node]) !== 'denied')
    // Its people are only for somebody with Full there.
    .filter((device) => !device.there || ['full', undefined].includes(levelThere(device.there)))
    .map((device): PickerComputer => {
      const kind = device.computerStatus?.kind
      if (kind === 'update' || devicesSupport(lists[device.node]) === 'update')
        return { node: device.node, name: device.name, note: 'needs update', disabled: true }
      const online = kind ? kind === 'online' : device.state === 'open'
      return { node: device.node, name: device.name, ...(online ? {} : { note: 'offline' }) }
    })
}

/**
 * Settings → Devices: this computer's page, or, picked in its toolbar, another of the user's computers' Devices page
 * as that computer answers it. With this device picked the page is exactly as before: the picker reads only what the
 * window already keeps current, and asks the other computers nothing.
 */
export function DevicesSettings() {
  const devices = useComputersStore((state) => state.devices)
  const lists = useComputerProjectsStore((state) => state.lists)
  const computers = devicesComputers(devices, lists)
  const [chosen, setChosen] = useState('')
  const computer = chosen ? computers.find((entry) => entry.node === chosen) : undefined
  // A computer that left the list (removed, refusing this one, needing an update) falls back to this device.
  useEffect(() => {
    if (chosen && (!computer || computer.disabled)) setChosen('')
  }, [chosen, computer])
  const picker = <ComputerPicker label="on" own="This computer" value={computer?.node ?? ''} computers={computers} onChange={setChosen} />
  if (computer && !computer.disabled)
    return <RemoteDevicesSection key={computer.node} node={computer.node} name={computer.name} picker={picker} onBack={() => setChosen('')} />
  return <EngineDevicesSection computerMenu={picker} />
}
