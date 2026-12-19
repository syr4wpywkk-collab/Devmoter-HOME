import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ResourceStore } from '../src/resources.ts';

describe('agent resource store', () => {
  it('persists projects, memories, MCP servers and agent profiles locally (#390-#393)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dm-resources-'));
    const store = new ResourceStore(dir);
    const project = store.createProject({ name: 'Demo', workspacePath: '/home/owner/demo' });
    expect(project.id).toMatch(/^project-/);
    expect(store.hasProject(project.id)).toBe(true);
    const memory = store.createMemory({ text: 'Prefer short answers', scope: 'project', projectId: project.id });
    expect(memory.projectId).toBe(project.id);
    const mcp = store.createMcpServer({ name: 'docs', url: 'https://mcp.example.com/mcp', envKeys: ['MCP_TOKEN'] });
    expect(mcp.enabled).toBe(true);
    const agent = store.createAgent({ name: 'Reviewer', role: 'reviewer', mode: 'review', model: null, projectId: project.id, memoryScope: 'project' });
    expect(agent.projectId).toBe(project.id);
    const file = JSON.parse(readFileSync(join(dir, 'resources.json'), 'utf8')) as {
      projects: unknown[]; agents: { name: string }[];
    };
    expect(file.projects).toHaveLength(1);
    expect(file.agents[0]?.name).toBe('Reviewer');
    // Removing the project clears references but keeps the memory and agent.
    expect(store.removeProject(project.id)).toBe(true);
    expect(store.listMemories()[0]?.projectId).toBeNull();
    expect(store.listAgents()[0]?.projectId).toBeNull();
    expect(store.listMemories()).toHaveLength(1);
    expect(store.listAgents()).toHaveLength(1);
    // A fresh store reads the same records.
    const again = new ResourceStore(dir);
    expect(again.listMcpServers()[0]?.url).toBe('https://mcp.example.com/mcp');
    expect(again.listMemories()[0]?.scope).toBe('agent');
    expect(again.updateMcpServer(mcp.id, { enabled: false })?.enabled).toBe(false);
    expect(again.removeAgent(agent.id)).toBe(true);
    expect(again.removeAgent(agent.id)).toBe(false);
  });

  it('rejects traversal paths, credential-shaped memory text and credential URLs', () => {
    const store = new ResourceStore(null);
    expect(() => store.createProject({ name: 'Bad', workspacePath: '../escape' })).toThrow();
    expect(() => store.createProject({ name: 'Bad', workspacePath: '/home/owner/../other' })).toThrow();
    expect(() => store.createMemory({ text: 'api_key=abcdef123456', scope: 'agent', projectId: null })).toThrow();
    expect(() => store.createMcpServer({ name: 'Bad', url: 'https://user:pass@mcp.example.com/mcp' })).toThrow();
  });
});
