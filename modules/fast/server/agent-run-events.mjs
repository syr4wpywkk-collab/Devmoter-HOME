/**
 * Shared Agent Run event streaming helpers.
 * Decouples Agent Run domain event subscription and access verification from HTTP route handlers.
 */

export const AGENT_RUN_EVENT_TYPES = Object.freeze({
  STATE: "state",
  RUN_UPDATED: "run.updated",
  RUN_COMPLETED: "run.completed",
  RUN_FAILED: "run.failed",
  APPROVAL_REQUESTED: "approval.requested"
});

/**
 * Streams initial state and subsequent Agent Run updates over an SSE session.
 * Fails closed by closing the session if access verification fails.
 *
 * @param {object} params
 * @param {ReturnType<import("./sse-session.mjs").createSseSession>} params.session
 * @param {{ list: () => Promise<unknown>, subscribe?: (cb: (state: unknown) => void) => (() => void) }} params.service
 * @param {() => Promise<boolean> | boolean} [params.verifyAccess]
 * @returns {Promise<() => void>}
 */
export async function createAgentRunEventStream({
  session,
  service,
  verifyAccess = async () => true
} = {}) {
  if (!session || typeof session.send !== "function" || typeof session.close !== "function") {
    throw new Error("A valid SSE session is required");
  }
  if (!service || typeof service.list !== "function") {
    throw new Error("A valid agent run service with list() is required");
  }

  const checkAccess = async () => {
    if (session.isClosed()) return false;
    try {
      const allowed = await verifyAccess();
      if (!allowed) {
        session.close();
        return false;
      }
      return true;
    } catch {
      session.close();
      return false;
    }
  };

  if (!(await checkAccess())) {
    return () => {};
  }

  const initialState = await service.list();
  if (!session.isClosed()) {
    session.send(AGENT_RUN_EVENT_TYPES.STATE, initialState);
  }

  if (typeof service.subscribe !== "function") {
    return () => {};
  }

  const unsubscribe = service.subscribe((state) => {
    void checkAccess().then((allowed) => {
      if (allowed && !session.isClosed()) {
        session.send(AGENT_RUN_EVENT_TYPES.STATE, state);
      }
    });
  });

  if (typeof unsubscribe === "function") {
    session.onClose(unsubscribe);
  }

  return () => {
    if (typeof unsubscribe === "function") {
      unsubscribe();
    }
    session.close();
  };
}
