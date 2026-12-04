// Small pieces with the same markup and classes as the vanilla pages (styles.css / theme.css design tokens), so
// the React pages look and behave like the rest of the app.
import type { ReactNode } from 'react';
import { can, moduleLabel, openSignIn } from './legacy';

export function Icon({ name, className = 'ico' }: { name: string; className?: string }) {
  return (
    <svg className={className} aria-hidden="true">
      <use href={`#i-${name}`} />
    </svg>
  );
}

export function Loading() {
  return (
    <div className="card empty-state" role="status" aria-live="polite">
      <span className="spinner" />
      <p>Loading…</p>
    </div>
  );
}

export function Gate({ kind }: { kind: 'signin' | 'denied' }) {
  const signedOut = kind === 'signin';
  return (
    <div className="card empty-state">
      <span className="empty-icon"><Icon name={signedOut ? 'eye' : 'alert'} /></span>
      <h3>{signedOut ? 'Sign in to open this page' : "You don't have access to this page"}</h3>
      <p>
        {signedOut
          ? 'Live shipments, carriers and analytics are available to workspace members.'
          : "Your role doesn't include this permission. Ask an administrator for access."}
      </p>
      {signedOut ? <button className="btn btn-primary small" type="button" onClick={openSignIn}>Sign in</button> : null}
    </div>
  );
}

export function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="card empty-state" role="alert">
      <span className="empty-icon danger"><Icon name="alert" /></span>
      <h3>Something went wrong</h3>
      <p>{message}</p>
      <button className="btn btn-ghost small" type="button" onClick={onRetry}>Try again</button>
    </div>
  );
}

// Same text and link as VeyraModules.disabledNote (public/modules.js).
export function ModuleDisabled({ moduleKey }: { moduleKey: string }) {
  return (
    <div className="card empty-state wide module-disabled" role="status">
      <strong>Module disabled — ask your administrator</strong>
      <p>{`${moduleLabel(moduleKey)} is switched off for your company. An administrator can switch it on in Team & settings → Modules.`}</p>
      {can('settings:write') ? <a className="btn btn-primary small" href="#/settings">Open Modules</a> : null}
    </div>
  );
}

export function Sub({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <small className={`cell-sub${className ? ` ${className}` : ''}`}>{children}</small>;
}
