import test from "node:test";
import assert from "node:assert/strict";

import {
  LEGACY_QWEN_SESSION_KEY,
  QWEN_CHAT_LIMIT,
  QWEN_CHATS_DAMAGED_KEY,
  QWEN_CHATS_KEY,
  QWEN_MESSAGE_LIMIT,
  createQwenChat,
  mergeStoredQwenChats,
  readQwenHistory,
  saveQwenChats
} from "../src/qwen-chat-history.mjs";

function createMemoryStorage(initial = {}, { failSetForKeys = new Set(), failGet = false } = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      if (failGet) throw new Error("storage read disabled");
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (failSetForKeys.has(key)) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    _dump() {
      return Object.fromEntries(map.entries());
    }
  };
}

test("saveQwenChats returns false on quota error without erasing previously saved history", () => {
  const existing = {
    version: 1,
    chats: [
      {
        id: "chat-1",
        title: "Existing",
        sessionId: "11111111-1111-4111-8111-111111111111",
        projectId: "proj-1",
        updatedAt: 1000,
        messages: [{ role: "user", text: "hello" }]
      }
    ]
  };
  const storage = createMemoryStorage(
    { [QWEN_CHATS_KEY]: JSON.stringify(existing) },
    { failSetForKeys: new Set([QWEN_CHATS_KEY]) }
  );

  const nextChat = createQwenChat("proj-1", 2000);
  nextChat.messages.push({ role: "user", text: "new message" });

  const ok = saveQwenChats(storage, [existing.chats[0], nextChat]);
  assert.equal(ok, false);

  // Previously saved history remains intact and readable.
  const reloaded = readQwenHistory(storage);
  assert.equal(reloaded.damaged, false);
  assert.equal(reloaded.chats.length, 1);
  assert.equal(reloaded.chats[0].id, "chat-1");
});

test("readQwenHistory preserves damaged raw payload under QWEN_CHATS_DAMAGED_KEY without overwriting prior backup", () => {
  const broken = "{not-valid-json";
  const storage = createMemoryStorage({ [QWEN_CHATS_KEY]: broken });

  const first = readQwenHistory(storage);
  assert.equal(first.damaged, true);
  assert.deepEqual(first.chats, []);
  assert.equal(storage.getItem(QWEN_CHATS_DAMAGED_KEY), broken);

  // Subsequent unreadable payload does not overwrite the first damaged backup.
  storage.setItem(QWEN_CHATS_KEY, JSON.stringify({ version: 1, chats: "not-an-array" }));
  const second = readQwenHistory(storage);
  assert.equal(second.damaged, true);
  assert.equal(storage.getItem(QWEN_CHATS_DAMAGED_KEY), broken);
});

test("readQwenHistory migrates legacy session key once and avoids duplicate sessionId", () => {
  const legacyUuid = "22222222-2222-4222-8222-222222222222";
  const storage = createMemoryStorage({ [LEGACY_QWEN_SESSION_KEY]: legacyUuid });

  const migrated = readQwenHistory(storage);
  assert.equal(migrated.damaged, false);
  assert.equal(migrated.chats.length, 1);
  assert.equal(migrated.chats[0].sessionId, legacyUuid);
  assert.equal(storage.getItem(LEGACY_QWEN_SESSION_KEY), null);

  // If the same sessionId already exists, legacy key is removed without creating a duplicate.
  const storageDup = createMemoryStorage({
    [QWEN_CHATS_KEY]: JSON.stringify({
      version: 1,
      chats: [{ id: "c1", title: "Saved", sessionId: legacyUuid, updatedAt: 500, messages: [] }]
    }),
    [LEGACY_QWEN_SESSION_KEY]: legacyUuid
  });
  const deduped = readQwenHistory(storageDup);
  assert.equal(deduped.chats.length, 1);
  assert.equal(deduped.chats[0].id, "c1");
  assert.equal(storageDup.getItem(LEGACY_QWEN_SESSION_KEY), null);
});

test("saveQwenChats + readQwenHistory round-trip across restart and enforce limits", () => {
  const storage = createMemoryStorage();
  const chats = Array.from({ length: QWEN_CHAT_LIMIT + 5 }, (_, i) => {
    const c = createQwenChat("p", 1000 + i);
    c.messages = Array.from({ length: QWEN_MESSAGE_LIMIT + 10 }, (__, m) => ({
      role: "user",
      text: `msg-${m}`
    }));
    return c;
  });

  assert.equal(saveQwenChats(storage, chats), true);
  const reloaded = readQwenHistory(storage);
  assert.equal(reloaded.damaged, false);
  assert.equal(reloaded.chats.length, QWEN_CHAT_LIMIT);
  assert.equal(reloaded.chats[0].messages.length, QWEN_MESSAGE_LIMIT);

  // Storage read failure degrades gracefully to empty list.
  const brokenStorage = createMemoryStorage({}, { failGet: true });
  const failedRead = readQwenHistory(brokenStorage);
  assert.equal(failedRead.damaged, false);
  assert.deepEqual(failedRead.chats, []);

  // mergeStoredQwenChats keeps newer local unsaved chat.
  const localNewer = { ...reloaded.chats[0], updatedAt: reloaded.chats[0].updatedAt + 100 };
  const merged = mergeStoredQwenChats(reloaded.chats, [localNewer], null);
  assert.equal(merged[0].updatedAt, localNewer.updatedAt);
});
