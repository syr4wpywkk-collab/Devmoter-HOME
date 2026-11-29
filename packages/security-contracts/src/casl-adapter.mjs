import { contracts } from './index.mjs';

/**
 * CASL adapter: turns the Security Core's effective rules
 * (`PermissionEngine::effective_rules`, serialized as JSON) into CASL raw
 * rules for UI hiding and route pre-checks in HOME/FAST.
 *
 * The output is advisory. The deterministic Security Core stays the
 * authority for every operation; a CASL "can" never replaces a core decision.
 * Rules that need a capability token or have expired are emitted as deny-unless-core so the UI never shows an
 * action as allowed that the core might refuse.
 */
export function toCaslRules(effectiveRules, { now = Date.now() } = {}) {
  const rules = [];
  for (const r of effectiveRules) {
    const subject = r.resource?.kind;
    if (!contracts.resourceKinds.includes(subject)) continue;
    const actions = (r.actions ?? []).filter((a) => contracts.actions.includes(a));
    if (actions.length === 0) continue;
    const expired = r.expires_at != null && now >= r.expires_at;
    const needsCore = Boolean(r.requires_capability);
    const conditions = {};
    if (r.resource.id && r.resource.id !== '*') {
      conditions.id = r.resource.id.endsWith('/*') ? { $regex: `^${escape(r.resource.id.slice(0, -1))}` } : r.resource.id;
    }
    if (r.resource.module) conditions.module = r.resource.module;
    if (r.resource.project) conditions.project = r.resource.project;
    const inverted = r.inverted === true || expired || needsCore;
    const rule = { action: actions.includes('admin') ? 'manage' : actions, subject, inverted };
    if (Object.keys(conditions).length) rule.conditions = conditions;
    if (inverted && r.inverted !== true) rule.reason = expired ? 'grant_expired' : 'requires_core_check';
    rules.push(rule);
  }
  // CASL gives later rules precedence; put denials last so they win.
  return [...rules.filter((r) => !r.inverted), ...rules.filter((r) => r.inverted)];
}

function escape(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
