import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { z } from 'zod';

// Local management records for the Agent UI (#390 projects, #391 MCP,
// #392 memory, #393 agents). They live beside settings.json in the Agent
// data directory, never hold credential values, and never leave this host.

export const ResourceId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const Name = z.string().trim().min(1).max(120);
const IsoTime = z.string().max(40).refine((value) => !Number.isNaN(Date.parse(value)), 'must be an ISO timestamp');

const WorkspacePath = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine(
    (value) => isAbsolute(value) && !value.includes('\0') && !/[\r\n]/.test(value) && !value.split(/[\\/]+/).includes('..'),
    'workspacePath must be an absolute path without traversal',
  );

const SECRET_VALUE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|dsasvc_[0-9a-f]{16,})\b|\b(?:password|secret|token|api[_-]?key)\s*[:=]\s*\S{6,}/i;
const MemoryText = z
  .string()
  .trim()
  .min(1)
  .max(4000)
  .refine((value) => !SECRET_VALUE.test(value), 'memory text must not contain credential-shaped values');

const McpUrl = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password;
    } catch {
      return false;
    }
  }, 'url must be an http(s) URL without credentials');

const EnvKeys = z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/)).max(16);

export const AGENT_ROLES = ['assistant', 'coder', 'reviewer', 'researcher', 'planner'] as const;
export const AGENT_MODES = ['chat', 'ask', 'plan', 'research', 'review', 'agent', 'work'] as const;
export const MEMORY_SCOPES = ['none', 'agent', 'project'] as const;
const MemoryScope = z.enum(MEMORY_SCOPES);
const Role = z.enum(AGENT_ROLES);
const AgentMode = z.enum(AGENT_MODES);

export const ProjectRecord = z
  .object({ id: ResourceId, name: Name, workspacePath: WorkspacePath, archived: z.boolean(), createdAt: IsoTime })
  .strict();
export type ProjectRecord = z.infer<typeof ProjectRecord>;
export const NewProject = z.object({ name: Name, workspacePath: WorkspacePath }).strict();
export type NewProjectInput = z.infer<typeof NewProject>;
export const ProjectPatch = z
  .object({ name: Name.optional(), workspacePath: WorkspacePath.optional(), archived: z.boolean().optional() })
  .strict();
export type ProjectPatchInput = z.infer<typeof ProjectPatch>;

export const MemoryRecord = z
  .object({
    id: ResourceId,
    text: MemoryText,
    scope: z.enum(['agent', 'project']),
    projectId: ResourceId.nullable(),
    createdAt: IsoTime,
    updatedAt: IsoTime,
  })
  .strict();
export type MemoryRecord = z.infer<typeof MemoryRecord>;
export const NewMemory = z
  .object({ text: MemoryText, scope: z.enum(['agent', 'project']).default('agent'), projectId: ResourceId.nullable().default(null) })
  .strict();
export type NewMemoryInput = z.infer<typeof NewMemory>;
export const MemoryPatch = z
  .object({
    text: MemoryText.optional(),
    scope: z.enum(['agent', 'project']).optional(),
    projectId: ResourceId.nullable().optional(),
  })
  .strict();
export type MemoryPatchInput = z.infer<typeof MemoryPatch>;

export const McpServerRecord = z
  .object({
    id: ResourceId,
    name: Name,
    url: McpUrl,
    enabled: z.boolean(),
    envKeys: EnvKeys,
    createdAt: IsoTime,
  })
  .strict();
export type McpServerRecord = z.infer<typeof McpServerRecord>;
export const NewMcp = z
  .object({ name: Name, url: McpUrl, enabled: z.boolean().optional(), envKeys: EnvKeys.optional() })
  .strict();
export type NewMcpInput = z.infer<typeof NewMcp>;
export const McpPatch = z
  .object({ name: Name.optional(), url: McpUrl.optional(), enabled: z.boolean().optional(), envKeys: EnvKeys.optional() })
  .strict();
export type McpPatchInput = z.infer<typeof McpPatch>;

export const AgentProfileRecord = z
  .object({
    id: ResourceId,
    name: Name,
    role: Role,
    mode: AgentMode,
    model: z.string().trim().max(200).nullable(),
    projectId: ResourceId.nullable(),
    memoryScope: MemoryScope,
    enabled: z.boolean(),
    createdAt: IsoTime,
  })
  .strict();
export type AgentProfileRecord = z.infer<typeof AgentProfileRecord>;
export const NewAgent = z
  .object({
    name: Name,
    role: Role.default('assistant'),
    mode: AgentMode.default('chat'),
    model: z.string().trim().max(200).nullable().default(null),
    projectId: ResourceId.nullable().default(null),
    memoryScope: MemoryScope.default('agent'),
    enabled: z.boolean().optional(),
  })
  .strict();
export type NewAgentInput = z.infer<typeof NewAgent>;
export const AgentPatch = z
  .object({
    name: Name.optional(),
    role: Role.optional(),
    mode: AgentMode.optional(),
    model: z.string().trim().max(200).nullable().optional(),
    projectId: ResourceId.nullable().optional(),
    memoryScope: MemoryScope.optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
export type AgentPatchInput = z.infer<typeof AgentPatch>;

const State = z
  .object({
    projects: z.array(ProjectRecord),
    memories: z.array(MemoryRecord),
    mcpServers: z.array(McpServerRecord),
    agents: z.array(AgentProfileRecord),
  })
  .strict();
type StateValue = z.infer<typeof State>;

function emptyState(): StateValue {
  return { projects: [], memories: [], mcpServers: [], agents: [] };
}

function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

export class ResourceStore {
  private readonly file: string | null;
  private state: StateValue;

  constructor(dataDir: string | null) {
    this.file = dataDir ? join(dataDir, 'resources.json') : null;
    this.state = emptyState();
    if (!this.file || !existsSync(this.file)) return;
    try {
      const parsed = State.safeParse(JSON.parse(readFileSync(this.file, 'utf8')));
      if (parsed.success) this.state = parsed.data;
    } catch {
      this.state = emptyState();
    }
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(this.file, JSON.stringify(this.state, null, 2), { mode: 0o600 });
  }

  hasProject(id: string): boolean {
    return this.state.projects.some((project) => project.id === id);
  }

  listProjects(): ProjectRecord[] {
    return [...this.state.projects];
  }

  createProject(input: NewProjectInput): ProjectRecord {
    const record = ProjectRecord.parse({ ...input, id: newId('project'), archived: false, createdAt: new Date().toISOString() });
    this.state.projects.push(record);
    this.save();
    return record;
  }

  updateProject(id: string, patch: ProjectPatchInput): ProjectRecord | null {
    const index = this.state.projects.findIndex((project) => project.id === id);
    const current = this.state.projects[index];
    if (index < 0 || !current) return null;
    const record = ProjectRecord.parse({ ...current, ...patch });
    this.state.projects[index] = record;
    this.save();
    return record;
  }

  removeProject(id: string): boolean {
    if (!this.hasProject(id)) return false;
    this.state.projects = this.state.projects.filter((project) => project.id !== id);
    // References are cleared explicitly instead of leaving stale project ids.
    this.state.memories = this.state.memories.map((memory) =>
      memory.projectId === id ? { ...memory, projectId: null, scope: memory.scope === 'project' ? 'agent' : memory.scope } : memory,
    );
    this.state.agents = this.state.agents.map((agent) =>
      agent.projectId === id ? { ...agent, projectId: null, memoryScope: agent.memoryScope === 'project' ? 'agent' : agent.memoryScope } : agent,
    );
    this.save();
    return true;
  }

  listMemories(): MemoryRecord[] {
    return [...this.state.memories];
  }

  createMemory(input: NewMemoryInput): MemoryRecord {
    const now = new Date().toISOString();
    const record = MemoryRecord.parse({ ...input, id: newId('memory'), createdAt: now, updatedAt: now });
    this.state.memories.push(record);
    this.save();
    return record;
  }

  updateMemory(id: string, patch: MemoryPatchInput): MemoryRecord | null {
    const index = this.state.memories.findIndex((memory) => memory.id === id);
    const current = this.state.memories[index];
    if (index < 0 || !current) return null;
    const record = MemoryRecord.parse({ ...current, ...patch, updatedAt: new Date().toISOString() });
    this.state.memories[index] = record;
    this.save();
    return record;
  }

  removeMemory(id: string): boolean {
    const before = this.state.memories.length;
    this.state.memories = this.state.memories.filter((memory) => memory.id !== id);
    if (this.state.memories.length === before) return false;
    this.save();
    return true;
  }

  listMcpServers(): McpServerRecord[] {
    return [...this.state.mcpServers];
  }

  createMcpServer(input: NewMcpInput): McpServerRecord {
    const record = McpServerRecord.parse({
      ...input,
      enabled: input.enabled ?? true,
      envKeys: input.envKeys ?? [],
      id: newId('mcp'),
      createdAt: new Date().toISOString(),
    });
    this.state.mcpServers.push(record);
    this.save();
    return record;
  }

  updateMcpServer(id: string, patch: McpPatchInput): McpServerRecord | null {
    const index = this.state.mcpServers.findIndex((server) => server.id === id);
    const current = this.state.mcpServers[index];
    if (index < 0 || !current) return null;
    const record = McpServerRecord.parse({ ...current, ...patch });
    this.state.mcpServers[index] = record;
    this.save();
    return record;
  }

  removeMcpServer(id: string): boolean {
    const before = this.state.mcpServers.length;
    this.state.mcpServers = this.state.mcpServers.filter((server) => server.id !== id);
    if (this.state.mcpServers.length === before) return false;
    this.save();
    return true;
  }

  listAgents(): AgentProfileRecord[] {
    return [...this.state.agents];
  }

  createAgent(input: NewAgentInput): AgentProfileRecord {
    const record = AgentProfileRecord.parse({
      ...input,
      enabled: input.enabled ?? true,
      id: newId('agent'),
      createdAt: new Date().toISOString(),
    });
    this.state.agents.push(record);
    this.save();
    return record;
  }

  updateAgent(id: string, patch: AgentPatchInput): AgentProfileRecord | null {
    const index = this.state.agents.findIndex((agent) => agent.id === id);
    const current = this.state.agents[index];
    if (index < 0 || !current) return null;
    const record = AgentProfileRecord.parse({ ...current, ...patch });
    this.state.agents[index] = record;
    this.save();
    return record;
  }

  removeAgent(id: string): boolean {
    const before = this.state.agents.length;
    this.state.agents = this.state.agents.filter((agent) => agent.id !== id);
    if (this.state.agents.length === before) return false;
    this.save();
    return true;
  }
}
