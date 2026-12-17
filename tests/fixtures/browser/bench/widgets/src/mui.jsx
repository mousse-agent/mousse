import Autocomplete from '@mui/material/Autocomplete';
import Button from '@mui/material/Button';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import TextField from '@mui/material/TextField';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

const sizes = [['S', 'Small'], ['M', 'Medium'], ['L', 'Large'], ['XL', 'Extra large']];
const cities = [
  'Amsterdam', 'Athens', 'Bangkok', 'Barcelona', 'Berlin', 'Bogota', 'Brussels', 'Budapest', 'Buenos Aires', 'Cairo',
  'Cape Town', 'Copenhagen', 'Dublin', 'Helsinki', 'Istanbul', 'Jakarta', 'Lagos', 'Lima', 'Lisbon', 'London',
  'Madrid', 'Melbourne', 'Mumbai', 'Nairobi', 'Oslo', 'Paris', 'Prague', 'Rome', 'Seoul', 'Stockholm', 'Toronto', 'Vienna',
];

function App() {
  const [state, setState] = useState({ size: null, city: null, saved: false, savedSize: null, savedCity: null });
  useEffect(() => { window.benchTruth.report('mui', state); }, [state]);
  return (
    <div className="form">
      <div className="row">
        <FormControl sx={{ width: 320 }}>
          <InputLabel id="size-label">Size</InputLabel>
          <Select
            labelId="size-label"
            id="size"
            label="Size"
            value={state.size ?? ''}
            onChange={(e) => setState((s) => ({ ...s, size: e.target.value || null }))}
          >
            {sizes.map(([value, label]) => <MenuItem key={value} value={value}>{label}</MenuItem>)}
          </Select>
        </FormControl>
      </div>
      <div className="row">
        <Autocomplete
          id="city"
          sx={{ width: 320 }}
          options={cities}
          value={state.city}
          onChange={(_e, city) => setState((s) => ({ ...s, city: city ?? null }))}
          renderInput={(params) => <TextField {...params} label="City" />}
        />
      </div>
      <div className="row">
        <Button variant="contained" sx={{ textTransform: 'none' }} onClick={() => setState((s) => ({ ...s, saved: true, savedSize: s.size, savedCity: s.city }))}>Save</Button>
        <span className="msg" role="status">{state.saved ? 'Saved.' : ''}</span>
      </div>
    </div>
  );
}

createRoot(document.getElementById('app')).render(<App />);
