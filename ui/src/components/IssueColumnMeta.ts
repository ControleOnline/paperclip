import type { InboxIssueColumn } from "../lib/inbox";

// Column labels, picker descriptions and grid widths of the task list columns.

export const issueColumnLabels: Record<InboxIssueColumn, string> = {
  status: "Status",
  id: "ID",
  assignee: "Responsible",
  kickedOffBy: "Kicked off by",
  project: "Project",
  workspace: "Workspace",
  parent: "Parent task",
  labels: "Tags",
  cost: "Cost",
  updated: "Last updated",
};

const issueColumnDescriptions: Record<InboxIssueColumn, string> = {
  status: "Task state chip on the left edge.",
  id: "Ticket identifier like PAP-1009.",
  assignee: "Responsible agent or board user.",
  kickedOffBy: "Board user or agent who created the task.",
  project: "Linked project pill with its color.",
  workspace: "Execution or project workspace used for the task.",
  parent: "Parent task identifier and title.",
  labels: "Task labels and tags.",
  cost: "Recorded cost · API-equivalent estimate, and tokens used by the task's runs.",
  updated: "Latest visible activity time.",
};

export function issueColumnDescription(
  column: InboxIssueColumn,
  presentation: "legacy" | "task" = "legacy",
): string {
  if (column === "id" && presentation === "task") {
    return "Task identifier like PAP-1009 on the trailing edge.";
  }
  if (column === "status" && presentation === "task") {
    return "Task state icon on the leading edge.";
  }
  return issueColumnDescriptions[column];
}

export function issueTrailingGridTemplate(columns: InboxIssueColumn[]): string {
  return columns
    .map((column) => {
      if (column === "assignee") return "minmax(6rem, 8rem)";
      if (column === "kickedOffBy") return "minmax(6rem, 8rem)";
      if (column === "project") return "minmax(4.5rem, 7rem)";
      if (column === "workspace") return "minmax(6rem, 9rem)";
      if (column === "parent") return "minmax(3.5rem, 5.5rem)";
      if (column === "labels") return "minmax(3rem, 6rem)";
      if (column === "cost") return "minmax(6.5rem, 9rem)";
      return "minmax(3.5rem, 4.5rem)";
    })
    .join(" ");
}
