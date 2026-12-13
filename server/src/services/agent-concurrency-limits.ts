/**
 * Agent Concurrency Limits Service
 * Manages global task limit (5 max) with priority queue
 * CTO + SysAdmin: no limit
 * SysAdmin: preempts all when active
 */

import { db } from "@paperclipai/db";

export interface ConcurrencyConfig {
  globalLimit: number; // max 5-10 tasks
  priorityQueue: string[]; // agent order
  excludedAgents: string[]; // CTO, SysAdmin
  parallelGroups?: Record<string, string[]>;
  sysadminPreemption: boolean;
  lastModifiedBy?: string;
  lastModifiedAt?: Date;
}

const DEFAULT_CONFIG: ConcurrencyConfig = {
  globalLimit: 5,
  priorityQueue: [
    "devops",
    "manager",
    "qa", "security", "developer", "design-ux",
    "marketing-manager", "marketing-analyst", "cmo",
    "technical-documenter", "tutorial-assistant"
  ],
  excludedAgents: ["cto", "sysadmin"],
  parallelGroups: {
    "qa-group": ["qa", "security", "developer", "design-ux"],
    "marketing-group": ["marketing-manager", "marketing-analyst", "cmo"]
  },
  sysadminPreemption: true
};

let activeTasksGlobal = 0;
let activeByAgent: Record<string, number> = {};
let sysadminActive = false;
let config = { ...DEFAULT_CONFIG };

export async function initConcurrencyLimits(companyId: string) {
  try {
    const stored = await db.concurrencyConfigs.findFirst({
      where: { companyId }
    });
    if (stored) {
      config = JSON.parse(stored.config);
    }
  } catch (err) {
    console.warn("Failed to load concurrency config, using defaults", err);
  }
}

export async function getConcurrencyConfig(companyId: string): Promise<ConcurrencyConfig> {
  return config;
}

export async function setConcurrencyConfig(
  companyId: string,
  newConfig: Partial<ConcurrencyConfig>,
  userId: string
): Promise<ConcurrencyConfig> {
  const updated = { ...config, ...newConfig, lastModifiedBy: userId, lastModifiedAt: new Date() };

  // Validate
  if (updated.globalLimit < 1 || updated.globalLimit > 50) {
    throw new Error("globalLimit must be 1-50");
  }
  if (updated.excludedAgents.length === 0) {
    throw new Error("excludedAgents cannot be empty");
  }
  if (!updated.excludedAgents.includes("cto") || !updated.excludedAgents.includes("sysadmin")) {
    throw new Error("CTO and SysAdmin must always be excluded");
  }

  // Persist
  await db.concurrencyConfigs.upsert({
    where: { companyId },
    update: { config: JSON.stringify(updated), updatedAt: new Date() },
    create: { companyId, config: JSON.stringify(updated) }
  });

  // Log
  await db.activityLog.create({
    data: {
      companyId,
      userId,
      action: "concurrency_config_update",
      details: JSON.stringify({ before: config, after: updated })
    }
  });

  config = updated;
  return config;
}

export function canAgentStartTask(agentName: string): boolean {
  // CTO + SysAdmin always can
  if (config.excludedAgents.includes(agentName)) {
    return true;
  }

  // SysAdmin active → only SysAdmin can run
  if (sysadminActive && agentName !== "sysadmin") {
    return false;
  }

  // Check agent-specific limit (1 per agent)
  if ((activeByAgent[agentName] ?? 0) >= 1) {
    return false;
  }

  // Check global limit
  if (activeTasksGlobal >= config.globalLimit) {
    return false;
  }

  return true;
}

export function agentTaskStarted(agentName: string): void {
  activeByAgent[agentName] = (activeByAgent[agentName] ?? 0) + 1;
  if (!config.excludedAgents.includes(agentName)) {
    activeTasksGlobal++;
  }

  if (agentName === "sysadmin") {
    sysadminActive = true;
  }
}

export function agentTaskEnded(agentName: string): void {
  activeByAgent[agentName] = Math.max(0, (activeByAgent[agentName] ?? 1) - 1);
  if (!config.excludedAgents.includes(agentName)) {
    activeTasksGlobal = Math.max(0, activeTasksGlobal - 1);
  }

  if (agentName === "sysadmin") {
    sysadminActive = false;
  }
}

export function getStatus() {
  return {
    activeTasksGlobal,
    activeByAgent: { ...activeByAgent },
    sysadminActive,
    config
  };
}

export async function getNextAgentInQueue(waitingAgents: string[]): Promise<string | null> {
  for (const agent of config.priorityQueue) {
    if (waitingAgents.includes(agent) && canAgentStartTask(agent)) {
      return agent;
    }
  }
  return null;
}
