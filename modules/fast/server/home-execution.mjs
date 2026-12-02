// Session-wide cancellation is allowed only for sessions created by this verified
// HOME scope. This prevents interrupting a pre-existing independent FAST run.
const busy = () => Object.assign(new Error("Backend session already has a managed execution"), { status: 409 });
const denied = () => Object.assign(new Error("Start a new backend session from this HOME login"), { status: 403 });
export function createExecutionOwnership({ maxSessions = 512 } = {}) {
  const owners = new Map(), locks = new Map();
  const key = (backend, id) => JSON.stringify([backend, String(id)]);
  return {
    claim(backend,id,scope) {
      if (!scope || typeof id !== "string" || !id || id.length > 512) throw denied();
      const k = key(backend,id);
      if (owners.has(k)) throw busy();
      if (owners.size >= maxSessions) throw Object.assign(new Error("Managed backend session limit reached"), {status:429});
      owners.set(k,scope);
    },
    require(backend,id,scope) {
      const owner=owners.get(key(backend,id));
      if ((owner || scope) && owner !== scope) throw denied();
    },
    managed(backend,id) { return owners.has(key(backend,id)); },
    lock(backend,id,scope) {
      this.require(backend,id,scope);
      const k=key(backend,id);
      if (locks.has(k)) throw busy();
      const marker={};
      locks.set(k,marker);
      return { current:()=>locks.get(k)===marker, release:()=>{if(locks.get(k)===marker)locks.delete(k);} };
    }
  };
}
export function untrackedHomeExecution(method,path) {
  if (method === "GET" || method === "HEAD") return false;
  // Persistent scheduling, generic execution/launch, and privilege minting have
  // no per-run cancellation contract. Do not silently launch them under SSO.
  return /^\/api\/(?:control|automation|user-automation|session-control|workspace-control|workflow|advanced|dev|attachments)(?:\/|$)/.test(path) ||
    /^\/api\/(?:setup\/execute|integrations\/[^/]+\/(?:launch|remote\/start)|terminal\/sessions\/[^/]+\/claim|devices\/bootstrap|pairings)(?:\/|$)/.test(path);
}
