// Next.js calls register() once when the server starts. Start the auto engine here, so exits on
// open positions (stop loss, copy exits) run right after a restart even before the page is opened.
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { exitOnSignal, startAuto } = await import("./lib/auto");
  exitOnSignal();
  try {
    startAuto();
  } catch (err) {
    // A bad setting (settings() throws) must not stop the server from starting; the page shows it.
    console.error("auto engine did not start:", err instanceof Error ? err.message : err);
  }
  // Extra wallets' take profit / stop loss orders: watched from boot, like the bot's exits.
  try {
    await (await import("./lib/wallet-orders")).startWalletOrders();
  } catch (err) {
    console.error("wallet orders did not start:", err instanceof Error ? err.message : err);
  }
  // The desk agent's tick and daily review clocks (idle without ANTHROPIC_API_KEY). Failing must not stop the server.
  try {
    await (await import("./lib/agent")).startAgent();
  } catch (err) {
    console.error("agent did not start:", err instanceof Error ? err.message : err);
  }
  // The BNB and Base wallet feeds (display only). Last, and failing must not stop the server.
  try {
    await (await import("./lib/bnb")).startBnb();
  } catch (err) {
    console.error("BNB feed did not start:", err instanceof Error ? err.message : err);
  }
  try {
    await (await import("./lib/bnb")).baseFeed.start();
  } catch (err) {
    console.error("Base feed did not start:", err instanceof Error ? err.message : err);
  }
}
