import { z } from "zod";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createPublicClient, createWalletClient, custom, erc20Abi, formatUnits, parseUnits, type Address, type Hex } from "viem";
import { arbitrum, arbitrumSepolia } from "viem/chains";
import {
  acceptedSchema,
  address,
  bytes,
  configSchema,
  noteSchema,
  orderSchema,
  positionActionSchema,
  positive,
  proofSchema,
  readTokenSchema,
  snapshotSchema,
  unshieldResultSchema,
  withdrawalSchema,
  type Config,
  type Note,
  type Order,
  type PositionAction,
  type Withdrawal,
} from "./schema";
import { hex, intentHash, noteCommitment, noteNullifier, raw, unshieldHash, withdrawalId, type Intent } from "./crypto";
import type { Operation } from "./operation";
import type { Signer } from "./signer";
import { ShieldTxApiError, transport, type Api, type Fetch } from "./transport";

export type EthereumWallet = {
  address: string;
  switchChain: (chain: number) => Promise<void>;
  getEthereumProvider: () => Promise<{ request: (input: { method: string; params?: unknown[] }) => Promise<unknown> }>;
};

export type ShieldTxOptions = {
  api: Api;
  /** The current Privy access token, asked for on every call. */
  getToken: () => Promise<string | null>;
  /** Who signs with the root. Without one, only reads that need no signature work. */
  signer?: Signer;
  /** The partner connection; hosted operations need it. Sent as `x-shieldtx-account-id` unless the signer is hosted. */
  accountId?: string;
  /** The signed-in user; a response that arrives after it changes is refused. */
  userId?: () => string | null | undefined;
  fetch?: Fetch;
};

export type ShieldTx = ReturnType<typeof createShieldTx>;

const vaultAbi = [
  {
    type: "function",
    name: "shield",
    stateMutability: "payable",
    outputs: [],
    inputs: [
      { name: "token", type: "address" },
      { name: "amount", type: "uint256" },
      { name: "recipient", type: "bytes32" },
      { name: "feeAmount", type: "uint256" },
    ],
  },
  {
    type: "function",
    name: "unshield",
    stateMutability: "nonpayable",
    outputs: [],
    inputs: [
      {
        name: "txn",
        type: "tuple",
        components: [
          { name: "asset", type: "address" },
          { name: "amount", type: "uint256" },
          { name: "nullifiers", type: "bytes32[]" },
          { name: "l1_recipient_addr", type: "address" },
        ],
      },
      { name: "batchNumber", type: "uint64" },
      { name: "leafIndexInBatch", type: "uint64" },
      { name: "merkleInclusionProof", type: "bytes32[]" },
    ],
  },
  {
    type: "function",
    name: "processedUnshields",
    stateMutability: "view",
    inputs: [
      { name: "batchNumber", type: "uint64" },
      { name: "leaf", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

// Native rows, mapped onto the partner snapshot so both APIs return one shape.
const nativeWalletSchema = z.object({
  dexPositionAccount: z.string(),
  status: z.string(),
  lifecyclePhase: z.string().nullable(),
  relay: z.boolean(),
  nsPositionPublicKey: z.string().nullable(),
  revocationState: z.string(),
  policyProfileId: z.string().nullable(),
  fundTradeId: z.string().nullable(),
});
const nativeTradeSchema = z.looseObject({ id: z.uuid(), checkpoint: z.object({ stage: z.string() }).nullable().optional() });

export function createShieldTx(options: ShieldTxOptions) {
  const signer = options.signer;
  const root = signer ? raw(signer.publicKey, 32) : null;
  if (root?.every((x) => x === 0)) throw new Error("Invalid Nightshade root");
  // The account header makes the coordinator verify the token as the ShieldTX app's.
  // A partner page (hosted signer) sends its own app's token, so it must not send it.
  const api = transport(options.api, options.getToken, { ...options, accountId: signer?.hosted ? undefined : options.accountId });
  const { route, json } = api;
  let opening = false;
  const submissions = new Map<string, { order: string; body: unknown }>();
  let cachedConfig: Config | undefined;

  function rootKey(): Uint8Array {
    if (!root) throw new Error("This needs the user's ShieldTX root");
    return root;
  }
  // On a partner page, signing operations run in the popup for this connection.
  async function hosted(operation: (accountId: string) => Operation) {
    if (!signer?.hosted) return undefined;
    if (!options.accountId) throw new Error("Connect ShieldTX first");
    return { result: await signer.hosted(operation(options.accountId)) };
  }

  /** Network addresses and execution settings. */
  const config = async () => (cachedConfig ??= configSchema.parse(await json(route("/config", "/config"))));

  /** Wallet readiness, trade stages and return progress. */
  async function account() {
    if (api.partner) return snapshotSchema.parse(await json(route("/account", "")));
    const [wallets, trades] = await Promise.all([json(route("", "/user/wallets")), json(route("", "/user/trades"))]);
    return snapshotSchema.parse({
      wallets: z
        .object({ wallets: z.array(nativeWalletSchema) })
        .parse(wallets)
        .wallets.map((w) => ({
          address: w.dexPositionAccount,
          status: w.status,
          phase: w.lifecyclePhase,
          relay: w.relay,
          nsPublicKey: w.nsPositionPublicKey,
          revocationState: w.revocationState,
          policyId: w.policyProfileId,
          tradeId: w.fundTradeId,
        })),
      trades: z
        .object({ trades: z.array(nativeTradeSchema) })
        .parse(trades)
        .trades.map((t) => ({ ...t, tradeId: t.id, reshieldStage: t.checkpoint?.stage ?? null })),
    });
  }

  /** The trade an open with this client order ID created, or null. */
  const order = async (clientOrderId: string) =>
    z
      .object({ order: z.object({ tradeId: z.uuid(), stage: z.string(), terminalStatus: z.string().nullable() }).nullable() })
      .parse(await json(route("/orders/" + z.uuid().parse(clientOrderId), "/user/orders/" + clientOrderId))).order;

  async function rpc(method: string, params: unknown[]): Promise<unknown> {
    const result = z
      .object({ result: z.unknown().optional(), error: z.unknown().optional() })
      .parse(await json(route("/read", ""), { method, params }));
    if (result.error !== undefined) throw new Error("Nightshade read failed; retry the read if its approval expired");
    if (!("result" in result)) throw new Error("Invalid Nightshade read response");
    return result.result;
  }
  async function checkedSign(message: Uint8Array): Promise<Uint8Array> {
    if (!signer) throw new Error("This needs the user's ShieldTX root");
    const signature = await signer.signBytes(message);
    if (signature.length !== 64 || !ed25519.verify(signature, message, rootKey()))
      throw new Error("Privy signature does not match the Nightshade root");
    return signature;
  }

  // Authenticate a note read with the root, then check each returned note.
  async function notes(): Promise<{ notes: Note[]; token: Uint8Array }> {
    const key = rootKey();
    let result: Note[];
    let token: Uint8Array;
    if (api.partner) {
      const owner = { bytes: Array.from(key) };
      const challenge = bytes(32).parse(await rpc("getChallenge", [{ public_key: owner }]));
      const signature = await checkedSign(Uint8Array.from(challenge));
      token = Uint8Array.from(bytes(32).parse(await rpc("getAuthToken", [{ public_key: owner, signature: { bytes: Array.from(signature) } }])));
      result = [];
      for (let page = 0; ; page++) {
        if (page === 100) throw new Error("Note scan limit reached");
        const batch = z.array(noteSchema).parse(await rpc("getUnspentNotes", [{ public_key: owner, auth_token: Array.from(token), starting_index: result.length }]));
        if (!batch.length) break;
        result.push(...batch);
      }
    } else {
      const query = "?publicKey=" + hex(key);
      const { challengeHex } = z.object({ challengeHex: z.string() }).parse(await json(route("", "/user/wallet/challenge" + query)));
      const signature = await checkedSign(raw(challengeHex, 32));
      const read = z
        .object({ notes: z.array(noteSchema), authTokenHex: z.string() })
        .parse(await json(route("", "/user/wallet/notes" + query + "&signature=" + hex(signature))));
      result = read.notes;
      token = raw(read.authTokenHex, 32);
    }
    for (const note of result) if (hex(note.owner.Key.bytes) !== hex(key)) throw new Error("Wrong-owner note from sequencer");
    const identities = result.map(noteCommitment).map(hex);
    if (new Set(identities).size !== identities.length) throw new Error("Duplicate notes from sequencer");
    return { notes: result, token };
  }

  async function maxInputNotes() {
    if (api.partner)
      return z.object({ max_num_input_notes: z.number().int().positive() }).parse(await rpc("getLimits", [])).max_num_input_notes;
    return z.object({ maxInputNotes: z.number().int().positive() }).parse(await json(route("", "/user/limits"))).maxInputNotes;
  }

  // Largest notes first until `total` is covered.
  async function pick(total: bigint, short: (sum: bigint) => string, tooMany: string) {
    const [cfg, read, limit] = await Promise.all([config(), notes(), maxInputNotes()]);
    const available = read.notes
      .filter((n) => hex(n.asset).toLowerCase() === cfg.usdc.toLowerCase())
      .sort((a, b) => (BigInt(a.amount) > BigInt(b.amount) ? -1 : 1));
    const picked: Note[] = [];
    let sum = 0n;
    for (const note of available) {
      if (sum >= total) break;
      picked.push(note);
      sum += BigInt(note.amount);
    }
    if (sum < total) throw new Error(short(sum));
    if (picked.length > limit) throw new Error(tooMany);
    return { picked, token: read.token };
  }

  function funding(order: Order, cfg: Config) {
    const margin = parseUnits(order.marginUsdc, 6);
    const notional = margin * BigInt(order.leverage);
    // Native-perp IOC fee budget (6 bps) and activation/dust: headroom, not a
    // fee quote; unused funds remain in the wallet.
    const fee = cfg.builder ? (notional * BigInt(cfg.builder.f) + 99_999n) / 100_000n : 0n;
    const takerBudget = (notional * 6n + 9_999n) / 10_000n;
    return { total: margin + 1_100_000n + takerBudget + fee, notional };
  }

  async function evm(wallet: EthereumWallet) {
    const cfg = await config();
    await wallet.switchChain(cfg.chainId);
    const provider = await wallet.getEthereumProvider();
    const chain = cfg.isTestnet ? arbitrumSepolia : arbitrum;
    return {
      cfg,
      publicClient: createPublicClient({ chain, transport: custom(provider) }),
      walletClient: createWalletClient({ account: wallet.address as Address, chain, transport: custom(provider) }),
    };
  }

  return {
    publicKey: root ? hex(root) : null,
    config,
    account,
    order,

    /** Any authenticated coordinator GET by its path from the root (e.g. `/health`), as the raw response. */
    get: (path: string, signal: AbortSignal) => api.stream(options.api.url + path, signal),

    /** Live trade updates as server-sent events; read the body as it arrives. */
    stream: (signal: AbortSignal) => api.stream(route("/stream", "/positions/stream"), signal),

    /** Spendable shielded USDC. On a partner page this never signs or opens the popup. */
    async balance() {
      if (signer?.hosted && api.partner) return z.string().regex(/^\d+(?:\.\d+)?$/).parse(await json(route("/balance", "")));
      const cfg = await config();
      const read = await notes();
      return formatUnits(
        read.notes.filter((n) => hex(n.asset).toLowerCase() === cfg.usdc.toLowerCase()).reduce((n, note) => n + BigInt(note.amount), 0n),
        6,
      );
    },

    /** Required USDC, including funding headroom. This does not submit a trade. */
    async estimate(input: Order) {
      return formatUnits(funding(orderSchema.parse(input), await config()).total, 6);
    },

    /** Call from the trade button; keep the same order and clientOrderId when retrying. */
    async open(input: Order) {
      const parsed = orderSchema.parse(input);
      const viaPopup = await hosted((accountId) => ({ operation: "open", accountId, order: parsed }));
      if (viaPopup) return acceptedSchema.parse(viaPopup.result);
      if (opening) throw new Error("Another open is being submitted");
      opening = true;
      try {
        const storageKey = options.accountId && typeof localStorage !== "undefined" ? "shieldtx-pending:" + options.accountId : null;
        const clearPending = () => {
          if (storageKey && localStorage.getItem(storageKey) === parsed.clientOrderId) localStorage.removeItem(storageKey);
        };
        const submit = async (body: unknown) => {
          try {
            return acceptedSchema.parse(await json(route("/open", "/positions/open"), body));
          } catch (error) {
            // A 4xx refuses the open before any trade or funding exists, so
            // there is nothing to reconcile; a lost or 5xx response may still land.
            if (error instanceof ShieldTxApiError && error.status !== undefined && error.status < 500) {
              submissions.delete(parsed.clientOrderId);
              clearPending();
            }
            throw error;
          }
        };
        // A retry resends the saved signed body instead of creating another funding intent.
        const previous = submissions.get(parsed.clientOrderId);
        if (previous) {
          if (previous.order !== JSON.stringify(parsed)) throw new Error("Use a new clientOrderId for a different order");
          const accepted = await submit(previous.body);
          clearPending();
          return accepted;
        }
        const [cfg, snapshot] = await Promise.all([config(), account()]);
        if (!cfg.executionEnabled) throw new Error("Test execution is disabled; wallet setup remains available");
        const existing = await order(parsed.clientOrderId);
        if (existing) {
          clearPending();
          return { tradeId: existing.tradeId, replay: true };
        }
        // After a reload, reconcile any earlier order before asking for a new signature.
        const pending = storageKey ? localStorage.getItem(storageKey) : null;
        if (storageKey && pending) {
          const earlier = await order(pending);
          if (!earlier) throw new Error("An earlier submission needs reconciliation; do not rebuild its lost funding body");
          if (!earlier.terminalStatus && earlier.stage !== "open") throw new Error("Wait for the pending funding/open to finish");
          localStorage.removeItem(storageKey);
        }
        if (snapshot.trades.some((t) => !t.terminalStatus && t.stage !== "open")) throw new Error("Wait for the pending funding/open to finish");
        const usable = (relay: boolean) => snapshot.wallets.find((w) => w.relay === relay && w.status === "available" && w.revocationState === "active");
        const wallet = usable(false);
        if (!wallet || !usable(true)) throw new Error("ShieldTX wallets are not ready. Try again shortly or contact support.");
        const { total, notional } = funding(parsed, cfg);
        const { picked, token } = await pick(
          total,
          () => `Deposit first: this open requires ${formatUnits(total, 6)} shielded USDC`,
          "Too many input notes; consolidate them before trading",
        );
        const inputs = picked.map(noteCommitment);
        const intent: Intent = {
          escrowed_amount: `0x${total.toString(16)}`,
          solver: { bytes: Array.from(raw(cfg.solverPublicKey, 32)) },
          timeout_blocks: 100,
          resolution: {
            Attested: {
              destination_chain: 999,
              recipient_address: Array.from(raw(wallet.address, 20)),
              expected_amount: `0x${total.toString(16)}`,
              expected_asset: Array.from(raw(cfg.usdc, 20)),
              expected_sender: Array.from(raw(cfg.solverAddress, 20)),
            },
          },
        };
        // Match the sequencer's canonical bytes and verify the owner signature locally.
        const signature = await checkedSign(intentHash(inputs, intent));
        const body = {
          clientOrderId: parsed.clientOrderId,
          dexPositionAccount: wallet.address,
          fundingAmountMicroUsdc: total.toString(),
          pair: parsed.pair,
          direction: parsed.direction,
          leverage: parsed.leverage,
          sizeUsd: formatUnits(notional, 6),
          ...(parsed.limitPx ? { limitPx: parsed.limitPx } : {}),
          ...(parsed.isCross ? { isCross: true } : {}),
          ...(parsed.tpPx ? { tpPx: parsed.tpPx } : {}),
          ...(parsed.slPx ? { slPx: parsed.slPx } : {}),
          nsOwnerAccount: hex(rootKey()),
          sequencerReadAuthTokenHex: hex(token),
          sequencerSignedIntent: {
            input_commitments: inputs,
            payload: { CreateIntent: intent },
            signature: { bytes: Array.from(signature) },
          },
        };
        submissions.set(parsed.clientOrderId, { order: JSON.stringify(parsed), body });
        if (storageKey) localStorage.setItem(storageKey, parsed.clientOrderId);
        const accepted = await submit(body);
        if (storageKey) localStorage.removeItem(storageKey);
        return accepted;
      } finally {
        opening = false;
      }
    },

    /** Close the full position, or cancel an eligible funded trade; reuse the close request ID. */
    close: (tradeId: string, clientOrderId: string = crypto.randomUUID()) =>
      json(route("/close", "/positions/close"), { tradeId, clientOrderId, nsOwnerAccount: hex(rootKey()) }),

    /** Move or cancel an open position's TP/SL, or set its leverage; resolves once Hyperliquid accepts. */
    action: async (tradeId: string, action: PositionAction) =>
      json(route("/action", "/positions/action"), { tradeId: z.uuid().parse(tradeId), ...positionActionSchema.parse(action) }),

    /** Request or resume the return, then watch reshieldStage and the spendable balance. */
    reshield: (tradeId: string) => json(route("/reshield", "/positions/reshield"), { tradeId }),

    /** Deposit from the user's EVM wallet. Wait for balance() to reflect spendable funds. */
    async deposit(amountUsdc: string, wallet: EthereumWallet): Promise<Hex> {
      const key = rootKey();
      const amount = parseUnits(positive.parse(amountUsdc), 6);
      if (amount <= 0n) throw new Error("Deposit must be positive");
      if (!(await config()).executionEnabled) throw new Error("Deposits disabled until the test execution path is ready");
      const { cfg, publicClient, walletClient } = await evm(wallet);
      const allowance = await publicClient.readContract({
        address: cfg.usdc as Address,
        abi: erc20Abi,
        functionName: "allowance",
        args: [wallet.address as Address, cfg.vault as Address],
      });
      if (allowance < amount) {
        const tx = await walletClient.writeContract({ address: cfg.usdc as Address, abi: erc20Abi, functionName: "approve", args: [cfg.vault as Address, amount] });
        if ((await publicClient.waitForTransactionReceipt({ hash: tx })).status !== "success") throw new Error("USDC approval reverted");
      }
      const simulation = await publicClient.simulateContract({
        account: wallet.address as Address,
        address: cfg.vault as Address,
        abi: vaultAbi,
        functionName: "shield",
        args: [cfg.usdc as Address, amount, hex(key), 0n],
      });
      const tx = await walletClient.writeContract(simulation.request);
      if ((await publicClient.waitForTransactionReceipt({ hash: tx })).status !== "success") throw new Error("Vault deposit reverted");
      return tx; // Vault confirmation != spendable notes; balance() checks sequencer indexing.
    },

    /** Burn USDC notes and queue an Arbitrum withdrawal; returns the Vault leaf `id` to track and claim. */
    async unshield(input: { amountUsdc: string; recipient: string }) {
      const viaPopup = await hosted((accountId) => ({ operation: "unshield", accountId, amountUsdc: input.amountUsdc, recipient: input.recipient }));
      if (viaPopup) return unshieldResultSchema.parse(viaPopup.result);
      const amount = parseUnits(positive.parse(input.amountUsdc), 6);
      const recipient = raw(address.parse(input.recipient), 20);
      if (recipient.every((b) => b === 0)) throw new Error("Recipient cannot be the zero address");
      const cfg = await config();
      const { picked, token } = await pick(
        amount,
        (sum) => `Only ${formatUnits(sum, 6)} shielded USDC is available to withdraw`,
        "Too many input notes; withdraw a smaller amount first",
      );
      const inputs = picked.map(noteCommitment);
      // Unspent change stays shielded as a new note owned by the same root.
      const signature = await checkedSign(unshieldHash(inputs, recipient, amount));
      const id = withdrawalId(raw(cfg.usdc, 20), amount, picked.map(noteNullifier), recipient);
      await api.withdrawals("/unshield", {
        input_commitments: inputs,
        payload: { Unshield: { l1_recipient: Array.from(recipient), amount: `0x${amount.toString(16)}` } },
        signature: { bytes: Array.from(signature) },
      });
      return { id, amount: amount.toString(), recipient: hex(recipient), readToken: hex(token) };
    },

    /** Signs a challenge and returns the read token `withdrawals()` needs. */
    async readToken() {
      const viaPopup = await hosted((accountId) => ({ operation: "withdrawals", accountId }));
      if (viaPopup) return readTokenSchema.parse(viaPopup.result).readToken;
      return hex((await notes()).token);
    },

    /**
     * USDC withdrawals, newest first, read with a token from `readToken()`.
     * READ_TOKEN_REJECTED means the token expired; ask for a new one.
     */
    async withdrawals(readToken: string): Promise<Withdrawal[]> {
      const cfg = await config();
      const result: Withdrawal[] = [];
      for (let page = 0; page < 20; page++) {
        const { withdrawals } = z
          .object({ withdrawals: z.array(withdrawalSchema) })
          .parse(await api.withdrawals("/history", { publicKey: hex(rootKey()), authToken: readToken, startingIndex: result.length }));
        if (!withdrawals.length) return result.filter((w) => w.asset.toLowerCase() === cfg.usdc.toLowerCase()).reverse();
        result.push(...withdrawals);
      }
      throw new Error("Withdrawal history limit reached");
    },

    /** Claim a claimable withdrawal on Arbitrum. Any wallet may pay gas; funds go to its recipient. */
    async claim(withdrawal: Withdrawal, wallet: EthereumWallet): Promise<Hex | "already-claimed"> {
      const w = withdrawalSchema.parse(withdrawal);
      if (w.phase !== "claimable" || w.batchNumber === null || w.indexInBatch === null) throw new Error("This withdrawal is not claimable yet");
      // Recompute the leaf so a wrong amount, recipient or proof cannot be claimed.
      const leaf = withdrawalId(raw(w.asset, 20), BigInt(w.amount), w.nullifiers.map((n) => raw(n, 32)), raw(w.recipient, 20));
      if (leaf !== w.id.toLowerCase()) throw new Error("Withdrawal data does not match its ID");
      const proof = proofSchema.parse(await api.withdrawals(`/proof?batchNumber=${w.batchNumber}&indexInBatch=${w.indexInBatch}`));
      if (proof.leaf.toLowerCase() !== leaf || proof.index !== w.indexInBatch) throw new Error("Claim proof does not match this withdrawal");
      const { cfg, publicClient, walletClient } = await evm(wallet);
      const batch = BigInt(w.batchNumber);
      const processed = await publicClient.readContract({
        address: cfg.vault as Address,
        abi: vaultAbi,
        functionName: "processedUnshields",
        args: [batch, leaf],
      });
      if (processed) return "already-claimed";
      const simulation = await publicClient.simulateContract({
        account: wallet.address as Address,
        address: cfg.vault as Address,
        abi: vaultAbi,
        functionName: "unshield",
        args: [
          { asset: w.asset as Address, amount: BigInt(w.amount), nullifiers: w.nullifiers as Hex[], l1_recipient_addr: w.recipient as Address },
          batch,
          BigInt(proof.index),
          proof.proof as Hex[],
        ],
      });
      const tx = await walletClient.writeContract(simulation.request);
      if ((await publicClient.waitForTransactionReceipt({ hash: tx })).status !== "success") throw new Error("Vault claim reverted");
      return tx;
    },

    /** The user's own policy and condition sets, created on first call. */
    policy: async () => json(route("/policy", "/user/policy"), {}),
    /** The Hyperliquid agent derived for each position address. */
    agents: async (addresses: string[]) =>
      json(route("/agents?addresses=" + addresses.join(","), "/user/agents?addresses=" + addresses.join(","))),
    /** Forwards one condition-set write the set's owner signed. */
    addSetItems: async (setId: string, items: { value: string }[], signature: string) =>
      json(route("/condition_set_items", "/user/condition_set_items"), { setId, items, signature }),
    /** Registers wallets that are already in their sets. */
    registerWallets: async (wallets: unknown[]) => json(route("/wallets", "/user/wallets"), { wallets }),

    /** Popup only: link the partner's signed-in user (its token) to this root; returns the account ID. */
    async connect(requesterToken: string) {
      if (!api.partner) throw new Error("connect is for partner connections");
      const result = await json(route("/connect", ""), { nsAddress: bs58.encode(rootKey()) }, undefined, {
        "x-stratium-authorization": "Bearer " + requesterToken,
      });
      return z.object({ accountId: z.uuid() }).parse(result).accountId;
    },

    /** Revoke new activity for this partner connection. */
    disconnect: () => {
      if (!api.partner) throw new Error("disconnect is for partner connections");
      return json(route("/disconnect", ""), {});
    },
  };
}
