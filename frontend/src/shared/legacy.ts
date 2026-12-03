// The only place React talks to the vanilla app. The hash router, toasts, the load detail window and the dispatch
// window stay in the vanilla code; React calls them through these functions instead of owning their DOM.
import type { ShipmentRow, StoredUser } from './types';

export function currentUser(): StoredUser | null {
  try {
    // Written by script.js after sign-in: name, role, permissions. It holds no token (the session is an HttpOnly cookie).
    const raw = window.localStorage.getItem('veyraUser');
    return raw ? (JSON.parse(raw) as StoredUser) : null;
  } catch {
    return null;
  }
}

export function can(permission: string): boolean {
  const list = typeof getCurrentPermissions === 'function' ? getCurrentPermissions() : [];
  return list.includes('*') || list.includes(permission);
}

export const navigate = (view: string, params: Record<string, string> = {}): void => window.VeyraViews?.navigate(view, params);
export const toast = (message: string, type: 'ok' | 'error' = 'ok'): void => window.VeyraViews?.toast(message, type);
export const refreshAll = async (): Promise<void> => { await window.VeyraViews?.refresh(); };
export const setGlobalSearch = (value: string): void => window.VeyraViews?.setGlobalSearch?.(value);
export const openDetails = (id: string): void => { if (typeof openShipmentDetails === 'function') openShipmentDetails(id); };
export const openDispatch = (shipment: ShipmentRow): void => window.VeyraViews?.openDispatch?.(shipment);
export const openSignIn = (): void => { document.getElementById('loginTrigger')?.click(); };

export const statusOptions = (status: string): string[] => (typeof allowedShipmentStatuses === 'function' ? allowedShipmentStatuses(status) : []);
export const money = (value: number | null, digits = 0): string => (typeof formatMoney === 'function' ? formatMoney(value, digits) : String(value ?? '—'));
export const eta = (value: string | null): string => (typeof formatEta === 'function' ? formatEta(value) : value ?? '');
export const timestamp = (value: string | null): string => (typeof formatTimestamp === 'function' ? formatTimestamp(value) : value ?? '');

export const equipmentList = (): string[] => window.VeyraConfig?.equipment ?? ['Dry Van', 'Tent / Curtainsider', 'Reefer', 'Flatbed', 'LTL', 'Expedited'];
export const aiAllowed = (): boolean => window.VeyraAi?.allowed() !== false;
export const moduleLabel = (key: string): string => window.VeyraModules?.LABELS[key] ?? key;

export function prettyDate(value: string | null): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? ''));
  if (!match) return value || '—';
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
    .toLocaleDateString(window.VeyraConfig?.locale || 'en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

export const slug = (value: string): string => value.toLowerCase().replace(/\s+/g, '-');
