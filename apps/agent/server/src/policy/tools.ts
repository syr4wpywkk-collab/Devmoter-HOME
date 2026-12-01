/**
 * DevMoter tool policy registry. Every tool the engine may call is classified here;
 * anything unknown is treated as critical (default deny).
 */
export type Risk = 'low' | 'medium' | 'high' | 'critical';
export const RISK_ORDER: Record<Risk, number> = { low: 0, medium: 1, high: 2, critical: 3 };

export interface ToolPolicy {
  name: string;
  risk: Risk;
  /** Changes state outside the conversation (files, processes, messages, schedules). */
  sideEffects: boolean;
  network: boolean;
  fileAccess: 'none' | 'read' | 'write';
  /** Needs a Security Agent authorization before it may run. */
  privileged: boolean;
  known: boolean;
  /** Set when DevMoter cannot carry the tool's interaction yet; such tools are always denied. */
  unsupported?: string;
}

type Spec = Omit<ToolPolicy, 'name' | 'known'>;
const read: Spec = { risk: 'low', sideEffects: false, network: false, fileAccess: 'read', privileged: false };
const pure: Spec = { risk: 'low', sideEffects: false, network: false, fileAccess: 'none', privileged: false };
const net: Spec = { risk: 'medium', sideEffects: false, network: true, fileAccess: 'none', privileged: false };
const write: Spec = { risk: 'high', sideEffects: true, network: false, fileAccess: 'write', privileged: true };
const exec: Spec = { risk: 'critical', sideEffects: true, network: true, fileAccess: 'write', privileged: true };
const outbound: Spec = { risk: 'high', sideEffects: true, network: true, fileAccess: 'none', privileged: true };

const KNOWN_TOOLS: Record<string, Spec> = {
  read_file: read,
  search_files: read,
  session_search: read,
  skill_view: read,
  skills_list: read,
  todo: pure,
  clarify: pure,
  web_search: net,
  web_extract: net,
  vision_analyze: net,
  browser_navigate: net,
  browser_snapshot: net,
  // Raw CDP accepts Runtime.evaluate, i.e. arbitrary JavaScript in the attached browser.
  browser_cdp: { ...net, risk: 'high', sideEffects: true, privileged: true },
  browser_exec: exec,
  browser_dialog: net,
  browser_vault: { ...outbound, risk: 'critical' },
  image_generate: net,
  text_to_speech: net,
  // Children inherit the engine's toolsets and their tool calls never reach the run stream.
  delegate_task: { risk: 'high', sideEffects: true, network: true, fileAccess: 'write', privileged: true },
  memory: { risk: 'medium', sideEffects: true, network: false, fileAccess: 'none', privileged: false },
  skill_manage: write,
  write_file: write,
  patch: write,
  terminal: exec,
  process: exec,
  execute_code: exec,
  send_message: outbound,
  cronjob: { ...outbound, network: false },
  ha_call_service: outbound,
};

export function classifyTool(name: string): ToolPolicy {
  const spec = KNOWN_TOOLS[name];
  if (spec) return { name, known: true, ...spec };
  if (name.startsWith('mcp_') || name.includes('__')) {
    return { name, known: false, risk: 'high', sideEffects: true, network: true, fileAccess: 'none', privileged: true };
  }
  return { name, known: false, risk: 'critical', sideEffects: true, network: true, fileAccess: 'write', privileged: true };
}

/** DevMoter product adapters (Phase 4). Declared so UI and policy can see them; none is connected yet. */
export interface ProductAdapter {
  id: string;
  product: 'fast' | 'base' | 'office' | 'math' | 'security' | 'wrapper';
  status: 'not_connected';
  risk: Risk;
}

export const PRODUCT_ADAPTERS: ProductAdapter[] = [
  { id: 'fast.workspace', product: 'fast', status: 'not_connected', risk: 'high' },
  { id: 'base.knowledge', product: 'base', status: 'not_connected', risk: 'medium' },
  { id: 'office.documents', product: 'office', status: 'not_connected', risk: 'high' },
  { id: 'math.engine', product: 'math', status: 'not_connected', risk: 'low' },
  { id: 'security.agent', product: 'security', status: 'not_connected', risk: 'critical' },
  { id: 'wrapper.execution', product: 'wrapper', status: 'not_connected', risk: 'critical' },
];
