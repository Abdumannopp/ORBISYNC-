// ORBISYNC React loader (stage 5, Strangler Fig). Loaded on every page as a small module; it does NOT import React.
// The vanilla hash router in public/views.js stays the only router: it calls window.VeyraReact.mount() for
// #/shipments and #/command and unmountExcept() on every route change. React and its pages are downloaded the
// first time one of those pages is opened (dynamic import). If that download fails, mount() rejects and views.js
// falls back to the vanilla render functions.

export type ReactView = 'shipments' | 'command';
export interface MountProps { params: Record<string, string> }

export interface VeyraReactApi {
  supports: (view: string) => view is ReactView;
  mount: (view: ReactView, container: HTMLElement, props: MountProps) => Promise<void>;
  unmount: (view: ReactView) => void;
  unmountExcept: (view: string | null) => void;
  isMounted: (view: string) => boolean;
  refresh: (view: string) => void;
  setSearch: (value: string) => void;
}

/** Signals from the vanilla app to a mounted page (refresh after an action elsewhere, the header search box). */
export class PageBus extends EventTarget {
  refresh(): void { this.dispatchEvent(new Event('refresh')); }
  search(value: string): void { this.dispatchEvent(new CustomEvent<string>('search', { detail: value })); }
}

interface RootHandle { render: (props: MountProps) => void; unmount: () => void }
interface Mounted {
  container: HTMLElement;
  host: HTMLDivElement;
  bus: PageBus;
  props: MountProps;
  root: RootHandle | null;
}

const VIEWS: readonly ReactView[] = ['shipments', 'command'];
const mounted = new Map<ReactView, Mounted>();

const supports = (view: string): view is ReactView => (VIEWS as readonly string[]).includes(view);

async function mount(view: ReactView, container: HTMLElement, props: MountProps): Promise<void> {
  const existing = mounted.get(view);
  if (existing && existing.container === container && existing.host.isConnected) {
    existing.props = props;
    existing.root?.render(props);
    return;
  }
  if (existing) unmount(view);
  // React owns only this host element. The container's earlier (vanilla) content is removed first, so the two
  // never share DOM nodes.
  const host = document.createElement('div');
  host.className = 'react-root';
  host.dataset.reactView = view;
  container.replaceChildren(host);
  const entry: Mounted = { container, host, bus: new PageBus(), props, root: null };
  mounted.set(view, entry);
  try {
    const { createPageRoot } = await import('./mount');
    if (mounted.get(view) !== entry) return; // left the page while React was downloading
    entry.root = createPageRoot(view, host, entry.bus);
    entry.root.render(entry.props);
  } catch (error) {
    if (mounted.get(view) === entry) unmount(view);
    throw error;
  }
}

function unmount(view: ReactView): void {
  const entry = mounted.get(view);
  if (!entry) return;
  mounted.delete(view);
  entry.root?.unmount();
  entry.host.remove();
}

const api: VeyraReactApi = {
  supports,
  mount,
  unmount,
  unmountExcept: (keep) => { for (const view of [...mounted.keys()]) if (view !== keep) unmount(view); },
  isMounted: (view) => supports(view) && mounted.has(view),
  refresh: (view) => { if (supports(view)) mounted.get(view)?.bus.refresh(); },
  setSearch: (value) => mounted.get('shipments')?.bus.search(value)
};

window.VeyraReact = api;
