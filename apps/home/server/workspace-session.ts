import type { IncomingMessage } from "node:http";
import { DEVICE_COOKIE, parseCookies, type HomeAuth } from "./home-auth.ts";

type Session = Exclude<Awaited<ReturnType<HomeAuth["check"]>>, string>;

/** Revalidate without refreshing idle expiry. Never treat errors as authorization. */
export async function revalidateHomeSession(auth: Pick<HomeAuth, "check" | "checkWorkspaceSession">, req: IncomingMessage, original: Session): Promise<200 | 401 | 403 | 503> {
  req.headers["x-devmoter-background"] = "1";
  try {
    if (auth.checkWorkspaceSession) {
      const device = parseCookies(req.headers.cookie).get(DEVICE_COOKIE);
      return device ? await auth.checkWorkspaceSession(original, device) : 401;
    }
    const current = await auth.check(req);
    if (current === "none") return 401;
    if (current === "unavailable") return 503;
    return current.id === original.id && current.user === original.user &&
      current.state === "active" && current.current === true &&
      current.thisDevice === true && current.suspicious === false ? 200 : 403;
  } catch { return 503; }
}

/** A bounded, non-overlapping passive recheck for an open stream.
 * The real auth client already has a 3 second request timeout.
 * Not a guarantee of instantaneous revocation or cancellation of upstream work. */
export function watchHomeSession(auth: Pick<HomeAuth, "check" | "checkWorkspaceSession">, req: IncomingMessage, original: Session, controller: AbortController, onDenied: () => void, intervalMs = 1000): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    controller.signal.removeEventListener("abort", stop);
  };
  const schedule = () => {
    if (stopped || controller.signal.aborted) return;
    timer = setTimeout(async () => {
      const result = await revalidateHomeSession(auth, req, original);
      if (stopped || controller.signal.aborted) return;
      if (result !== 200) {
        stop();
        controller.abort();
        onDenied();
      } else schedule();
    }, intervalMs);
    timer.unref?.();
  };
  controller.signal.addEventListener("abort", stop, { once: true });
  schedule();
  return stop;
}
