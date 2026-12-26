import { i18n } from "@/i18n";

/**
 * Renders a story in another locale and restores English afterwards, so review
 * captures can show translated copy without leaking the language to later stories.
 */
export function withStoryLocale(locale: unknown, cleanup?: () => void): () => void {
  if (typeof locale === "string" && locale) void i18n.changeLanguage(locale);
  return () => {
    cleanup?.();
    if (typeof locale === "string" && locale) void i18n.changeLanguage("en");
  };
}
