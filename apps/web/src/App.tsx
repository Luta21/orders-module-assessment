import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { BrowserRouter } from 'react-router';
import { AnnounceProvider } from './components/index.ts';
import { CustomerProvider } from './customer/CustomerContext.tsx';
import { createQueryClient } from './query.ts';
import { AppRoutes } from './routes.tsx';

/** Server state, the identified customer and the live region. Tests pass their own client. */
export function AppProviders({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: ReactNode;
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <CustomerProvider>
        <AnnounceProvider>{children}</AnnounceProvider>
      </CustomerProvider>
    </QueryClientProvider>
  );
}

export function App() {
  const [queryClient] = useState(() => createQueryClient());
  return (
    <AppProviders queryClient={queryClient}>
      <BrowserRouter>
        <AppRoutes />
      </BrowserRouter>
    </AppProviders>
  );
}
