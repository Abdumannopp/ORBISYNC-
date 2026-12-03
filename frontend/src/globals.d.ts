// Globals that the vanilla scripts (public/script.js, views.js, modules.js, plan-ui.js) define before React loads.
// React reads and calls them; it never replaces them.
import type { ShipmentRow } from './shared/types';

declare global {
  interface VeyraConfigShape {
    locale?: string;
    currency?: string;
    timeZone?: string;
    equipment?: string[];
    reactViews?: string[];
  }
  interface VeyraViewsApi {
    refresh: () => Promise<void>;
    navigate: (view: string, params?: Record<string, string>) => void;
    toast: (message: string, type?: 'ok' | 'error') => void;
    refreshRoute: () => void;
    openDispatch?: (shipment: ShipmentRow) => void;
    setGlobalSearch?: (value: string) => void;
  }
  interface VeyraModulesApi {
    isOn: (key: string) => boolean;
    LABELS: Record<string, string>;
  }
  interface VeyraAiApi {
    allowed: () => boolean;
  }
  interface Window {
    VeyraConfig?: VeyraConfigShape;
    VeyraViews?: VeyraViewsApi;
    VeyraModules?: VeyraModulesApi;
    VeyraAi?: VeyraAiApi;
    VeyraReact?: import('./main').VeyraReactApi;
    openShipmentModal?: (preset: Record<string, unknown>) => void;
  }
  // Functions declared at the top level of public/script.js.
  function getCurrentPermissions(): string[];
  function allowedShipmentStatuses(status: string): string[];
  function openShipmentDetails(shipmentId: string): void;
  function formatMoney(value: number | string | null | undefined, digits?: number): string;
  function formatEta(value: string | null | undefined): string;
  function formatTimestamp(value: string | null | undefined): string;
}

export {};
