import { z } from "zod";

const market = z.object({
  pair: z.string(),
  dexName: z.string().nullable(),
  assetId: z.number().int().nonnegative(),
  maxLeverage: z.number().int().positive(),
  onlyIsolated: z.boolean().nullish(),
});

export function hip3Markets(body: unknown) {
  return z.object({ markets: z.array(market) }).parse(body).markets
    .filter(m => m.dexName && m.pair.startsWith(m.dexName + ":") && /^[\w]+:[\w]+-USD$/.test(m.pair))
    .sort((a, b) => a.pair.localeCompare(b.pair));
}

const detail = market.extend({ markPx: z.string(), oraclePx: z.string() });
export type MarketDetail = z.infer<typeof detail>;

export function readDetail(body: unknown, selected: ReturnType<typeof hip3Markets>[number]) {
  const m = detail.parse(body);
  if (m.pair !== selected.pair || m.dexName !== selected.dexName || m.assetId !== selected.assetId) {
    throw new Error("Market identity changed");
  }
  return m;
}
