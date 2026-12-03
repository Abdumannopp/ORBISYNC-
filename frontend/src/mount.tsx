// Loaded on demand by main.ts: React, ReactDOM and one page each come in their own chunks.
import { StrictMode, Suspense, lazy } from 'react';
import { createRoot } from 'react-dom/client';
import type { MountProps, PageBus, ReactView } from './main';
import { Loading } from './shared/ui';

const ShipmentsPage = lazy(() => import('./shipments/ShipmentsPage'));
const CommandPage = lazy(() => import('./command/CommandPage'));

export function createPageRoot(view: ReactView, host: HTMLElement, bus: PageBus) {
  const root = createRoot(host);
  return {
    render(props: MountProps): void {
      root.render(
        <StrictMode>
          <Suspense fallback={<Loading />}>
            {view === 'shipments' ? <ShipmentsPage params={props.params} bus={bus} /> : <CommandPage bus={bus} />}
          </Suspense>
        </StrictMode>
      );
    },
    unmount(): void { root.unmount(); }
  };
}
