/**
 * Heartbeat health ("pulse") of an agent.
 *
 * `idle` alone does not tell "no work" apart from "silently stuck", so the
 * dashboard flags agents whose last heartbeat is older than a threshold:
 * - healthy:  silence < per-agent threshold (default 6h)
 * - late:     silence >= per-agent threshold
 * - no_pulse: silence >= 24h (global), or the agent never beat and has existed
 *             for at least that long
 * Paused/terminated/pending-approval agents and agents with muted alerts are
 * excluded: their silence is expected.
 *
 * The per-agent override lives in `runtimeConfig.heartbeatAlert`:
 * `{ "thresholdHours": 1..168, "muted": boolean }`.
 */

export const AGENT_HEARTBEAT_HEALTH_STATES = ["healthy", "late", "no_pulse"] as const;
export type AgentHeartbeatHealth = (typeof AGENT_HEARTBEAT_HEALTH_STATES)[number];

export const DEFAULT_AGENT_HEARTBEAT_ALERT_HOURS = 6;
export const AGENT_HEARTBEAT_NO_PULSE_HOURS = 24;
export const MIN_AGENT_HEARTBEAT_ALERT_HOURS = 1;
export const MAX_AGENT_HEARTBEAT_ALERT_HOURS = 168;

/** Statuses whose silence is expected and never alerts. */
export const AGENT_HEARTBEAT_EXEMPT_STATUSES = ["paused", "terminated", "pending_approval"] as const;

export interface AgentHeartbeatAlertConfig {
  thresholdHours: number;
  muted: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads `runtimeConfig.heartbeatAlert`, falling back to defaults on any invalid value. */
export function readAgentHeartbeatAlertConfig(runtimeConfig: unknown): AgentHeartbeatAlertConfig {
  const raw = isRecord(runtimeConfig) && isRecord(runtimeConfig.heartbeatAlert)
    ? runtimeConfig.heartbeatAlert
    : {};
  const hours = typeof raw.thresholdHours === "number" && Number.isFinite(raw.thresholdHours)
    ? raw.thresholdHours
    : DEFAULT_AGENT_HEARTBEAT_ALERT_HOURS;
  return {
    thresholdHours: Math.min(MAX_AGENT_HEARTBEAT_ALERT_HOURS, Math.max(MIN_AGENT_HEARTBEAT_ALERT_HOURS, hours)),
    muted: raw.muted === true,
  };
}

export interface AgentHeartbeatHealthInput {
  status: string;
  lastHeartbeatAt: Date | string | null;
  createdAt: Date | string;
  runtimeConfig?: unknown;
}

export interface AgentHeartbeatHealthResult {
  /** null when the agent is exempt (paused/terminated/pending approval/muted). */
  health: AgentHeartbeatHealth | null;
  /** Seconds since the last heartbeat (or creation when it never beat). */
  silenceSeconds: number;
  thresholdHours: number;
  neverBeat: boolean;
}

function toMillis(value: Date | string): number {
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

export function computeAgentHeartbeatHealth(
  agent: AgentHeartbeatHealthInput,
  now: Date = new Date(),
): AgentHeartbeatHealthResult {
  const config = readAgentHeartbeatAlertConfig(agent.runtimeConfig);
  const neverBeat = agent.lastHeartbeatAt === null;
  // A freshly hired agent that has not run yet is measured from its creation,
  // so it only turns red after a full no-pulse window without any heartbeat.
  const since = toMillis(agent.lastHeartbeatAt ?? agent.createdAt);
  const silenceSeconds = Math.max(0, Math.floor((now.getTime() - since) / 1000));
  const exempt = config.muted
    || (AGENT_HEARTBEAT_EXEMPT_STATUSES as readonly string[]).includes(agent.status);
  let health: AgentHeartbeatHealth | null = null;
  if (!exempt) {
    if (silenceSeconds >= AGENT_HEARTBEAT_NO_PULSE_HOURS * 3600) health = "no_pulse";
    else if (silenceSeconds >= config.thresholdHours * 3600) health = "late";
    else health = "healthy";
  }
  return { health, silenceSeconds, thresholdHours: config.thresholdHours, neverBeat };
}
