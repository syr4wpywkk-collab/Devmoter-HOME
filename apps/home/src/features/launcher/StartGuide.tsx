import type { ModuleDefinition } from "@devmoter/module-registry";
import { useI18n } from "../../i18n/I18nProvider.tsx";

const DEVMOTER_SERVICE_MODULES = new Set(["fast", "devagent", "base", "security-agent"]);

/** Modules prepared by the repository's `devmoter` user-service orchestrator today. */
export function usesDevmoterService(moduleId: string): boolean {
  return DEVMOTER_SERVICE_MODULES.has(moduleId);
}

export function StartGuide({ module }: { module: ModuleDefinition }) {
  const { t } = useI18n();
  if (!module.startHint) return null;
  const env = module.health?.urlEnv ?? "";
  return (
    <div className="dm-card dm-start-guide">
      <div className="dm-card-title-row">
        <h2>{t("launcher.guideTitle")}</h2>
        <span className="dm-pill">{t("launcher.manualOnly")}</span>
      </div>
      <p className="dm-muted">{t("launcher.guideIntro")}</p>
      <ol className="dm-start-guide__steps">
        {usesDevmoterService(module.id) ? (
          <li>
            <strong>{t("launcher.guideRecommended")}</strong>
            <p>{t("launcher.guideRecommendedBody")}</p>
            <pre className="dm-code"><code>devmoter{"\n"}devmoter status</code></pre>
          </li>
        ) : null}
        <li>
          <strong>{t("launcher.guideManual")}</strong>
          <p>{t("launcher.guideManualBody")}</p>
          <pre className="dm-code"><code>{`cd ${module.startHint.cwd}\n${module.startHint.command}`}</code></pre>
        </li>
        {module.health ? (
          <li>
            <strong>{t("launcher.guideConnect")}</strong>
            <p>{t("launcher.guideConnectBody", { env })}</p>
            <pre className="dm-code"><code>{`${env}=http://127.0.0.1:<port> npm run start`}</code></pre>
          </li>
        ) : null}
        <li>
          <strong>{t("launcher.guideVerify")}</strong>
          <p>{t("launcher.guideVerifyBody")}</p>
        </li>
      </ol>
    </div>
  );
}
