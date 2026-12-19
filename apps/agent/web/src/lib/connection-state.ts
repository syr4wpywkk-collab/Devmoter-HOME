import type { Status } from './api';

export type EngineDisplayState = 'online' | 'demo' | 'degraded' | 'offline' | 'unknown';

/**
 * Server reachability, the real engine connection and the demo engine are
 * separate facts (#472). Unknown means no status was fetched; it is never
 * reported as a live or offline engine.
 */
export function engineDisplayState(status: Status | null): EngineDisplayState {
  if (!status) return 'unknown';
  if (!status.engine.reachable) return 'offline';
  if (!status.engine.authenticated) return 'degraded';
  return status.engine.engine === 'mock' ? 'demo' : 'online';
}

export const ENGINE_LABEL_KEYS: Record<EngineDisplayState, string> = {
  online: 'status.online',
  demo: 'status.demo',
  degraded: 'status.degraded',
  offline: 'status.offline',
  unknown: 'status.unknown',
};

export function engineLabelKey(status: Status | null): string {
  return ENGINE_LABEL_KEYS[engineDisplayState(status)];
}

/** Only link to HOME when HOME is mounted or the server reports its URL (#438). */
export function homeLinkUrl(mounted: boolean, homeUrl: string | null | undefined): string | null {
  if (mounted) return '/';
  return homeUrl && homeUrl.length > 0 ? homeUrl : null;
}

export type ModelDisplayState = 'loading' | 'ready' | 'empty' | 'error';

export function modelDisplayState(loaded: boolean, modelCount: number, failed: boolean): ModelDisplayState {
  if (failed) return 'error';
  if (!loaded) return 'loading';
  return modelCount > 0 ? 'ready' : 'empty';
}
