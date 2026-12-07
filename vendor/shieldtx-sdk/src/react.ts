"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import bs58 from "bs58";
import { z } from "zod";
import { createShieldTx } from "./client";
import { raw } from "./crypto";
import { openShieldTx } from "./popup";
import type { Operation } from "./operation";
import { readTokenSchema, unshieldResultSchema, type Config, type Snapshot } from "./schema";
import { hostedSigner } from "./signer";
import { transport } from "./transport";

export type UseShieldTxOptions = {
  /** The coordinator root, e.g. https://coordinator.shieldtx.xyz. */
  apiUrl: string;
  /** From your Privy session (`usePrivy()`); asked for on every request. */
  getAccessToken: () => Promise<string | null>;
  /** The signed-in Privy user ID; responses for an earlier user are discarded. */
  userId: string | undefined;
  /** Your Privy app ID; refused if the coordinator expects a different requester app. */
  appId?: string;
  /** The user creates and owns their wallets (`setupWallets`) instead of ShieldTX-managed setup. */
  userOwned?: boolean;
};

/**
 * Connects the current partner user to ShieldTX. Root signing happens only in
 * the ShieldTX popup; this page never sees a signature request.
 */
export function useShieldTx({ apiUrl, getAccessToken, userId, appId, userOwned = false }: UseShieldTxOptions) {
  // Keep requests tied to the current user, including while a popup is open.
  const current = useRef({ userId, getAccessToken });
  current.current = { userId, getAccessToken };
  const abort = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const [loaded, setLoaded] = useState<{ userId: string; config: Config; account: Snapshot } | null>(null);
  const [error, setError] = useState("");
  // Sequencer read token for withdrawal history. Memory only; reload asks again.
  const [withdrawalAccess, setWithdrawalAccess] = useState<{ userId: string; token: string } | null>(null);

  // Reads and connection calls need no root, so they use an unsigned client.
  const base = useMemo(() => {
    const options = {
      getToken: () => current.current.getAccessToken(),
      userId: () => current.current.userId,
    };
    return {
      client: createShieldTx({ api: { kind: "partner", url: apiUrl }, ...options }),
      api: transport({ kind: "partner", url: apiUrl }, options.getToken, options),
    };
  }, [apiUrl]);

  // Reload connection and wallet readiness without opening the ShieldTX window.
  async function refresh() {
    const user = current.current.userId;
    if (!user) return null;
    const version = generation.current;
    const [config, account] = await Promise.all([base.client.config(), base.client.account()]);
    if (appId && config.appId !== appId) throw new Error("Frontend and coordinator use different requester apps");
    if (current.current.userId !== user || generation.current !== version) return null;
    const value = { userId: user, config, account };
    setLoaded(value);
    setError("");
    return value;
  }

  // Watch account changes and discard responses from an earlier login.
  useEffect(() => {
    generation.current++;
    abort.current?.abort();
    abort.current = new AbortController();
    setLoaded(null);
    setError("");
    setWithdrawalAccess(null);
    if (!userId) return;
    let cancelled = false;
    const poll = () =>
      void refresh().catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Account unavailable");
      });
    poll();
    const timer = setInterval(poll, 5000);
    return () => {
      generation.current++;
      cancelled = true;
      clearInterval(timer);
      abort.current?.abort();
    };
  }, [userId, base]);
  const active = loaded?.userId === userId ? loaded : null;
  const binding = active?.account.connection;

  // The coordinator supplies the approved login/signing origin.
  function hosted(request: Operation) {
    const user = active?.userId;
    const origin = active?.config.authAppOrigin;
    const signal = abort.current?.signal;
    if (!origin || !signal || !user || current.current.userId !== user) throw new Error("Wait for ShieldTX configuration");
    return openShieldTx({
      origin,
      request,
      getAccessToken: () => current.current.getAccessToken(),
      isCurrent: () => current.current.userId === user,
      signal,
    });
  }

  // Partner calls use this app's JWT; opens, withdrawals and read tokens go through the popup.
  const client = useMemo(
    () =>
      binding && active?.account.nsRoot
        ? createShieldTx({
            api: { kind: "partner", url: apiUrl },
            accountId: binding.accountId,
            getToken: () => current.current.getAccessToken(),
            userId: () => current.current.userId,
            signer: hostedSigner(active.account.nsRoot, hosted),
          })
        : null,
    [apiUrl, userId, binding?.active, binding?.accountId, active?.account.nsRoot, active?.config.authAppOrigin],
  );

  function connection() {
    if (!binding?.active) throw new Error("Connect ShieldTX first");
    return binding.accountId;
  }
  // A popup operation that changes wallets or trades, then a reload.
  async function changeAndRefresh(request: Operation) {
    await hosted(request);
    generation.current++;
    await refresh();
  }

  /** Call from the Connect ShieldTX button. Login and initial wallet setup happen here. */
  async function connect() {
    const user = current.current.userId;
    await hosted({ operation: "connect" });
    if (current.current.userId !== user) throw new Error("Account changed during connection");
    generation.current++;
    const value = await refresh();
    if (!value || value.userId !== user || !value.account.connection?.active || !value.account.nsRoot)
      throw new Error("Connection did not become active");

    // Preserve the setup ID across retries so a lost response cannot create another batch.
    if (!value.account.setupReady && !userOwned) {
      const key = "shieldtx-initial-setup:" + value.account.connection.accountId;
      const requestId = localStorage.getItem(key) ?? crypto.randomUUID();
      localStorage.setItem(key, requestId);
      await base.api.json(base.api.route("/_dangerous/setup", ""), {
        nsAddress: bs58.encode(raw(value.account.nsRoot, 32)),
        requestId,
        walletCount: 2,
      });
      if (current.current.userId !== user) return;
      localStorage.removeItem(key);
      await refresh();
    }
  }

  /** Remember a read token for the user it was signed for. */
  function keepToken(user: string | undefined, token: string) {
    if (user && current.current.userId === user) setWithdrawalAccess({ userId: user, token });
  }

  /** Revoke new backend activity, close pending popups, then reload connection status. */
  async function disconnect() {
    generation.current++;
    setWithdrawalAccess(null);
    await base.client.disconnect();
    generation.current++;
    abort.current?.abort();
    abort.current = new AbortController();
    await refresh();
  }

  // After connect() finishes, use the client returned by the next React render.
  return {
    client,
    error,
    connect,
    disconnect,
    /** Call from a user click: the ShieldTX window creates `walletCount` user-owned wallet pairs. */
    setupWallets: (walletCount: number) => changeAndRefresh({ operation: "setup", accountId: connection(), walletCount }),
    /** Call from a user click: the ShieldTX window returns USDC stuck at a trade's shield. */
    recoverShields: () => changeAndRefresh({ operation: "recover", accountId: connection() }),
    setupReady: !!active?.account.setupReady,
    /** Call from a user click after READ_SESSION_REQUIRED; balance polling never opens a popup. */
    renewReadSession: async () => z.string().parse(await hosted({ operation: "balance", accountId: connection() })),
    /**
     * Call from the Unshield button. The ShieldTX page signs the withdrawal and relays it;
     * funds become claimable on Arbitrum after the next proven batch.
     */
    async unshield(amountUsdc: string, recipient: string) {
      const user = current.current.userId;
      const result = unshieldResultSchema.parse(await hosted({ operation: "unshield", accountId: connection(), amountUsdc, recipient }));
      keepToken(user, result.readToken);
      return result;
    },
    /** Call from a user click: the ShieldTX page signs a read token for withdrawal history. */
    async authorizeWithdrawals() {
      const user = current.current.userId;
      keepToken(user, readTokenSchema.parse(await hosted({ operation: "withdrawals", accountId: connection() })).readToken);
    },
    withdrawalToken: withdrawalAccess?.userId === userId ? (withdrawalAccess?.token ?? null) : null,
    /** Drop an expired withdrawal read token so the UI asks for access again. */
    clearWithdrawalToken: () => setWithdrawalAccess(null),
    canConnect: !!active?.config.authAppOrigin,
    connected: !!binding?.active,
  };
}
