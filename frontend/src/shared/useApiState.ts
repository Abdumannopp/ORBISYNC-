// Loading / error / retry for one GET, with the error kinds the pages show differently.
import { ApiError } from './api';

export type LoadState<T> =
  | { kind: 'loading' }
  | { kind: 'ready'; data: T }
  | { kind: 'signin' }
  | { kind: 'denied' }
  | { kind: 'module-off'; moduleKey: string }
  | { kind: 'error'; message: string };

export function failureState<T>(error: unknown): LoadState<T> {
  if (error instanceof ApiError) {
    if (error.signedOut) return { kind: 'signin' };
    if (error.moduleDisabled) return { kind: 'module-off', moduleKey: error.module ?? 'automations' };
    if (error.forbidden) return { kind: 'denied' };
  }
  return { kind: 'error', message: error instanceof Error ? error.message : 'Request failed' };
}
