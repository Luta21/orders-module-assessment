import type { ReactNode } from 'react';

// Not `role="status"`: the layout owns the one live region. `aria-busy` tells a screen reader that
// the area is still filling in.
export function Loading({ children = 'Loading…' }: { children?: ReactNode }) {
  return (
    <p className="loading" aria-busy="true">
      {children}
    </p>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}
