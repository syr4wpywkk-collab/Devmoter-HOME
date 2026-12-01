import type { ModuleDefinition } from "@devmoter/module-registry";
import { SystemOverview } from "../features/overview/SystemOverview.tsx";
import { IntegrationDashboard } from "../features/integration/IntegrationDashboard.tsx";
import { ModuleLauncher } from "../features/launcher/ModuleLauncher.tsx";
import { QuickActions } from "../features/quick-actions/QuickActions.tsx";
import { RecentActivity } from "../features/activity/RecentActivity.tsx";
import { SecurityCenter } from "../features/security/SecurityCenter.tsx";
import type { OverviewState } from "../hooks/useOverview.ts";

export function HomePage({ overview, modules }: { overview: OverviewState; modules: readonly ModuleDefinition[] }) {
  return (
    <>
      <SystemOverview overview={overview} moduleTotal={modules.length} />
      <IntegrationDashboard modules={modules} reports={overview.data?.modules} connection={overview.connection} security={overview.data?.security} />
      <ModuleLauncher modules={modules} reports={overview.data?.modules} connection={overview.connection} />
      <div className="dm-split">
        <QuickActions />
        <SecurityCenter data={overview.data} module={modules.find((m) => m.nav === "security")} compact />
      </div>
      <RecentActivity data={overview.data} modules={modules} connection={overview.connection} />
    </>
  );
}
