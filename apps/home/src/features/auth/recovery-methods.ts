import type { SecurityRecoveryStatus } from "@devmoter/contracts";
import type { MessageKey } from "../../i18n/messages.ts";

export interface RecoveryStep {
  label: MessageKey;
  command: string;
  due?: boolean;
}

/**
 * What the Authentication Center offers for recovery. Every step runs in the offline
 * recovery tool, never in HOME: HOME sign-in and recovery authority stay separate.
 */
export function recoverySteps(recovery: SecurityRecoveryStatus | null, user: string): RecoveryStep[] {
  const name = /^[A-Za-z0-9._@-]{1,64}$/.test(user) ? user : "NAME";
  const steps: RecoveryStep[] = [];
  if (recovery?.keysActive === 0) {
    steps.push({ label: "auth.recovery.create", command: "devmoter-recovery key init", due: true });
  } else if (recovery) {
    const rotate = recovery.keys.some((k) => k.rotationDue);
    const test = recovery.keys.some((k) => k.testDue);
    steps.push({ label: "auth.recovery.test", command: "devmoter-recovery key test", due: test && !rotate });
    steps.push({ label: "auth.recovery.rotate", command: "devmoter-recovery key rotate", due: rotate });
    steps.push({ label: "auth.recovery.revoke", command: "devmoter-recovery key revoke --id KEY_ID" });
  }
  steps.push({ label: "auth.recovery.reset", command: `devmoter-recovery account reset --user ${name} [--clear-mfa]` });
  return steps;
}
