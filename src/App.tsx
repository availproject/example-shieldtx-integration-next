"use client";

import { MarketPicker } from "./MarketPicker";
import type { MarketDetail } from "./markets";
import { useCallback, useEffect, useRef, useState } from "react";
import { usePrivy, useWallets } from "@privy-io/react-auth";
import bs58 from "bs58";
import { raw, ShieldTxApiError, type Config, type Order, type Snapshot, type Withdrawal } from "@avail-project/shieldtx-sdk";
import { useShieldTx } from "@avail-project/shieldtx-sdk/react";
import { formatUnits } from "viem";

// The coordinator root; older env files configure the partner API path.
const apiUrl = (process.env.NEXT_PUBLIC_SHIELDTX_API_URL ?? "http://localhost:4102").replace(/\/api\/shieldtx$/, "");

const short = (s: string) => s.slice(0, 7) + "…" + s.slice(-5);

// Every coordinator GET a partner token can reach; `{…}` parts are filled in by hand.
const getRoutes = [
  "/health",
  "/v1/maintenance",
  "/api/shieldtx/config",
  "/api/shieldtx/account",
  "/api/shieldtx/balance",
  "/api/shieldtx/orders/{clientOrderId}",
  "/api/shieldtx/stream",
  "/api/withdrawals/proof?batchNumber={batch}&indexInBatch={index}",
];

const phaseLabel: Record<Withdrawal["phase"], string> = {
  enqueued: "Queued for proving",
  proved: "Proved · awaiting L1 batch",
  claimable: "Ready to claim",
  claimed: "Claimed",
};

/** Working UI wiring for connection, automatic balances, deposits, trading and withdrawals. */
export function App({ userOwned = false }: { userOwned?: boolean }) {
  const { ready, authenticated, login, logout, connectWallet, user, getAccessToken } = usePrivy();
  const currentUser = useRef(user?.id);
  currentUser.current = user?.id;
  const { wallets } = useWallets();
  const {
    client,
    error: rootError,
    connect,
    disconnect,
    setupWallets,
    recoverShields,
    setupReady,
    renewReadSession,
    unshield,
    authorizeWithdrawals,
    withdrawalToken,
    clearWithdrawalToken,
    canConnect,
    connected,
  } = useShieldTx({ apiUrl, getAccessToken, userId: user?.id, appId: process.env.NEXT_PUBLIC_PRIVY_APP_ID, userOwned });
  const [config, setConfig] = useState<Config | null>(null);
  const [account, setAccount] = useState<Snapshot | null>(null);
  const [balance, setBalance] = useState("—");
  const [balanceError, setBalanceError] = useState("");
  const [renewalRequired, setRenewalRequired] = useState(false);
  const [busy, setBusy] = useState(false);
  // The open trade's TP/SL or leverage, or a resting entry's limit price, being edited inline; "tpsl" moves both, `value` is the TP and `sl` the SL.
  const [edit, setEdit] = useState<{ tradeId: string; field: "tp" | "sl" | "tpsl" | "leverage" | "entryPx"; value: string; sl?: string } | null>(null);
  const [message, setMessage] = useState("");
  const [pollError, setPollError] = useState("");
  const [deposit, setDeposit] = useState("20");
  const [walletAddress, setWalletAddress] = useState("");
  const [estimate, setEstimate] = useState("—");
  const [withdrawAmount, setWithdrawAmount] = useState("10");
  const [withdrawRecipient, setWithdrawRecipient] = useState("");
  const [withdrawals, setWithdrawals] = useState<Withdrawal[] | null>(null);
  const [withdrawalsError, setWithdrawalsError] = useState("");
  const [getPath, setGetPath] = useState("/health");
  const [getOutput, setGetOutput] = useState("");
  const getAbort = useRef<AbortController | null>(null);
  const pending = useRef<Order | null>(null);

  // Prints the response as it arrives, so a stream shows each event until Stop.
  async function sendGet() {
    if (!client) return;
    getAbort.current?.abort();
    const abort = (getAbort.current = new AbortController());
    setGetOutput("…");
    try {
      const response = await client.get(getPath, abort.signal);
      const reader = response.body?.getReader();
      const decoder = new TextDecoder();
      let body = "";
      for (;;) {
        const chunk = reader && (await reader.read());
        if (!chunk || chunk.done) break;
        body += decoder.decode(chunk.value, { stream: true });
        setGetOutput(`HTTP ${response.status}\n${body}`);
      }
      let pretty = body;
      try {
        pretty = JSON.stringify(JSON.parse(body), null, 2);
      } catch {}
      setGetOutput(`HTTP ${response.status}\n${pretty}`);
    } catch (error) {
      if (!abort.signal.aborted) setGetOutput(error instanceof Error ? error.message : String(error));
    }
  }
  const [order, setOrder] = useState<Omit<Order, "clientOrderId">>({
    pair: "ETH-USD",
    direction: "long",
    marginUsdc: "5",
    leverage: 2,
  });

  const [market, setMarket] = useState<MarketDetail>();
  const selectMarket = useCallback((pair: string, detail?: MarketDetail) => {
    setMarket(detail);
    // Prices and margin modes belong to one market. Never carry them to another.
    setOrder(previous => ({
      pair, marginUsdc: previous.marginUsdc, direction: previous.direction,
      leverage: Math.min(previous.leverage, detail?.maxLeverage ?? 100),
    }));
  }, []);
  const marketReady = !!order.pair && (!order.pair.includes(":") || market?.pair === order.pair);

  // Refresh once after an action; ignore results if the user changed while it was running.
  async function refresh() {
    const did = currentUser.current;
    if (client) {
      const snapshot = await client.account();
      if (currentUser.current === did) setAccount(snapshot);
    }
  }
  useEffect(() => {
    setBusy(false);
    setMessage("");
    pending.current = null;
  }, [user?.id]);

  // Wallet and trade status can be polled without asking the user to sign.
  useEffect(() => {
    setConfig(null);
    setAccount(null);
    setBalance("—");
    setPollError("");
    pending.current = null;
    if (!client) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const [cfg, snapshot] = await Promise.all([client.config(), client.account()]);
        if (!cancelled) {
          if (cfg.appId !== process.env.NEXT_PUBLIC_PRIVY_APP_ID)
            throw new Error("Frontend and backend use different Privy apps");
          setConfig(cfg);
          setAccount(snapshot);
          setPollError("");
        }
      } catch (e) {
        if (!cancelled) setPollError(e instanceof Error ? e.message : "Status unavailable");
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [client]);

  // Keep balances current silently. An expired read session gets a separate renewal button.
  useEffect(() => {
    setBalance("—");
    setBalanceError("");
    setRenewalRequired(false);
    if (!client || !connected) return;
    let cancelled = false,
      reading = false;
    const poll = async () => {
      if (reading) return;
      reading = true;
      try {
        const value = await client.balance();
        if (!cancelled) {
          setBalance(value);
          setBalanceError("");
          setRenewalRequired(false);
        }
      } catch (error) {
        if (!cancelled) {
          setBalance("—");
          setBalanceError(error instanceof Error ? error.message : "Balance unavailable");
          setRenewalRequired(
            error instanceof ShieldTxApiError && error.code === "READ_SESSION_REQUIRED",
          );
        }
      } finally {
        reading = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [client, connected]);

  // Withdrawal progress needs a read token from the ShieldTX page; polling never signs.
  useEffect(() => {
    setWithdrawals(null);
    setWithdrawalsError("");
    if (!client || !withdrawalToken) return;
    let cancelled = false,
      reading = false;
    const poll = async () => {
      if (reading) return;
      reading = true;
      try {
        const list = await client.withdrawals(withdrawalToken);
        if (!cancelled) {
          setWithdrawals(list);
          setWithdrawalsError("");
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ShieldTxApiError && error.code === "READ_TOKEN_REJECTED") {
          clearWithdrawalToken();
          setWithdrawalsError("Withdrawal access expired; allow it again to see progress");
        } else setWithdrawalsError(error instanceof Error ? error.message : "Withdrawals unavailable");
      } finally {
        reading = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 15000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [client, withdrawalToken]);

  // Update the funding estimate as the order form changes; this does not sign or submit.
  useEffect(() => {
    if (!client || !order.pair) { setEstimate("—"); return; }
    let cancelled = false;
    void client
      .estimate({ ...order, clientOrderId: crypto.randomUUID() })
      .then((x) => {
        if (!cancelled) setEstimate(x);
      })
      .catch(() => {
        if (!cancelled) setEstimate("—");
      });
    return () => {
      cancelled = true;
    };
  }, [client, order]);

  // Calling action() immediately preserves the click gesture needed to open the approval window.
  async function run(action: () => Promise<unknown>, success: string) {
    const did = currentUser.current;
    setBusy(true);
    setMessage("");
    try {
      await action();
      if (currentUser.current === did) {
        setMessage(success);
        await refresh();
      }
    } catch (e) {
      if (currentUser.current === did)
        setMessage(e instanceof Error ? e.message : "Operation failed");
    } finally {
      if (currentUser.current === did) setBusy(false);
    }
  }
  const available =
    account?.wallets.filter(
      (w) => !w.relay && w.status === "available" && w.revocationState === "active",
    ).length ?? 0;
  const ethereum = wallets.find((w) => w.address === walletAddress) ?? wallets[0];
  const recipient = withdrawRecipient || ethereum?.address || "";
  return (
    <div className="shell">
      <header>
        <div>
          <strong>
            STRATIUM<span className="accent"> / </span>SHIELDTX
          </strong>
          <span className="badge">INTEGRATION POC</span>
        </div>
        <button disabled={!ready || busy} onClick={() => (authenticated ? void logout() : login())}>
          {authenticated ? "Sign out" : "Connect with Privy"}
        </button>
      </header>
      <div className="layout">
        <aside>
          <span className="eyebrow">PRIVATE EXECUTION</span>
          <h1>
            Trade normally.
            <br />
            Shield the flow.
          </h1>
          <p className="muted">
            Your Privy account. User-signed funding. Rust-coordinated execution.
          </p>
          <button
            disabled={!authenticated || !canConnect || busy}
            onClick={() =>
              void run(
                connected ? disconnect : connect,
                connected
                  ? "ShieldTX connection revoked; new activity blocked"
                  : userOwned
                    ? "ShieldTX connected; set up your wallets next"
                    : "ShieldTX connected and initial wallets ready",
              )
            }
          >
            {connected ? "Disconnect ShieldTX" : "Connect ShieldTX"}
          </button>
          {userOwned && connected && (
            <button
              disabled={busy}
              onClick={() => void run(() => setupWallets(2), "Your wallets are ready")}
            >
              {setupReady ? "Add 2 wallet pairs" : "Set up my wallets"}
            </button>
          )}
          {userOwned && connected && setupReady && (
            <button disabled={busy} onClick={() => void run(recoverShields, "Stuck withdrawals are returning")}>
              Recover stuck withdrawals
            </button>
          )}
          <a className="muted" href={userOwned ? "/" : "/user-owned"}>
            {userOwned ? "Use ShieldTX-managed setup" : "Try user-owned setup"}
          </a>
          <div className="metric">
            <span>Network</span>
            <strong>
              {config ? (config.isTestnet ? "TESTNET" : "MAINNET · REAL FUNDS") : "Not connected"}
            </strong>
          </div>
          <div className="metric">
            <span>Shielded USDC</span>
            <strong>{balance}</strong>
          </div>
          {balanceError && (
            <p role="status" className="muted small">
              {balanceError}
            </p>
          )}
          {renewalRequired && (
            <button
              disabled={!connected || busy}
              onClick={() =>
                void run(async () => {
                  setBalance(await renewReadSession());
                  setBalanceError("");
                  setRenewalRequired(false);
                }, "Automatic balance updates resumed")
              }
            >
              Refresh ShieldTX session
            </button>
          )}
          {account?.refillCapReached && (
            <p>Wallet capacity reached. Contact support if you cannot open a new position.</p>
          )}
          <label>
            Privy user ID
            <input value={user?.id ?? ""} readOnly />
          </label>
          <label>
            NS root address
            <input value={client?.publicKey ? bs58.encode(raw(client.publicKey, 32)) : ""} readOnly />
          </label>
          <p className="muted small">
            Root: {client?.publicKey ? short(client.publicKey) : "Created through Privy on login"}
          </p>
          <p className="muted small">
            Policy administration stays separate from the coordinator’s trading signer.
          </p>
        </aside>
        <main>
          <section>
            <div className="section-heading">
              <h2>01 / Deposit</h2>
              <span>Arbitrum → Vault → NS notes</span>
            </div>
            <div className="row">
              <label>
                USDC
                <input
                  value={deposit}
                  onChange={(e) => setDeposit(e.target.value)}
                  inputMode="decimal"
                />
              </label>
              <label>
                Funding wallet
                <select
                  value={ethereum?.address ?? ""}
                  onChange={(e) => setWalletAddress(e.target.value)}
                >
                  {wallets.map((w) => (
                    <option key={w.address} value={w.address}>
                      {short(w.address)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                disabled={
                  !client ||
                  !connected ||
                  !config?.executionEnabled ||
                  !ethereum ||
                  busy
                }
                onClick={() =>
                  void run(
                    () => client!.deposit(deposit, ethereum!),
                    "Vault deposit confirmed. Refresh balance after sequencer indexing.",
                  )
                }
              >
                Deposit to NS
              </button>
              <button disabled={busy || !authenticated} onClick={() => connectWallet()}>
                Connect wallet
              </button>
            </div>
          </section>
          <section>
            <div className="section-heading">
              <h2>02 / Open a shielded position</h2>
              <span>Market or limit · TP/SL optional</span>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!client || !marketReady) return;
                void run(async () => {
                  // Preserve this order ID after an error so Retry cannot create a second trade.
                  pending.current ??= { ...order, clientOrderId: crypto.randomUUID() };
                  const accepted = await client.open(pending.current);
                  pending.current = null;
                  return accepted;
                }, "Open accepted — follow its actual stage below");
              }}
            >
              <MarketPicker pair={order.pair} onChange={selectMarket} disabled={busy || pending.current !== null} />
              {market && <div className="quote" aria-live="polite">
                <strong className="accent">{market.pair}</strong>
                <span>Mark ${market.markPx}</span><span>Oracle ${market.oraclePx}</span>
                <span>Asset #{market.assetId}</span><span>Max {market.maxLeverage}×</span>
                {market.onlyIsolated && <span>Isolated only</span>}
              </div>}
              <fieldset disabled={!client || !config || busy || pending.current !== null || !marketReady}>
                <div className="grid">
                  <label>
                    Direction
                    <select
                      value={order.direction}
                      onChange={(e) =>
                        setOrder({ ...order, direction: e.target.value as "long" | "short" })
                      }
                    >
                      <option value="long">Long</option>
                      <option value="short">Short</option>
                    </select>
                  </label>
                  <label>
                    Margin · USDC
                    <input
                      value={order.marginUsdc}
                      onChange={(e) => setOrder({ ...order, marginUsdc: e.target.value })}
                      inputMode="decimal"
                      required
                    />
                  </label>
                  <label>
                    Leverage
                    <input
                      type="number"
                      min="1"
                      max={Math.min(100, market?.maxLeverage ?? 100)}
                      value={order.leverage}
                      onChange={(e) => setOrder({ ...order, leverage: Number(e.target.value) })}
                      required
                    />
                  </label>
                  <label>
                    Margin
                    <select
                      value={order.isCross ? "cross" : "isolated"}
                      onChange={(e) => setOrder({ ...order, isCross: e.target.value === "cross" || undefined })}
                    >
                      <option value="isolated">Isolated</option>
                      <option disabled={market?.onlyIsolated === true} value="cross">Cross</option>
                    </select>
                  </label>
                  <label>
                    Limit price · empty = market
                    <input
                      value={order.limitPx ?? ""}
                      onChange={(e) => setOrder({ ...order, limitPx: e.target.value || undefined })}
                      inputMode="decimal"
                    />
                  </label>
                  <label>
                    Take-profit price
                    <input
                      value={order.tpPx ?? ""}
                      onChange={(e) => setOrder({ ...order, tpPx: e.target.value || undefined })}
                      inputMode="decimal"
                    />
                  </label>
                  <label>
                    Stop-loss price
                    <input
                      value={order.slPx ?? ""}
                      onChange={(e) => setOrder({ ...order, slPx: e.target.value || undefined })}
                      inputMode="decimal"
                    />
                  </label>
                </div>
              </fieldset>
              <div className="fee-line">
                <span>Funding: {estimate} USDC · margin + activation + entry fee budgets</span>
                <span>
                  Builder:{" "}
                  {config?.builder
                    ? `${config.builder.f / 10} bps · ${short(config.builder.b)}`
                    : "off"}
                </span>
              </div>
              {!config?.executionEnabled && (
                <p className="muted small">
                  Setup-only mode: test solver callback and builder funding must be ready before
                  deposits or opens.
                </p>
              )}
              <button
                className="primary"
                disabled={!client || !connected || !config?.executionEnabled || busy || !available || !marketReady}
                type="submit"
              >
                {busy
                  ? "Working…"
                  : pending.current
                    ? "Retry same open (same ID)"
                    : "Sign funding intent & open"}
              </button>
              {pending.current && !busy && (
                // Safe to discard: a new open is refused while any earlier trade is still funding.
                <button
                  type="button"
                  onClick={() => {
                    pending.current = null;
                    setOrder({ ...order });
                  }}
                >
                  Discard and edit order
                </button>
              )}
            </form>
          </section>
          <section>
            <div className="section-heading">
              <h2>03 / Positions & operations</h2>
              <span>Accepted ≠ filled</span>
            </div>
            {!account?.trades.length ? (
              <p className="muted">
                No trades yet. Status comes from the Rust coordinator, not simulated data.
              </p>
            ) : (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Position</th>
                      <th>Stage</th>
                      <th>Fees / realized PnL · USDC</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {account.trades.map((t) => (
                      <tr key={t.tradeId}>
                        <td>
                          {t.pair} · {t.direction}
                          {t.filledSize != null && <small>Filled {t.filledSize} {t.pair.replace(/-USD$/, "")}</small>}
                          {t.dexName && <small className="accent">HIP-3 · {t.dexName} · Asset #{t.assetId}</small>}
                          <small>
                            {t.sizeUsd} USD · {t.leverage}× {t.isCross ? "cross" : "isolated"} · {short(t.tradeId)}
                          </small>
                        </td>
                        <td>
                          {t.reshieldStage ?? t.stage}
                          <small>
                            {t.terminalStatus ?? "in progress"}
                            {t.failureReason ? " · " + t.failureReason : ""}
                          </small>
                        </td>
                        <td>
                          {t.filledSize != null && t.entryFee == null ? "Pending" : t.feeTotal} / {t.realizedPnl ?? "—"}
                          {t.entryFee != null && <small>Entry {t.entryFee} · Close {t.closeFee ?? "—"}</small>}
                          {t.shieldTxFee != null && <small>Includes ShieldTX {t.shieldTxFee}</small>}
                          {t.fundingTotal != null && <small>Funding {t.fundingTotal}</small>}
                          {t.notionalVolumeUsd != null && <small>Volume {t.notionalVolumeUsd} USD</small>}
                        </td>
                        <td>
                          {t.stage === "open" || t.stage === "funded" || t.stage === "entry_submitted" ? (
                            <>
                            <button
                              disabled={busy}
                              onClick={() =>
                                void run(
                                  () => client!.close(t.tradeId),
                                  "Close/cancel accepted; Rust handles close and reshield",
                                )
                              }
                            >
                              {t.stage === "open" ? "Close fully" : "Cancel & reshield"}
                            </button>
                            {t.stage === "open" && (
                              <>
                                {(["tp", "sl"] as const).map((tpsl) => (
                                  <span key={tpsl}>
                                    <button
                                      disabled={busy}
                                      onClick={() => setEdit({ tradeId: t.tradeId, field: tpsl, value: "" })}
                                    >
                                      Move {tpsl.toUpperCase()}
                                    </button>
                                    <button
                                      disabled={busy}
                                      onClick={() =>
                                        void run(
                                          () => client!.action(t.tradeId, { action: "cancelTpsl", tpsl }),
                                          `${tpsl.toUpperCase()} cancelled`,
                                        )
                                      }
                                    >
                                      Cancel {tpsl.toUpperCase()}
                                    </button>
                                  </span>
                                ))}
                                <button disabled={busy} onClick={() => setEdit({ tradeId: t.tradeId, field: "tpsl", value: "", sl: "" })}>
                                  Move TP+SL
                                </button>
                                <button
                                  disabled={busy}
                                  onClick={() => setEdit({ tradeId: t.tradeId, field: "leverage", value: String(t.leverage) })}
                                >
                                  Leverage
                                </button>
                                <button
                                  disabled={busy}
                                  onClick={() => void run(() => client!.action(t.tradeId, { action: "noop" }), "Noop sent")}
                                >
                                  Noop
                                </button>
                              </>
                            )}
                            {t.stage === "entry_submitted" && t.tif && (
                              <button
                                disabled={busy}
                                title="Move or resize the resting limit entry; refused once any of it fills"
                                onClick={() => setEdit({ tradeId: t.tradeId, field: "entryPx", value: "" })}
                              >
                                Move / resize limit
                              </button>
                            )}
                            {edit?.tradeId === t.tradeId && (
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  const { field, value, sl = "" } = edit;
                                  setEdit(null);
                                  void run(
                                    () =>
                                      client!.action(
                                        t.tradeId,
                                        field === "leverage"
                                          ? { action: "updateLeverage", leverage: Number(value) }
                                          : field === "entryPx"
                                            ? {
                                                // The second field holds the new USD size; a blank one keeps it.
                                                action: "setEntryPx",
                                                ...(value.trim() ? { limitPx: value.trim() } : {}),
                                                ...(sl.trim() ? { sizeUsd: sl.trim() } : {}),
                                              }
                                          : field === "tpsl"
                                            ? {
                                                action: "batchSetTpsl",
                                                // A blank price leaves that leg out of the batch.
                                                legs: [
                                                  { tpsl: "tp" as const, triggerPx: value.trim() },
                                                  { tpsl: "sl" as const, triggerPx: sl.trim() },
                                                ].filter((leg) => leg.triggerPx),
                                              }
                                            : { action: "setTpsl", tpsl: field, triggerPx: value.trim() },
                                      ),
                                    field === "leverage" ? `Leverage set to ${value}×` : field === "entryPx" ? "Limit entry updated" : field === "tpsl" ? "TP/SL moved" : `${field.toUpperCase()} moved`,
                                  );
                                }}
                              >
                                <input
                                  autoFocus
                                  inputMode="decimal"
                                  placeholder={edit.field === "leverage" ? "Leverage" : edit.field === "entryPx" ? "New limit price (blank keeps it)" : `New ${edit.field === "sl" ? "SL" : "TP"} trigger price`}
                                  value={edit.value}
                                  onChange={(e) => setEdit({ ...edit, value: e.target.value })}
                                />
                                {(edit.field === "tpsl" || edit.field === "entryPx") && (
                                  <input
                                    inputMode="decimal"
                                    placeholder={edit.field === "entryPx" ? "New size in USD (blank keeps it)" : "New SL trigger price"}
                                    value={edit.sl}
                                    onChange={(e) => setEdit({ ...edit, sl: e.target.value })}
                                  />
                                )}
                                <button type="submit" disabled={busy || !(edit.value.trim() || edit.sl?.trim())}>
                                  Apply
                                </button>
                                <button type="button" onClick={() => setEdit(null)}>
                                  Cancel
                                </button>
                              </form>
                            )}
                            </>
                          ) : t.terminalStatus === "succeeded" &&
                            t.reshieldStage !== "relay_forwarded" ? (
                            <button
                              disabled={busy}
                              onClick={() =>
                                void run(
                                  () => client!.reshield(t.tradeId),
                                  "Reshield enqueued; wait for relay_forwarded",
                                )
                              }
                            >
                              Check / resume reshield
                            </button>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <section>
            <div className="section-heading">
              <h2>04 / Withdraw</h2>
              <span>NS notes → proven batch → Arbitrum claim</span>
            </div>
            <div className="row">
              <label>
                USDC
                <input
                  value={withdrawAmount}
                  onChange={(e) => setWithdrawAmount(e.target.value)}
                  inputMode="decimal"
                />
              </label>
              <label>
                Arbitrum recipient
                <input
                  value={recipient}
                  onChange={(e) => setWithdrawRecipient(e.target.value.trim())}
                  placeholder="0x…"
                  spellCheck={false}
                />
              </label>
              <button
                disabled={!client || !connected || !recipient || busy}
                onClick={() =>
                  void run(
                    () => unshield(withdrawAmount, recipient),
                    "Unshield queued. It becomes claimable after the next proven batch (up to ~2 hours).",
                  )
                }
              >
                Unshield to Arbitrum
              </button>
            </div>
            {!withdrawalToken ? (
              <div className="row">
                <p className="muted small">
                  {withdrawalsError || "Withdrawal progress needs one approval on the ShieldTX page."}
                </p>
                <button
                  disabled={!client || !connected || busy}
                  onClick={() => void run(authorizeWithdrawals, "Withdrawal history loaded")}
                >
                  Show withdrawals
                </button>
              </div>
            ) : withdrawalsError ? (
              <p className="muted small">{withdrawalsError}</p>
            ) : !withdrawals ? (
              <p className="muted">Loading withdrawals…</p>
            ) : !withdrawals.length ? (
              <p className="muted">No withdrawals yet.</p>
            ) : (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>Withdrawal</th>
                      <th>Status</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {withdrawals.map((w) => (
                      <tr key={w.id}>
                        <td>
                          {formatUnits(BigInt(w.amount), 6)} USDC
                          <small>
                            to {short(w.recipient)} · {short(w.id)}
                          </small>
                        </td>
                        <td>
                          {phaseLabel[w.phase]}
                          <small>
                            {w.batchNumber === null ? "not in a batch yet" : `batch ${w.batchNumber}`}
                          </small>
                        </td>
                        <td>
                          {w.phase === "claimable" ? (
                            <button
                              disabled={!ethereum || busy}
                              onClick={() =>
                                void run(async () => {
                                  const tx = await client!.claim(w, ethereum!);
                                  setWithdrawals((list) =>
                                    list?.map((x) => (x.id === w.id ? { ...x, phase: "claimed" } : x)) ?? list,
                                  );
                                  return tx;
                                }, "Claimed on Arbitrum; USDC sent to the recipient")
                              }
                            >
                              Claim on Arbitrum
                            </button>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          <section>
            <div className="section-heading">
              <h2>05 / Coordinator GET routes</h2>
              <span>Raw responses with this account's token</span>
            </div>
            <div className="row">
              <label>
                Route
                <select value={getRoutes.includes(getPath) ? getPath : ""} onChange={(e) => setGetPath(e.target.value)}>
                  <option value="" disabled>
                    Custom
                  </option>
                  {getRoutes.map((route) => (
                    <option key={route}>{route}</option>
                  ))}
                </select>
              </label>
              <label>
                Path
                <input value={getPath} onChange={(e) => setGetPath(e.target.value.trim())} spellCheck={false} />
              </label>
              <button disabled={!client} onClick={() => void sendGet()}>
                Send GET
              </button>
              <button onClick={() => getAbort.current?.abort()}>Stop</button>
            </div>
            {getOutput && <pre className="small table-scroll">{getOutput}</pre>}
          </section>
          <p className="notice" role="status" aria-live="polite">
            {rootError ||
              pollError ||
              message ||
              "Sign in → connect ShieldTX → deposit → sign and trade → withdraw. No private-key exports."}
          </p>
        </main>
      </div>
      <footer>
        Market charts can keep using Hyperliquid directly. Only account setup and order execution
        use ShieldTX.
      </footer>
    </div>
  );
}
