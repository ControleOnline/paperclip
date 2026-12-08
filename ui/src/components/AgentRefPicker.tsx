import { ConfigRefPicker, findAgentRef } from "./ConfigRefPicker";

export { findAgentRef };

/**
 * Searchable picker of the selected company's agents for `format: "agent-ref"`
 * (or `x-paperclip-widget: "agent-picker"`) plugin config fields. It stores
 * the agent ID. A legacy value (a name or URL key) shows as the matching
 * agent; an unknown value stays visible until replaced.
 */
export function AgentRefPicker(props: {
  value: string | null;
  onChange: (next: string | undefined) => void;
  disabled?: boolean;
  label: string;
  isRequired?: boolean;
}) {
  return <ConfigRefPicker kind="agent" {...props} />;
}
