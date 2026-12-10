import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ModelFamily, QuotaRoute } from "./routes.ts";

/** A snapshot this old is refreshed. */
export const REFRESH_MS = 10 * 60 * 1000;
/** A snapshot this old is not used for ranking: its quota is unknown. */
export const STALE_MS = 30 * 60 * 1000;
const RESERVE_FRACTION = 0.1;

export const STATE_DIR = process.env.USAGE_ROUTING_STATE_DIR ?? join(homedir(), ".cache", "usage-aware-routing");
export const SNAPSHOT_PATH = join(STATE_DIR, "usage.json");
export const STRATEGY_PATH = join(STATE_DIR, "strategy.json");
export const SESSIONS_PATH = join(STATE_DIR, "sessions.json");
export const ROUTING_HEADER = "## Live provider quota for subagent routing";

export type UsageWindow = {
  /** CodexBar provider id, such as `claude` or `codex`. */
  provider: string;
  id: string;
  label: string;
  /** Set when the window bills only one model family of its provider. */
  family?: ModelFamily;
  durationMs?: number;
  resetsAt?: number;
  remainingFraction: number;
};

/** A provider's saved limit-reset credits. */
export type ResetCredits = {
  count: number;
  /** When the soonest credit expires; undefined when CodexBar does not say. */
  nextExpiresAt?: number;
};

export type UsageSnapshot = {
  version: 7;
  /** When CodexBar measured these windows. */
  measuredAt: number;
  windows: UsageWindow[];
  /** Saved limit-reset credits per provider; a provider with none is absent. */
  resetCredits: Record<string, ResetCredits>;
};

export type QuotaStrategy =
  | { version: 1; mode: "balanced"; updatedAt: number }
  | { version: 1; mode: "targeted"; provider: string; updatedAt: number };

export type RoutingStrategy = QuotaStrategy | { version: 1; mode: "quality"; updatedAt: number };

export const DEFAULT_STRATEGY: QuotaStrategy = { version: 1, mode: "balanced", updatedAt: 0 };

export const QUALITY_INSTRUCTION = `${ROUTING_HEADER}
Active strategy: quality. Quota data is intentionally omitted. Pick the best-fitting model for each subagent task on capability alone; ignore quota pressure and cost. Still match model strength to the task: a stronger model is best only when it improves the result.`;

export type AutocompleteItem = { value: string; label: string; description?: string };

const STRATEGY_MODE_COMPLETIONS: readonly AutocompleteItem[] = [
  { value: "balanced", label: "balanced", description: "Balance task suitability with quota pressure" },
  { value: "quality", label: "quality", description: "Pick the best model for each task, ignoring quota" },
  { value: "targeted", label: "targeted", description: "Prefer one subscription provider" },
];

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function isStale(snapshot: UsageSnapshot, now: number): boolean {
  return now - snapshot.measuredAt >= STALE_MS;
}

type Pace = { timeRemainingMs?: number; deficitFraction?: number; surplusFraction?: number };

export function calculatePace(window: UsageWindow, now = Date.now()): Pace {
  const timeRemainingMs = window.resetsAt === undefined ? undefined : Math.max(0, window.resetsAt - now);
  if (timeRemainingMs === undefined || window.durationMs === undefined || window.durationMs <= 0) {
    return { timeRemainingMs };
  }
  const balance = window.remainingFraction - clamp01(timeRemainingMs / window.durationMs);
  return { timeRemainingMs, deficitFraction: Math.max(0, -balance), surplusFraction: Math.max(0, balance) };
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return "unknown";
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days) return `${days}d${hours}h`;
  if (hours) return `${hours}h${mins}m`;
  return `${mins}m`;
}

function percent(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

function paceText(window: UsageWindow, now: number): string {
  const pace = calculatePace(window, now);
  if (pace.deficitFraction === undefined || pace.surplusFraction === undefined) return "pace unknown";
  if (pace.deficitFraction >= 0.001) return `${percent(pace.deficitFraction)} deficit`;
  if (pace.surplusFraction >= 0.001) return `${percent(pace.surplusFraction)} ahead`;
  return "on pace";
}

export type RouteQuota = {
  name: string;
  provider: string;
  billing: string;
  deficitFraction: number;
  headroomFraction: number;
  reserveReached: boolean;
  paceUnknown: boolean;
};

/** Measures each route. A route with no window is left out, not guessed. */
export function evaluateRoutes(routes: readonly QuotaRoute[], now: number): RouteQuota[] {
  return routes.flatMap(route => {
    if (!route.windows.length) return [];
    const deficits = route.windows.flatMap(window => {
      const deficit = calculatePace(window, now).deficitFraction;
      return deficit === undefined ? [] : [deficit];
    });
    return [{
      name: route.name,
      provider: route.provider,
      billing: route.billing,
      deficitFraction: deficits.length ? Math.max(...deficits) : Number.POSITIVE_INFINITY,
      headroomFraction: Math.min(...route.windows.map(window => window.remainingFraction)),
      reserveReached: route.windows.some(window => window.remainingFraction <= RESERVE_FRACTION),
      paceUnknown: deficits.length !== route.windows.length,
    }];
  });
}

function compareQuota(left: RouteQuota, right: RouteQuota, strategy: QuotaStrategy, resetCredits: Record<string, ResetCredits>): number {
  const targeted = (quota: RouteQuota) =>
    strategy.mode === "targeted"
    && quota.provider === strategy.provider
    && (!quota.reserveReached || resetCredits[strategy.provider] !== undefined);
  return Number(targeted(right)) - Number(targeted(left))
    || Number(left.reserveReached) - Number(right.reserveReached)
    || Number(left.paceUnknown) - Number(right.paceUnknown)
    || left.deficitFraction - right.deficitFraction
    || right.headroomFraction - left.headroomFraction
    || left.name.localeCompare(right.name);
}

/**
 * Whether a provider's soonest saved reset is lost unless used now: it expires
 * before the window after the provider's next scheduled reset ends, so waiting
 * for that reset and using up the new window would outlast it. The provider's
 * longest shared window sets the schedule. Unknown when CodexBar gives no
 * expiry or no window schedule.
 */
export function resetIsUseItOrLoseIt(snapshot: UsageSnapshot, provider: string): boolean | undefined {
  const expiresAt = snapshot.resetCredits[provider]?.nextExpiresAt;
  const schedule = snapshot.windows
    .filter(window => window.provider === provider && window.family === undefined
      && window.resetsAt !== undefined && window.durationMs !== undefined)
    .sort((left, right) => right.durationMs! - left.durationMs!)[0];
  if (expiresAt === undefined || !schedule) return undefined;
  return expiresAt < schedule.resetsAt! + schedule.durationMs!;
}

function resetCreditText(snapshot: UsageSnapshot, provider: string, credits: ResetCredits, now: number): string {
  const saved = `${credits.count} saved`;
  if (credits.nextExpiresAt === undefined) return `${saved}; expiry unknown, so treat it as not expiring`;
  const expires = `the next expires in ${formatDuration(credits.nextExpiresAt - now)}`;
  switch (resetIsUseItOrLoseIt(snapshot, provider)) {
    case true: return `${saved}; ${expires}, before the window after the next reset ends: use it or lose it, so spend ${provider} freely`;
    case false: return `${saved}; ${expires}, after the window after the next reset ends: it can wait`;
    case undefined: return `${saved}; ${expires}; the reset schedule is unknown, so treat it as not expiring`;
  }
}

export type RankedRoute = RouteQuota & { names: string[] };

/** Routes sorted by quota pressure; routes billed the same way are grouped into one entry. */
export function rankRoutes(
  snapshot: UsageSnapshot,
  routes: readonly QuotaRoute[],
  now: number,
  strategy: QuotaStrategy,
): RankedRoute[] {
  const sorted = evaluateRoutes(routes, now).sort((left, right) => compareQuota(left, right, strategy, snapshot.resetCredits));
  const groups: RankedRoute[] = [];
  for (const candidate of sorted) {
    const previous = groups.at(-1);
    if (previous?.billing === candidate.billing) previous.names.push(candidate.name);
    else groups.push({ ...candidate, names: [candidate.name] });
  }
  return groups;
}

function routeOrderLine(groups: readonly RankedRoute[], strategy: QuotaStrategy): string | undefined {
  if (!groups.length) return undefined;
  const order = groups.map(group => {
    const deficit = group.paceUnknown ? "pace unknown" : `${percent(group.deficitFraction)} deficit`;
    const reserve = group.reserveReached ? ", reserve reached" : "";
    const billing = group.names.length === 1 && group.names[0] === group.billing ? "" : `${group.billing}; `;
    return `${group.names.join("/")} [${billing}${deficit}, ${percent(group.headroomFraction)} left${reserve}]`;
  });
  const kind = strategy.mode === "balanced"
    ? "advisory quota ranking; not a model-selection order"
    : "left to right; apply only after capability fit";
  return `Route order (${kind}): ${order.join(" > ")}`;
}

export const QUOTA_EXCEPTION_MARKER = "[quota-route-exception:";

export type RoutingSurface = {
  /** How to reach each route from this surface. */
  guidance: readonly string[];
  /** Whether a tool-call guard rejects off-target calls under the targeted strategy. */
  guardsTargeted: boolean;
};

const SCOPE_NOTE = "Scope: a route is billed by its provider's shared windows and by any window named for its model family. Providers and windows not listed are unknown; never invent them.";

/** The routing context for a prompt, or a note that quota is unknown when the snapshot is stale. */
export function buildRoutingInstruction(
  snapshot: UsageSnapshot,
  surface: RoutingSurface,
  strategy: QuotaStrategy,
  routes: readonly QuotaRoute[],
  now = Date.now(),
): string {
  const age = formatDuration(Math.max(0, now - snapshot.measuredAt));
  if (isStale(snapshot, now)) {
    return `${ROUTING_HEADER}
CodexBar has not returned usage for ${age}, so current quota is unknown. Do not rank subagent routes by quota; pick models on capability, and do not act on older quota figures.`;
  }

  const rows = snapshot.windows.map(window => {
    const pace = calculatePace(window, now);
    const reserve = window.remainingFraction <= RESERVE_FRACTION ? "; reserve reached" : "";
    return `- ${window.provider} ${window.label}: ${percent(window.remainingFraction)} left; resets in ${formatDuration(pace.timeRemainingMs)}; ${paceText(window, now)}${reserve}`;
  });
  const resetCredits = Object.entries(snapshot.resetCredits)
    .map(([provider, credits]) => `- ${provider}: ${resetCreditText(snapshot, provider, credits, now)}`);
  const routeOrder = routeOrderLine(rankRoutes(snapshot, routes, now, strategy), strategy);
  const strategyPolicy = strategy.mode === "balanced"
    ? "Balanced strategy: weigh task suitability and quota pressure together. Prefer healthier quota routes for routine or well-specified work when expected results are comparable. Prefer the stronger-fitting model when its capabilities are likely to materially improve correctness, judgment, or completeness, or reduce rework. Do not downgrade solely because another route has a lower deficit or appears earlier in the route order. Likewise, do not choose a stronger model without a task-specific benefit. Treat quota pressure as a reason to conserve capacity, not an automatic veto. Handle exhaustion and reserve restrictions separately."
    : `Targeted strategy: capability and required specialization still set the eligible routes, then MUST prefer ${strategy.provider} even when it is at a pace deficit. Within ${strategy.provider}, prefer the strongest eligible model when it can materially improve the result; do not down-tier merely to conserve its quota. Fall back off-target only when no eligible target route exists, the target is unavailable, or it has reached the 10% reserve with no saved reset credits.`;

  return [
    ROUTING_HEADER,
    `CodexBar measured this usage ${age} ago and refreshes it automatically. Do not query CodexBar yourself.`,
    `Active strategy: ${describeStrategy(strategy)}.`,
    ...rows,
    ...(resetCredits.length ? ["Saved reset credits:", ...resetCredits] : []),
    ...(routeOrder ? [routeOrder] : []),
    strategyPolicy,
    ...surface.guidance,
    ...(strategy.mode === "targeted" && surface.guardsTargeted ? [
      `A task call that violates the targeted strategy is rejected before spawning. Retry with a listed capable agent, or add ${QUOTA_EXCEPTION_MARKER} required specialization] to that task's instructions when specialization or an explicit user choice must override quota routing.`,
    ] : []),
    SCOPE_NOTE,
  ].join("\n");
}

/**
 * A key that changes when the context says something new: the strategy, the
 * route order, a route's headroom by 5 points, or the snapshot going stale.
 */
export function contextVersion(
  snapshot: UsageSnapshot,
  strategy: RoutingStrategy,
  routes: readonly QuotaRoute[],
  now: number,
): string {
  const strategyKey = `${describeStrategy(strategy)}:${strategy.updatedAt}`;
  if (strategy.mode === "quality") return strategyKey;
  if (isStale(snapshot, now)) return `${strategyKey}|stale`;
  const order = rankRoutes(snapshot, routes, now, strategy)
    .map(group => `${group.names.join("/")}=${Math.round(group.headroomFraction * 20)}${group.reserveReached ? "!" : ""}`);
  return `${strategyKey}|${order.join(",")}`;
}

/** Under the targeted strategy, the reason to reject a task call that picks an off-target agent. */
export function quotaStrategyViolation(
  snapshot: UsageSnapshot,
  routes: readonly QuotaRoute[],
  input: Record<string, unknown>,
  strategy: RoutingStrategy,
  now = Date.now(),
): string | undefined {
  if (strategy.mode !== "targeted" || isStale(snapshot, now)) return undefined;

  const candidates = evaluateRoutes(routes, now);
  const context = typeof input.context === "string" ? input.context : "";
  const rawTasks = Array.isArray(input.tasks) ? input.tasks : [input];
  const credits = snapshot.resetCredits[strategy.provider]?.count ?? 0;

  for (const rawTask of rawTasks) {
    if (!rawTask || typeof rawTask !== "object" || Array.isArray(rawTask)) continue;
    const task = rawTask as Record<string, unknown>;
    const instructions = `${context}\n${typeof task.task === "string" ? task.task : ""}`.toLowerCase();
    if (instructions.includes(QUOTA_EXCEPTION_MARKER)) continue;
    const agent = typeof task.agent === "string" && task.agent.trim() ? task.agent.trim() : "task";
    const selected = candidates.find(candidate => candidate.name === agent);
    if (!selected) continue;

    let alternatives: RouteQuota[] = [];
    if (selected.provider !== strategy.provider) {
      alternatives = candidates.filter(candidate =>
        candidate.provider === strategy.provider && (!candidate.reserveReached || credits > 0)
      );
    } else if (selected.reserveReached && credits === 0) {
      alternatives = candidates.filter(candidate =>
        candidate.name !== agent && !candidate.reserveReached && !candidate.paceUnknown && candidate.deficitFraction < 0.001
      );
    }
    if (!alternatives.length) continue;

    alternatives.sort((left, right) => compareQuota(left, right, strategy, snapshot.resetCredits));
    const names = [...new Set(alternatives.map(candidate => candidate.name))].slice(0, 8);
    return `Quota strategy targeted (${strategy.provider}) rejected agent ${agent}. Retry with a capable option from: ${names.join(", ")}. If none satisfies required specialization or the user explicitly requested ${agent}, retry with ${QUOTA_EXCEPTION_MARKER} required specialization] in the task context.`;
  }
  return undefined;
}

function isRoutingStrategy(value: unknown): value is RoutingStrategy {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.version !== 1 || typeof candidate.updatedAt !== "number" || !Number.isFinite(candidate.updatedAt)) return false;
  if (candidate.mode === "balanced" || candidate.mode === "quality") return true;
  return candidate.mode === "targeted" && typeof candidate.provider === "string" && candidate.provider.length > 0;
}

export async function readStrategy(): Promise<RoutingStrategy> {
  try {
    const parsed: unknown = JSON.parse(await readFile(STRATEGY_PATH, "utf8"));
    return isRoutingStrategy(parsed) ? parsed : DEFAULT_STRATEGY;
  } catch {
    return DEFAULT_STRATEGY;
  }
}

export async function writeStrategy(strategy: RoutingStrategy): Promise<void> {
  await writeJsonAtomically(STRATEGY_PATH, strategy);
}

export function describeStrategy(strategy: RoutingStrategy): string {
  return strategy.mode === "targeted" ? `targeted (${strategy.provider})` : strategy.mode;
}

export function snapshotProviders(snapshot: UsageSnapshot | undefined): string[] {
  return snapshot ? [...new Set(snapshot.windows.map(window => window.provider))].sort() : [];
}

/**
 * Parses `balanced`, `quality`, or `targeted <provider>`, where the provider is
 * one the snapshot measures. Returns an error message for anything else.
 */
export function parseStrategy(args: string, providers: readonly string[], now = Date.now()): RoutingStrategy | string {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  if ((parts[0] === "balanced" || parts[0] === "quality") && parts.length === 1) {
    return { version: 1, mode: parts[0], updatedAt: now };
  }
  if (parts[0] === "targeted" && parts.length === 2) {
    const provider = providers.find(candidate => candidate.toLowerCase() === parts[1]!.toLowerCase());
    if (provider) return { version: 1, mode: "targeted", provider, updatedAt: now };
    return providers.length ? `Choose a provider: ${providers.join(", ")}` : "No providers with usage data are available.";
  }
  return "Usage: balanced | quality | targeted <provider>";
}

export function completeQuotaStrategy(argumentPrefix: string, snapshot: UsageSnapshot | undefined): AutocompleteItem[] | null {
  const input = argumentPrefix.trimStart();
  if (!input.includes(" ")) {
    const modes = STRATEGY_MODE_COMPLETIONS.filter(item => item.value.startsWith(input.toLowerCase()));
    return modes.length ? modes.map(item => ({ ...item })) : null;
  }
  const targeted = /^targeted\s+(\S*)$/i.exec(input);
  if (!targeted || !snapshot) return null;
  const prefix = targeted[1]!.toLowerCase();
  const matches = snapshotProviders(snapshot)
    .filter(provider => provider.toLowerCase().startsWith(prefix))
    .map(provider => {
      const credits = snapshot.resetCredits[provider]?.count ?? 0;
      return {
        value: `targeted ${provider}`,
        label: provider,
        description: credits ? `${credits} saved reset credit${credits === 1 ? "" : "s"}` : "Target this subscription provider",
      };
    });
  return matches.length ? matches : null;
}

export async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
