import { useEffect, useState } from "react";
import { hip3Markets, readDetail, type MarketDetail } from "./markets";

const main = ["ETH-USD", "BTC-USD", "HYPE-USD"];

export function MarketPicker({ pair, onChange, disabled }: {
  pair: string;
  onChange: (pair: string, detail?: MarketDetail) => void;
  disabled: boolean;
}) {
  const [markets, setMarkets] = useState<ReturnType<typeof hip3Markets>>([]);
  const [dex, setDex] = useState("");
  const [choice, setChoice] = useState("");
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const hip = !pair || pair.includes(":");

  useEffect(() => {
    if (!hip) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError("");
    async function load() {
      const response = await fetch("/api/markets" + (choice ? "?pair=" + encodeURIComponent(choice) : ""), { signal });
      if (!response.ok) throw new Error();
      const body = await response.json();
      if (signal.aborted) return;
      if (!choice) {
        const list = hip3Markets(body);
        setMarkets(list);
        if (!list.length) setError("No active HIP-3 markets on this network.");
      } else {
        const selected = markets.find(m => m.pair === choice);
        if (!selected) throw new Error();
        onChange(choice, readDetail(body, selected));
      }
    }
    void load().catch(() => {
      if (!signal.aborted) setError("Could not verify markets. Check the coordinator URL and deployment.");
    }).finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [hip, choice, reload, onChange]);

  function reset() {
    setChoice("");
    setDex("");
    setMarkets([]);
    onChange("");
    setReload(n => n + 1);
  }

  return <fieldset className="venue" disabled={disabled}>
    <div className="row">
      <label>Venue
        <select value={hip ? "hip3" : "main"} onChange={e => {
          if (e.target.value === "hip3") reset();
          else { setChoice(""); setError(""); setLoading(false); onChange("ETH-USD"); }
        }}>
          <option value="main">Hyperliquid · Main</option>
          <option value="hip3">HIP-3 · Builder dex</option>
        </select>
      </label>
      {hip && <label>Dex
        <select value={dex} onChange={e => { setDex(e.target.value); setChoice(""); onChange(""); }}>
          <option value="">Select dex</option>
          {[...new Set(markets.map(m => m.dexName))].map(name => <option key={name} value={name!}>{name}</option>)}
        </select>
      </label>}
      <label>Market
        <select disabled={hip && !dex} value={hip ? choice : pair} onChange={e => {
          if (hip) { onChange(""); setChoice(e.target.value); }
          else onChange(e.target.value);
        }}>
          {hip && <option value="">Select market</option>}
          {(hip ? markets.filter(m => m.dexName === dex).map(m => m.pair) : main).map(p => <option key={p}>{p}</option>)}
        </select>
      </label>
      {hip && <button type="button" onClick={reset}>Reload markets</button>}
    </div>
    {hip && <p role="status" className="muted small">{error || (loading ? "Loading market data…" :
      "Only USDC-collateralized dexes can open positions. The coordinator checks collateral before funding.")}</p>}
  </fieldset>;
}
