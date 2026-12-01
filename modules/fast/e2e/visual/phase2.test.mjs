/**
 * Phase 2 Visual Regression E2E Template (#183 / #184)
 *
 * NOTE: This is a template for Playwright-based visual regression checks
 * across desktop, tablet, and mobile viewports. It requires a running
 * DevMoter HOME / FAST server and Playwright browser binaries.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const VIEWPORTS = [
  { name: 'mobile', width: 375, height: 812 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'desktop', width: 1280, height: 800 },
];

const TARGET_URL = process.env.DEVMOTER_E2E_URL;

test(
  'Phase 2 visual regression across viewports (requires DEVMOTER_E2E_URL and Playwright)',
  { skip: !TARGET_URL },
  async () => {
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      for (const vp of VIEWPORTS) {
        const page = await browser.newPage({
          viewport: { width: vp.width, height: vp.height },
        });
        await page.goto(TARGET_URL, { waitUntil: 'networkidle' });
        const hasHorizontalOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth
        );
        assert.equal(
          hasHorizontalOverflow,
          false,
          `Unexpected horizontal overflow at ${vp.name} (${vp.width}x${vp.height})`
        );
        await page.close();
      }
    } finally {
      await browser.close();
    }
  }
);
