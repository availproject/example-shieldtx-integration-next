import type { Operation } from "./operation";

/** Who signs with the user's Nightshade root. `publicKey` is the root, 0x hex. */
export type Signer = {
  publicKey: string;
  signBytes(bytes: Uint8Array): Promise<Uint8Array>;
  /** Set by `hostedSigner`: signing operations run in the ShieldTX popup instead. */
  hosted?: (operation: Operation) => Promise<unknown>;
};

/** The caller holds the root: the ShieldTX popup itself, or a native app. */
export const directSigner = (publicKey: string, sign: (bytes: Uint8Array) => Promise<Uint8Array>): Signer => ({
  publicKey,
  signBytes: sign,
});

/** A partner page: opens, withdrawals and read tokens go through the popup; the page never signs. */
export const hostedSigner = (publicKey: string, run: (operation: Operation) => Promise<unknown>): Signer => ({
  publicKey,
  signBytes: async () => {
    throw new Error("Signing happens in the ShieldTX popup");
  },
  hosted: run,
});
