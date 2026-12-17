import * as Select from '@radix-ui/react-select';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

const countries = [
  ['argentina', 'Argentina'],
  ['brazil', 'Brazil'],
  ['canada', 'Canada'],
  ['egypt', 'Egypt'],
  ['france', 'France'],
  ['germany', 'Germany'],
  ['india', 'India'],
  ['japan', 'Japan'],
  ['kenya', 'Kenya'],
  ['mexico', 'Mexico'],
  ['norway', 'Norway'],
  ['peru', 'Peru'],
];

function App() {
  const [state, setState] = useState({ country: null, saved: false, savedCountry: null });
  useEffect(() => { window.benchTruth.report('radix-select', state); }, [state]);
  return (
    <div className="form">
      <div className="row">
        <label className="f" htmlFor="country">Country</label>
        <Select.Root onValueChange={(country) => setState((s) => ({ ...s, country }))}>
          <Select.Trigger id="country" className="trigger">
            <Select.Value placeholder="Choose a country" />
            <Select.Icon className="chev">{'\u25BE'}</Select.Icon>
          </Select.Trigger>
          <Select.Portal>
            <Select.Content className="content" position="popper" sideOffset={4}>
              <Select.ScrollUpButton className="scroll">{'\u25B4'}</Select.ScrollUpButton>
              <Select.Viewport className="viewport">
                {countries.map(([value, label]) => (
                  <Select.Item key={value} value={value} className="item">
                    <Select.ItemText>{label}</Select.ItemText>
                    <Select.ItemIndicator className="tick">{'\u2713'}</Select.ItemIndicator>
                  </Select.Item>
                ))}
              </Select.Viewport>
              <Select.ScrollDownButton className="scroll">{'\u25BE'}</Select.ScrollDownButton>
            </Select.Content>
          </Select.Portal>
        </Select.Root>
      </div>
      <div className="row">
        <button type="button" onClick={() => setState((s) => ({ ...s, saved: true, savedCountry: s.country }))}>Save</button>
        <span className="msg" role="status">{state.saved ? 'Saved.' : ''}</span>
      </div>
    </div>
  );
}

createRoot(document.getElementById('app')).render(<App />);
