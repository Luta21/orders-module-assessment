import { CURRENCIES } from '@orders/shared';

// Placeholder shell for P2. It only proves the build chain: the symlinked, TypeScript-source
// `@orders/shared` package is bundled and rendered. The real screens arrive in P11.
export function App() {
  return (
    <main>
      <h1>Orders</h1>
      <ul aria-label="Currencies">
        {CURRENCIES.map((currency) => (
          <li key={currency}>{currency}</li>
        ))}
      </ul>
    </main>
  );
}
