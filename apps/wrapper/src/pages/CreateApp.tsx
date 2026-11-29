import { useState, type FormEvent } from "react";
import { post, ApiError } from "../api.ts";
import type { Shared } from "../App.tsx";
import type { AppView } from "../types.ts";
import { PageHeader, ErrorText } from "./common.tsx";

const PLATFORMS = [["pwa", "PWA（ブラウザでインストール）"], ["tauri", "Tauri デスクトップ（ソース出力）"], ["electron", "Electron デスクトップ（ソース出力）"], ["android", "Android（APK）"], ["ios", "iOS（Xcode プロジェクト・IPA 設定）"]] as const;
const MODES = [["auto", "自動で判定"], ["simple-wrapper", "Simple Wrapper"], ["enhanced-wrapper", "Enhanced Wrapper（ブックマーク）"], ["api-native", "API Native"]] as const;

export function CreateApp({ refresh, go }: Shared) {
  const [kind, setKind] = useState<"url" | "api">("url");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const f = new FormData(event.currentTarget);
    const body: Record<string, unknown> = {
      name: f.get("name"), requirements: f.get("requirements"), mode: f.get("mode"),
      platforms: f.getAll("platforms"), allowPrivateNetwork: f.get("allowPrivateNetwork") === "on",
      enhancements: f.get("bookmarks") === "on" ? ["bookmarks"] : [],
      allowedOrigins: String(f.get("allowedOrigins") ?? "").split(/\s+/).filter(Boolean),
      ui: { themeColor: f.get("themeColor"), width: Number(f.get("width")), height: Number(f.get("height")), externalLinks: f.get("externalLinks"), downloads: f.get("downloads") }
    };
    if (kind === "url") body.url = f.get("url");
    else {
      body.apiSpecUrl = f.get("apiSpecUrl");
      body.apiBaseUrl = f.get("apiBaseUrl") || null;
      const ref = String(f.get("secretRef") ?? "").trim();
      if (ref) body.apiSecret = { ref, header: f.get("secretHeader") || "Authorization", scheme: f.get("secretScheme") ?? "" };
    }
    setBusy(true);
    setError(null);
    try {
      const created = await post<{ app: AppView }>("/api/apps", body);
      await refresh();
      go("apps", created.app.id);
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="アプリ作成">URL か API 仕様を入力すると、解析・構成評価のうえ Manifest を作ります。承認するまでコードの生成・ビルド・起動は行いません。</PageHeader>
      <form className="form" onSubmit={submit}>
        <fieldset>
          <legend>入力元</legend>
          <div className="segmented" role="radiogroup" aria-label="入力元">
            <label><input type="radio" name="kind" checked={kind === "url"} onChange={() => setKind("url")} /> Web サービスの URL</label>
            <label><input type="radio" name="kind" checked={kind === "api"} onChange={() => setKind("api")} /> API 仕様（OpenAPI）</label>
          </div>
          <label className="field">アプリ名<input name="name" required maxLength={80} placeholder="例: 社内ノート" /></label>
          {kind === "url" ? (
            <label className="field">URL<input name="url" type="url" required placeholder="https://example.com/" /></label>
          ) : (
            <>
              <label className="field">OpenAPI 仕様の URL<input name="apiSpecUrl" type="url" required placeholder="https://api.example.com/openapi.json" /></label>
              <label className="field">API のベース URL（任意。仕様の servers を上書き）<input name="apiBaseUrl" type="url" /></label>
              <div className="row">
                <label className="field">API キーの参照（任意）<input name="secretRef" placeholder="env:ITEMS_API_KEY" pattern="env:[A-Z_][A-Z0-9_]{1,63}" /></label>
                <label className="field">ヘッダー<input name="secretHeader" defaultValue="Authorization" /></label>
                <label className="field">接頭辞<input name="secretScheme" defaultValue="Bearer " /></label>
              </div>
              <p className="hint">キーの値は入力しません。Wrapper を起動する環境変数に置き、ゲートウェイだけが使います。</p>
            </>
          )}
          <label className="field">要件（任意）<textarea name="requirements" rows={3} maxLength={4000} placeholder="例: よく使うページをブックマークしたい" /></label>
        </fieldset>
        <fieldset>
          <legend>生成</legend>
          <label className="field">生成モード<select name="mode" defaultValue="auto">{MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          <div className="checks">{PLATFORMS.map(([v, l]) => <label key={v}><input type="checkbox" name="platforms" value={v} defaultChecked={v === "pwa"} /> {l}</label>)}</div>
          {kind === "url" && <label className="check"><input type="checkbox" name="bookmarks" /> ローカル保存のブックマークを付ける（アプリ専用 SQLite を作成）</label>}
          <label className="field">追加で許可するオリジン（空白区切り・任意）<input name="allowedOrigins" placeholder="https://cdn.example.com" /></label>
        </fieldset>
        <fieldset>
          <legend>見た目と動作</legend>
          <div className="row">
            <label className="field">テーマ色<input name="themeColor" type="color" defaultValue="#191f1c" /></label>
            <label className="field">幅<input name="width" type="number" min={320} max={3840} defaultValue={1200} /></label>
            <label className="field">高さ<input name="height" type="number" min={320} max={2160} defaultValue={800} /></label>
          </div>
          <div className="row">
            <label className="field">外部リンク<select name="externalLinks" defaultValue="open-browser"><option value="open-browser">ブラウザで開く</option><option value="block">開かない</option></select></label>
            <label className="field">ダウンロード<select name="downloads" defaultValue="block"><option value="block">許可しない</option><option value="allow">許可する</option></select></label>
          </div>
          <label className="check"><input type="checkbox" name="allowPrivateNetwork" /> 社内・自宅ネットワーク（私設 IP）の解析を許可する</label>
        </fieldset>
        <ErrorText error={error} />
        <div className="actions"><button type="submit" className="primary" disabled={busy}>{busy ? "解析中…" : "解析して Manifest を作る"}</button></div>
      </form>
    </>
  );
}
