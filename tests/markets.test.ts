import { expect, test } from "bun:test";
import { orderSchema } from "@avail-project/shieldtx-sdk";
import { hip3Markets, readDetail } from "../src/markets";
import { GET } from "../app/api/markets/route";

const market = { dexName: "xyz", pair: "xyz:TSLA-USD", assetId: 110000, maxLeverage: 5, onlyIsolated: true };
const detail = { ...market, markPx: "200", oraclePx: "201" };

test("the picker keeps qualified markets and the installed SDK accepts them", () => {
  const markets = hip3Markets({ markets: [market, { ...market, dexName: null, pair: "ETH-USD" }, { ...market, dexName: "abc" }] });
  expect(markets).toEqual([market]);
  expect(orderSchema.parse({ pair: market.pair, clientOrderId: crypto.randomUUID(), direction: "long", marginUsdc: "5", leverage: 2 }).pair).toBe(market.pair);
  expect(readDetail(detail, market)).toEqual(detail);
  expect(() => readDetail({ ...detail, assetId: 120000 }, market)).toThrow();
});

test("the public proxy rejects unrelated paths before fetching", async () => {
  const response = await GET(new Request("https://example.org/api/markets?pair=../account"));
  expect(response.status).toBe(400);
});
