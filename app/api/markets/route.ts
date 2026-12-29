// Same-origin, public market reads only. Never forward browser cookies or tokens.
const root = (process.env.NEXT_PUBLIC_SHIELDTX_API_URL ?? "http://localhost:4102")
  .replace(/\/$/, "").replace(/\/api\/shieldtx$/, "");

export async function GET(request: Request) {
  const pair = new URL(request.url).searchParams.get("pair");
  if (pair !== null && !/^[a-zA-Z0-9_]+:[a-zA-Z0-9_]+-USD$/.test(pair)) {
    return Response.json({ error: "Invalid market" }, { status: 400 });
  }
  const url = root + "/v1/markets" + (pair ? "/" + encodeURIComponent(pair) : "");
  try {
    const response = await fetch(url, {
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return Response.json({ error: "Market unavailable" }, { status: response.status });
    return Response.json(await response.json(), { headers: { "Cache-Control": "no-store" } });
  } catch {
    return Response.json({ error: "Market service unavailable" }, { status: 502 });
  }
}
