// Response shapes of the existing backend endpoints used by the React pages. They mirror server.js exactly;
// the backend contract is unchanged.

export const SHIPMENT_STATUSES = ['New', 'Sourcing', 'Pending Approval', 'Dispatched', 'In Transit', 'Exception', 'Delivered', 'Cancelled'] as const;
export type ShipmentStatus = (typeof SHIPMENT_STATUSES)[number];

/** One row of GET /api/shipments/search (serializeShipment in server.js). */
export interface ShipmentRow {
  id: string;
  customer: string;
  customerPhone: string | null;
  origin: string;
  destination: string;
  pickup: string;
  delivery: string;
  status: string;
  reference: string | null;
  legMode: 'single' | 'multi' | string;
  tripId: number | null;
  carrier: number | null;
  carrierId: number | null;
  rate: number | null;
  customerRate: number | null;
  currency: string;
  margin: number | null;
  weight: string | number | null;
  equipment: string | null;
  carrierName: string | null;
  carrierPhone: string | null;
  driverName: string | null;
  driverPhone: string | null;
  truckPlate: string | null;
  lastLocation: string | null;
  eta: string | null;
  lastTrackedAt: string | null;
  trackingNumber: string | null;
  invoiceNumber: string | null;
  invoicedAt: string | null;
  customerPaidAt: string | null;
  carrierPaidAt: string | null;
  shared: boolean;
}

/** GET /api/shipments/search */
export interface ShipmentSearchResponse {
  success: true;
  items: ShipmentRow[];
  total: number;
  allCount: number;
  statusCounts: Partial<Record<string, number>>;
  page: number;
  pageSize: number;
  pages: number;
}

export type ShipmentSort = 'newest' | 'oldest' | 'customer' | 'rate';

/** GET /api/ai/command-center */
export interface CommandCenterResponse {
  success: true;
  nexus: { enabled: boolean };
  agents: { ai: boolean; messaging: boolean; map: boolean };
  automations: AutomationSwitch[];
  canChange: boolean;
  live: { onRoad: number; waiting: number; exceptions: number; risks: number; urgentRisks: number; openTasks: number };
  performance: {
    days: number;
    prepared: number;
    handled: number;
    done: number;
    dismissed: number;
    minutesToHandle: number | null;
    aiCalls: number;
    aiSuccessRate: number | null;
    byKind: Record<string, number>;
    daily: Array<{ day: string; total: number }>;
  };
  activity: CommandActivity[];
}

export interface AutomationSwitch {
  key: string;
  label: string;
  on: boolean;
  needsAi: boolean;
}

export interface CommandActivity {
  id: number;
  kind: string;
  title: string;
  status: 'open' | 'done' | 'dismissed' | string;
  shipmentId: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

/** The body every failing endpoint returns. */
export interface ApiErrorBody {
  success?: false;
  message?: string;
  code?: string;
  module?: string;
}

/** The signed-in user kept by script.js (no token: the session is an HttpOnly cookie). */
export interface StoredUser {
  name?: string;
  role?: string;
  permissions?: string[];
}
