import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

async function swift(name) {
  return readFile(new URL("../ios/DevMoter/" + name, import.meta.url), "utf8");
}

test("iOS text that uses custom sizes is tied to Dynamic Type scaling", async () => {
  const [home, terminal, buffer, code, vt] = await Promise.all([
    swift("HomeView.swift"),
    swift("TerminalViews.swift"),
    swift("TerminalBuffer.swift"),
    swift("CodeEditor.swift"),
    swift("VTTerminalView.swift")
  ]);

  assert.match(home, /@ScaledMetric\(relativeTo: \.largeTitle\) private var codeFontSize/);
  assert.doesNotMatch(home, /Font\.system\(size: 44|\.font\(\.system\(size: 44/);
  assert.match(buffer, /UIFontMetrics\(forTextStyle: \.body\)\.scaledFont|metrics\.scaledFont/);
  assert.match(terminal, /@ScaledMetric\(relativeTo: \.body\) private var terminalFontSize/);
  assert.match(terminal, /UIFontMetrics\(forTextStyle: \.body\)\.scaledFont/);
  assert.match(terminal, /adjustsFontForContentSizeCategory = true/);
  assert.match(code, /UIFontMetrics\(forTextStyle: \.body\)\.scaledFont/);
  assert.match(code, /adjustsFontForContentSizeCategory = true/);
  assert.match(vt, /UIFontMetrics\(forTextStyle: \.body\)\.scaledFont/);
});

test("iOS primary touch targets keep at least 44 points in the audited controls", async () => {
  const [terminal, keyboard, server, markdown] = await Promise.all([
    swift("TerminalViews.swift"),
    swift("KeyboardBar.swift"),
    swift("ServerViews.swift"),
    swift("MarkdownView.swift")
  ]);

  assert.match(terminal, /TerminalInputField\(session: session, keyMode: \$keyMode\)\s*\.frame\(minHeight: 44\)/);
  assert.match(keyboard, /stack\.heightAnchor\.constraint\(equalToConstant: 44\)/);
  assert.match(keyboard, /widthAnchor\.constraint\(greaterThanOrEqualToConstant: 44\)/);
  assert.match(keyboard, /\.frame\(minWidth: 44, minHeight: 44\)/);
  assert.match(server, /\.frame\(width: 44, height: 44\)\s*\.contentShape\(Circle\(\)\)/);
  assert.match(markdown, /\.frame\(minWidth: 44, minHeight: 44\)\s*\.accessibilityLabel\("コードをコピー"\)/);
});

test("iOS terminal, code and Markdown controls expose VoiceOver meaning", async () => {
  const [terminal, code, markdown, keyboard] = await Promise.all([
    swift("TerminalViews.swift"),
    swift("CodeEditor.swift"),
    swift("MarkdownView.swift"),
    swift("KeyboardBar.swift")
  ]);

  assert.match(terminal, /accessibilityLabel = "ターミナル出力"/);
  assert.match(terminal, /accessibilityLabel = "ターミナル入力"/);
  assert.match(terminal, /\.accessibilityValue\(visible\.suffix\(3\)/);
  assert.match(code, /accessibilityLabel = editable \? "コード編集" : "コード表示"/);
  assert.match(markdown, /\.accessibilityAddTraits\(\.isHeader\)/);
  assert.match(markdown, /\.accessibilityLabel\("コードをコピー"\)/);
  assert.match(keyboard, /button\.accessibilityLabel = key\.accessibility/);
  assert.match(keyboard, /accessibilityLabel\("スクリーンショットから文字を読み取る"\)/);
});
