import bs58 from "bs58";
import { z } from "zod";
import type { ShieldTx } from "./client";
import { hex } from "./crypto";

/** The user's Privy session, from `@privy-io/react-auth` or `@privy-io/js-sdk-core`. */
export type PrivyWallets = {
  /** Creates a wallet the user owns, with the ShieldTX cosigner under `policyIds`. */
  createWallet(chain: "ethereum" | "solana", signers: { signerId: string; policyIds: string[] }[]): Promise<{ id: string; address: string }>;
  /** The user's authorization signature over one Privy API request. */
  signRequest(request: { method: "POST"; url: string; body: unknown }): Promise<string>;
};

const idsSchema = z.object({
  policyId: z.string(),
  relayPolicyId: z.string(),
  positionConditionSetId: z.string(),
  relayConditionSetId: z.string(),
  agentConditionSetId: z.string().nullable(),
  cosignerId: z.string(),
});

// One user-signed write of `values` (lowercased) to the user's set.
async function addToSet(client: ShieldTx, privy: PrivyWallets, setId: string, values: string[]) {
  const items = [...new Set(values.map((value) => value.toLowerCase()))].map((value) => ({ value }));
  const signature = await privy.signRequest({ method: "POST", url: `https://api.privy.io/v1/condition_sets/${setId}/condition_set_items`, body: items });
  await client.addSetItems(setId, items, signature);
}

/**
 * The user's own policy, then `count` wallet pairs the user owns with the
 * ShieldTX cosigner under it. Sets are written first and registration last:
 * a registered wallet is tradable at once, and the coordinator refuses one
 * its policy would refuse.
 */
export async function setupUserOwned(client: ShieldTx, privy: PrivyWallets, count: number) {
  const root = client.publicKey;
  if (!root) throw new Error("This needs the user's ShieldTX root");
  const ids = idsSchema.parse(await client.policy());
  const signers = (policy: string) => [{ signerId: ids.cosignerId, policyIds: [policy] }];
  const positions: string[] = [];
  const relayKeys: string[] = [];
  const registrations: unknown[] = [];
  for (let i = 0; i < count; i++) {
    const position = await privy.createWallet("ethereum", signers(ids.policyId));
    const relay = await privy.createWallet("solana", signers(ids.relayPolicyId));
    const publicKeyHex = hex(bs58.decode(relay.address));
    positions.push(position.address);
    relayKeys.push(publicKeyHex);
    registrations.push(
      { walletId: position.id, address: position.address, policyId: ids.policyId },
      { walletId: relay.id, address: relay.address, policyId: ids.relayPolicyId, relay: { publicKeyHex, rootPubkey: root.toLowerCase() } },
    );
  }
  const { agents } = z
    .object({ agents: z.array(z.object({ address: z.string(), agentAddress: z.string().nullable() })) })
    .parse(await client.agents(positions));
  const sets: [string | null, string[]][] = [
    [ids.positionConditionSetId, positions],
    [ids.relayConditionSetId, relayKeys],
    [ids.agentConditionSetId, agents.flatMap((a) => (a.agentAddress ? [a.agentAddress] : []))],
  ];
  for (const [setId, values] of sets) if (setId && values.length) await addToSet(client, privy, setId, values);
  await client.registerWallets(registrations);
  return { walletPairs: count };
}

/**
 * A trade on the user's setup whose relay key is not in the user's relay set
 * cannot shield: its relay came from another setup, or its set write never
 * landed. One user-signed write adds the relays of trades parked at
 * `arrived`, then each trade is asked to reshield again.
 */
export async function recoverShields(client: ShieldTx, privy: PrivyWallets) {
  const ids = idsSchema.parse(await client.policy());
  const { wallets, trades } = await client.account();
  // Trades on this setup's policy whose funds arrived but never shielded.
  const parked = new Set(trades.filter((t) => t.reshieldStage === "arrived").map((t) => t.tradeId));
  const onSetup = new Set(wallets.filter((w) => !w.relay && w.policyId === ids.policyId).map((w) => w.tradeId));
  const stuck = wallets.filter((w) => w.relay && w.tradeId && parked.has(w.tradeId) && onSetup.has(w.tradeId) && w.nsPublicKey);
  if (!stuck.length) throw new Error("No trade needs recovering");
  await addToSet(client, privy, ids.relayConditionSetId, stuck.map((w) => w.nsPublicKey!));
  const tradeIds = stuck.map((w) => w.tradeId!);
  for (const tradeId of tradeIds) await client.reshield(tradeId);
  return { tradeIds };
}
