import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { launchWebKit } from "./launch-webkit.mjs";

test("empty Office fills a 1280x800 viewport and cannot edit or generate without AI", async t => {
  const browser = await launchWebKit();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const mutations = [];
  const origin = "http://127.0.0.1:4173";
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() !== "GET") {
      mutations.push(request.method() + " " + url.pathname);
      return route.abort();
    }
    if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html><html><body></body></html>" });
    if (url.pathname === "/api/office/documents") return route.fulfill({ json: [] });
    if (url.pathname === "/api/tools-ai/context") return route.fulfill({ json: { projects: [], providers: [] } });
    return route.abort();
  });
  const compiled = await build({
    entryPoints: [fileURLToPath(new URL("../src/office.ts", import.meta.url))],
    bundle: true, write: false, format: "iife", globalName: "OfficeFixture",
    platform: "browser", target: "es2022", loader: { ".css": "empty" }
  });
  await page.goto(origin);
  await page.addStyleTag({ content: await readFile(new URL("../src/office.css", import.meta.url), "utf8") });
  await page.addScriptTag({ content: compiled.outputFiles[0].text });
  await page.evaluate(() => globalThis.OfficeFixture.openOffice());
  await page.locator("[data-ai-unconfigured]").waitFor({ state: "visible" });
  assert.equal(await page.locator("[data-create-ai]").isDisabled(), true);
  assert.equal(await page.locator("[data-toolbar]").isHidden(), true);
  const geometry = await page.evaluate(() => {
    const dialog = document.querySelector(".dm-office");
    const layout = document.querySelector(".office-layout");
    const scroll = document.querySelector(".office-scroll");
    return {
      viewport: innerHeight,
      dialogBottom: dialog.getBoundingClientRect().bottom,
      layoutBottom: layout.getBoundingClientRect().bottom,
      scrollBottom: scroll.getBoundingClientRect().bottom,
      toolDisabled: [...document.querySelectorAll("[data-tool]")].every(tool => tool.disabled)
    };
  });
  assert.ok(geometry.toolDisabled);
  assert.ok(Math.abs(geometry.dialogBottom - geometry.viewport) <= 1);
  assert.ok(Math.abs(geometry.layoutBottom - geometry.dialogBottom) <= 1);
  assert.ok(Math.abs(geometry.scrollBottom - geometry.dialogBottom) <= 1);
  assert.deepEqual(mutations, []);
});
