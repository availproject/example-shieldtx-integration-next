import { z } from "zod";

/** `url` is the coordinator root ("" for same origin). */
export type Api = { kind: "partner" | "native"; url: string; withdrawalsUrl?: string };
export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Check `code` for actions such as READ_SESSION_REQUIRED instead of matching the message. */
export class ShieldTxApiError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly status?: number,
    readonly retryable?: boolean,
  ) {
    super(message);
    this.name = "ShieldTxApiError";
  }
}

const problemSchema = z.object({
  error: z.object({ message: z.string(), code: z.string().optional(), retryable: z.boolean().optional() }),
});

/** Authenticated JSON calls to the partner (`/api/shieldtx`) or native (`/v1`) routes. */
export function transport(
  api: Api,
  getToken: () => Promise<string | null>,
  options: { accountId?: string; fetch?: Fetch; userId?: () => string | null | undefined } = {},
) {
  const fetcher: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const partner = api.kind === "partner";
  const withdrawalsBase = api.withdrawalsUrl ?? api.url + "/api/withdrawals";

  // A fresh token on every call; never configure this client with an app secret.
  async function request(url: string, body: unknown, signal: AbortSignal, check: () => void, headers: Record<string, string> = {}) {
    const token = await getToken();
    if (!token) throw new Error("Sign in first");
    const response = await fetcher(url, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(partner && options.accountId ? { "x-shieldtx-account-id": options.accountId } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const problem = problemSchema.safeParse(await response.json().catch(() => null));
      check();
      throw problem.success
        ? new ShieldTxApiError(problem.data.error.message, problem.data.error.code, response.status, problem.data.error.retryable)
        : new ShieldTxApiError(`ShieldTX HTTP ${response.status}`, undefined, response.status);
    }
    return response;
  }

  // Results that arrive after the signed-in user changed belong to someone else.
  function guard() {
    const user = options.userId?.();
    return () => {
      if (options.userId && options.userId() !== user) throw new Error("Account changed during request");
    };
  }

  async function json(url: string, body?: unknown, timeout = 120_000, headers?: Record<string, string>): Promise<unknown> {
    const check = guard();
    const result: unknown = await (await request(url, body, AbortSignal.timeout(timeout), check, headers)).json();
    check();
    return result;
  }

  return {
    partner,
    /** The route for this API: the partner path, or the native one under `/v1`. */
    route: (partnerPath: string, nativePath: string) => api.url + (partner ? "/api/shieldtx" + partnerPath : "/v1" + nativePath),
    json,
    withdrawals: (path: string, body?: unknown) => json(withdrawalsBase + path, body, 60_000),
    /** The raw response, so a stream can be read as it arrives. */
    stream: (url: string, signal: AbortSignal) => request(url, undefined, signal, guard()),
  };
}
