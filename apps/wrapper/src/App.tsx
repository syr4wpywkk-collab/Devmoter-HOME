import { useCallback, useEffect, useState } from "react";
import { bootstrap, get, isHomeMounted } from "./api.ts";
import type { Activity, AppView, Boot, Host } from "./types.ts";
import { Overview } from "./pages/Overview.tsx";
import { CreateApp } from "./pages/CreateApp.tsx";
import { Applications } from "./pages/Applications.tsx";
import { Templates } from "./pages/Templates.tsx";
import { Analyzer } from "./pages/Analyzer.tsx";
import { Architecture } from "./pages/Architecture.tsx";
import { Planned, Backend, Databases, Builds, Deployments, ActivityPage, Settings } from "./pages/Lists.tsx";
import { Security } from "./pages/Security.tsx";
import { WRAPPER_NAV_STATUS_LABEL, wrapperNavStatus } from "./nav-status.ts";

const NAV = [
  ["overview", "概要"], ["create", "アプリ作成"], ["apps", "アプリ一覧"], ["templates", "テンプレート"], ["analyzer", "サービス解析"],
  ["architecture", "アーキテクチャ"], ["designer", "デザイナー"], ["backend", "バックエンド"], ["databases", "データベース"],
  ["builds", "ビルド"], ["deployments", "デプロイ"], ["security", "セキュリティ"], ["activity", "アクティビティ"], ["settings", "設定"]
] as const;
export type PageId = (typeof NAV)[number][0];

export interface Shared {
  boot: Boot;
  host: Host;
  apps: AppView[];
  refresh: () => Promise<void>;
  go: (page: PageId, appId?: string) => void;
  selected: string | null;
}

function pageFromHash(): { page: PageId; appId: string | null } {
  const [page, appId] = location.hash.replace(/^#\/?/, "").split("/");
  return { page: (NAV.some(([id]) => id === page) ? page : "overview") as PageId, appId: appId || null };
}

export function App() {
  const [boot, setBoot] = useState<Boot | null>(null);
  const [host, setHost] = useState<Host | null>(null);
  const [apps, setApps] = useState<AppView[]>([]);
  const [route, setRoute] = useState(pageFromHash);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setApps(await get<AppView[]>("/api/apps"));
  }, []);

  useEffect(() => {
    Promise.all([bootstrap<Boot>(), get<Host>("/api/host"), get<AppView[]>("/api/apps")])
      .then(([b, h, a]) => { setBoot(b); setHost(h); setApps(a); })
      .catch((e: Error) => setError(e.message));
    const onHash = () => setRoute(pageFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const go = useCallback((page: PageId, appId?: string) => {
    location.hash = `/${page}${appId ? `/${appId}` : ""}`;
  }, []);

  if (error) return <main className="boot-error"><h1>Wrapper に接続できません</h1><p>{error}</p>{isHomeMounted() && <a href="/">HOME に戻る</a>}</main>;
  if (!boot || !host) return <main className="boot-error" aria-busy="true"><p>読み込み中…</p></main>;
  const shared: Shared = { boot, host, apps, refresh, go, selected: route.appId };
  const attention = apps.filter((a) => a.status === "awaiting-approval" || a.status === "needs-reapproval" || a.status === "quarantined").length;
  const mounted = isHomeMounted();

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-name">DevMoter Wrapper</span>
          <span className="brand-meta">ホスト内で動作</span>
          {isHomeMounted() && <a href="/">← HOME に戻る</a>}
        </div>
        <nav aria-label="Wrapper">
          <ul>
            {NAV.map(([id, label]) => {
              const status = wrapperNavStatus(id, mounted);
              return (
                <li key={id}>
                  <a href={`#/${id}`} aria-current={route.page === id ? "page" : undefined}>
                    <span>{label}</span>
                    <span className="nav-meta">
                      {status !== "available" && <span className={`nav-status nav-status-${status}`}>{WRAPPER_NAV_STATUS_LABEL[status]}</span>}
                      {id === "apps" && attention > 0 && <span className="count" aria-label={`要対応 ${attention} 件`}>{attention}</span>}
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
        </nav>
      </aside>
      <main className="content" id="main">
        {isHomeMounted() && <p className="notice" role="status">遠隔統合版：管理情報と設計プレビューが利用できます。作成・外部解析・生成アプリの起動・変更・配布はホスト上で行ってください。</p>}
        {route.page === "overview" && <Overview {...shared} />}
        {route.page === "create" && (isHomeMounted() ? <Planned title="アプリ作成" phase="遠隔操作未接続" body="ホスト上のWrapperで作成してください。" /> : <CreateApp {...shared} />)}
        {route.page === "apps" && <Applications {...shared} />}
        {route.page === "templates" && <Templates {...shared} />}
        {route.page === "analyzer" && (isHomeMounted() ? <Planned title="サービス解析" phase="遠隔操作未接続" body="ネットワークアクセスを伴う解析はホスト上で行ってください。" /> : <Analyzer />)}
        {route.page === "architecture" && <Architecture {...shared} />}
        {route.page === "designer" && <Planned title="デザイナー" phase="Phase 4" body="ドラッグ&ドロップの画面設計と React / Vue / Svelte への出力は Phase 4 で実装予定です。現在はアプリ作成時に色・ウィンドウサイズ・外部リンク・ダウンロードの扱いを指定できます。" />}
        {route.page === "backend" && <Backend {...shared} />}
        {route.page === "databases" && <Databases {...shared} />}
        {route.page === "builds" && <Builds {...shared} />}
        {route.page === "deployments" && <Deployments {...shared} />}
        {route.page === "security" && <Security {...shared} />}
        {route.page === "activity" && <ActivityPage />}
        {route.page === "settings" && <Settings {...shared} />}
      </main>
    </div>
  );
}

export type { Activity };
