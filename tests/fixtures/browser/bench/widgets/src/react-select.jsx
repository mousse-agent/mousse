import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import Select from 'react-select';

const opt = (label) => ({ value: label.toLowerCase().replace(/\s+/g, '-'), label });
const fruits = ['Apple', 'Apricot', 'Banana', 'Blueberry', 'Cherry', 'Grape', 'Kiwi', 'Lemon', 'Lime', 'Mango', 'Orange', 'Papaya', 'Peach', 'Pear', 'Pineapple', 'Strawberry'].map(opt);
const toppings = ['Chocolate', 'Coconut', 'Granola', 'Honey', 'Maple syrup', 'Nuts', 'Sprinkles', 'Whipped cream'].map(opt);

function App() {
  const [state, setState] = useState({ fruit: null, toppings: [], saved: false, savedFruit: null, savedToppings: [] });
  useEffect(() => { window.benchTruth.report('react-select', state); }, [state]);
  return (
    <div className="form">
      <div className="row">
        <label className="f" htmlFor="fruit-input">Favourite fruit</label>
        <Select
          inputId="fruit-input"
          instanceId="fruit"
          options={fruits}
          isClearable
          placeholder="Choose a fruit"
          onChange={(o) => setState((s) => ({ ...s, fruit: o ? o.value : null }))}
        />
      </div>
      <div className="row">
        <label className="f" htmlFor="toppings-input">Toppings</label>
        <Select
          inputId="toppings-input"
          instanceId="toppings"
          options={toppings}
          isMulti
          closeMenuOnSelect={false}
          placeholder="Add toppings"
          onChange={(list) => setState((s) => ({ ...s, toppings: (list ?? []).map((o) => o.value) }))}
        />
      </div>
      <div className="row">
        <button type="button" onClick={() => setState((s) => ({ ...s, saved: true, savedFruit: s.fruit, savedToppings: [...s.toppings] }))}>Save</button>
        <span className="msg" role="status">{state.saved ? 'Saved.' : ''}</span>
      </div>
    </div>
  );
}

createRoot(document.getElementById('app')).render(<App />);
