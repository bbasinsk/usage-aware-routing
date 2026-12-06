import type { UsageSnapshot, UsageWindow } from "./usage-routing.ts";

/** A model family with its own meter. A window without a family bills its whole provider. */
export const MODEL_FAMILIES = ["fable", "gemini", "spark"] as const;
export type ModelFamily = (typeof MODEL_FAMILIES)[number];

/** A route an assistant can pick, with the quota windows that bill it. */
export type QuotaRoute = {
  name: string;
  provider: string;
  /** The model family the route bills, as `<provider>: <family>`. */
  billing: string;
  windows: UsageWindow[];
};

type RouteFamily = {
  label: string;
  /** Model ids in this family. */
  models: RegExp;
  bills: (window: UsageWindow) => boolean;
};

const providerWide = (window: UsageWindow) => window.family === undefined;

/**
 * How each CodexBar provider bills its model families, most specific first.
 * A provider missing here gets one route that all of its windows bill.
 */
const ROUTE_FAMILIES: Readonly<Record<string, readonly RouteFamily[]>> = {
  claude: [
    { label: "fable", models: /fable/i, bills: window => providerWide(window) || window.family === "fable" },
    { label: "opus, sonnet, haiku", models: /opus|sonnet|haiku|claude/i, bills: providerWide },
  ],
  codex: [
    { label: "spark", models: /spark/i, bills: window => window.family === "spark" },
    { label: "gpt", models: /gpt|codex|o\d/i, bills: window => window.family !== "spark" },
  ],
  antigravity: [
    { label: "gemini", models: /gemini/i, bills: window => providerWide(window) || window.family === "gemini" },
  ],
};

/** OMP model providers, as OMP's model registry names them, to CodexBar providers. */
const PROVIDER_FOR_OMP: Readonly<Record<string, string>> = {
  anthropic: "claude",
  "openai-codex": "codex",
  "google-antigravity": "antigravity",
  xai: "grok",
  "xai-oauth": "grok",
};

function familiesOf(provider: string): readonly RouteFamily[] {
  return ROUTE_FAMILIES[provider] ?? [{ label: "", models: /./, bills: () => true }];
}

function billingName(provider: string, family: RouteFamily): string {
  return family.label ? `${provider}: ${family.label}` : provider;
}

function route(snapshot: UsageSnapshot, name: string, provider: string, family: RouteFamily): QuotaRoute {
  return {
    name,
    provider,
    billing: billingName(provider, family),
    windows: snapshot.windows.filter(window => window.provider === provider && family.bills(window)),
  };
}

/** One route per model family of every provider in the snapshot. */
export function familyRoutes(snapshot: UsageSnapshot): QuotaRoute[] {
  const providers = [...new Set(snapshot.windows.map(window => window.provider))];
  return providers.flatMap(provider =>
    familiesOf(provider).map(family => route(snapshot, billingName(provider, family), provider, family))
  );
}

/** The route that bills an OMP model, named after the agent that uses it. */
export function routeForOmpModel(
  snapshot: UsageSnapshot,
  name: string,
  model: { provider: string; id: string },
): QuotaRoute | undefined {
  const provider = PROVIDER_FOR_OMP[model.provider];
  if (!provider) return undefined;
  const family = familiesOf(provider).find(candidate => candidate.models.test(model.id));
  return family ? route(snapshot, name, provider, family) : undefined;
}
