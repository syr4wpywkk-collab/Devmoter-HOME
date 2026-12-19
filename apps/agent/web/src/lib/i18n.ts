import { createContext, useContext } from 'react';

export type Lang = 'ja' | 'en';

const ja = {
  'app.title': 'DevMoter Agent', 'app.home': 'HOME に戻る', 'app.homeUnset': 'HOME の場所が未設定', 'app.mockEngine': 'デモエンジン（モデル未接続）',
  'nav.chat': 'チャット', 'nav.agents': 'エージェント', 'nav.tasks': 'タスク', 'nav.automations': '自動化', 'nav.memory': 'メモリ',
  'nav.skills': 'スキル', 'nav.tools': 'ツール', 'nav.mcp': 'MCP', 'nav.projects': 'プロジェクト', 'nav.models': 'モデル',
  'nav.activity': 'アクティビティ', 'nav.security': 'セキュリティ', 'nav.settings': '設定',
  'status.online': 'エンジン接続中', 'status.demo': 'デモエンジン（実エンジン未接続）', 'status.offline': 'エンジン未接続', 'status.degraded': 'エンジン認証エラー',
  'status.unknown': '状態未取得（サーバー応答なし）',
  'status.notConnected': '未接続', 'status.notConnectedBody': 'この画面はまだエンジンに接続されていません。今後のフェーズで実装予定です。',
  'status.readOnly': '読み取り専用', 'status.planned': '予定',
  'login.title': 'DevMoter Agent にサインイン', 'login.body': 'サーバーのデータフォルダにある access-token の値を入力してください。', 'login.token': 'アクセストークン', 'login.submit': 'サインイン', 'login.error': 'トークンが正しくありません',
  'chat.new': '新しいチャット', 'chat.search': 'セッションを検索', 'chat.empty': 'メッセージを送信して会話を始めましょう。', 'chat.noSessions': 'セッションはまだありません',
  'chat.placeholder': 'メッセージを入力（Enterで送信、Shift+Enterで改行）', 'chat.send': '送信', 'chat.stop': '停止', 'chat.steer': '指示を送る', 'chat.steerHelp': '実行中のエージェントに追加指示を送ります', 'chat.steerAccepted': '追加指示を受け付けました', 'chat.steerRejected': '追加指示は受け付けられませんでした', 'chat.fork': '分岐', 'chat.rename': '名前を変更', 'chat.delete': '削除', 'chat.deleteConfirm': 'このセッションを削除しますか？',
  'chat.regenerate': '再生成', 'chat.edit': '編集して再送信', 'chat.copy': 'コピー', 'chat.attach': 'ファイル添付（エンジン未対応）', 'chat.pause': '一時停止（エンジン未対応）',
  'chat.mode': 'モード', 'chat.model': 'モデル', 'chat.reasoning': '推論', 'chat.reasoningDefault': '既定', 'chat.reasoningUnsupported': 'このモデルは推論設定に未対応',
  'chat.tokens': 'トークン', 'chat.cost': '推定コスト', 'chat.costUnknown': '料金情報なし', 'chat.context': 'コンテキスト', 'chat.contextUnknown': '不明',
  'chat.external': '外部AI', 'chat.externalBlocked': '外部AIへの送信は設定でオフになっています',
  'chat.modelsError': 'モデル一覧を取得できません。', 'chat.modelUnavailable': '利用可能なモデルがありません。',
  'run.running': '実行中', 'run.waiting': '承認待ち', 'run.stopping': '停止中', 'run.completed': '完了', 'run.failed': '失敗', 'run.cancelled': '停止しました',
  'tool.running': '実行中', 'tool.ok': '完了', 'tool.failed': '失敗', 'subagent': 'サブエージェント', 'reasoning.summary': '推論の要約',
  'approval.title': '承認が必要です', 'approval.once': '今回だけ許可', 'approval.session': 'このセッションで許可', 'approval.always': '常に許可', 'approval.deny': '拒否', 'approval.byPolicy': 'ポリシーにより自動拒否',
  'clarify.title': '確認が必要です', 'clarify.placeholder': '回答を入力', 'clarify.submit': '回答する', 'clarify.answered': '回答済み',
  'policy.violation': 'ポリシー違反で停止',
  'mode.chat': 'Chat', 'mode.ask': 'Ask', 'mode.plan': 'Plan', 'mode.research': 'Research', 'mode.review': 'Review', 'mode.agent': 'Agent', 'mode.work': 'Work', 'mode.automation': 'Automation', 'mode.decide': 'Decide',
  'settings.theme': 'テーマ', 'settings.system': 'システム', 'settings.light': 'ライト', 'settings.dark': 'ダーク', 'settings.language': '言語',
  'settings.privacy': 'プライバシー', 'settings.externalAi': '外部AIプロバイダーへの送信を許可', 'settings.externalAiHelp': 'オフの間は、ローカル以外のモデルにプロンプトを送信しません。',
  'settings.telemetry': 'テレメトリ: 無効（送信しません）', 'settings.defaultMode': '既定のモード', 'settings.signOut': 'サインアウト', 'settings.shortcuts': 'キーボードショートカット',
  'models.current': '現在の既定', 'models.local': 'ローカル', 'models.external': '外部', 'models.reasoning': '推論対応', 'models.none': '利用可能なモデルがありません。Hermes でプロバイダーを設定してください。',
  'tools.risk': 'リスク', 'tools.privileged': 'Security Agent の認可が必要', 'tools.products': 'DevMoter 製品アダプター', 'tools.unknown': '未分類（既定で拒否）',
  'security.agent': 'Security Agent', 'security.unavailable': '未接続のため、特権操作はすべて拒否されます（フェイルクローズ）', 'security.available': '接続中', 'security.modes': 'モード別ポリシー', 'security.denials': '最近の拒否',
  'table.scrollHint': '表は必要に応じて左右にスクロールできます。',
  'activity.empty': 'まだアクティビティはありません',
  'tasks.empty': '実行中または最近のタスクはありません', 'tasks.run': '実行', 'tasks.mode': 'モード', 'tasks.status': '状態', 'tasks.started': '開始', 'tasks.tokens': 'トークン', 'tasks.pending': '保留',
  'common.loading': '読み込み中…', 'common.error': 'エラー', 'common.retry': '再試行', 'common.close': '閉じる', 'common.save': '保存', 'common.yes': 'はい', 'common.no': 'いいえ',
  'common.add': '追加', 'common.delete': '削除',
  'projects.name': 'プロジェクト名', 'projects.path': '作業領域の絶対パス', 'projects.empty': 'プロジェクトはまだありません。', 'projects.archived': 'アーカイブ済み',
  'memory.text': '記憶する内容（秘密情報は書かないでください）', 'memory.empty': '記憶はまだありません。',
  'memoryScope.none': 'なし', 'memoryScope.agent': 'エージェント', 'memoryScope.project': 'プロジェクト',
  'mcp.name': 'MCP サーバー名', 'mcp.url': 'サーバー URL', 'mcp.envKeys': '環境変数名（カンマ区切り・値は保存しない）', 'mcp.empty': 'MCP サーバーはまだありません。',
  'mcp.enabled': '有効', 'mcp.disabled': '無効', 'mcp.note': '保存するのは設定だけで、接続確認はまだ行いません。',
  'agents.name': 'エージェント名', 'agents.role': '役割', 'agents.project': 'プロジェクト', 'agents.memoryScope': 'メモリ範囲', 'agents.empty': 'エージェントはまだありません。',
  'role.assistant': 'アシスタント', 'role.coder': 'コーディング', 'role.reviewer': 'レビュー', 'role.researcher': '調査', 'role.planner': '計画',
  'shortcut.newChat': '新しいチャット', 'shortcut.search': 'セッション検索', 'shortcut.stop': '実行を停止', 'shortcut.send': '送信', 'shortcut.sidebar': 'サイドバー切替',
};

type Key = keyof typeof ja;

const en: Record<Key, string> = {
  'app.title': 'DevMoter Agent', 'app.home': 'Back to HOME', 'app.homeUnset': 'HOME location not configured', 'app.mockEngine': 'Demo engine (no model)',
  'nav.chat': 'Chat', 'nav.agents': 'Agents', 'nav.tasks': 'Tasks', 'nav.automations': 'Automations', 'nav.memory': 'Memory',
  'nav.skills': 'Skills', 'nav.tools': 'Tools', 'nav.mcp': 'MCP', 'nav.projects': 'Projects', 'nav.models': 'Models',
  'nav.activity': 'Activity', 'nav.security': 'Security', 'nav.settings': 'Settings',
  'status.online': 'Engine connected', 'status.demo': 'Demo engine (no real engine)', 'status.offline': 'Engine offline', 'status.degraded': 'Engine auth error',
  'status.unknown': 'Status unknown (no server response)',
  'status.notConnected': 'Not connected', 'status.notConnectedBody': 'This screen is not connected to the engine yet. It is planned for a later phase.',
  'status.readOnly': 'Read-only', 'status.planned': 'Planned',
  'login.title': 'Sign in to DevMoter Agent', 'login.body': 'Enter the access-token value from the server data folder.', 'login.token': 'Access token', 'login.submit': 'Sign in', 'login.error': 'Token is not valid',
  'chat.new': 'New chat', 'chat.search': 'Search sessions', 'chat.empty': 'Send a message to start.', 'chat.noSessions': 'No sessions yet',
  'chat.placeholder': 'Message (Enter to send, Shift+Enter for newline)', 'chat.send': 'Send', 'chat.stop': 'Stop', 'chat.steer': 'Steer', 'chat.steerHelp': 'Send guidance to the running agent', 'chat.steerAccepted': 'Steering input accepted', 'chat.steerRejected': 'Steering input was not accepted', 'chat.fork': 'Branch', 'chat.rename': 'Rename', 'chat.delete': 'Delete', 'chat.deleteConfirm': 'Delete this session?',
  'chat.regenerate': 'Regenerate', 'chat.edit': 'Edit and resend', 'chat.copy': 'Copy', 'chat.attach': 'Attach file (engine does not support it)', 'chat.pause': 'Pause (engine does not support it)',
  'chat.mode': 'Mode', 'chat.model': 'Model', 'chat.reasoning': 'Reasoning', 'chat.reasoningDefault': 'Default', 'chat.reasoningUnsupported': 'This model has no reasoning options',
  'chat.tokens': 'Tokens', 'chat.cost': 'Est. cost', 'chat.costUnknown': 'No pricing', 'chat.context': 'Context', 'chat.contextUnknown': 'unknown',
  'chat.external': 'External AI', 'chat.externalBlocked': 'Sending to external AI is turned off in Settings',
  'chat.modelsError': 'The model list could not be loaded.', 'chat.modelUnavailable': 'No models are available.',
  'run.running': 'Running', 'run.waiting': 'Waiting for approval', 'run.stopping': 'Stopping', 'run.completed': 'Done', 'run.failed': 'Failed', 'run.cancelled': 'Stopped',
  'tool.running': 'running', 'tool.ok': 'done', 'tool.failed': 'failed', 'subagent': 'Sub-agent', 'reasoning.summary': 'Reasoning summary',
  'approval.title': 'Approval needed', 'approval.once': 'Allow once', 'approval.session': 'Allow for session', 'approval.always': 'Always allow', 'approval.deny': 'Deny', 'approval.byPolicy': 'Denied by policy',
  'clarify.title': 'Clarification needed', 'clarify.placeholder': 'Type an answer', 'clarify.submit': 'Answer', 'clarify.answered': 'Answered',
  'policy.violation': 'Stopped by policy',
  'mode.chat': 'Chat', 'mode.ask': 'Ask', 'mode.plan': 'Plan', 'mode.research': 'Research', 'mode.review': 'Review', 'mode.agent': 'Agent', 'mode.work': 'Work', 'mode.automation': 'Automation', 'mode.decide': 'Decide',
  'settings.theme': 'Theme', 'settings.system': 'System', 'settings.light': 'Light', 'settings.dark': 'Dark', 'settings.language': 'Language',
  'settings.privacy': 'Privacy', 'settings.externalAi': 'Allow sending prompts to external AI providers', 'settings.externalAiHelp': 'While off, prompts are never sent to non-local models.',
  'settings.telemetry': 'Telemetry: off (nothing is sent)', 'settings.defaultMode': 'Default mode', 'settings.signOut': 'Sign out', 'settings.shortcuts': 'Keyboard shortcuts',
  'models.current': 'Current default', 'models.local': 'Local', 'models.external': 'External', 'models.reasoning': 'Reasoning', 'models.none': 'No models available. Configure a provider in Hermes.',
  'tools.risk': 'Risk', 'tools.privileged': 'Needs Security Agent authorization', 'tools.products': 'DevMoter product adapters', 'tools.unknown': 'Unclassified (denied by default)',
  'security.agent': 'Security Agent', 'security.unavailable': 'Not connected: every privileged action is denied (fail closed)', 'security.available': 'Connected', 'security.modes': 'Mode policies', 'security.denials': 'Recent denials',
  'table.scrollHint': 'Scroll the table horizontally when needed.',
  'activity.empty': 'No activity yet',
  'tasks.empty': 'No active or recent tasks', 'tasks.run': 'Run', 'tasks.mode': 'Mode', 'tasks.status': 'Status', 'tasks.started': 'Started', 'tasks.tokens': 'Tokens', 'tasks.pending': 'Pending',
  'common.loading': 'Loading…', 'common.error': 'Error', 'common.retry': 'Retry', 'common.close': 'Close', 'common.save': 'Save', 'common.yes': 'Yes', 'common.no': 'No',
  'common.add': 'Add', 'common.delete': 'Delete',
  'projects.name': 'Project name', 'projects.path': 'Absolute workspace path', 'projects.empty': 'No projects yet.', 'projects.archived': 'Archived',
  'memory.text': 'What to remember (do not include secrets)', 'memory.empty': 'No memories yet.',
  'memoryScope.none': 'None', 'memoryScope.agent': 'Agent', 'memoryScope.project': 'Project',
  'mcp.name': 'MCP server name', 'mcp.url': 'Server URL', 'mcp.envKeys': 'Environment variable names (comma-separated, no values)', 'mcp.empty': 'No MCP servers yet.',
  'mcp.enabled': 'Enabled', 'mcp.disabled': 'Disabled', 'mcp.note': 'Only the configuration is stored; connection checks are not performed yet.',
  'agents.name': 'Agent name', 'agents.role': 'Role', 'agents.project': 'Project', 'agents.memoryScope': 'Memory scope', 'agents.empty': 'No agents yet.',
  'role.assistant': 'Assistant', 'role.coder': 'Coding', 'role.reviewer': 'Reviewer', 'role.researcher': 'Research', 'role.planner': 'Planner',
  'shortcut.newChat': 'New chat', 'shortcut.search': 'Search sessions', 'shortcut.stop': 'Stop run', 'shortcut.send': 'Send', 'shortcut.sidebar': 'Toggle sidebar',
};

export const DICTS: Record<Lang, Record<Key, string>> = { ja, en };
export type TKey = Key;
export type T = (key: Key) => string;

export function detectLang(): Lang {
  const saved = localStorage.getItem('devmoter.lang');
  if (saved === 'ja' || saved === 'en') return saved;
  return 'ja';
}

export const I18nContext = createContext<{ lang: Lang; t: T; setLang: (l: Lang) => void }>({
  lang: 'ja', t: (k) => ja[k], setLang: () => {},
});
export const useI18n = () => useContext(I18nContext);
