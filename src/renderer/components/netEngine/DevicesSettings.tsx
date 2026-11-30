import { useEffect, useState } from 'react'
import { isComputer, type Device } from '../../lib/netDevices'
import { useComputersStore } from '../../lib/computers'
import { readRemoteDevices, useRemoteDevicesStore } from '../../lib/devicesComputer'
import { ComputerPicker, type PickerComputer } from '../settings/ComputerPicker'
import { EngineDevicesSection } from './EngineDevicesSection'
import { RemoteDevicesSection } from './RemoteDevicesSection'

/** The other computers this one uses, as the picker lists them; one that refuses this computer is left out. */
export function devicesComputers(
  devices: readonly Device[],
  remote: ReturnType<typeof useRemoteDevicesStore.getState>
): PickerComputer[] {
  return devices
    .filter((device) => !device.self && !device.revoked && isComputer(device))
    .filter((device) => device.computerStatus?.kind !== 'not_used' && device.computerStatus?.kind !== 'denied')
    .filter((device) => {
      const state = remote.byNode[device.node]?.state
      return !(state?.kind === 'unavailable' && state.failure === 'denied')
    })
    .map((device): PickerComputer => {
      const kind = device.computerStatus?.kind
      if (remote.outdated[device.node] || kind === 'update')
        return { node: device.node, name: device.name, note: 'needs update', disabled: true }
      const online = kind ? kind === 'online' : device.state === 'open'
      return { node: device.node, name: device.name, ...(online ? {} : { note: 'offline' }) }
    })
}

/**
 * Settings → Devices: this computer's page, or, picked in its toolbar, another of the user's computers' Devices page
 * as that computer answers it. With this device picked the page is exactly as before: the picker reads only what the
 * page already keeps current, and asks the other computers nothing until its list opens.
 */
export function DevicesSettings() {
  const devices = useComputersStore((state) => state.devices)
  const remote = useRemoteDevicesStore()
  const computers = devicesComputers(devices, remote)
  const [chosen, setChosen] = useState('')
  const computer = chosen ? computers.find((entry) => entry.node === chosen) : undefined
  // A computer that left the list (removed, refusing this one, needing an update) falls back to this device.
  useEffect(() => {
    if (chosen && (!computer || computer.disabled)) setChosen('')
  }, [chosen, computer])
  // The list opening reads each computer not read yet, so one that needs an update (or refuses this one) says so before
  // it is picked, and the one picked shows at once.
  const opened = () => {
    const held = useRemoteDevicesStore.getState()
    for (const entry of computers)
      if (!entry.disabled && !entry.note && !held.byNode[entry.node] && !held.outdated[entry.node]) void readRemoteDevices(entry.node)
  }
  const picker = <ComputerPicker value={computer?.node ?? ''} computers={computers} onChange={setChosen} onOpen={opened} />
  if (computer && !computer.disabled)
    return <RemoteDevicesSection key={computer.node} node={computer.node} name={computer.name} picker={picker} />
  return <EngineDevicesSection computerMenu={picker} />
}
