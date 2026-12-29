// Runs the Tech tab's read on given pump.fun coins and prints the verdict; nothing is kept or logged.
//   node --experimental-strip-types --env-file=.env scripts/tech-check.mjs <mint...>
// The metadata link comes from the mint's Token-2022 metadata on the free public RPC (the desk gets it from the create message).
import { techCheck, techConfig } from "../lib/tech.ts";

if (!techConfig().hasKey) console.log("no ANTHROPIC_API_KEY: the classifier call will fail");
for (const mint of process.argv.slice(2)) {
  const res = await fetch("https://api.mainnet-beta.solana.com", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "jsonParsed" }] }),
  });
  const info = res.ok ? (await res.json().catch(() => null))?.result?.value?.data?.parsed?.info : null;
  const coin = info?.extensions?.find((e) => e.extension === "tokenMetadata")?.state;
  if (!coin?.uri) {
    console.log(mint, "no Token-2022 metadata link", res.status);
    continue;
  }
  console.log(mint, coin.symbol, JSON.stringify(await techCheck(coin.uri, coin.symbol, coin.name), null, 1));
}
