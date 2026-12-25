import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { AssistantConnectionsPage } from "@/pages/McpConnect";
import { installPublicMcpFixture } from "../../fixtures/publicMcp";
import { withStoryLocale } from "../../fixtures/storyLocale";
const meta = {
  id: "assistant-connections-manage-connections",
  title: "Apps, channels, and extensions/Tool gateways and access profiles/Assistant connections/Manage connections", component: AssistantConnectionsPage,
  parameters: { layout: "padded", initialEntries: ["/assistant-connections"], docs: { description: { component: "Production /assistant-connections page. Revocation changes only the in-memory story fixture." } },
    paperclip: {
      "capabilities": [
        "gateways-profiles/client-connect"
      ],
      "status": "current",
      "implementation": "production",
      "boundary": "fixtures"
    },
  },
  beforeEach: ({ parameters }) => withStoryLocale(parameters.locale, installPublicMcpFixture(parameters.fixture)),
} satisfies Meta<typeof AssistantConnectionsPage>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Connected: Story = {};
export const Empty: Story = { parameters: { fixture: { empty: true } } };
export const Loading: Story = { parameters: { fixture: { loading: true } } };
export const Unavailable: Story = { parameters: { fixture: { unavailable: true } } };
export const AlreadyRevoked: Story = { parameters: { fixture: { revoked: true } }, play: async ({ canvasElement }) => {
  await expect(await within(canvasElement).findByText("No assistant connections.")).toBeVisible();
} };
// Revoking always asks first (#167); the confirmation is the destructive dialog action.
const confirmRevoke = async (canvasElement: HTMLElement) => {
  const c = within(canvasElement);
  await userEvent.click((await c.findAllByRole("button", { name: "Revoke connection" }))[0]);
  const dialog = within(await within(canvasElement.ownerDocument.body).findByRole("alertdialog"));
  await userEvent.click(dialog.getByRole("button", { name: "Revoke connection" }));
  return c;
};
export const Revoke: Story = { play: async ({ canvasElement }) => {
  const c = await confirmRevoke(canvasElement);
  await waitFor(() => expect(c.queryByText("Dotta’s Codex connection")).not.toBeInTheDocument());
  await c.findByText("Dotta’s Claude connection");
  await expect(c.getAllByRole("button", { name: "Revoke connection" })).toHaveLength(1);
} };
export const RevokeConfirmation: Story = { play: async ({ canvasElement }) => {
  const c = within(canvasElement);
  await userEvent.click((await c.findAllByRole("button", { name: "Revoke connection" }))[0]);
  await expect(await within(canvasElement.ownerDocument.body).findByText("Revoke connection?")).toBeVisible();
} };
export const RemoveOrganizationConfirmation: Story = { play: async ({ canvasElement }) => {
  const c = within(canvasElement);
  await userEvent.click((await c.findAllByRole("button", { name: /^Remove .* from this connection$/ }))[0]);
  await expect(await within(canvasElement.ownerDocument.body).findByText("Remove organization?")).toBeVisible();
} };
export const RevokeFailed: Story = { parameters: { fixture: { mutationError: true } }, play: async ({ canvasElement }) => {
  const c = await confirmRevoke(canvasElement);
  await c.findByText("Couldn't revoke the connection. Try again.");
  await expect(c.getAllByRole("button", { name: "Revoke connection" })).toHaveLength(2);
} };
export const Revoking: Story = { parameters: { fixture: { pending: true } }, play: async ({ canvasElement }) => {
  const c = await confirmRevoke(canvasElement);
  for (const button of c.getAllByRole("button", { name: "Revoke connection" })) await expect(button).toBeDisabled();
} };
export const Mobile: Story = { globals: { viewport: { value: "mobile1", isRotated: false } }, parameters: { waitForViewport: true } };

// pt-BR review captures (#167).
export const PtBrRemoveConfirmation: Story = { parameters: { locale: "pt-BR" }, play: async ({ canvasElement }) => {
  await userEvent.click((await within(canvasElement).findAllByRole("button", { name: /^Remover .* desta conexão$/ }))[0]);
} };
export const PtBrRevokeConfirmation: Story = { parameters: { locale: "pt-BR" }, play: async ({ canvasElement }) => {
  await userEvent.click((await within(canvasElement).findAllByRole("button", { name: "Revogar conexão" }))[0]);
} };
export const PtBrUnavailable: Story = { parameters: { locale: "pt-BR", fixture: { unavailable: true } } };
