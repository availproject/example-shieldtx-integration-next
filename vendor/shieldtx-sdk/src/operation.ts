import { z } from "zod";
import { orderSchema, unshieldRequestSchema } from "./schema";

/** What the ShieldTX popup does for a partner page; every signature happens there. */
export const operationSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("connect") }).strict(),
  z.object({ operation: z.literal("balance"), accountId: z.uuid() }).strict(),
  z.object({ operation: z.literal("open"), accountId: z.uuid(), order: orderSchema }).strict(),
  unshieldRequestSchema.extend({ operation: z.literal("unshield"), accountId: z.uuid() }).strict(),
  z.object({ operation: z.literal("withdrawals"), accountId: z.uuid() }).strict(),
  // User-owned setup: the user's own policy, then wallet pairs created in the popup.
  z.object({ operation: z.literal("setup"), accountId: z.uuid(), walletCount: z.int().min(1).max(10) }).strict(),
  // Adds the relays of trades parked at their shield to the user's relay set, then reshields them.
  z.object({ operation: z.literal("recover"), accountId: z.uuid() }).strict(),
]);
export type Operation = z.infer<typeof operationSchema>;
