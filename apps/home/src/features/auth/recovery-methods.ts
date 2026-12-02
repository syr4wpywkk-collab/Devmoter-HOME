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
    steps.push({ label: "auth.recovery.create", command: "devmoter recovery key init", due: true });
  } else if (recovery) {
    const rotate = recovery.keys.some((k) => k.rotationDue);
    // Rotating replaces only the key used to run it; another key can still be due a test.
    const test = recovery.keys.some((k) => k.testDue && !k.rotationDue);
    steps.push({ label: "auth.recovery.test", command: "devmoter recovery key test", due: test });
    steps.push({ label: "auth.recovery.rotate", command: "devmoter recovery key rotate", due: rotate });
    // The CLI refuses to revoke the last key; a spare is what makes losing one recoverable.
    if (recovery.keysActive >= 2) steps.push({ label: "auth.recovery.revoke", command: "devmoter recovery key revoke --id KEY_ID" });
    else steps.push({ label: "auth.recovery.add", command: "devmoter recovery key add" });
  }
  steps.push({ label: "auth.recovery.resetPassword", command: `devmoter recovery account reset --user ${name}` });
  steps.push({ label: "auth.recovery.resetMfa", command: `devmoter recovery account reset --user ${name} --clear-mfa` });
  return steps;
}
