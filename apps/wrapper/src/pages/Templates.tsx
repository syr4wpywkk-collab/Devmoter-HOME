import { useEffect, useState } from "react";
import { get } from "../api.ts";
import type { Shared } from "../App.tsx";
import { PageHeader } from "./common.tsx";

interface Template { id: string; name: string; description: string; mode: string; platforms: string[]; permissions: string[]; dependencies: string[]; license: string; security: string[]; version: string; status: "available" | "planned" }

export function Templates(_: Shared) {
  const [items, setItems] = useState<Template[]>([]);
  useEffect(() => { get<Template[]>("/api/templates").then(setItems); }, []);
  return (
    <>
      <PageHeader title="テンプレート">組み込みテンプレートです。外部の Marketplace からの取得はしません。予定のものは選択できません。</PageHeader>
      <table>
        <thead><tr><th scope="col">名前</th><th scope="col">モード</th><th scope="col">出力</th><th scope="col">権限</th><th scope="col">依存・ライセンス</th><th scope="col">状態</th></tr></thead>
        <tbody>{items.map((t) => (
          <tr key={t.id} className={t.status === "planned" ? "dim" : undefined}>
            <td><strong>{t.name}</strong><div className="muted">{t.description}</div></td>
            <td>{t.mode}</td>
            <td>{t.platforms.join(" / ")}</td>
            <td>{t.permissions.join("、") || "なし"}</td>
            <td>{t.dependencies.join("、") || "なし"}<div className="muted">{t.license}</div></td>
            <td className="nowrap">{t.status === "available" ? "利用可能" : "予定"}</td>
          </tr>
        ))}</tbody>
      </table>
    </>
  );
}
