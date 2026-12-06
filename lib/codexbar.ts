// Reads subscription usage from CodexBar's bundled CLI and keeps one shared
// snapshot that every harness reads.
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { MODEL_FAMILIES, type ModelFamily } from "./routes.ts";
import {
  REFRESH_MS,
  SNAPSHOT_PATH,
  STALE_MS,
  type UsageSnapshot,
  type UsageWindow,
  writeJsonAtomically,
} from "./usage-routing.ts";

export const CODEXBAR_CLI = process.env.USAGE_ROUTING_CODEXBAR
  ?? "/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI";
const CODEXBAR_TIMEOUT_MS = 20_000;
const LOCK_PATH = `${SNAPSHOT_PATH}.lock`;
const LOCK_STALE_MS = 2 * 60 * 1000;
const RATE_WINDOW_KEYS = ["primary", "secondary", "tertiary"] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function timestamp(value: unknown): number | undefined {
  return typeof value === "string" ? finite(Date.parse(value)) : undefined;
}

function familyOf(text: string): ModelFamily | undefined {
  const lower = text.toLowerCase();
  return MODEL_FAMILIES.find(family => lower.includes(family));
}

function toWindow(provider: string, key: string, label: string, raw: unknown): UsageWindow | undefined {
  const window = record(raw);
  const usedPercent = finite(window?.usedPercent);
  if (!window || usedPercent === undefined) return undefined;
  const minutes = finite(window.windowMinutes);
  return {
    provider,
    id: `${provider}:${key}`,
    label,
    family: familyOf(`${key} ${label}`),
    durationMs: minutes === undefined ? undefined : minutes * 60_000,
    resetsAt: timestamp(window.resetsAt),
    remainingFraction: Math.max(0, Math.min(1, (100 - usedPercent) / 100)),
  };
}

function sameMeter(left: UsageWindow, right: UsageWindow): boolean {
  return left.remainingFraction === right.remainingFraction
    && left.resetsAt === right.resetsAt
    && left.durationMs === right.durationMs;
}

/** Saved limit resets: a structured count, or a "Limit Reset Credits" detail row such as "3 available". */
function resetCreditsOf(entry: Record<string, unknown>, usage: Record<string, unknown>): number | undefined {
  const structured = finite(record(entry.resetCredits)?.available);
  if (structured !== undefined) return Math.floor(structured);
  for (const section of Array.isArray(usage.details) ? usage.details : []) {
    for (const row of Array.isArray(record(section)?.rows) ? record(section)!.rows as unknown[] : []) {
      const cells = record(row);
      if (typeof cells?.label !== "string" || !/reset credits/i.test(cells.label)) continue;
      const count = typeof cells.value === "string" ? /^(\d+) available/.exec(cells.value)?.[1] : undefined;
      if (count !== undefined) return Number(count);
    }
  }
  return undefined;
}

/**
 * Converts `CodexBarCLI usage --json` into a snapshot. Account identity is
 * dropped. A provider without a usable window adds nothing.
 */
export function normalizeCodexBar(payload: unknown, measuredAt: number): UsageSnapshot {
  const windows: UsageWindow[] = [];
  const resetCredits: Record<string, number> = {};
  for (const rawEntry of Array.isArray(payload) ? payload : []) {
    const entry = record(rawEntry);
    const usage = record(entry?.usage);
    if (!entry || !usage || typeof entry.provider !== "string") continue;
    const provider = entry.provider;
    const labels = record(entry.rateWindowLabels) ?? {};

    const providerWindows: UsageWindow[] = [];
    for (const key of RATE_WINDOW_KEYS) {
      const label = typeof labels[key] === "string" ? labels[key] as string : key;
      const window = toWindow(provider, key, label, usage[key]);
      if (window) providerWindows.push(window);
    }
    for (const rawExtra of Array.isArray(usage.extraRateWindows) ? usage.extraRateWindows : []) {
      const extra = record(rawExtra);
      if (typeof extra?.id !== "string") continue;
      const window = toWindow(provider, extra.id, typeof extra.title === "string" ? extra.title : extra.id, extra.window);
      // CodexBar repeats some meters as an extra window; keep the first.
      if (window && !providerWindows.some(existing => sameMeter(existing, window))) providerWindows.push(window);
    }
    if (!providerWindows.length) continue;
    windows.push(...providerWindows);

    const credits = resetCreditsOf(entry, usage);
    if (credits) resetCredits[provider] = credits;
  }
  return { version: 6, measuredAt, windows, resetCredits };
}

function isSnapshot(value: unknown): value is UsageSnapshot {
  const candidate = record(value);
  return candidate?.version === 6
    && finite(candidate.measuredAt) !== undefined
    && Array.isArray(candidate.windows)
    && candidate.windows.every(window => {
      const fields = record(window);
      return typeof fields?.provider === "string" && typeof fields.id === "string" && typeof fields.label === "string"
        && finite(fields.remainingFraction) !== undefined;
    })
    && record(candidate.resetCredits) !== undefined;
}

export async function readSnapshot(): Promise<UsageSnapshot | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(SNAPSHOT_PATH, "utf8"));
    return isSnapshot(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function runCodexBar(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      CODEXBAR_CLI,
      ["usage", "--json", "--no-color"],
      { timeout: CODEXBAR_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      // CodexBar exits non-zero when one provider fails but still prints the others.
      (error, stdout, stderr) => stdout.trim() ? resolve(stdout) : reject(new Error(stderr.trim() || error?.message || "CodexBar printed no usage")),
    );
  });
}

async function acquireLock(now: number): Promise<boolean> {
  await mkdir(dirname(LOCK_PATH), { recursive: true, mode: 0o700 });
  try {
    await mkdir(LOCK_PATH);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  try {
    if (now - (await stat(LOCK_PATH)).mtimeMs < LOCK_STALE_MS) return false;
    await rm(LOCK_PATH, { recursive: true, force: true });
    await mkdir(LOCK_PATH);
    return true;
  } catch {
    return false;
  }
}

/**
 * Measures usage now and saves it. Returns undefined when another process holds
 * the refresh lock. Throws when CodexBar fails or reports no windows.
 */
export async function refreshSnapshot(): Promise<UsageSnapshot | undefined> {
  const now = Date.now();
  if (!(await acquireLock(now))) return undefined;
  try {
    const snapshot = normalizeCodexBar(JSON.parse(await runCodexBar()), Date.now());
    if (!snapshot.windows.length) throw new Error("CodexBar reported no usage windows; check its enabled providers");
    await writeJsonAtomically(SNAPSHOT_PATH, snapshot);
    return snapshot;
  } finally {
    await rm(LOCK_PATH, { recursive: true, force: true }).catch(() => {});
  }
}

export function needsRefresh(snapshot: UsageSnapshot | undefined, now: number): boolean {
  if (!snapshot || now - snapshot.measuredAt >= REFRESH_MS) return true;
  return snapshot.windows.some(window => window.resetsAt !== undefined && window.resetsAt <= now);
}

export type Logger = { warn(message: string, details?: Record<string, unknown>): void };

/**
 * The shared snapshot, never older than it must be. A due refresh runs in the
 * background while the cached snapshot is still fresh enough to rank; it runs
 * in the foreground when there is no snapshot or the snapshot is stale.
 * Never throws: on failure it returns the cached snapshot, which callers
 * report as unknown quota once it goes stale.
 */
export async function currentSnapshot(
  refreshInBackground: () => void,
  logger?: Logger,
): Promise<UsageSnapshot | undefined> {
  const cached = await readSnapshot();
  const now = Date.now();
  if (!needsRefresh(cached, now)) return cached;
  if (cached && now - cached.measuredAt < STALE_MS && !cached.windows.some(window => (window.resetsAt ?? Infinity) <= now)) {
    refreshInBackground();
    return cached;
  }
  try {
    return await refreshSnapshot() ?? await readSnapshot();
  } catch (error) {
    logger?.warn("usage-aware routing: CodexBar refresh failed", { error: error instanceof Error ? error.message : String(error) });
    return cached;
  }
}
