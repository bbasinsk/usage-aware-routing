import { currentSnapshot, readSnapshot, refreshSnapshot } from "../lib/codexbar.ts";
import { type QuotaRoute, routeForOmpModel } from "../lib/routes.ts";
import {
  type AutocompleteItem,
  type RoutingSurface,
  type UsageSnapshot,
  QUALITY_INSTRUCTION,
  ROUTING_HEADER,
  buildRoutingInstruction,
  completeQuotaStrategy,
  describeStrategy,
  parseStrategy,
  quotaStrategyViolation,
  readStrategy,
  snapshotProviders,
  writeStrategy,
} from "../lib/usage-routing.ts";

const OMP_SURFACE: RoutingSurface = {
  guardsTargeted: true,
  guidance: [
    "The route order is resolved from current project, user, plugin, and bundled agent definitions and their model selectors; never infer a stale allowlist.",
  ],
};

type ResolvedModel = { provider: string; id: string };
type AgentRoute = { name: string; modelSelectors: string[] };

type BeforeAgentStartEvent = {
  systemPrompt: string[];
};

type BeforeAgentStartContext = {
  cwd: string;
  models: {
    resolve(spec: string): ResolvedModel | undefined;
  };
};

type ToolCallEvent = {
  toolName: string;
  input: Record<string, unknown>;
};

type ToolCallResult = {
  block?: boolean;
  reason?: string;
};

type StrategyCommandContext = {
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    select(title: string, options: string[]): Promise<string | undefined>;
  };
};

type PiApi = {
  getActiveTools(): string[];
  logger?: { warn(message: string, details?: Record<string, unknown>): void };
  on(
    event: "before_agent_start",
    handler: (event: BeforeAgentStartEvent, ctx: BeforeAgentStartContext) => Promise<unknown> | unknown,
  ): void;
  on(
    event: "tool_call",
    handler: (event: ToolCallEvent, ctx: BeforeAgentStartContext) => Promise<ToolCallResult | undefined> | ToolCallResult | undefined,
  ): void;
  registerCommand(
    name: "quota-strategy",
    options: {
      description: string;
      handler: (args: string, ctx: StrategyCommandContext) => Promise<void> | void;
      getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null;
    },
  ): void;
  setLabel(label: string): void;
};

async function discoverAgentRoutes(cwd: string, logger: PiApi["logger"]): Promise<AgentRoute[]> {
  try {
    // Runtime-only import: the standalone OMP binary provides this module to
    // extensions, while keeping this file independently testable with Bun.
    const loaded: unknown = await import("@oh-my-pi/pi-coding-agent/task");
    if (!loaded || typeof loaded !== "object") return [];
    const taskModule = loaded as Record<string, unknown>;
    if (typeof taskModule.discoverAgents !== "function" || typeof taskModule.isReadOnlyAgent !== "function") return [];
    const discoverAgents = taskModule.discoverAgents as (cwd: string) => Promise<unknown>;
    const isReadOnlyAgent = taskModule.isReadOnlyAgent as (agent: unknown) => boolean;
    const { findScopedSettings } = await import("@oh-my-pi/pi-coding-agent/config/settings");
    const { cfgTaskDisabledAgents } = await import("@oh-my-pi/pi-coding-agent/task/settings");
    const settings = findScopedSettings(cwd);
    if (!settings) throw new Error("Active session settings unavailable");
    const disabledAgents = cfgTaskDisabledAgents.get(settings);
    const discovered: unknown = await discoverAgents(cwd);
    if (!discovered || typeof discovered !== "object" || !(("agents" in discovered))) return [];
    const agents = discovered.agents;
    if (!Array.isArray(agents)) return [];

    return selectAgentRoutes(agents, disabledAgents, isReadOnlyAgent);
  } catch (error) {
    logger?.warn("usage-aware routing agent discovery failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/** Picks routes for agents from their model selectors. Exported for tests. */
export function selectAgentRoutes(
  agents: unknown[],
  disabledAgents: readonly string[],
  isReadOnlyAgent: (agent: unknown) => boolean,
): AgentRoute[] {
  const routes: AgentRoute[] = [];
  for (const value of agents) {
    if (!value || typeof value !== "object" || isReadOnlyAgent(value)) continue;
    const agent = value as Record<string, unknown>;
    if (typeof agent.name !== "string" || disabledAgents.includes(agent.name)) continue;
    const selectors = Array.isArray(agent.model)
      ? agent.model.filter((selector): selector is string => typeof selector === "string")
      : [];
    routes.push({ name: agent.name, modelSelectors: selectors.length ? selectors : ["@task"] });
  }
  return routes;
}

/** Each agent's route: the first model selector that resolves, billed by that model's windows. */
export function resolveAgentRoutes(
  snapshot: UsageSnapshot,
  agents: readonly AgentRoute[],
  resolveModel: (spec: string) => ResolvedModel | undefined,
): QuotaRoute[] {
  return agents.flatMap(agent => {
    const model = agent.modelSelectors.map(resolveModel).find((value): value is ResolvedModel => value !== undefined);
    const route = model && routeForOmpModel(snapshot, agent.name, model);
    return route ? [route] : [];
  });
}

// OMP is long-lived, so a due refresh runs in this process without blocking the prompt.
let backgroundRefresh: Promise<unknown> | undefined;

function usage(logger: PiApi["logger"]): Promise<UsageSnapshot | undefined> {
  return currentSnapshot(() => {
    backgroundRefresh ??= refreshSnapshot()
      .catch(error => logger?.warn("usage-aware routing: CodexBar refresh failed", { error: error instanceof Error ? error.message : String(error) }))
      .finally(() => { backgroundRefresh = undefined; });
  }, logger);
}

async function configureStrategy(args: string, ctx: StrategyCommandContext, pi: PiApi): Promise<void> {
  if (!args.trim()) {
    ctx.ui.notify(`Quota strategy: ${describeStrategy(await readStrategy())}`, "info");
    return;
  }
  const snapshot = await usage(pi.logger);
  const providers = snapshotProviders(snapshot);
  let request = args.trim();
  if (request === "targeted") {
    const provider = await ctx.ui.select("Target subscription provider", providers);
    if (!provider) return;
    request = `targeted ${provider}`;
  }
  const strategy = parseStrategy(request, providers);
  if (typeof strategy === "string") {
    ctx.ui.notify(strategy, "warning");
    return;
  }
  await writeStrategy(strategy);
  const credits = strategy.mode === "targeted" ? snapshot?.resetCredits[strategy.provider]?.count ?? 0 : 0;
  ctx.ui.notify(
    `Quota strategy set to ${describeStrategy(strategy)}${credits ? ` with ${credits} saved reset credit${credits === 1 ? "" : "s"}` : ""}.`,
    "info",
  );
}

export default function usageAwareRouting(pi: PiApi) {
  pi.setLabel("Usage-aware subagent routing");
  // Completion is synchronous, so it reads the snapshot the last prompt loaded.
  let lastSnapshot: UsageSnapshot | undefined;
  void readSnapshot().then(snapshot => { lastSnapshot ??= snapshot; });
  pi.registerCommand("quota-strategy", {
    description: "Show or change balanced/quality/targeted subagent quota routing",
    getArgumentCompletions: argumentPrefix => completeQuotaStrategy(argumentPrefix, lastSnapshot),
    handler: (args, ctx) => configureStrategy(args, ctx, pi),
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (!pi.getActiveTools().includes("task")) return;
    const others = event.systemPrompt.filter(part => !part.startsWith(ROUTING_HEADER));
    const strategy = await readStrategy();
    if (strategy.mode === "quality") return { systemPrompt: [...others, QUALITY_INSTRUCTION] };
    const snapshot = await usage(pi.logger);
    if (!snapshot) return;
    lastSnapshot = snapshot;
    const routes = resolveAgentRoutes(snapshot, await discoverAgentRoutes(ctx.cwd, pi.logger), spec => ctx.models.resolve(spec));
    return { systemPrompt: [...others, buildRoutingInstruction(snapshot, OMP_SURFACE, strategy, routes)] };
  });
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "task") return;
    const strategy = await readStrategy();
    if (strategy.mode !== "targeted") return;
    const snapshot = await usage(pi.logger);
    if (!snapshot) return;
    const routes = resolveAgentRoutes(snapshot, await discoverAgentRoutes(ctx.cwd, pi.logger), spec => ctx.models.resolve(spec));
    const reason = quotaStrategyViolation(snapshot, routes, event.input, strategy);
    return reason ? { block: true, reason } : undefined;
  });
}
