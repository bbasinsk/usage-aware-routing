#!/usr/bin/env bun
// Usage-aware routing for any harness that runs Claude Code or Codex: Orca,
// Paseo, T3 Code, or a plain terminal all fire the agent CLI's user hooks.
//
//   bun cli.ts hook claude|codex      SessionStart and UserPromptSubmit hook
//   bun cli.ts status [claude|codex]  print the context a session would get
//   bun cli.ts refresh                measure usage through CodexBar now
//   bun cli.ts strategy [balanced | quality | targeted <provider>]
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { currentSnapshot, readSnapshot, refreshSnapshot } from "./lib/codexbar.ts";
import { familyRoutes } from "./lib/routes.ts";
import {
  QUALITY_INSTRUCTION,
  SESSIONS_PATH,
  type RoutingStrategy,
  type RoutingSurface,
  type UsageSnapshot,
  buildRoutingInstruction,
  contextVersion,
  describeStrategy,
  parseStrategy,
  readStrategy,
  snapshotProviders,
  writeJsonAtomically,
  writeStrategy,
} from "./lib/usage-routing.ts";

type AgentCli = "claude" | "codex";

const STANDING_REQUEST = "This quota context is the user's standing request to weigh quota when choosing a subagent model. A model the user or the project instructions name still wins.";

const SURFACES: Readonly<Record<AgentCli, RoutingSurface>> = {
  claude: {
    guardsTargeted: false,
    guidance: [
      "In Claude Code, pick a claude route with the Agent tool's model. Reach another provider's route through a worker that runs that agent, such as an Orca or Paseo worker or the Codex plugin.",
      STANDING_REQUEST,
    ],
  },
  codex: {
    guardsTargeted: false,
    guidance: [
      "In Codex, a codex route is one of your own subagents. Reach another provider's route through a worker that runs that agent, such as an Orca or Paseo worker.",
      STANDING_REQUEST,
    ],
  },
};

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function refreshInBackground(): void {
  // A detached refresh outlives the hook, so the prompt never waits on CodexBar.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "refresh", "--quiet"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

const logger = { warn: (message: string, details?: Record<string, unknown>) => process.stderr.write(`${message} ${details ? JSON.stringify(details) : ""}\n`) };

function routingContext(snapshot: UsageSnapshot | undefined, strategy: RoutingStrategy, agent: AgentCli, now: number): string | undefined {
  if (strategy.mode === "quality") return QUALITY_INSTRUCTION;
  if (!snapshot) return undefined;
  return buildRoutingInstruction(snapshot, SURFACES[agent], strategy, familyRoutes(snapshot), now);
}

type SessionLedger = { version: 1; sessions: Record<string, { contextVersion: string; seenAt: number }> };

async function readLedger(): Promise<SessionLedger> {
  try {
    const parsed = JSON.parse(await readFile(SESSIONS_PATH, "utf8")) as SessionLedger;
    return parsed?.version === 1 && parsed.sessions && typeof parsed.sessions === "object" ? parsed : { version: 1, sessions: {} };
  } catch {
    return { version: 1, sessions: {} };
  }
}

/** Records the version shown to a session. Returns whether that session already had it. */
async function markShown(sessionId: string, version: string, now: number): Promise<boolean> {
  const ledger = await readLedger();
  const alreadyShown = ledger.sessions[sessionId]?.contextVersion === version;
  for (const [id, entry] of Object.entries(ledger.sessions)) {
    if (now - entry.seenAt > SESSION_TTL_MS) delete ledger.sessions[id];
  }
  ledger.sessions[sessionId] = { contextVersion: version, seenAt: now };
  await writeJsonAtomically(SESSIONS_PATH, ledger);
  return alreadyShown;
}

/**
 * SessionStart (startup, resume, clear, compact) always adds the context.
 * UserPromptSubmit adds it again only when it says something new.
 */
async function hook(agent: AgentCli): Promise<void> {
  const input = JSON.parse(await new Response(Bun.stdin.stream()).text() || "{}") as { hook_event_name?: unknown; session_id?: unknown };
  const event = input.hook_event_name;
  if (event !== "SessionStart" && event !== "UserPromptSubmit") return;

  const strategy = await readStrategy();
  const snapshot = strategy.mode === "quality" ? undefined : await currentSnapshot(refreshInBackground, logger);
  const now = Date.now();
  const context = routingContext(snapshot, strategy, agent, now);
  if (!context) return;

  if (typeof input.session_id === "string") {
    const version = snapshot ? contextVersion(snapshot, strategy, familyRoutes(snapshot), now) : describeStrategy(strategy);
    const alreadyShown = await markShown(input.session_id, version, now);
    if (event === "UserPromptSubmit" && alreadyShown) return;
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }));
}

function agentArg(value: string | undefined): AgentCli | undefined {
  return value === "claude" || value === "codex" ? value : undefined;
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "hook": {
      const agent = agentArg(rest[0]);
      if (!agent) throw new Error("Usage: cli.ts hook claude|codex");
      await hook(agent);
      return 0;
    }
    case "status": {
      const strategy = await readStrategy();
      const snapshot = await currentSnapshot(() => {}, logger);
      process.stdout.write(`${routingContext(snapshot, strategy, agentArg(rest[0]) ?? "claude", Date.now()) ?? "No usage snapshot. Run `bun cli.ts refresh` to see why."}\n`);
      return 0;
    }
    case "refresh": {
      const quiet = rest.includes("--quiet");
      const snapshot = await refreshSnapshot().catch(error => {
        if (!quiet) process.stderr.write(`CodexBar refresh failed: ${error instanceof Error ? error.message : String(error)}\n`);
        return null;
      });
      if (snapshot === null) return 1;
      if (!quiet) process.stdout.write(snapshot ? `Measured ${snapshot.windows.length} windows: ${snapshotProviders(snapshot).join(", ")}\n` : "Another refresh is running.\n");
      return 0;
    }
    case "strategy": {
      if (!rest.length) {
        process.stdout.write(`Quota strategy: ${describeStrategy(await readStrategy())}\n`);
        return 0;
      }
      const parsed = parseStrategy(rest.join(" "), snapshotProviders(await readSnapshot()));
      if (typeof parsed === "string") {
        process.stderr.write(`${parsed}\n`);
        return 1;
      }
      await writeStrategy(parsed);
      process.stdout.write(`Quota strategy set to ${describeStrategy(parsed)}.\n`);
      return 0;
    }
    default:
      process.stderr.write("Usage: cli.ts hook claude|codex | status [claude|codex] | refresh | strategy [balanced | quality | targeted <provider>]\n");
      return 1;
  }
}

if (import.meta.main) {
  const isHook = process.argv[2] === "hook";
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`usage-aware routing failed: ${error instanceof Error ? error.message : String(error)}\n`);
    // A quota hint must never break a session.
    process.exitCode = isHook ? 0 : 1;
  }
}
