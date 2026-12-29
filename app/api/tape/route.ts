import { settings } from "@/lib/env";
import { solUsd } from "@/lib/sol-price";
import { FORBIDDEN, foreign } from "@/lib/same-site";
import { startAuto } from "@/lib/auto";
import { flowSnapshot, onCap, onFlow, onWallet, sentCaps, startTape, walletMints } from "@/lib/tape";
import { walletAddress } from "@/lib/trade";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(req: Request) {
  if (foreign(req)) return FORBIDDEN();
  startTape(settings().senderUrl ?? undefined);
  const body = (await req.json().catch(() => ({}))) as { bags?: unknown };
  // The page's wallet coins (and the coin open in the trade panel): priced live like the bot's positions.
  if (Array.isArray(body.bags)) walletMints(body.bags.filter((mint): mint is string => typeof mint === "string"));
  return Response.json({ ok: true });
}

export function GET() {
  startTape(settings().senderUrl ?? undefined);
  startAuto();
  const encoder = new TextEncoder();
  let unsubscribeCap = () => {};
  let unsubscribeFlow = () => {};
  let unsubscribeWallet = () => {};
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let price: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const stream = new ReadableStream({
    start(controller) {
      // Async work (the SOL price) can finish after the tab has gone, so writes check first.
      const write = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          closed = true;
        }
      };
      const send = (event: string, data: unknown) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      unsubscribeCap = onCap((tick) => send("cap", tick), true);
      // In the same ordered stream as the ticks: a reconnect catches up on what it missed, with no read racing a tick.
      for (const tick of sentCaps()) send("cap", tick);
      send("flow", flowSnapshot());
      unsubscribeFlow = onFlow((rows) => send("flow", rows));
      // No wallet key: nothing to watch.
      try {
        unsubscribeWallet = onWallet(walletAddress(), () => send("wallet", {}));
      } catch {}
      const pushPrice = () => {
        void solUsd().then((usd) => send("sol", { usd }));
      };
      pushPrice();
      price = setInterval(pushPrice, 60_000);
      heartbeat = setInterval(() => {
        write(`: ping\n\n`);
      }, 15_000);
    },
    cancel() {
      closed = true;
      unsubscribeCap();
      unsubscribeFlow();
      unsubscribeWallet();
      if (heartbeat) clearInterval(heartbeat);
      if (price) clearInterval(price);
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
