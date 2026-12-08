import { useEffect, useState } from "react";
import { ExternalLink, Pencil } from "lucide-react";
import { Input } from "@/components/ui/input";
import { externalLinkLabel, safeExternalUrl } from "../../lib/external-link";
import { PropertyRow } from "./primitives";

/**
 * ControleOnline fork (#69): the task in the tool it came from (GitHub, Jira,
 * Trello). Integrations fill it on import; the board can set or clear it.
 */
export function ExternalLinkRow({
  externalUrl,
  onUpdate,
}: {
  externalUrl: string | null | undefined;
  onUpdate: (data: Record<string, unknown>) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(externalUrl ?? "");
  useEffect(() => { if (!editing) setDraft(externalUrl ?? ""); }, [externalUrl, editing]);
  const href = safeExternalUrl(externalUrl);
  const label = externalLinkLabel(externalUrl);
  const draftValid = draft.trim() === "" || safeExternalUrl(draft) !== null;

  function save() {
    if (!draftValid) return;
    const next = draft.trim() || null;
    setEditing(false);
    if (next !== (externalUrl ?? null)) onUpdate({ externalUrl: next });
  }

  return (
    <PropertyRow label="External link">
      {editing ? (
        <Input
          autoFocus
          type="url"
          value={draft}
          placeholder="https://"
          aria-label="External link"
          aria-invalid={!draftValid}
          className="h-7 text-xs"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={save}
          onKeyDown={(event) => {
            if (event.key === "Enter") save();
            if (event.key === "Escape") { setDraft(externalUrl ?? ""); setEditing(false); }
          }}
        />
      ) : (
        <span className="inline-flex min-w-0 items-center gap-1">
          {href ? (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-w-0 items-center gap-1 text-sm text-primary hover:underline"
              title={href}
            >
              <ExternalLink className="h-3 w-3 shrink-0" aria-hidden />
              <span className="min-w-0 truncate">{label}</span>
            </a>
          ) : (
            <span className="text-sm text-muted-foreground">None</span>
          )}
          <button
            type="button"
            className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent/50 hover:text-foreground"
            aria-label="Edit external link"
            onClick={() => setEditing(true)}
          >
            <Pencil className="h-3 w-3" aria-hidden />
          </button>
        </span>
      )}
    </PropertyRow>
  );
}
