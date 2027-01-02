/**
 * paperclip#454: flow labels are English only. The plugin recognizes only the
 * English name; a Portuguese flow label that still shows up on an issue is a
 * deviation. It is read as the English label (routing and gates never lose
 * state while the issues are migrated) and the engine writes the correction
 * back to GitHub (adds the English label, removes the Portuguese one).
 *
 * Keys are lower case (normalizeName); values are the English labels.
 * No imports: board-snapshot.ts and design.ts use it without import cycles.
 */
export const PORTUGUESE_FLOW_LABELS: Readonly<Record<string, string>> = {
  "agent:design-ux:design-nao-aplicavel": "agent:design-ux:not-applicable",
  "critico": "critical",
  "crítico": "critical",
  "servidor-fora": "server-down",
  "incidente": "incident",
  "bloco-atual": "current-block",
  "agent: technical-documenter:done": "agent:technical-documenter:done",
};

const normalizeName = (value: string): string => value.trim().toLowerCase();

/** The English flow label for a Portuguese one, or null when the label is not a deviation. */
export function englishFlowLabel(label: string): string | null {
  return PORTUGUESE_FLOW_LABELS[normalizeName(label)] ?? null;
}

/** The labels with every Portuguese flow label read as its English name (order kept, no duplicates). */
export function toEnglishLabels(labels: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const label of labels) {
    const name = englishFlowLabel(label) ?? label;
    const key = normalizeName(name);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** The Portuguese flow labels found among the labels, as written on GitHub. */
export function portugueseFlowLabels(labels: string[]): string[] {
  return labels.filter((l) => englishFlowLabel(l) !== null);
}
