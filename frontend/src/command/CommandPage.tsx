// #/command (AI Command Center) in React. Same endpoint (GET /api/ai/command-center), same switches
// (PUT /api/settings/automations) and the same markup classes as renderCommand() in public/views.js.
import { useCallback, useEffect, useState } from 'react';
import type { PageBus } from '../main';
import { api } from '../shared/api';
import { aiAllowed, currentUser, navigate, openDetails, timestamp, toast } from '../shared/legacy';
import type { AutomationSwitch, CommandCenterResponse } from '../shared/types';
import { ErrorState, Gate, Icon, Loading, ModuleDisabled } from '../shared/ui';
import { failureState } from '../shared/useApiState';
import type { LoadState } from '../shared/useApiState';

const AGENTS = [
  { key: 'FLOW', role: 'Order reader', icon: 'doc', tone: 'blue' },
  { key: 'SCOUT', role: 'Carrier finder', icon: 'truck', tone: 'violet' },
  { key: 'RELAY', role: 'Messages', icon: 'chat', tone: 'sky' },
  { key: 'VAULT', role: 'Documents', icon: 'doc', tone: 'green' },
  { key: 'NEXUS', role: 'Coordinator', icon: 'bolt', tone: 'violet' },
  { key: 'ROUTE', role: 'Schedule', icon: 'target', tone: 'blue' },
  { key: 'PULSE', role: 'Prices', icon: 'chart', tone: 'amber' },
  { key: 'SENTINEL', role: 'Risk watch', icon: 'alert', tone: 'red' }
] as const;

const KIND_LABELS: Record<string, string> = {
  review_intake: 'Orders read', book_carrier: 'Carriers ranked', message: 'Messages drafted', check_document: 'Documents checked', attention: 'Warnings raised'
};
const TASK_STATUS: Record<string, string> = { open: 'Waiting', done: 'Done', dismissed: 'Closed' };

export default function CommandPage({ bus }: { bus: PageBus }) {
  const [state, setState] = useState<LoadState<CommandCenterResponse>>({ kind: 'loading' });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const onRefresh = () => setTick((value) => value + 1);
    bus.addEventListener('refresh', onRefresh);
    return () => bus.removeEventListener('refresh', onRefresh);
  }, [bus]);

  useEffect(() => {
    if (!currentUser()) { setState({ kind: 'signin' }); return undefined; }
    const controller = new AbortController();
    api<CommandCenterResponse>('/api/ai/command-center', {}, controller.signal)
      .then((data) => setState({ kind: 'ready', data }))
      .catch((error: unknown) => { if (!controller.signal.aborted) setState(failureState(error)); });
    return () => controller.abort();
  }, [tick]);

  const retry = useCallback(() => { setState({ kind: 'loading' }); setTick((value) => value + 1); }, []);

  if (state.kind === 'signin' || state.kind === 'denied') return <Gate kind={state.kind} />;
  if (state.kind === 'module-off') return <ModuleDisabled moduleKey={state.moduleKey} />;
  if (state.kind === 'error') return <ErrorState message={state.message} onRetry={retry} />;
  if (state.kind === 'loading') return <Loading />;
  return <CommandCenter data={state.data} />;
}

function CommandCenter({ data }: { data: CommandCenterResponse }) {
  const planAi = aiAllowed();
  const agentOn: Record<string, boolean> = {
    FLOW: data.agents.ai && planAi, VAULT: data.agents.ai && planAi, RELAY: true, NEXUS: data.nexus.enabled, SCOUT: true, ROUTE: true, PULSE: true, SENTINEL: true
  };
  const activeCount = Object.values(agentOn).filter(Boolean).length;
  const actions: Array<[string, string, string, () => void]> = [
    ['Plan', 'target', 'Dates and return trucks (ROUTE)', () => navigate('shipments', { status: 'Sourcing' })],
    ['Price', 'chart', 'Quotes and lane prices (PULSE)', () => navigate('quotes')],
    ...(planAi ? [['Read', 'doc', 'Turn an order message into a load (FLOW)', () => window.openShipmentModal?.({})] as [string, string, string, () => void]] : []),
    ['Approve', 'check-square', 'Prepared work waiting for you', () => navigate('inbox')],
    ['Watch', 'alert', 'Loads at risk (SENTINEL)', () => navigate('inbox')],
    ['Analyze', 'bolt', 'Volume, lanes, margins', () => navigate('analytics')]
  ];
  const live = data.live;
  const liveItems: Array<[string, number, string, () => void]> = [
    ['On the road', live.onRoad, 'truck', () => navigate('shipments', { status: 'In Transit' })],
    ['Waiting for a truck', live.waiting, 'box', () => navigate('shipments', { status: 'Sourcing' })],
    ['Tasks to approve', live.openTasks, 'check-square', () => navigate('inbox')],
    ['Loads at risk', live.risks, 'alert', () => navigate('inbox')]
  ];

  return (
    <>
      <div className="cc-top">
        <div className="card cc-agents">
          <div className="mini-head"><span><strong>{`AI agents · ${activeCount} active`}</strong><small>Each prepares one kind of work</small></span></div>
          <ul className="cc-agent-list">
            {AGENTS.map((agent) => (
              <li key={agent.key}>
                <span className={`stat-icon ${agent.tone}`}><Icon name={agent.icon} className="" /></span>
                <span className="cc-agent-text"><strong>{agent.key}</strong><small>{agent.role}</small></span>
                <span className={`agent-state ${agentOn[agent.key] ? 'on' : 'off'}`}>{agentOn[agent.key] ? 'Active' : 'Off'}</span>
              </li>
            ))}
          </ul>
          <button className="btn btn-ghost small" type="button" onClick={() => navigate('agents')}>Agent details</button>
        </div>
        <div className="card cc-orb-card">
          <div className="cc-orb-wrap">
            <div className="cc-orb">
              <span className="cc-orb-mark"><svg viewBox="0 0 100 80" aria-hidden="true"><use href="#logo-v" /></svg></span>
              <strong>Orbisync AI</strong>
              <small>Your logistics team, with eight agents behind it</small>
            </div>
            <div className="cc-actions">
              {actions.map(([label, iconName, hint, handler]) => (
                <button key={label} className="cc-action" type="button" title={hint} onClick={handler}>
                  <span className="cc-action-icon"><Icon name={iconName} className="" /></span>
                  <strong>{label}</strong>
                  <small>{hint}</small>
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="card cc-live">
          <div className="mini-head">
            <span><strong>Live operations</strong><small>Right now</small></span>
            <span className="cc-live-dot">Live</span>
          </div>
          <div className="cc-live-grid">
            {liveItems.map(([label, value, iconName, handler]) => (
              <button key={label} className="cc-live-item" type="button" onClick={handler}>
                <span className="cc-live-icon"><Icon name={iconName} className="" /></span>
                <strong>{String(value)}</strong>
                <small>{label}</small>
              </button>
            ))}
          </div>
          {live.urgentRisks ? <p className="cc-live-warn">{`${live.urgentRisks} urgent: open Inbox & tasks.`}</p> : <p className="cc-live-ok">Nothing urgent.</p>}
        </div>
      </div>
      <div className="cc-bottom">
        <Automations data={data} planAi={planAi} />
        <Performance data={data} />
        <div className="card cc-activity">
          <div className="mini-head"><span><strong>Recent AI activity</strong><small>Newest first</small></span></div>
          {data.activity.length ? (
            <ul className="activity-list">
              {data.activity.map((item) => (
                <li key={item.id}>
                  <span className={`activity-dot ${item.status}`} />
                  <span>
                    {item.shipmentId
                      ? <button className="link-button" type="button" onClick={() => openDetails(item.shipmentId ?? '')}>{item.title}</button>
                      : <strong>{item.title}</strong>}
                    <small className="muted">{`${TASK_STATUS[item.status] ?? item.status} · ${timestamp(item.createdAt)}`}</small>
                  </span>
                </li>
              ))}
            </ul>
          ) : <p className="muted">Nothing yet. New orders, bookings and late trucks will appear here.</p>}
        </div>
      </div>
    </>
  );
}

// What the agents may do by themselves. They only ever prepare; sending and booking stay with people.
function Automations({ data, planAi }: { data: CommandCenterResponse; planAi: boolean }) {
  const [items, setItems] = useState<AutomationSwitch[]>(data.automations);
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setItems(data.automations), [data.automations]);

  async function toggle(item: AutomationSwitch, on: boolean) {
    setItems((list) => list.map((entry) => (entry.key === item.key ? { ...entry, on } : entry)));
    setSaving((keys) => new Set(keys).add(item.key));
    try {
      await api('/api/settings/automations', { method: 'PUT', body: JSON.stringify({ [item.key]: on }) });
      toast(`${item.label}: ${on ? 'on' : 'off'}.`);
    } catch (error) {
      setItems((list) => list.map((entry) => (entry.key === item.key ? { ...entry, on: !on } : entry)));
      toast(error instanceof Error ? error.message : 'Could not save', 'error');
    } finally {
      setSaving((keys) => { const next = new Set(keys); next.delete(item.key); return next; });
    }
  }

  return (
    <div className="card cc-auto">
      <div className="mini-head">
        <span>
          <strong>Automations</strong>
          <small>{data.canChange ? 'What the agents do on their own. They only prepare; people send and book.' : 'Only an administrator can change these.'}</small>
        </span>
      </div>
      {data.nexus.enabled ? null : <p className="warn-line">NEXUS is switched off on the server (NEXUS_ENABLED=false), so none of these run.</p>}
      {/* A plan without the AI agents does not see the switches of the automations that need AI. */}
      <ul className="cc-switch-list">
        {items.filter((item) => planAi || !item.needsAi).map((item) => (
          <li key={item.key}>
            <span>{item.label}</span>
            <label className="switch">
              <input
                type="checkbox"
                role="switch"
                aria-label={item.label}
                checked={item.on}
                disabled={!data.canChange || saving.has(item.key)}
                onChange={(event) => { void toggle(item, event.target.checked); }}
              />
              <span className="switch-track" aria-hidden="true" />
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Performance({ data }: { data: CommandCenterResponse }) {
  const perf = data.performance;
  const handledShare = perf.prepared ? Math.round((perf.handled / perf.prepared) * 100) : null;
  const top = Math.max(1, ...perf.daily.map((day) => day.total));
  const minutes = perf.minutesToHandle;
  const tiles: Array<[string, string]> = [
    ['Work prepared', String(perf.prepared)],
    ['Handled by people', handledShare === null ? '—' : `${handledShare}%`],
    ['Time to handle', minutes === null ? '—' : (minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`)],
    [perf.aiCalls ? `AI calls answered (${perf.aiCalls})` : 'AI calls', perf.aiCalls ? `${perf.aiSuccessRate ?? 0}%` : (data.agents.ai ? '0' : 'AI off')]
  ];
  return (
    <div className="card cc-perf">
      <div className="mini-head"><span><strong>AI performance</strong><small>{`Last ${perf.days} days`}</small></span></div>
      <div className="cc-perf-grid">
        {tiles.map(([label, value]) => <div key={label}><strong>{value}</strong><small>{label}</small></div>)}
      </div>
      {perf.daily.length ? (
        <div className="cc-bars" role="img" aria-label="Work prepared per day">
          {perf.daily.map((day) => <span key={day.day} title={`${day.day}: ${day.total}`} style={{ height: `${Math.max(6, Math.round((day.total / top) * 100))}%` }} />)}
        </div>
      ) : <p className="muted">No work prepared yet in this period.</p>}
      <ul className="cc-kinds">
        {Object.entries(perf.byKind).map(([kind, total]) => <li key={kind}><span>{KIND_LABELS[kind] ?? kind}</span><strong>{String(total)}</strong></li>)}
      </ul>
    </div>
  );
}
