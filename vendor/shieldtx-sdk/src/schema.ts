import { z } from "zod";

export const hex32 = z.string().regex(/^0x[0-9a-f]{64}$/i);

export const address = z.string().regex(/^0x[0-9a-f]{40}$/i);

export const bytes = (size: number) => z.array(z.number().int().min(0).max(255)).length(size);

// User-entered USDC amounts use decimal strings with at most six decimal places.

export const positive = z
  .string()
  .regex(/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/)
  .refine((x) => Number(x) > 0);

export const builderSchema = z
  .object({ b: address, f: z.number().int().min(1).max(100) })
  .nullable();

// Validate coordinator responses before the UI uses addresses or account state.

export const configSchema = z.object({
  appId: z.string().optional(),
  isTestnet: z.boolean(),
  vault: address,
  usdc: address,
  chainId: z.number().int(),
  solverPublicKey: hex32,
  solverAddress: address,
  builder: builderSchema.optional(),
  executionEnabled: z.boolean().default(false),
  provisioning: z.enum(["split-control", "server-managed"]).optional(),
  providerAppId: z.string().nullable().optional(),
  authAppOrigin: z.url().nullable().optional(),
  warmTarget: z.number().int().min(0).max(10).optional(),
  walletLimit: z.number().int().min(1).max(100).optional(),
});

export type Config = z.infer<typeof configSchema>;

// Relay wallets are Solana, so their address is base58.
const solanaAddress = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

export const walletSchema = z.object({
  address: z.union([address, solanaAddress]),
  status: z.string(),
  phase: z.string().nullable(),
  relay: z.boolean(),
  nsPublicKey: hex32.nullable(),
  revocationState: z.string(),
  policyId: z.string().nullable().optional(),
  tradeId: z.uuid().nullable().optional(),
});

export const tradeSchema = z.object({
  tradeId: z.uuid(),
  clientOrderId: z.string(),
  stage: z.string(),
  terminalStatus: z.string().nullable(),
  pair: z.string(),
  direction: z.string(),
  leverage: z.number(),
  isCross: z.boolean().optional(),
  sizeUsd: z.string(),
  // Gtc or Alo for a limit entry; null for a market entry.
  tif: z.string().nullable().optional(),
  entryPx: z.string().nullable(),
  feeTotal: z.string(),
  realizedPnl: z.string().nullable(),
  failureReason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  reshieldStage: z.string().nullable(),
  builder: builderSchema.optional(),
});

export const snapshotSchema = z.object({
  connection: z
    .object({ accountId: z.uuid(), providerAppId: z.string(), active: z.boolean(), nsRoot: hex32 })
    .nullable()
    .optional(),
  wallets: z.array(walletSchema),
  trades: z.array(tradeSchema),
  builder: builderSchema.optional(),
  nsRoot: hex32.nullable().optional(),
  setupReady: z.boolean().default(false),
  walletPairsCreated: z.number().int().nonnegative().optional(),
  refillCapReached: z.boolean().optional(),
});

export type Snapshot = z.infer<typeof snapshotSchema>;

// Pass this shape to estimate() and open(); the client builds the signed HTTP request.

export const orderSchema = z
  .object({
    clientOrderId: z.uuid(),
    pair: z.string().regex(/^[A-Z0-9]+-USD$/),
    direction: z.enum(["long", "short"]),
    marginUsdc: positive,
    leverage: z.number().int().min(1).max(100),
    /** Entry limit price: a resting Gtc entry; omit for a market entry. */
    limitPx: positive.optional(),
    /** Cross margin; omit (or false) for isolated. */
    isCross: z.boolean().optional(),
    /** Optional take-profit and stop-loss triggers. */
    tpPx: positive.optional(),
    slPx: positive.optional(),
  })
  .strict();

export type Order = z.infer<typeof orderSchema>;

// An open position's TP/SL move (one leg, or both in one batchSetTpsl) or cancel,
// its new leverage (margin mode is kept), or a Hyperliquid noop that only uses up a nonce.
// A cancelled TP or SL cannot be placed again. setEntryPx moves a resting limit
// entry's price (size and tif kept) until any of it fills.
const tpsl = z.enum(["tp", "sl"]);
export const positionActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("setTpsl"), tpsl, triggerPx: positive }).strict(),
  z.object({
    action: z.literal("batchSetTpsl"),
    legs: z.array(z.object({ tpsl, triggerPx: positive }).strict()).min(1).max(2)
      .refine((legs) => new Set(legs.map((leg) => leg.tpsl)).size === legs.length, "each of tp and sl at most once"),
  }).strict(),
  z.object({ action: z.literal("cancelTpsl"), tpsl }).strict(),
  z.object({ action: z.literal("updateLeverage"), leverage: z.number().int().min(1).max(100) }).strict(),
  z.object({ action: z.literal("noop") }).strict(),
  z
    .object({ action: z.literal("setEntryPx"), limitPx: positive.optional(), sizeUsd: positive.optional() })
    .strict()
    .refine((value) => value.limitPx !== undefined || value.sizeUsd !== undefined, "setEntryPx needs limitPx, sizeUsd or both"),
]);

export type PositionAction = z.infer<typeof positionActionSchema>;

// Setup accepts a fixed root, batch ID and count; policies stay on the backend.

export const setupSchema = z
  .object({
    nsAddress: z.string().min(32).max(44),
    requestId: z.uuid(),
    walletCount: z.number().int().min(1).max(3),
  })
  .strict();

export const acceptedSchema = z.object({
  tradeId: z.uuid(),
  replay: z.boolean(),
});

// Raw notes are used by the native signing path, not by partner balance polling.

export const noteSchema = z.object({
  amount: z.string().regex(/^(?:0x[0-9a-f]+|\d+)$/i),
  asset: bytes(20),
  nonce: bytes(32),
  owner: z.object({ Key: z.object({ bytes: bytes(32) }) }),
});

export type Note = z.infer<typeof noteSchema>;

// Withdrawals: the ShieldTX page signs the unshield; the open withdrawal routes report progress.

const micro = z.string().regex(/^\d+$/);

export const unshieldRequestSchema = z
  .object({ amountUsdc: positive, recipient: address })
  .strict();

export const unshieldResultSchema = z.object({
  id: hex32,
  amount: micro,
  recipient: address,
  readToken: hex32,
});

export const readTokenSchema = z.object({ readToken: hex32 });

export const withdrawalSchema = z.object({
  id: hex32,
  phase: z.enum(["enqueued", "proved", "claimable", "claimed"]),
  asset: address,
  amount: micro,
  recipient: address,
  nullifiers: z.array(hex32).min(1),
  batchNumber: z.number().int().nonnegative().nullable(),
  indexInBatch: z.number().int().nonnegative().nullable(),
});

export type Withdrawal = z.infer<typeof withdrawalSchema>;

export const proofSchema = z.object({
  leaf: hex32,
  index: z.number().int().nonnegative(),
  proof: z.array(hex32).max(64),
  root: hex32,
});
