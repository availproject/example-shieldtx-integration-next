"use client";

import dynamic from "next/dynamic";

const ShieldTxApp = dynamic(() => import("../../src/providers").then(module => module.ShieldTxApp), {
  ssr: false,
  loading: () => <main>Loading ShieldTX…</main>,
});

/** The same app, with the user creating and owning their wallets and cosigning rules. */
export default function UserOwnedPage() {
  return <ShieldTxApp userOwned />;
}
