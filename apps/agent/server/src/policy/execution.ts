import { checkToolForMode, type ModePolicy } from './modes.ts';
import type { SecurityAuthorizer, SecurityDecision } from './security.ts';
import { classifyTool, type ToolPolicy } from './tools.ts';

const SECURITY_DECISION_TIMEOUT_MS = 3500;

/** One normalized pre-execution decision for a tool invocation. */
export interface ExecutionAuthorization {
  decision: 'allow' | 'require_approval' | 'deny';
  policy: ToolPolicy;
  /** Stable machine-readable denial reason when decision is deny. */
  code?: 'tool_unsupported' | 'mode_risk' | 'mode_network' | 'mode_write' | 'security_denied' | 'audit_unavailable';
  reason?: string;
  security?: SecurityDecision;
}

/**
 * Evaluate the DevMoter execution contract once for every caller:
 * mode ceiling first, then the fail-closed Security Agent check for privileged
 * or side-effecting tools, then the side-effect approval gate. A side-effecting call that passes policy is
 * not yet allowed to execute; it must complete the approval path represented by
 * `require_approval`.
 */
export async function authorizeToolExecution(
  security: SecurityAuthorizer,
  input: { tool: string; mode: ModePolicy; sessionId: string | null },
  timeoutMs = SECURITY_DECISION_TIMEOUT_MS,
): Promise<ExecutionAuthorization> {
  const policy = classifyTool(input.tool);
  const verdict = checkToolForMode(input.mode, policy);
  if (!verdict.allowed) {
    return { decision: 'deny', policy, code: verdict.code ?? 'mode_write', reason: verdict.code ?? 'mode_denied' };
  }
  if (policy.privileged || policy.sideEffects) {
    let timer: NodeJS.Timeout | undefined;
    const requested = Promise.resolve()
      .then(() => security.authorize({
        action: 'tool.execute', tool: input.tool, mode: input.mode.id, sessionId: input.sessionId, risk: policy.risk,
      }))
      .catch((): SecurityDecision => ({ allow: false, reason: 'security_agent_error', source: 'fail-closed' }));
    const securityDecision = await Promise.race([
      requested,
      new Promise<SecurityDecision>((resolve) => {
        timer = setTimeout(() => resolve({ allow: false, reason: 'security_agent_timeout', source: 'fail-closed' }), timeoutMs);
        timer.unref?.();
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    if (!securityDecision.allow) {
      return { decision: 'deny', policy, code: 'security_denied', reason: securityDecision.reason, security: securityDecision };
    }
    return { decision: policy.sideEffects ? 'require_approval' : 'allow', policy, security: securityDecision };
  }
  return { decision: policy.sideEffects ? 'require_approval' : 'allow', policy };
}
