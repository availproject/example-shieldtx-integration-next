# ShieldTX partner integration example

A Next.js example that adds ShieldTX to an existing Privy login and trading UI.

- **[Integration guide](https://app.notion.com/p/avail-project/ShieldTX-Partner-Integration-Guide-40fe67c666dd804ab451c78cef146d69?source=copy_link)** — setup, user flows and session handling.
- **[OpenAPI specification](openapi.json)** — coordinator endpoints, authentication, schemas and errors.
- **[Frontend example](src/App.tsx)** — connection, balance polling, deposits and trading wired into a UI.

## Run locally

Use Bun and Node.js 20.9+. Register your public Privy app ID, verification public
key and frontend origin with ShieldTX, and obtain the coordinator URL.

```sh
bun install --frozen-lockfile --ignore-scripts
cp .env.example .env.local
```

Set `NEXT_PUBLIC_PRIVY_APP_ID` to your existing app ID and
`NEXT_PUBLIC_SHIELDTX_API_URL` to the supplied coordinator URL (a trailing
`/api/shieldtx` is accepted). Both values are public frontend configuration.

```sh
bun run dev --port 3000
```

Open `http://localhost:3000` and use that exact origin in your app registration.
If your Privy app restricts allowed origins, add it under **Configuration → App
settings → Domains**. The hook discovers the hosted ShieldTX login origin through
`/config`.

## Frontend files

| File | What to use it for |
| --- | --- |
| [App.tsx](src/App.tsx) | Working button, form, polling and error-handling examples |
| [`@avail-project/shieldtx-sdk/react`](https://www.npmjs.com/package/@avail-project/shieldtx-sdk) | `useShieldTx()`: `connect()`, `disconnect()`, `renewReadSession()` and the authenticated client |
| [`@avail-project/shieldtx-sdk`](https://www.npmjs.com/package/@avail-project/shieldtx-sdk) | Account, balance, deposit, estimate, open, close, action and reshield calls; payload validation and canonical encoding |

Use `useShieldTx()` inside your existing `PrivyProvider`, passing `usePrivy()`'s `getAccessToken` and `user?.id`. Call connection,
session renewal and trade opening from user actions; the example polls balances
and account state automatically. Initial wallet setup happens during connection.

Run `bun test` and `bun run typecheck` to check the example.

The SDK is the published npm package
[`@avail-project/shieldtx-sdk`](https://www.npmjs.com/package/@avail-project/shieldtx-sdk).
To take a new release, raise its version in `package.json` and run `bun install`.

## Test HIP-3

Set `NEXT_PUBLIC_SHIELDTX_API_URL` to the same coordinator in Stratium and
the ShieldTX approval app before building. Use Bun with the committed patch
and lockfile in both apps until the published SDK accepts qualified pairs.
The Next.js server must be able to reach the coordinator's public
`/v1/markets` and `/v1/markets/{pair}` routes.

In **Open a shielded position**, choose **HIP-3**, then a dex and market.
Browsing does not sign or submit anything. Mark and oracle are snapshots
from selection time. **Reload markets** clears the selection and reads again.
The catalogue includes non-USDC markets, which the coordinator rejects before
funding. Use a USDC dex on testnet with local agents enabled. Verify the
full pair in the approval window, then check the dex, asset ID and stage in
**Positions & operations**. Signing an open can spend funds.
