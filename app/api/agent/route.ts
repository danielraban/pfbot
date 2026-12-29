import { agentChat, agentReport, agentView, setAgentOn, startAgent } from "@/lib/agent";
import { FORBIDDEN, foreign, offHost } from "@/lib/same-site";

/** The desk's Agent tab: its notes, chat and spend (GET); chat, a review now, on/off (POST). */

export async function GET(req: Request) {
  if (offHost(req)) return FORBIDDEN();
  void startAgent();
  return Response.json(agentView());
}

export async function POST(req: Request) {
  if (foreign(req)) return FORBIDDEN();
  void startAgent();
  const body = (await req.json().catch(() => ({}))) as { action?: string; text?: unknown; on?: unknown };
  if (body.action === "chat") {
    const text = typeof body.text === "string" ? body.text.trim().slice(0, 4_000) : "";
    if (!text) return Response.json({ error: "empty message" }, { status: 400 });
    return Response.json(await agentChat(text));
  }
  if (body.action === "report") return Response.json({ note: await agentReport() });
  if (body.action === "on") {
    if (typeof body.on !== "boolean") return Response.json({ error: "on must be true or false" }, { status: 400 });
    setAgentOn(body.on);
    return Response.json(agentView());
  }
  return Response.json({ error: "unknown action" }, { status: 400 });
}
