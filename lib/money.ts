/** `raw` token units with `decimals` as a trimmed decimal string. */
export function formatUnits(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const frac = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** Parse a SOL string into lamports. Rejects more than 9 decimal places. */
export function solToLamports(sol: string): bigint {
  const s = sol.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error("SOL amount must be a number");
  const [whole, frac = ""] = s.split(".");
  if (frac.length > 9) throw new Error("SOL amount has more than 9 decimal places");
  const padded = (frac + "000000000").slice(0, 9);
  return BigInt(whole) * 1_000_000_000n + BigInt(padded);
}

/** Parse a token amount with `decimals` places into raw units. Rejects more decimals than the token has. */
export function toUnits(ui: string, decimals: number): bigint {
  const s = ui.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error("amount must be a number");
  const [whole, frac = ""] = s.split(".");
  if (frac.length > decimals) throw new Error(`amount has more than ${decimals} decimal places`);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals) || "0");
}
