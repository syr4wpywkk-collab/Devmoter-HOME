// Routing for the BASE-local data foundation. These routes are not a frozen
// cross-module contract and are reported as not-integrated by capability discovery.
// HTTP routing for the validated shared-data API.
//
// Route shapes are stable implementation details of modules/base for now. Once
// the integration contracts are published they can be mapped onto the shared
// contract types without exposing SQL or the storage schema.

import type { DataService } from './service.ts';
import { DATA_COLLECTIONS, type DataCollection } from './store.ts';

export interface DataRouteContext {
  method: string;
  segments: readonly string[];
  query: URLSearchParams;
  readBody: (maxBytes: number) => Promise<unknown>;
  assertMethod: (...methods: string[]) => void;
  setRoute: (route: string, operation?: string) => void;
  maxBodyBytes: number;
}

const COLLECTIONS = new Set<string>(DATA_COLLECTIONS);
const decode = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** Routes /v1/data requests. Returns undefined when the path belongs to another API. */
export async function routeData(service: DataService, context: DataRouteContext): Promise<unknown | undefined> {
  const [, root, ...rest] = context.segments;
  if (root !== 'data') return undefined;
  const parts = rest.map(decode);
  const method = context.method;

  if (parts.length === 0) {
    context.setRoute('data.overview', 'DATA_READ');
    context.assertMethod('GET');
    return service.overview();
  }

  if (parts[0] === 'projects' && parts[1] === 'resolve' && parts.length === 4) {
    context.setRoute('data.projects.resolve', 'DATA_READ');
    context.assertMethod('GET');
    return service.resolveProject(parts[2] ?? '', parts[3] ?? '');
  }

  if (parts[0] === 'settings') {
    if (parts.length === 1) {
      context.setRoute('data.settings.list', 'DATA_READ');
      context.assertMethod('GET');
      return service.listSettings(context.query);
    }
    if (parts.length === 3) {
      const [scope, key] = [parts[1] ?? '', parts[2] ?? ''];
      if (method === 'PUT') {
        context.setRoute('data.settings.put', 'DATA_WRITE');
        context.assertMethod('PUT');
        return service.putSetting(scope, key, await context.readBody(context.maxBodyBytes));
      }
      if (method === 'GET') {
        context.setRoute('data.settings.get', 'DATA_READ');
        context.assertMethod('GET');
        return service.getSetting(scope, key);
      }
      if (method === 'DELETE') {
        context.setRoute('data.settings.delete', 'DATA_DELETE');
        context.assertMethod('DELETE');
        return service.deleteSetting(scope, key, context.query);
      }
      context.setRoute('data.settings', 'DATA_WRITE');
      context.assertMethod('GET', 'PUT', 'DELETE');
    }
  }

  const collection = parts[0] ?? '';
  if (!COLLECTIONS.has(collection)) return null;
  const kind = collection as DataCollection;

  if (parts.length === 1) {
    if (method === 'POST') {
      context.setRoute(`data.${kind}.create`, 'DATA_WRITE');
      context.assertMethod('POST');
      return service.create(kind, await context.readBody(context.maxBodyBytes));
    }
    context.setRoute(`data.${kind}.list`, 'DATA_READ');
    context.assertMethod('GET');
    return service.list(kind, context.query);
  }

  const id = parts[1] ?? '';
  if (parts.length === 3 && parts[2] === 'history') {
    context.setRoute(`data.${kind}.history`, 'DATA_READ');
    context.assertMethod('GET');
    return service.history(kind, id);
  }
  if (kind === 'sessions' && parts.length === 3 && parts[2] === 'events') {
    if (method === 'POST') {
      context.setRoute('data.sessions.events.append', 'DATA_WRITE');
      context.assertMethod('POST');
      return service.appendEvents(id, await context.readBody(context.maxBodyBytes));
    }
    context.setRoute('data.sessions.events.list', 'DATA_READ');
    context.assertMethod('GET');
    return service.events(id, context.query);
  }
  if (parts.length === 2) {
    if (method === 'GET') {
      context.setRoute(`data.${kind}.get`, 'DATA_READ');
      context.assertMethod('GET');
      return service.get(kind, id);
    }
    if (method === 'PATCH') {
      context.setRoute(`data.${kind}.update`, 'DATA_WRITE');
      context.assertMethod('PATCH');
      return service.update(kind, id, await context.readBody(context.maxBodyBytes));
    }
    if (method === 'DELETE') {
      context.setRoute(`data.${kind}.delete`, 'DATA_DELETE');
      context.assertMethod('DELETE');
      return service.remove(kind, id, context.query);
    }
    context.setRoute(`data.${kind}`, 'DATA_WRITE');
    context.assertMethod('GET', 'PATCH', 'DELETE');
  }
  return null;
}
