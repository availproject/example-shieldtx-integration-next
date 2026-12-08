import { z } from "zod";
import { operationSchema, type Operation } from "./operation";
import { acceptedSchema, readTokenSchema, unshieldResultSchema } from "./schema";

export { operationSchema, type Operation };

// Only these messages cross the partner/ShieldTX window boundary.

export const requestSchema = z
  .object({ type: z.literal("shieldtx:init"), requestId: z.uuid(), request: operationSchema })
  .strict();

export const controlSchema = z
  .object({ type: z.enum(["shieldtx:ready", "shieldtx:token-request"]), requestId: z.uuid() })
  .strict();

export const tokenSchema = z
  .object({
    type: z.literal("shieldtx:authorize"),
    requestId: z.uuid(),
    token: z.string().min(1).max(8192),
  })
  .strict();

export const completeSchema = z
  .object({ type: z.literal("shieldtx:complete"), requestId: z.uuid(), result: z.unknown() })
  .strict();

export const failureSchema = z
  .object({
    type: z.literal("shieldtx:error"),
    requestId: z.uuid(),
    message: z.string().min(1).max(300),
  })
  .strict();

// Host side: the partner page.

/** Open from a user action; only the expected window and origin may complete the request. */
export function openShieldTx(options: {
  origin: string;
  request: Operation;
  getAccessToken: () => Promise<string | null>;
  isCurrent: () => boolean;
  signal: AbortSignal;
}): Promise<unknown> {
  const origin = new URL(options.origin).origin;
  if (origin !== options.origin) throw new Error("Configure an exact ShieldTX origin");
  if (options.signal.aborted || !options.isCurrent())
    throw new Error("Sign in again before connecting");
  const requestId = crypto.randomUUID();
  const url = new URL(origin);
  url.searchParams.set("requestId", requestId);
  const popup = window.open(url.toString(), "shieldtx-" + requestId, "popup,width=520,height=740");
  if (!popup) throw new Error("Allow the ShieldTX popup and try again");
  return new Promise((resolve, reject) => {
    let initialized = false,
      finished = false,
      handingOff = false;
    const finish = (error?: Error, value?: unknown) => {
      if (finished) return;
      finished = true;
      window.removeEventListener("message", receive);
      options.signal.removeEventListener("abort", abort);
      clearInterval(closed);
      clearTimeout(timeout);
      popup.close();
      if (error) reject(error);
      else resolve(value);
    };
    const abort = () => finish(new Error("Account changed or connection cancelled"));

    // Check origin, window identity and the request ID before accepting any message.
    const receive = (event: MessageEvent<unknown>) => {
      if (event.origin !== origin || event.source !== popup || !options.isCurrent()) return;
      const control = controlSchema.safeParse(event.data);
      if (control.success && control.data.requestId === requestId) {
        if (control.data.type === "shieldtx:ready") {
          if (!initialized) {
            initialized = true;
            popup.postMessage(
              { type: "shieldtx:init", requestId, request: options.request },
              origin,
            );
          }
        } else if (initialized && options.request.operation === "connect" && !handingOff) {
          handingOff = true;
          // The ShieldTX page requests this only after the user approves the connection.
          void options
            .getAccessToken()
            .then((token) => {
              if (finished) return;
              if (!token || !options.isCurrent() || options.signal.aborted)
                throw new Error("Sign in again before connecting");
              popup.postMessage({ type: "shieldtx:authorize", requestId, token }, origin);
            })
            .catch(() => finish(new Error("Could not authorize the current partner session")))
            .finally(() => {
              handingOff = false;
            });
        }
        return;
      }
      const failure = failureSchema.safeParse(event.data);
      if (failure.success && failure.data.requestId === requestId) {
        finish(new Error(failure.data.message));
        return;
      }
      const complete = completeSchema.safeParse(event.data);
      if (!initialized || !complete.success || complete.data.requestId !== requestId) return;
      const value = complete.data.result;
      const operation = options.request.operation;
      const result =
        operation === "connect"
          ? z.null().safeParse(value)
          : operation === "balance"
            ? z
                .string()
                .regex(/^\d+(?:\.\d+)?$/)
                .safeParse(value)
            : operation === "open"
              ? acceptedSchema.safeParse(value)
              : operation === "unshield"
                ? unshieldResultSchema.safeParse(value)
                : operation === "setup"
                  ? z.object({ walletPairs: z.int() }).safeParse(value)
                  : operation === "recover"
                    ? z.object({ tradeIds: z.array(z.uuid()) }).safeParse(value)
                    : readTokenSchema.safeParse(value);
      if (!result.success) {
        finish(new Error("Invalid ShieldTX response"));
        return;
      }
      finish(undefined, result.data);
    };

    // Clean up on completion, account change, timeout or a manually closed popup.
    const closed = setInterval(() => {
      if (popup.closed) finish(new Error("ShieldTX popup closed before completion"));
    }, 500);
    const timeout = setTimeout(
      () => finish(new Error("ShieldTX approval timed out; try again")),
      10 * 60 * 1000,
    );
    options.signal.addEventListener("abort", abort, { once: true });
    window.addEventListener("message", receive);
  });
}

// Popup side: the ShieldTX auth app.

const failureMessage = (error: unknown) => (error instanceof Error && error.message ? error.message : "ShieldTX operation failed").slice(0, 300);

/**
 * Serve the one request this popup was opened for. `onRequest` shows it to the
 * user; nothing runs until the user approves, and `connect` then asks the
 * partner page for its requester token.
 */
export function serveShieldTx(options: { partnerOrigin: string; onRequest: (operation: Operation) => void }) {
  const parent: Window | null = window.opener;
  const requestId = z.uuid().safeParse(new URLSearchParams(window.location.search).get("requestId"));
  if (!parent || !requestId.success) throw new Error("Open ShieldTX from the partner app");
  if (new URL(options.partnerOrigin).origin !== options.partnerOrigin) throw new Error("Configure an exact partner origin");
  const id = requestId.data;
  const origin = options.partnerOrigin;
  let request: Operation | null = null;
  let running = false;
  let settled = false;
  let tokenWaiter: ((token: string) => void) | null = null;
  const send = (type: string, fields: object = {}) => parent.postMessage({ type, requestId: id, ...fields }, origin);

  // Check origin, window identity and the request ID before accepting any message.
  const receive = (event: MessageEvent<unknown>) => {
    if (event.origin !== origin || event.source !== parent) return;
    const init = requestSchema.safeParse(event.data);
    if (init.success && init.data.requestId === id) {
      if (!request) {
        request = init.data.request;
        options.onRequest(request);
      }
      return;
    }
    const authorization = tokenSchema.safeParse(event.data);
    if (authorization.success && authorization.data.requestId === id && tokenWaiter) {
      const resolve = tokenWaiter;
      tokenWaiter = null;
      resolve(authorization.data.token);
    }
  };
  const announce = () => {
    if (!request) send("shieldtx:ready");
  };
  announce();
  const timer = setInterval(announce, 500);
  window.addEventListener("message", receive);

  return {
    /** Run the request after the user approves it; the result or a bounded error goes to the partner page. */
    async approve(handler: (operation: Operation, requesterToken?: string) => Promise<unknown>) {
      if (!request || running || settled) throw new Error("No pending ShieldTX request");
      running = true;
      try {
        // The requester token stays in this call, never in state or storage.
        const token =
          request.operation === "connect"
            ? await new Promise<string>((resolve) => {
                tokenWaiter = resolve;
                send("shieldtx:token-request");
              })
            : undefined;
        const result = await handler(request, token);
        settled = true;
        send("shieldtx:complete", { result });
        return result;
      } catch (error) {
        settled = true;
        send("shieldtx:error", { message: failureMessage(error) });
        throw error;
      } finally {
        running = false;
      }
    },
    /** Tell the partner page the user cancelled or the session changed. */
    cancel(message = "ShieldTX approval cancelled") {
      settled = true;
      send("shieldtx:error", { message: failureMessage(new Error(message)) });
    },
    stop() {
      clearInterval(timer);
      window.removeEventListener("message", receive);
    },
  };
}
