import { test, expect, type Page, type Route } from '@playwright/test';

const history = (content: string) => ({ data: [{ id: content, role: 'assistant', content, createdAt: 1 }] });
const sessions = ['A', 'B', 'C'].map((id) => ({ id, title: id, updatedAt: null, createdAt: null, messageCount: null, model: null, parentId: null }));
const status = {
  engine: { engine: 'mock', reachable: true, authenticated: true, capabilities: {} },
  settings: { defaultMode: 'chat', allowExternalAi: false },
};
const runs = (id: string) => ({ data: [{ runId: 'old-run', sessionId: id, status: 'running' }] });
const transcript = (page: Page) => page.locator('.messages');
const choose = (page: Page, id: string) => page.locator('.session').filter({ hasText: new RegExp(`^${id}$`) }).click();

async function mount(page: Page, custom: (path: string, route: Route) => Promise<boolean>) {
  // All API calls are intercepted; no engine, credentials, or provider needed.
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (await custom(path, route)) return;
    if (path === '/api/auth/status') return route.fulfill({ json: { authenticated: true } });
    if (path === '/api/status') return route.fulfill({ json: status });
    if (path === '/api/sessions') return route.fulfill({ json: { data: sessions } });
    if (path === '/api/models') return route.fulfill({ json: { current: {}, models: [] } });
    if (path === '/api/modes' || path === '/api/runs') return route.fulfill({ json: { data: [] } });
    const match = /^\/api\/sessions\/([ABC])\/messages$/.exec(path);
    if (match) return route.fulfill({ json: history(`fresh-${match[1]}`) });
    return route.fulfill({ status: 500, json: { error: { message: 'unexpected mock route' } } });
  });
  await page.goto('/');
  await expect(page.locator('.session')).toHaveCount(3);
}

async function deliver(page: Page, route: Route, json: object, status = 200) {
  const response = page.waitForResponse((r) => r.request() === route.request());
  await route.fulfill({ status, json });
  await (await response).finished();
  // Let the browser process the response and React commit, not a fixed delay.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test('switch clears old transcript immediately and rejects delayed history success', async ({ page }) => {
  const pending: Route[] = [];
  await mount(page, async (path, route) => {
    if (path === '/api/sessions/B/messages') { pending.push(route); return true; }
    return false;
  });
  await choose(page, 'A');
  await expect(transcript(page)).toContainText('fresh-A');
  await choose(page, 'B');
  await expect.poll(() => pending.length).toBe(1);
  await expect(transcript(page)).not.toContainText('fresh-A');
  await choose(page, 'C');
  await expect(transcript(page)).toContainText('fresh-C');
  await deliver(page, pending[0], history('late-B'));
  await expect(transcript(page)).toContainText('fresh-C');
  await expect(transcript(page)).not.toContainText('late-B');
});

test('A -> B -> A discards old A response and old B failure', async ({ page }) => {
  const pendingA: Route[] = [];
  const pendingB: Route[] = [];
  let a = 0;
  await mount(page, async (path, route) => {
    if (path === '/api/sessions/A/messages' && ++a === 1) { pendingA.push(route); return true; }
    if (path === '/api/sessions/B/messages') { pendingB.push(route); return true; }
    return false;
  });
  await choose(page, 'A');
  await expect.poll(() => pendingA.length).toBe(1);
  await choose(page, 'B');
  await expect.poll(() => pendingB.length).toBe(1);
  await choose(page, 'A');
  await expect(transcript(page)).toContainText('fresh-A');
  await deliver(page, pendingA[0], history('old-A'));
  await deliver(page, pendingB[0], { error: { message: 'old-B-failure' } }, 503);
  await expect(transcript(page)).not.toContainText('old-A');
  await expect(page.locator('.banner.error')).toHaveCount(0);
  await expect(transcript(page)).toContainText('fresh-A');
});

test('current history failure leaves no previous session content', async ({ page }) => {
  await mount(page, async (path, route) => {
    if (path === '/api/sessions/B/messages') {
      await route.fulfill({ status: 503, json: { error: { message: 'current-B-failure' } } });
      return true;
    }
    return false;
  });
  await choose(page, 'A');
  await expect(transcript(page)).toContainText('fresh-A');
  await choose(page, 'B');
  await expect(page.locator('.banner.error')).toContainText('current-B-failure');
  await expect(transcript(page)).not.toContainText('fresh-A');
});

for (const failure of [false, true]) {
  test(`old run start ${failure ? 'failure' : 'success'} cannot alter selected session`, async ({ page }) => {
    const pending: Route[] = [];
    let oldStreams = 0;
    await mount(page, async (path, route) => {
      if (path === '/api/runs' && route.request().method() === 'POST') { pending.push(route); return true; }
      if (path === '/api/runs/old-run/events') { oldStreams++; await route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"run.completed","output":"old-run-text"}\n\n' }); return true; }
      return false;
    });
    await choose(page, 'A');
    await expect(transcript(page)).toContainText('fresh-A');
    const input = page.locator('.composer-row textarea');
    await input.fill('A-input');
    await page.locator('.composer-row button.primary').click();
    await expect.poll(() => pending.length).toBe(1);
    await choose(page, 'B');
    await expect(transcript(page)).toContainText('fresh-B');
    await input.fill('B-draft');
    await deliver(page, pending[0], failure ? { error: { message: 'old-run-failed' } } : { runId: 'old-run', sessionId: 'A' }, failure ? 503 : 200);
    await expect(transcript(page)).toContainText('fresh-B');
    await expect(transcript(page)).not.toContainText('A-input');
    await expect(transcript(page)).not.toContainText('old-run-text');
    await expect(input).toHaveValue('B-draft');
    await expect(page.locator('.banner.error')).toHaveCount(0);
    expect(oldStreams).toBe(0);
  });
}

test('completion refresh from first A cannot overwrite second A', async ({ page }) => {
  let a = 0;
  let runReads = 0;
  const pending: Route[] = [];
  await mount(page, async (path, route) => {
    if (path === '/api/runs' && ++runReads === 1) { await route.fulfill({ json: runs('A') }); return true; }
    if (path === '/api/runs/old-run/events') { await route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"run.completed","output":"old-run-text"}\n\n' }); return true; }
    if (path === '/api/sessions/A/messages' && ++a === 2) { pending.push(route); return true; }
    return false;
  });
  await choose(page, 'A');
  await expect.poll(() => pending.length).toBe(1);
  await choose(page, 'B');
  await expect(transcript(page)).toContainText('fresh-B');
  await choose(page, 'A');
  await expect(transcript(page)).toContainText('fresh-A');
  await deliver(page, pending[0], history('old-completion-history'));
  await expect(transcript(page)).toContainText('fresh-A');
  await expect(transcript(page)).not.toContainText('old-completion-history');
});

test('mobile drawer closes without changing draft or stopping an active run', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let stops = 0;
  let pendingStream: Route | undefined;
  await mount(page, async (path, route) => {
    if (path === '/api/runs' && route.request().method() === 'POST') {
      await route.fulfill({ json: { runId: 'old-run', sessionId: 'A' } }); return true;
    }
    if (path === '/api/runs/old-run/events') { pendingStream = route; return true; }
    if (path.endsWith('/stop')) { stops++; await route.fulfill({ json: {} }); return true; }
    return false;
  });
  const toggle = page.locator('.list-toggle');
  await toggle.click();
  await choose(page, 'A');
  await expect(transcript(page)).toContainText('fresh-A');
  const input = page.locator('.composer-row textarea');
  await input.fill('start run');
  await page.locator('.composer-row button.primary').click();
  await expect.poll(() => !!pendingStream).toBe(true);
  await input.fill('preserved draft');
  await toggle.click();
  await expect(page.locator('.session-tools input')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(toggle).toBeFocused();
  await expect(input).toHaveValue('preserved draft');
  await toggle.click();
  await page.locator('.session-close').click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await page.locator('.session-scrim').click({ position: { x: 380, y: 400 } });
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(input).toHaveValue('preserved draft');
  expect(stops).toBe(0);
  await pendingStream?.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"run.completed","output":"done"}\n\n' });
});

test('empty session drawer remains dismissible and desktop list remains available', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await mount(page, async () => false);
  await page.route('**/api/sessions*', route => route.fulfill({ json: { data: [] } }));
  await page.locator('.list-toggle').click();
  await page.locator('.session-tools input').fill('none');
  await expect(page.locator('.session-list .muted')).toBeVisible();
  await page.locator('.session-close').click();
  await expect(page.locator('.session-list')).not.toBeVisible();
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(page.locator('.session-list')).toBeVisible();
  await expect(page.locator('.session-list')).not.toHaveAttribute('inert', '');
});

for (const width of [320, 375, 390, 430]) {
  test(`security tables scroll locally at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await mount(page, async (path, route) => {
      if (path === '/api/modes') { await route.fulfill({ json: { data: [{ id: 'chat', maxRisk: 'low', allowNetwork: false, allowWrite: false, approvalChoices: ['deny', 'ask'], maxDurationSec: 60, maxTotalTokens: 1000, available: true }] } }); return true; }
      if (path === '/api/activity') { await route.fulfill({ json: { data: [{ at: 1, kind: 'policy', decision: 'deny', reason: '拒否理由'.repeat(80) }] } }); return true; }
      return false;
    });
    await page.evaluate(() => { location.hash = '#/security'; });
    const tables = page.locator('.table-wrap');
    await expect(tables).toHaveCount(2);
    await expect.poll(() => tables.evaluateAll(nodes => nodes.every(n => n.scrollWidth > n.clientWidth))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('main')!.scrollWidth <= document.querySelector('main')!.clientWidth)).toBe(true);
    await expect(tables.last()).toHaveAttribute('tabindex', '0');
  });
}
