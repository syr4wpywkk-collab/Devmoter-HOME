import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const manifest = await readFile(new URL("../android/AndroidManifest.xml", import.meta.url), "utf8");
const java = async name => readFile(new URL(`../android/src/app/devmoter/fast/${name}.java`, import.meta.url), "utf8");

function activityTag(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tag = manifest.match(new RegExp(`<activity\\s+[^>]*android:name="\\.${escaped}"[^>]*>`))?.[0];
  assert.ok(tag, `${name} must be declared in AndroidManifest.xml`);
  return tag;
}

function attribute(tag, name) {
  return tag.match(new RegExp(`android:${name}="([^"]+)"`))?.[1] || "";
}

function flags(tag) {
  return new Set(attribute(tag, "configChanges").split("|").filter(Boolean));
}

function method(source, name) {
  const start = source.indexOf(`void ${name}(`);
  assert.notEqual(start, -1, `${name} must exist`);
  const end = source.indexOf("\n    private ", start + 1);
  return source.slice(start, end === -1 ? source.length : end);
}

test("stateful Android screens handle rotation in place instead of losing their live state", () => {
  const required = ["orientation", "screenSize", "screenLayout", "smallestScreenSize", "keyboardHidden", "keyboard"];
  for (const name of ["MainActivity", "ServerActivity", "ChatActivity", "FilesActivity", "CodeActivity", "TerminalActivity"]) {
    const actual = flags(activityTag(name));
    for (const flag of required) assert.equal(actual.has(flag), true, `${name} must keep ${flag} changes in-place`);
  }
  assert.equal(attribute(activityTag("QrScannerActivity"), "screenOrientation"), "portrait", "the camera preview intentionally stays portrait");
});

test("the server screen still saves and restores its selected tab if Android recreates it", async () => {
  const server = await java("ServerActivity");
  assert.match(server, /tab = saved == null \? 0 : saved\.getInt\("tab", 0\);/);
  const save = method(server, "onSaveInstanceState");
  assert.match(save, /super\.onSaveInstanceState\(out\);/);
  assert.match(save, /out\.putInt\("tab", tab\);/);
});

test("detail screens keep an explicit up action and server home navigation unwinds deliberately", async () => {
  const screen = await java("Screen");
  assert.match(screen, /Ui\.link\(this, "‹ 戻る", v -> finish\(\)\)/, "the visible up action must use the same finish semantics as system back");
  assert.match(screen, /FLAG_ACTIVITY_CLEAR_TOP \| Intent\.FLAG_ACTIVITY_SINGLE_TOP/);
  assert.match(screen, /void goHome\(\) [\s\S]*?finish\(\);/);

  for (const name of ["ChatActivity", "FilesActivity", "CodeActivity", "TerminalActivity"]) {
    assert.match(await java(name), /scaffold\([^;]+, true\);/, `${name} must expose the up action`);
  }
  const server = await java("ServerActivity");
  assert.match(server, /scaffold\(profile\.name, false\);/);
  assert.match(server, /action\("ホーム", v -> goHome\(\)\)/);
});

test("switching chat sessions finishes the replaced activity so back cannot resurrect a stale transcript", async () => {
  const chat = await java("ChatActivity");
  const switching = method(chat, "switchTo");
  assert.match(switching, /startActivity\(open\(ChatActivity\.class\)/);
  assert.match(switching, /finish\(\);/);
});

test("resume and pause stop duplicate polling while restoring live updates when screens return", async () => {
  const screen = await java("Screen");
  assert.match(screen, /protected void onResume\(\)[\s\S]*?Net\.MAIN\.post\(watcher\);/);
  assert.match(screen, /protected void onPause\(\)[\s\S]*?Net\.MAIN\.removeCallbacks\(watcher\);/);

  const chat = await java("ChatActivity");
  assert.match(chat, /protected void onResume\(\)[\s\S]*?refresh\(\);/);
  assert.match(chat, /protected void onPause\(\)[\s\S]*?Net\.MAIN\.removeCallbacks\(poll\);/);

  const server = await java("ServerActivity");
  assert.match(server, /protected void onResume\(\)[\s\S]*?reload\(\);/);
  assert.match(server, /protected void onPause\(\)[\s\S]*?Net\.MAIN\.removeCallbacks\(agentPoll\);/);
});

test("terminal resume uses the sequence cursor and only explicit destruction closes the shell", async () => {
  const terminal = await java("TerminalActivity");
  assert.match(terminal, /private volatile long lastSeq;/);
  assert.match(terminal, /\/socket\?after=" \+ lastSeq/);
  assert.match(terminal, /if \(seq <= lastSeq\) return;/);
  const destroy = method(terminal, "onDestroy");
  assert.match(destroy, /stopped = true;/);
  assert.match(destroy, /ws\.close\(\);/);
  assert.match(destroy, /worker\.interrupt\(\);/);
  assert.match(destroy, /if \(!persistent && api != null\)[\s\S]*?api\.delete\(base, headers\)/, "persistent tmux sessions must survive leaving the screen");
});

test("file browser restoration derives its location from the activity intent rather than transient memory", async () => {
  const files = await java("FilesActivity");
  assert.match(files, /project = getIntent\(\)\.getStringExtra\("project"\);/);
  assert.match(files, /path = getIntent\(\)\.getStringExtra\("path"\);/);
  assert.match(files, /if \(path == null\) path = "";/);
  assert.match(files, /endpoint = "\/api\/projects\/" \+ Net\.pathSegment\(project\) \+ "\/files\?path=" \+ Net\.query\(path\);/);
});

test("QR scanner close shares back semantics and pause or destruction releases camera resources", async () => {
  const scanner = await java("QrScannerActivity");
  assert.match(scanner, /close\.setOnClickListener\(v -> finish\(\)\)/);
  assert.match(scanner, /if \(!resumed \|\| !ready \|\| done \|\| camera != null/, "resume must not open a duplicate camera");
  const pause = method(scanner, "onPause");
  assert.match(pause, /resumed = false;/);
  assert.match(pause, /stopCamera\(\);/);
  const destroy = method(scanner, "onDestroy");
  assert.match(destroy, /executor\.shutdownNow\(\);/);
});

test("leaving the home screen during pairing cancels the polling loop instead of resuming it later", async () => {
  const main = await java("MainActivity");
  assert.match(main, /while \(!pairingCancelled && System\.currentTimeMillis\(\) < link\.expiresAt\)/);
  assert.match(main, /if \(pairingCancelled\) return;/);
  const destroy = method(main, "onDestroy");
  assert.match(destroy, /pairingCancelled = true;/);
  assert.match(destroy, /pairing\.dismiss\(\);/);
});
