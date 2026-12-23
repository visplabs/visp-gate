// The search field's hook, mounted alone, with an address the test moves by
// hand: the address can answer a key late, as a slow navigation does, without
// depending on how fast the machine is. Loaded by address-text.spec.ts through
// the dev server.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useAddressText } from '../../../src/lib/filters';

const writes: string[] = [];
let setAddress: (text: string) => void = () => {};

function Harness() {
  const [address, set] = useState('');
  setAddress = set;
  const field = useAddressText(address, (text) => writes.push(text));
  return <input aria-label="Harness search" {...field} />;
}

const host = document.createElement('div');
document.body.replaceChildren(host);
createRoot(host).render(<Harness />);
Object.assign(window, {
  __address: { set: (text: string) => setAddress(text), writes },
});
