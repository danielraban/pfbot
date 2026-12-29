import Anthropic from "@anthropic-ai/sdk";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { copySkips, readTools, statusDigest } from "./agent-tools";
import { agentMaxUsd, agentNumber, agentStartsOn } from "./env";
import { skipCategory } from "./replay";

/**
 * The desk agent: Claude watching the bot for the user (plan: get-a-plan-together-adaptive-sprout.md). Phase 1 is
 * read-only - it reports and suggests; no tool it has changes the bot. Never on the trade path: it reads logs and engine
 * state on its own clock (a tick every AGENT_TICK_MIN, a daily review at AGENT_REPORT_HOUR, chat from the desk).
 */

const MODEL = "claude-opus-5-5";
// $ per million tokens (Claude Opus 5.5): input, output, cache read, cache write (5 min, 1.25x).
const PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
const LOG = "data/agent.jsonl";
const STATE = "data/agent-state.json";
const CHAT_KEEP = 30;
const NOTES_KEEP = 100;

const SYSTEM = `You watch a live Solana memecoin trading bot (pump.fun) for its owner and report to them on their trading desk.
The bot copies chosen wallets' first buys and exits on its own rules. Real money: every buy and sell is live.

What you know about this bot:
- Copy exits: the live ones are in the status tool (copy and replayExits); go by those. A copy stop loss always applies.
- Paper copies ("If copied") are fees off, no stop: they read a bit high.

Rules for you:
- You cannot change the bot yet (read-only phase): when something should change, say exactly what (which wallet, which setting, to what) and why, with the numbers.
- Never claim a trade route works unless a trade through it landed. Say when a skip was the right call.
- The owner is not deeply technical: plain words, concrete numbers (SOL, %, counts), short. No tables wider than 5 columns.
- When asked "why did we miss/buy X", use the why and skips tools and name the exact rule.`;

type Note = { at: number; kind: "tick" | "report" | "chat" | "error"; text: string; costUsd?: number };
type ChatTurn = { role: "user" | "assistant"; text: string; at: number };
type State = { on: boolean; lastReportDay?: string; spend: { day: string; usd: number }; chat: ChatTurn[]; notes: Note[]; busy?: string; lastTickAt?: number; startedAt?: number };

/** The local date: the budget day and the daily review (AGENT_REPORT_HOUR) both go by the clock on the wall. */
const today = () => new Date().toLocaleDateString("en-CA");

function state(): State {
  const g = globalThis as typeof globalThis & { __pfbotAgent?: State };
  return (g.__pfbotAgent ??= { on: process.env.AGENT_ON !== "0", spend: { day: today(), usd: 0 }, chat: [], notes: [] });
}

export const agentConfig = () => ({
  hasKey: Boolean(process.env.ANTHROPIC_API_KEY?.trim() || process.env.ANTHROPIC_AUTH_TOKEN?.trim()),
  maxUsdDay: agentMaxUsd(process.env.AGENT_MAX_USD_DAY),
  tickMin: agentNumber(process.env.AGENT_TICK_MIN, 15),
  reportHour: Math.min(23, Math.floor(agentNumber(process.env.AGENT_REPORT_HOUR, 8))),
});

async function save(): Promise<void> {
  const s = state();
  await writeFile(STATE, JSON.stringify({ on: s.on, lastReportDay: s.lastReportDay, spend: s.spend, chat: s.chat })).catch(() => undefined);
}

function note(n: Note): void {
  const s = state();
  s.notes = [n, ...s.notes].slice(0, NOTES_KEEP);
  void appendFile(LOG, JSON.stringify(n) + "\n").catch(() => undefined);
}

function spent(usage: Anthropic.Beta.BetaUsage | undefined): number {
  if (!usage) return 0;
  const usd =
    ((usage.input_tokens ?? 0) * PRICE.input + (usage.output_tokens ?? 0) * PRICE.output + (usage.cache_read_input_tokens ?? 0) * PRICE.cacheRead + (usage.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite) / 1e6;
  const s = state();
  if (s.spend.day !== today()) s.spend = { day: today(), usd: 0 };
  s.spend.usd += usd;
  return usd;
}

/** One agent run: the tool loop over read-only tools, its final text and what it cost. Runs one at a time. */
async function run(messages: Anthropic.Beta.BetaMessageParam[], effort: "low" | "medium" | "high", what: string): Promise<{ text: string; costUsd: number }> {
  const s = state();
  while (s.busy) await new Promise((r) => setTimeout(r, 500));
  s.busy = what;
  let cost = 0;
  try {
    const runner = new Anthropic().beta.messages.toolRunner({
      model: MODEL,
      max_tokens: 16_000,
      system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
      tools: readTools,
      messages,
      thinking: { type: "adaptive" },
      output_config: { effort },
      max_iterations: 12,
    });
    let last: Anthropic.Beta.BetaMessage | null = null;
    for await (const message of runner) {
      cost += spent(message.usage);
      last = message;
    }
    const text = (last?.content ?? []).flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n").trim();
    if (last?.stop_reason === "refusal") return { text: "(declined to answer)", costUsd: cost };
    return { text: text || "(no answer)", costUsd: cost };
  } finally {
    s.busy = undefined;
    void save();
  }
}

// Spend from an earlier day counts as 0: with AGENT_MAX_USD_DAY=0 a new day is still over budget.
const overBudget = () => (state().spend.day === today() ? state().spend.usd : 0) >= agentConfig().maxUsdDay;

/** A desk chat message: answered with the last CHAT_KEEP turns as context (text only). */
export async function agentChat(text: string): Promise<{ reply: string; costUsd: number; warning?: string }> {
  const s = state();
  if (!agentConfig().hasKey) return { reply: "No ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) in .env yet: add one and restart the desk.", costUsd: 0 };
  const history: Anthropic.Beta.BetaMessageParam[] = s.chat.map((t) => ({ role: t.role, content: t.text }));
  s.chat.push({ role: "user", text, at: Date.now() });
  try {
    const { text: reply, costUsd } = await run([...history, { role: "user", content: text }], "high", "chat");
    s.chat = [...s.chat, { role: "assistant" as const, text: reply, at: Date.now() }].slice(-CHAT_KEEP);
    return { reply, costUsd, ...(overBudget() ? { warning: `Over today's $${agentConfig().maxUsdDay} agent budget: ticks are paused, chat still answers.` } : {}) };
  } catch (err) {
    const msg = err instanceof Anthropic.APIError ? `API ${err.status}: ${err.message}` : err instanceof Error ? err.message : String(err);
    s.chat.pop();
    note({ at: Date.now(), kind: "error", text: `chat failed: ${msg.slice(0, 200)}` });
    return { reply: `Could not answer: ${msg.slice(0, 200)}`, costUsd: 0 };
  }
}

/** The daily review: replays, wallets, skips, closed trades, and what it would change. */
export async function agentReport(): Promise<Note | null> {
  if (!agentConfig().hasKey) return null;
  try {
    const { text, costUsd } = await run(
      [
        {
          role: "user",
          content:
            "Daily review. Use status, wallets, closed (30), skips (24 h), replay skips (3 days) and replay timestops (7 days). Report in this order: 1) yesterday-to-now P/L and what drove it; 2) wallets to promote to copy, demote to watch, or retune (time stop) - with their numbers; 3) skip rules: any that cost us winners or saved us; 4) settings you would change and to what; 5) anything broken (stuck sells, errors). Under 250 words.",
        },
      ],
      "high",
      "daily review",
    );
    const n: Note = { at: Date.now(), kind: "report", text, costUsd };
    note(n);
    state().lastReportDay = today();
    void save();
    return n;
  } catch (err) {
    note({ at: Date.now(), kind: "error", text: `daily review failed: ${err instanceof Error ? err.message.slice(0, 200) : err}` });
    return null;
  }
}

/** A tick: a code-built digest; the agent speaks only when something needs the owner (else it answers NOTHING). */
async function tick(): Promise<void> {
  const s = state();
  const since = s.lastTickAt ?? Date.now() - agentConfig().tickMin * 60_000;
  s.lastTickAt = Date.now();
  const skips = await copySkips(since);
  const byRule: Record<string, number> = {};
  for (const r of skips) byRule[skipCategory(r.reason)] = (byRule[skipCategory(r.reason)] ?? 0) + 1;
  type DeskError = { at: number; side?: string; mint?: string; error?: string };
  const errors = (await readFile("data/desk-errors.jsonl", "utf8").catch(() => ""))
    .split("\n")
    .flatMap((l): DeskError[] => {
      try {
        const r = JSON.parse(l) as DeskError;
        return r.at >= since ? [r] : [];
      } catch {
        return [];
      }
    });
  const digest = { status: statusDigest(), skipsSinceLastTick: { total: skips.length, byRule }, deskErrors: errors.slice(-5).map((r) => ({ side: r.side, mint: r.mint, error: r.error?.slice(0, 120) })) };
  const { text, costUsd } = await run(
    [{ role: "user", content: `Tick (every ${agentConfig().tickMin} min). Digest:\n${JSON.stringify(digest)}\n\nIf something needs the owner's attention or you would suggest a change, say it in at most 4 short lines (use tools only if you must check something). Otherwise reply exactly: NOTHING` }],
    "low",
    "tick",
  );
  if (text.trim() !== "NOTHING") note({ at: Date.now(), kind: "tick", text, costUsd });
}

/** Started with the server (instrumentation.ts): loads saved state, then the tick and daily review clocks. */
export async function startAgent(): Promise<void> {
  const s = state();
  if (s.startedAt) return;
  s.startedAt = Date.now();
  try {
    const saved = JSON.parse(await readFile(STATE, "utf8")) as Partial<State>;
    s.on = agentStartsOn(process.env.AGENT_ON, saved.on);
    s.lastReportDay = saved.lastReportDay;
    if (saved.spend?.day === today()) s.spend = saved.spend;
    s.chat = (saved.chat ?? []).slice(-CHAT_KEEP);
  } catch {
    // first start
  }
  const text = await readFile(LOG, "utf8").catch(() => "");
  s.notes = text
    .split("\n")
    .filter(Boolean)
    .slice(-NOTES_KEEP)
    .flatMap((l): Note[] => {
      try {
        return [JSON.parse(l) as Note];
      } catch {
        return [];
      }
    })
    .reverse();
  if (!agentConfig().hasKey) return;
  // One clock, checked every minute: the daily review once a day from AGENT_REPORT_HOUR, ticks every AGENT_TICK_MIN.
  setInterval(() => {
    if (!s.on || s.busy || overBudget()) return;
    const cfg = agentConfig();
    if (s.lastReportDay !== today() && new Date().getHours() >= cfg.reportHour) {
      void agentReport();
      return;
    }
    if (cfg.tickMin > 0 && Date.now() - (s.lastTickAt ?? 0) >= cfg.tickMin * 60_000) {
      void tick().catch((err) => note({ at: Date.now(), kind: "error", text: `tick failed: ${err instanceof Error ? err.message.slice(0, 200) : err}` }));
    }
  }, 60_000).unref?.();
}

export function setAgentOn(on: boolean): void {
  state().on = on;
  void save();
}

/** What the desk's Agent tab shows. */
export function agentView() {
  const s = state();
  const cfg = agentConfig();
  return { on: s.on, ...cfg, busy: s.busy ?? null, spendTodayUsd: s.spend.day === today() ? Math.round(s.spend.usd * 100) / 100 : 0, lastReportDay: s.lastReportDay ?? null, notes: s.notes.slice(0, 50), chat: s.chat };
}
