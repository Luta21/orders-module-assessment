// Display formats for the Order screen. Nothing here touches money: amounts go through the shared
// `formatMoney` (the `Money` component), and the VAT rate is shown as the percentage it names.

const TIME = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'medium',
  timeZone: 'UTC',
});

/** A timestamp as text, always in UTC and said so: the same instant reads the same everywhere. */
export function formatTime(iso: string): string {
  return `${TIME.format(new Date(iso))} UTC`;
}

/** Basis points as a percentage: 2000 is "20", 750 is "7.5". Display only. */
export function formatBps(bps: number): string {
  return String(bps / 100);
}

/** Whole seconds left as `m:ss`, or `h:mm:ss` from one hour; never negative. */
export function formatCountdown(remainingMs: number): string {
  const total = Math.max(0, Math.ceil(remainingMs / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${ss}`;
  return `${minutes}:${ss}`;
}
