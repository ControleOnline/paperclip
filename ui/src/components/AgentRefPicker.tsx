import { useQuery } from "@tanstack/react-query";
import type { Agent } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { queryKeys } from "../lib/queryKeys";
import { useCompany } from "../context/CompanyContext";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const UNSET = "__paperclip_agent_unset__";
const HIDDEN_STATUSES = new Set(["terminated"]);

/** Match a stored value (agent ID, URL key, or name) to an agent of the list. */
export function findAgentRef(agents: Pick<Agent, "id" | "name" | "urlKey">[], value: string): string | null {
  const wanted = value.trim().toLowerCase();
  if (!wanted) return null;
  const agent = agents.find((a) => a.id === value)
    ?? agents.find((a) => (a.urlKey ?? "").toLowerCase() === wanted || a.name.toLowerCase() === wanted);
  return agent?.id ?? null;
}

/**
 * Select of the selected company's agents for `format: "agent-ref"` plugin
 * config fields. It stores the agent ID. A legacy value (a name or URL key)
 * shows as the matching agent; an unknown value stays visible until replaced.
 */
export function AgentRefPicker({
  value,
  onChange,
  disabled,
  label,
  isRequired,
}: {
  value: string | null;
  onChange: (next: string | undefined) => void;
  disabled?: boolean;
  label: string;
  isRequired?: boolean;
}) {
  const { selectedCompanyId } = useCompany();
  const { data: agents = [], isLoading } = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId ?? ""),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: Boolean(selectedCompanyId),
  });
  const visible = agents.filter((a) => !HIDDEN_STATUSES.has(a.status));
  const raw = value ?? "";
  const matched = raw ? findAgentRef(visible, raw) : null;
  const unknown = raw && !matched && !isLoading ? raw : null;
  const selectValue = matched ?? unknown ?? (isRequired ? "" : UNSET);

  return (
    <Select
      value={selectValue}
      onValueChange={(next) => onChange(next === UNSET ? undefined : next)}
      disabled={disabled || isLoading}
    >
      <SelectTrigger className="w-full" aria-label={label} aria-required={isRequired}>
        <SelectValue placeholder={isLoading ? "Loading agents..." : "Select an agent"} />
      </SelectTrigger>
      <SelectContent>
        {!isRequired && (
          <SelectItem value={UNSET} textValue="None">
            <span className="text-muted-foreground">None</span>
          </SelectItem>
        )}
        {unknown && (
          <SelectItem value={unknown} textValue={unknown}>
            <span className="text-muted-foreground">{unknown} (not an agent of this company)</span>
          </SelectItem>
        )}
        {visible.map((agent) => (
          <SelectItem key={agent.id} value={agent.id} textValue={agent.name}>
            {agent.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
