import test from "node:test";
import assert from "node:assert/strict";
import { createHistoryRetryNotice } from "../src/chat-transcript-actions.mjs";

function createMockDoc() {
  return {
    createElement(tag) {
      const listeners = new Map();
      return {
        tagName: tag.toUpperCase(),
        className: "",
        textContent: "",
        type: "",
        disabled: false,
        dataset: {},
        attributes: {},
        children: [],
        setAttribute(k, v) {
          this.attributes[k] = v;
        },
        append(...nodes) {
          this.children.push(...nodes);
        },
        addEventListener(event, fn) {
          if (!listeners.has(event)) listeners.set(event, []);
          listeners.get(event).push(fn);
        },
        async click() {
          for (const fn of listeners.get("click") || []) {
            await fn();
          }
        },
      };
    },
  };
}

test("createHistoryRetryNotice prevents unhandled rejection, re-enables button on failure, and blocks double clicks", async () => {
  const doc = createMockDoc();
  let calls = 0;
  let rejectFirst;
  let unhandled = false;
  const onUnhandled = () => {
    unhandled = true;
  };
  process.on("unhandledRejection", onUnhandled);

  try {
    const notice = createHistoryRetryNotice(doc, {
      className: "retry-notice",
      message: "Failed to load",
      retryLabel: "Retry",
      onRetry: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise((_, reject) => {
            rejectFirst = reject;
          });
        }
        return Promise.resolve();
      },
    });

    const button = notice.children[1];
    assert.equal(button.disabled, false);

    // Start first retry
    const firstClick = button.click();
    assert.equal(button.disabled, true);
    assert.equal(calls, 1);

    // Second click while in-flight should be ignored
    await button.click();
    assert.equal(calls, 1);

    // Reject first retry
    rejectFirst(new Error("network error"));
    await firstClick;
    await new Promise((r) => setTimeout(r, 0));

    assert.equal(unhandled, false, "should not trigger unhandledRejection");
    assert.equal(button.disabled, false, "button should re-enable after failure");

    // Retry again succeeds
    await button.click();
    assert.equal(calls, 2);
    assert.equal(button.disabled, false);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
