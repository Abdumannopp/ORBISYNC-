// #/shipments in React. Same endpoints, same markup classes and the same behaviour as renderShipments() in
// public/views.js: status tabs (in the URL hash), search (300 ms debounce, synced with the header search),
// equipment and sort filters, server-side paging, role-based row actions and status changes.
// The load detail window and the dispatch window stay vanilla: React calls them, it does not render them.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ChangeEvent, CSSProperties } from 'react';
import type { PageBus } from '../main';
import { api } from '../shared/api';
import {
  can, currentUser, equipmentList, eta, money, navigate, openDetails, openDispatch, prettyDate, refreshAll,
  setGlobalSearch, slug, statusOptions, toast
} from '../shared/legacy';
import { SHIPMENT_STATUSES } from '../shared/types';
import type { ShipmentRow, ShipmentSearchResponse, ShipmentSort } from '../shared/types';
import { ErrorState, Gate, Icon, Loading, ModuleDisabled, Sub } from '../shared/ui';
import { failureState } from '../shared/useApiState';
import type { LoadState } from '../shared/useApiState';

export const PAGE_SIZE = 50;
const TRACKABLE = ['Dispatched', 'In Transit', 'Exception'];
const STATUS_COLORS: Record<string, string> = {
  New: '#2563ff', Sourcing: '#38bdf8', 'Pending Approval': '#fbbf24', Dispatched: '#a78bfa',
  'In Transit': '#7dd3fc', Delivered: '#14b8a6', Exception: '#f87171', Cancelled: '#64748b'
};
const SORTS: Array<[ShipmentSort, string]> = [['newest', 'Newest first'], ['oldest', 'Oldest first'], ['customer', 'Customer A–Z'], ['rate', 'Rate: high to low']];

interface Filters { status: string; q: string; equipment: string; sort: ShipmentSort; page: number }

const statusFromParams = (params: Record<string, string>): string => {
  const value = params.status ?? '';
  return (SHIPMENT_STATUSES as readonly string[]).includes(value) ? value : 'all';
};

export function searchUrl(filters: Filters, pageSize = PAGE_SIZE): string {
  const query = new URLSearchParams({ page: String(filters.page), limit: String(pageSize), sort: filters.sort });
  if (filters.status !== 'all') query.set('status', filters.status);
  if (filters.q.trim()) query.set('q', filters.q.trim());
  if (filters.equipment) query.set('equipment', filters.equipment);
  return `/api/shipments/search?${query.toString()}`;
}

interface Props { params: Record<string, string>; bus: PageBus }

export default function ShipmentsPage({ params, bus }: Props) {
  const [filters, setFilters] = useState<Filters>(() => ({ status: statusFromParams(params), q: params.q ?? '', equipment: '', sort: 'newest', page: 1 }));
  const [searchText, setSearchText] = useState(params.q ?? '');
  const [state, setState] = useState<LoadState<ShipmentSearchResponse>>({ kind: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [busyRows, setBusyRows] = useState<ReadonlySet<string>>(new Set());
  const searchTimer = useRef<number | undefined>(undefined);
  const firstParams = useRef(true);

  // Every route() call (a status tab, a link from the dashboard) passes new params: like the vanilla page,
  // take status and search from the hash and go back to page 1.
  useEffect(() => {
    if (firstParams.current) { firstParams.current = false; return; }
    setFilters((current) => ({ ...current, status: statusFromParams(params), q: params.q ?? '', page: 1 }));
    setSearchText(params.q ?? '');
  }, [params]);

  const typeSearch = useCallback((value: string) => {
    setSearchText(value);
    window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => setFilters((current) => ({ ...current, q: value, page: 1 })), 300);
  }, []);

  // The header search box (owned by the vanilla page) and refreshes after actions elsewhere.
  useEffect(() => {
    const onSearch = (event: Event) => { if (event instanceof CustomEvent && typeof event.detail === 'string') typeSearch(event.detail); };
    const onRefresh = () => setReloadTick((tick) => tick + 1);
    bus.addEventListener('search', onSearch);
    bus.addEventListener('refresh', onRefresh);
    return () => {
      bus.removeEventListener('search', onSearch);
      bus.removeEventListener('refresh', onRefresh);
      window.clearTimeout(searchTimer.current);
    };
  }, [bus, typeSearch]);

  useEffect(() => {
    if (!currentUser()) { setState({ kind: 'signin' }); return undefined; }
    if (!can('shipments:read')) { setState({ kind: 'denied' }); return undefined; }
    const controller = new AbortController();
    setRefreshing(true);
    api<ShipmentSearchResponse>(searchUrl(filters), {}, controller.signal)
      .then((data) => setState({ kind: 'ready', data }))
      .catch((error: unknown) => { if (!controller.signal.aborted) setState(failureState(error)); })
      .finally(() => { if (!controller.signal.aborted) setRefreshing(false); });
    return () => controller.abort();
  }, [filters, reloadTick]);

  const retry = useCallback(() => { setState({ kind: 'loading' }); setReloadTick((tick) => tick + 1); }, []);

  async function changeStatus(row: ShipmentRow, event: ChangeEvent<HTMLSelectElement>) {
    const status = event.target.value;
    const select = event.target;
    if (!status) return;
    setBusyRows((rows) => new Set(rows).add(row.id));
    try {
      await api(`/api/admin/shipments/${encodeURIComponent(row.id)}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status, note: `Status changed to ${status}` })
      });
      toast(`${row.id} moved to ${status}.`);
      await refreshAll();
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Status change failed', 'error');
    } finally {
      select.value = '';
      setBusyRows((rows) => { const next = new Set(rows); next.delete(row.id); return next; });
    }
  }

  if (state.kind === 'signin' || state.kind === 'denied') return <Gate kind={state.kind} />;
  if (state.kind === 'module-off') return <ModuleDisabled moduleKey={state.moduleKey} />;
  if (state.kind === 'error') return <ErrorState message={state.message} onRetry={retry} />;
  if (state.kind === 'loading') return <Loading />;

  const data = state.data;
  const counts = data.statusCounts;
  const filtered = Boolean(filters.q.trim() || filters.equipment || filters.status !== 'all');
  const canStatus = can('shipments:status');
  const canDispatch = can('shipments:dispatch');
  const from = data.total ? (data.page - 1) * PAGE_SIZE + 1 : 0;
  const to = Math.min(data.page * PAGE_SIZE, data.total);
  const goPage = (page: number) => setFilters((current) => ({ ...current, page }));
  const tabs: Array<[string, string, number]> = [['all', 'All', data.allCount || 0], ...SHIPMENT_STATUSES.map((status): [string, string, number] => [status, status, counts[status] ?? 0])];

  return (
    <>
      <div className="status-tabs" id="shipmentStatusTabs" role="group" aria-label="Filter by status">
        {tabs.map(([value, label, count]) => (
          <button
            key={value}
            type="button"
            className={`status-tab${filters.status === value ? ' active' : ''}`}
            aria-pressed={filters.status === value ? 'true' : 'false'}
            onClick={() => {
              const next: Record<string, string> = {};
              if (value !== 'all') next.status = value;
              if (filters.q) next.q = filters.q;
              navigate('shipments', next);
            }}
          >
            {value !== 'all' ? <span className="dot" style={{ '--c': STATUS_COLORS[value] } as CSSProperties} /> : null}
            {label}
            <b>{count}</b>
          </button>
        ))}
      </div>
      <div className="card table-card" aria-busy={refreshing ? 'true' : 'false'}>
        <div className="view-toolbar">
          <label className="search inline">
            <Icon name="search" />
            <input
              type="search"
              placeholder="Search ID, customer, city, carrier, truck…"
              aria-label="Search shipments"
              value={searchText}
              onChange={(event) => { setGlobalSearch(event.target.value); typeSearch(event.target.value); }}
            />
          </label>
          <select aria-label="Equipment" value={filters.equipment} onChange={(event) => setFilters((current) => ({ ...current, equipment: event.target.value, page: 1 }))}>
            <option value="">All equipment</option>
            {equipmentList().map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
          <select aria-label="Sort" value={filters.sort} onChange={(event) => setFilters((current) => ({ ...current, sort: event.target.value as ShipmentSort, page: 1 }))}>
            {SORTS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>{['ID', 'Customer', 'Lane', 'Pickup → Delivery', 'Freight', 'Carrier', 'Status', 'Actions'].map((head) => <th key={head}>{head}</th>)}</tr>
            </thead>
            <tbody id="shipmentsTableBody">
              {data.items.length === 0 ? (
                <tr>
                  <td colSpan={8} className="empty-cell">
                    {filtered ? 'No shipments match these filters.' : 'No shipments yet. Create your first load with “New Shipment”.'}
                  </td>
                </tr>
              ) : data.items.map((row) => (
                <ShipmentLine
                  key={row.id}
                  row={row}
                  canStatus={canStatus}
                  canDispatch={canDispatch}
                  busy={busyRows.has(row.id)}
                  onStatus={(event) => { void changeStatus(row, event); }}
                />
              ))}
            </tbody>
          </table>
        </div>
        <div className="table-footer" id="shipmentsFooter">
          <span>{`Showing ${from}–${to} of ${data.total} shipments`}</span>
          {data.pages > 1 ? (
            <span className="pager">
              <button className="btn btn-ghost small" type="button" disabled={data.page <= 1} onClick={() => goPage(data.page - 1)}>← Previous</button>
              <span className="muted">{`Page ${data.page} of ${data.pages}`}</span>
              <button className="btn btn-ghost small" type="button" disabled={data.page >= data.pages} onClick={() => goPage(data.page + 1)}>Next →</button>
            </span>
          ) : null}
        </div>
      </div>
    </>
  );
}

interface LineProps {
  row: ShipmentRow;
  canStatus: boolean;
  canDispatch: boolean;
  busy: boolean;
  onStatus: (event: ChangeEvent<HTMLSelectElement>) => void;
}

function ShipmentLine({ row, canStatus, canDispatch, busy, onStatus }: LineProps) {
  // A load with several legs or on a trip is moved through those, not by hand.
  const multi = row.legMode === 'multi' || Boolean(row.tripId);
  const options = multi ? [] : statusOptions(row.status);
  return (
    <tr>
      <td>
        <button className="link-btn id-link" type="button" onClick={() => openDetails(row.id)}>{row.id}</button>
        {row.reference ? <Sub>{row.reference}</Sub> : null}
        {row.legMode === 'multi' ? <Sub>Multi-leg</Sub> : null}
        {row.tripId ? <Sub>{`Trip T-${row.tripId}`}</Sub> : null}
      </td>
      <td>{row.customer}</td>
      <td><span>{row.origin}</span><Sub>{`→ ${row.destination}`}</Sub></td>
      <td><span>{prettyDate(row.pickup)}</span><Sub>{`→ ${prettyDate(row.delivery)}`}</Sub></td>
      <td><span>{row.weight || '—'}</span><Sub>{row.equipment ?? ''}</Sub></td>
      <td>
        {row.carrierName ? (
          <>
            <span>{row.carrierName}</span>
            <Sub>{[money(row.rate, 2), row.truckPlate].filter(Boolean).join(' · ')}</Sub>
            {TRACKABLE.includes(row.status) ? (
              <Sub className={row.lastLocation ? 'location-line' : 'warn-line'}>
                {row.lastLocation ? `Now: ${row.lastLocation}${row.eta ? ` · ETA ${eta(row.eta)}` : ''}` : 'No location yet'}
              </Sub>
            ) : null}
          </>
        ) : <span className="muted">Unassigned</span>}
      </td>
      <td><span className={`tag ${slug(row.status)}`}>{row.status}</span></td>
      <td>
        <div className="row-actions">
          <button className="table-detail-button" type="button" onClick={() => openDetails(row.id)}>View</button>
          {canStatus && options.length ? (
            <select className="status-select" aria-label={`Change status of ${row.id}`} defaultValue="" disabled={busy} onChange={onStatus}>
              <option value="">Move to…</option>
              {options.map((option) => <option key={option} value={option}>{option}</option>)}
            </select>
          ) : null}
          {canDispatch && !multi && ['Sourcing', 'Pending Approval'].includes(row.status) && !row.carrierId ? (
            <button className="dispatch-button" type="button" onClick={() => openDispatch(row)}>Dispatch</button>
          ) : null}
        </div>
      </td>
    </tr>
  );
}
