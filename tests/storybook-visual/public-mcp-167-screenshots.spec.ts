import { expect, test } from "@playwright/test";

// Review captures for paperclip#167 (Design/UX acceptance without a dev environment):
// the pt-BR consent and Assistant connections stories at desktop and mobile widths.
// Screenshots are written to test-results and uploaded with the Storybook visual report.
const stories = [
  ["assistant-connections-consent--pt-br-none-checked", "consent-none-checked"],
  ["assistant-connections-consent--pt-br-choosing", "consent-choosing"],
  ["assistant-connections-consent--pt-br-requested-organization", "consent-requested-organization"],
  ["assistant-connections-consent--pt-br-read-only", "consent-read-only"],
  ["assistant-connections-consent--pt-br-connecting", "consent-connecting"],
  ["assistant-connections-consent--pt-br-unavailable", "consent-unavailable"],
  ["assistant-connections-consent--pt-br-sign-in", "consent-sign-in"],
  ["assistant-connections-manage-connections--pt-br-remove-confirmation", "connections-remove-dialog"],
  ["assistant-connections-manage-connections--pt-br-revoke-confirmation", "connections-revoke-dialog"],
  ["assistant-connections-manage-connections--pt-br-unavailable", "connections-unavailable"],
] as const;

for (const width of [1280, 390]) {
  for (const [id, name] of stories) {
    test(`#167 capture ${name} @${width}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      await page.goto(`/iframe.html?id=${id}&viewMode=story&globals=theme:light`);
      await expect(page.locator("#storybook-root")).not.toBeEmpty({ timeout: 30_000 });
      if (name.endsWith("-dialog")) await expect(page.getByRole("alertdialog")).toBeVisible({ timeout: 15_000 });
      await page.waitForTimeout(500);
      await page.screenshot({ path: testInfo.outputPath(`167-${name}-${width}.png`), fullPage: true });
    });
  }
}
