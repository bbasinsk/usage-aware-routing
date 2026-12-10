import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeCodexBar, parseExpiry } from "../lib/codexbar.ts";
import { familyRoutes } from "../lib/routes.ts";
import {
  type QuotaStrategy,
  type RoutingSurface,
  type UsageSnapshot,
  STALE_MS,
  buildRoutingInstruction,
  completeQuotaStrategy,
  contextVersion,
  parseStrategy,
  quotaStrategyViolation,
  rankRoutes,
  resetIsUseItOrLoseIt,
} from "../lib/usage-routing.ts";
import { resolveAgentRoutes, selectAgentRoutes } from "../extensions/usage-aware-routing.ts";

// Real `CodexBarCLI usage --json` output from 2026-12-06, with account identity removed.
const FIXTURE_PATH = join(import.meta.dir, "fixtures", "codexbar-usage.json");
const fixture: unknown = JSON.parse(await readFile(FIXTURE_PATH, "utf8"));
const NOW = Date.parse("2026-12-06T20:20:00Z");
const MINUTE = 60_000;
const balanced: QuotaStrategy = { version: 1, mode: "balanced", updatedAt: 1 };
const surface: RoutingSurface = { guardsTargeted: false, guidance: [] };

const snapshot = normalizeCodexBar(fixture, NOW - 2 * MINUTE);

describe("CodexBar snapshot", () => {
  test("reads every metered provider and drops account identity", () => {
    expect(snapshot.windows.map(window => [window.id, window.label, window.family, window.remainingFraction])).toEqual([
      ["codex:secondary", "Weekly", undefined, 0.16],
      ["claude:secondary", "Weekly", undefined, 0.66],
      ["claude:claude-weekly-scoped-fable", "Fable only", "fable", 0.98],
      // The Gemini extra window repeats the primary meter and is dropped.
      ["antigravity:primary", "Gemini Models", "gemini", 1],
      ["grok:primary", "Weekly", undefined, 1],
    ]);
    expect(snapshot.resetCredits).toEqual({
      codex: { count: 2, nextExpiresAt: Date.parse("2026-12-12T22:31:22Z") },
      // Claude prints its expiry in local time without a year; March is after the December measurement.
      claude: { count: 3, nextExpiresAt: new Date(2027, 2, 8, 23, 59).getTime() },
    });
    expect(JSON.stringify(snapshot)).not.toMatch(/@|email|account/i);
  });

  test("routes by provider and model family; a family without a meter is left out", () => {
    const routes = familyRoutes(snapshot);
    expect(routes.map(route => [route.name, route.windows.map(window => window.id)])).toEqual([
      ["codex: spark", []],
      ["codex: gpt", ["codex:secondary"]],
      ["claude: fable", ["claude:secondary", "claude:claude-weekly-scoped-fable"]],
      ["claude: opus, sonnet, haiku", ["claude:secondary"]],
      ["antigravity: gemini", ["antigravity:primary"]],
      ["grok", ["grok:primary"]],
    ]);
  });
});

describe("routing context", () => {
  test("shows fresh meters and ranks the healthier routes first", () => {
    const context = buildRoutingInstruction(snapshot, surface, balanced, familyRoutes(snapshot), NOW);
    expect(context).toContain("CodexBar measured this usage 2m ago");
    expect(context).toContain("- claude Weekly: 66.0% left; resets in 1d1h;");
    expect(context).toContain("- codex Weekly: 16.0% left;");
    expect(context).toContain("- codex: 2 saved; the next expires in 6d2h, before the window after the next reset ends: use it or lose it, so spend codex freely");
    expect(context).toContain("- claude: 3 saved; the next expires in ");
    expect(context).toContain("after the window after the next reset ends: it can wait");
    const order = context.split("\n").find(line => line.startsWith("Route order"))!;
    expect(order.indexOf("claude: opus, sonnet, haiku [")).toBeLessThan(order.indexOf("codex: gpt ["));
    expect(order).toContain("codex: gpt [");
    expect(order).not.toContain("spark");
  });

  test("a stale snapshot reports unknown quota instead of old numbers", () => {
    const context = buildRoutingInstruction(snapshot, surface, balanced, familyRoutes(snapshot), snapshot.measuredAt + STALE_MS);
    expect(context).toContain("current quota is unknown");
    expect(context).not.toContain("% left");
  });

  test("the context version moves only when the advice would", () => {
    const routes = (value: UsageSnapshot) => familyRoutes(value);
    const version = contextVersion(snapshot, balanced, routes(snapshot), NOW);
    const nudged = structuredClone(snapshot);
    nudged.windows.find(window => window.id === "claude:secondary")!.remainingFraction = 0.65;
    expect(contextVersion(nudged, balanced, routes(nudged), NOW)).toBe(version);
    nudged.windows.find(window => window.id === "claude:secondary")!.remainingFraction = 0.4;
    expect(contextVersion(nudged, balanced, routes(nudged), NOW)).not.toBe(version);
    expect(contextVersion(snapshot, balanced, routes(snapshot), snapshot.measuredAt + STALE_MS)).toEndWith("|stale");
  });

  test("a targeted provider ranks first even at a deficit", () => {
    const targeted: QuotaStrategy = { version: 1, mode: "targeted", provider: "codex", updatedAt: 1 };
    expect(rankRoutes(snapshot, familyRoutes(snapshot), NOW, targeted)[0]!.names).toEqual(["codex: gpt"]);
  });
});

describe("saved reset expiry", () => {
  const measured = new Date(2026, 11, 10, 12, 24).getTime();

  test("reads Claude's display text, narrow space and all", () => {
    expect(parseExpiry("Expires Dec 15 at 8:59\u202fPM", measured)).toBe(new Date(2026, 11, 15, 20, 59).getTime());
    expect(parseExpiry("Expires Jan 2 at 12:05 AM", measured)).toBe(new Date(2027, 0, 2, 0, 5).getTime());
    expect(parseExpiry("Expires soon", measured)).toBeUndefined();
  });

  // The 2026-12-10 case: Claude's credits outlast its Dec 14 reset by a day, which is
  // too short to use up a new week, while Codex's outlast the week after Dec 16.
  const week = 7 * 24 * 60 * MINUTE;
  const dated: UsageSnapshot = {
    version: 7,
    measuredAt: measured,
    windows: [
      { provider: "claude", id: "claude:secondary", label: "Weekly", durationMs: week, resetsAt: Date.parse("2026-12-14T22:00:00Z"), remainingFraction: 0.39 },
      { provider: "claude", id: "claude:fable", label: "Fable only", family: "fable", durationMs: week, resetsAt: Date.parse("2026-12-30T00:00:00Z"), remainingFraction: 0.86 },
      { provider: "codex", id: "codex:secondary", label: "Weekly", durationMs: week, resetsAt: Date.parse("2026-12-16T23:10:53Z"), remainingFraction: 0.6 },
    ],
    resetCredits: {
      claude: { count: 4, nextExpiresAt: parseExpiry("Expires Dec 15 at 8:59 PM", measured) },
      codex: { count: 1, nextExpiresAt: Date.parse("2026-12-26T06:04:51Z") },
      grok: { count: 1 },
    },
  };

  test("a credit that expires within the window after the next reset is use it or lose it", () => {
    expect(resetIsUseItOrLoseIt(dated, "claude")).toBe(true);
    expect(resetIsUseItOrLoseIt(dated, "codex")).toBe(false);
    expect(resetIsUseItOrLoseIt(dated, "grok")).toBeUndefined();
  });

  test("the context says which credits to spend", () => {
    const context = buildRoutingInstruction(dated, surface, balanced, familyRoutes(dated), measured);
    expect(context).toContain("- claude: 4 saved; the next expires in 5d8h, before the window after the next reset ends: use it or lose it, so spend claude freely");
    expect(context).toContain("- codex: 1 saved; the next expires in ");
    expect(context).toContain("it can wait");
    expect(context).toContain("- grok: 1 saved; expiry unknown, so treat it as not expiring");
  });
});

describe("strategy", () => {
  test("parses modes and only measured providers", () => {
    expect(parseStrategy("quality", ["claude"], 5)).toEqual({ version: 1, mode: "quality", updatedAt: 5 });
    expect(parseStrategy("targeted Claude", ["claude", "codex"], 5)).toEqual({ version: 1, mode: "targeted", provider: "claude", updatedAt: 5 });
    expect(parseStrategy("targeted anthropic", ["claude", "codex"])).toBe("Choose a provider: claude, codex");
    expect(parseStrategy("fastest", ["claude"])).toStartWith("Usage:");
  });

  test("completes modes and measured providers with their credits", () => {
    expect(completeQuotaStrategy("ta", snapshot)?.map(item => item.value)).toEqual(["targeted"]);
    expect(completeQuotaStrategy("targeted c", snapshot)).toEqual([
      { value: "targeted claude", label: "claude", description: "3 saved reset credits" },
      { value: "targeted codex", label: "codex", description: "2 saved reset credits" },
    ]);
  });
});

describe("OMP agents", () => {
  const models: Record<string, { provider: string; id: string }> = {
    "@opus": { provider: "anthropic", id: "claude-opus-4-7" },
    "@fable": { provider: "anthropic", id: "claude-fable-5-2" },
    "@gpt": { provider: "openai-codex", id: "gpt-5.5" },
    "@spark": { provider: "openai-codex", id: "gpt-5.3-codex-spark" },
    "@local": { provider: "ollama", id: "qwen3" },
  };
  const agents = selectAgentRoutes(
    [
      { name: "reviewer", model: ["@opus"] },
      { name: "writer", model: ["@fable"] },
      { name: "coder", model: ["@gpt"] },
      { name: "sparky", model: ["@spark"] },
      { name: "local", model: ["@local"] },
      { name: "explore", model: ["@opus"], readOnly: true },
      { name: "disabled", model: ["@gpt"] },
    ],
    ["disabled"],
    agent => (agent as { readOnly?: boolean }).readOnly === true,
  );
  const routes = resolveAgentRoutes(snapshot, agents, spec => models[spec]);

  test("maps OMP models onto CodexBar meters", () => {
    expect(routes.map(route => [route.name, route.billing, route.windows.length])).toEqual([
      ["reviewer", "claude: opus, sonnet, haiku", 1],
      ["writer", "claude: fable", 2],
      ["coder", "codex: gpt", 1],
      ["sparky", "codex: spark", 0],
    ]);
  });

  test("the targeted guard rejects an off-target agent and honors the exception marker", () => {
    const targeted: QuotaStrategy = { version: 1, mode: "targeted", provider: "claude", updatedAt: 1 };
    expect(quotaStrategyViolation(snapshot, routes, { agent: "coder", task: "fix it" }, targeted, NOW))
      .toStartWith("Quota strategy targeted (claude) rejected agent coder. Retry with a capable option from: reviewer, writer.");
    expect(quotaStrategyViolation(snapshot, routes, { agent: "coder", task: "[quota-route-exception: required specialization]" }, targeted, NOW))
      .toBeUndefined();
    expect(quotaStrategyViolation(snapshot, routes, { agent: "coder", task: "fix it" }, targeted, snapshot.measuredAt + STALE_MS))
      .toBeUndefined();
  });
});

describe("cli hook", () => {
  async function harness() {
    const dir = await mkdtemp(join(tmpdir(), "usage-routing-"));
    // Shift the fixture so its windows reset in the future relative to the real clock.
    const shift = Date.now() - NOW;
    const shifted = JSON.stringify(fixture).replace(/"(\d{4}-\d\d-\d\dT[\d:.]+Z)"/g, (_, iso: string) =>
      JSON.stringify(new Date(Date.parse(iso) + shift).toISOString()));
    await writeFile(join(dir, "usage.json"), shifted);
    const fake = join(dir, "codexbar");
    await writeFile(fake, `#!/bin/sh\ncat '${join(dir, "usage.json")}'\n`, { mode: 0o755 });
    const run = async (event: string, session = "s1") => {
      const child = Bun.spawn(["bun", join(import.meta.dir, "..", "cli.ts"), "hook", "claude"], {
        env: { ...process.env, USAGE_ROUTING_STATE_DIR: join(dir, "state"), USAGE_ROUTING_CODEXBAR: fake },
        stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: event, session_id: session })),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(await child.exited).toBe(0);
      expect(stderr).toBe("");
      return stdout;
    };
    return { run };
  }

  test("adds context at session start and repeats it only when it changes", async () => {
    const { run } = await harness();
    const start = JSON.parse(await run("SessionStart"));
    expect(start.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(start.hookSpecificOutput.additionalContext).toContain("- claude Weekly: 66.0% left");
    expect(start.hookSpecificOutput.additionalContext).toContain("In Claude Code, pick a claude route with the Agent tool's model.");
    expect(await run("UserPromptSubmit")).toBe("");
    expect(await run("UserPromptSubmit", "s2")).toContain("66.0% left");
    expect(await run("PreToolUse")).toBe("");
  });
});
