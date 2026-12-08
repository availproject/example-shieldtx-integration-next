# @shieldtx/sdk

Browser client for ShieldTX: shielded balance, trading, deposits and
withdrawals, user-owned wallet setup, and the popup protocol between a partner
app and the ShieldTX auth app.

| Entry point | For |
| --- | --- |
| `@shieldtx/sdk` | The client (`createShieldTx`), signers, schemas and note crypto |
| `@shieldtx/sdk/react` | `useShieldTx()`, for partner apps |
| `@shieldtx/sdk/popup` | `openShieldTx()` (partner page) and `serveShieldTx()` (ShieldTX auth app) |

The package ships TypeScript source. With Next.js, add
`transpilePackages: ["@shieldtx/sdk"]`. React is an optional peer dependency,
needed only for `/react`. Privy is not a dependency: pass in your session's
values.

## Partner apps

Use the hook inside your existing `PrivyProvider`. Every root signature happens
in the ShieldTX popup; your page never sees a signature request.

```tsx
import { usePrivy } from "@privy-io/react-auth";
import { useShieldTx } from "@shieldtx/sdk/react";

const { user, getAccessToken } = usePrivy();
const shieldtx = useShieldTx({
  apiUrl: "https://coordinator.example", // the coordinator root
  getAccessToken,
  userId: user?.id,
  appId: process.env.NEXT_PUBLIC_PRIVY_APP_ID,
  userOwned: true, // the user creates and owns their wallets
});

await shieldtx.connect();          // from a button: opens the popup
await shieldtx.setupWallets(2);    // user-owned: 2 position/relay pairs
const balance = await shieldtx.client?.balance(); // never opens the popup
await shieldtx.client?.open(order);               // approved in the popup
```

The hook returns `client`, `connect`, `disconnect`, `setupWallets`,
`recoverShields`, `renewReadSession`, `unshield`, `authorizeWithdrawals`,
`withdrawalToken`, `clearWithdrawalToken`, `setupReady`, `canConnect`,
`connected` and `error`. Call anything that opens the popup from a user action.

## The client

```ts
import { createShieldTx, directSigner, hostedSigner } from "@shieldtx/sdk";

const client = createShieldTx({
  api: { kind: "native", url: "https://coordinator.example" }, // or kind: "partner"
  getToken: () => privy.getAccessToken(), // asked for on every call
  signer: directSigner(rootPublicKeyHex, (bytes) => signWithRoot(bytes)),
  accountId,          // partner connections only
  userId: () => uid,  // optional: refuse responses after the user changes
});
```

- `kind: "partner"` calls `/api/shieldtx/*`; `kind: "native"` calls `/v1/*`.
  Both return the same shapes.
- `directSigner` signs with the user's Nightshade root (the auth app, native
  apps). `hostedSigner` sends `open`, `unshield` and `readToken` to the popup
  instead.
- Without a signer, only reads that need no signature work.

| Area | Methods |
| --- | --- |
| Reads | `config()`, `account()`, `order(clientOrderId)`, `balance()`, `stream(signal)`, `get(path, signal)` |
| Trading | `estimate(order)`, `open(order)`, `close(tradeId)`, `action(tradeId, action)`, `reshield(tradeId)` |
| Funds | `deposit(amount, wallet)`, `unshield({ amountUsdc, recipient })`, `readToken()`, `withdrawals(readToken)`, `claim(withdrawal, wallet)` |
| User-owned | `policy()`, `agents(addresses)`, `addSetItems(...)`, `registerWallets(...)` |
| Partner | `connect(requesterToken)` (auth app only), `disconnect()` |

`open` is safe to retry: keep the same order and `clientOrderId`. A lost
response is replayed with the same signed body, and a reloaded page reconciles
its pending order before signing again. Errors from the coordinator are
`ShieldTxApiError` with `status`, `code` and `retryable`; check `code`
(for example `READ_SESSION_REQUIRED`, `READ_TOKEN_REJECTED`), not the message.

## User-owned wallets

Where the user's Privy session runs (the auth app or a native app):

```ts
import { recoverShields, setupUserOwned, type PrivyWallets } from "@shieldtx/sdk";

const privy: PrivyWallets = {
  createWallet: (chain, signers) => /* user-owned wallet with these signers */,
  signRequest: (request) => /* the user's privy-authorization-signature */,
};
await setupUserOwned(client, privy, 2); // policy, wallets, set writes, then registration
await recoverShields(client, privy);    // trades parked at their shield
```

Sets are written before registration: a registered wallet is tradable at once.

## The ShieldTX auth app

```ts
import { serveShieldTx } from "@shieldtx/sdk/popup";

const session = serveShieldTx({ partnerOrigin, onRequest: showToUser });
// From the approve button:
await session.approve((operation, requesterToken) => run(operation, requesterToken));
// From cancel, or when the signed-in user changes:
session.cancel();
```

Nothing runs until the user approves. `connect` asks the partner page for its
token only after approval. Errors reach the partner page cut to 300 characters.

## Development

```sh
bun install
bun test
bunx tsc --noEmit
```
