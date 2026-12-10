import { createContext, use, useCallback, useMemo, useState, type ReactNode } from 'react';

// One polite live region for the whole app (design section 11): status changes are announced here,
// the per-second countdown never is. `AnnounceProvider` holds the message, `StatusRegion` shows it
// (render it once, in the layout), `useAnnounce()` gives a screen the function to call.

type Announcement = { text: string; count: number };

type AnnounceValue = { announcement: Announcement; announce: (message: string) => void };

const AnnounceContext = createContext<AnnounceValue | null>(null);

export function AnnounceProvider({ children }: { children: ReactNode }) {
  const [announcement, setAnnouncement] = useState<Announcement>({ text: '', count: 0 });
  const announce = useCallback((message: string) => {
    setAnnouncement((previous) => ({ text: message, count: previous.count + 1 }));
  }, []);
  const value = useMemo(() => ({ announcement, announce }), [announcement, announce]);
  return <AnnounceContext value={value}>{children}</AnnounceContext>;
}

/** The live region. Exactly one per page. */
export function StatusRegion() {
  const value = use(AnnounceContext);
  return (
    <div role="status" aria-live="polite" aria-atomic="true" className="visually-hidden">
      {/* A new key replaces the node, so the same sentence announced twice is read twice. */}
      <span key={value?.announcement.count ?? 0}>{value?.announcement.text ?? ''}</span>
    </div>
  );
}

/** Returns the function that announces a message politely. A no-op outside the provider. */
export function useAnnounce(): (message: string) => void {
  const value = use(AnnounceContext);
  return value?.announce ?? noop;
}

function noop(): void {
  // No provider: nothing to announce to.
}
