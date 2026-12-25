import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { Route, Routes } from "@/lib/router";
import { McpConnectPage, AssistantConnectionsPage } from "@/pages/McpConnect";
import { consentSubmission, installPublicMcpFixture, request } from "../../fixtures/publicMcp";
import { withStoryLocale } from "../../fixtures/storyLocale";

const meta = {
  id: "assistant-connections-consent",
  title: "Apps, channels, and extensions/Tool gateways and access profiles/Assistant connections/Consent",
  component: McpConnectPage,
  parameters: { layout: "padded", initialEntries: [`/mcp-connect/${request.id}`], docs: { description: { component: "Production consent page at /mcp-connect/:id. API fixtures are isolated. Successful consent stays in this preview; no OAuth credentials are issued." } },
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
  render: () => <Routes><Route path="/mcp-connect/:id" element={<McpConnectPage />} /><Route path="/assistant-connections" element={<AssistantConnectionsPage />} /></Routes>,
} satisfies Meta<typeof McpConnectPage>;
export default meta;
type Story = StoryObj<typeof meta>;
const WRITE = "Edit the data of the checked organizations";
const chooseOrganization: NonNullable<Story["play"]> = async ({ canvasElement }) => {
  const c = within(canvasElement);
  await userEvent.click(await c.findByRole("checkbox", { name: "Acme Research" }));
};
export const ChooseOrganization: Story = { play: async context => {
  const c = within(context.canvasElement);
  // Several organizations: none is checked until the person picks.
  await expect(await c.findByRole("checkbox", { name: "Acme Research" })).not.toBeChecked();
  await expect(c.getByRole("button", { name: "Connect organizations" })).toBeDisabled();
  await chooseOrganization(context);
  await expect(c.getByRole("checkbox", { name: "Acme Research" })).toBeChecked();
  await expect(c.getByRole("checkbox", { name: WRITE })).toBeChecked();
  await expect(c.getByRole("button", { name: "Connect 1 organization" })).toBeEnabled();
} };
export const Claude: Story = { parameters: { fixture: { request: { clientName: "Claude", clientOrigin: "https://claude.ai", redirectOrigin: "https://claude.ai", companies: [request.companies[0]], setupUrl: "https://my.paperclip.app/orgs/new" } } } };
export const SeparateCallbackOrigin: Story = { parameters: { fixture: { request: { clientName: "Claude Code", clientOrigin: "https://claude.ai", redirectOrigin: "http://localhost:57843", companies: [request.companies[0]] } } } };
export const UnknownAssistant: Story = { parameters: { fixture: { request: { clientName: "Assistant", clientOrigin: null, redirectOrigin: "https://assistant.example" } } } };
export const OpenCodeOrganization: Story = { parameters: { fixture: { request: { clientName: "OpenCode", redirectOrigin: "http://127.0.0.1:19876", companies: [{ ...request.companies[0], name: "Paperclip Storybook" }] } } } };
export const AllowDelegation: Story = { play: async context => {
  await chooseOrganization(context);
  const c = within(context.canvasElement);
  await expect(c.getByRole("checkbox", { name: WRITE })).toBeChecked();
  await expect(c.getByRole("button", { name: "Connect 1 organization" })).toBeEnabled();
} };
export const SwitchingOrganizationsResetsConsent: Story = { play: async context => {
  await AllowDelegation.play!(context);
  const c = within(context.canvasElement);
  await userEvent.click(c.getByRole("checkbox", { name: WRITE }));
  await userEvent.click(c.getByRole("checkbox", { name: "Design Partners" }));
  await userEvent.click(c.getByRole("checkbox", { name: "Acme Research" }));
  await expect(c.getByRole("checkbox", { name: WRITE })).not.toBeChecked();
  await expect(c.getByRole("checkbox", { name: WRITE })).toBeDisabled();
  await expect(c.getByText("Your role in the checked organizations is read-only.")).toBeVisible();
  await userEvent.click(c.getByRole("checkbox", { name: "Acme Research" }));
  await expect(c.getByRole("checkbox", { name: WRITE })).toBeEnabled();
  await expect(c.getByRole("checkbox", { name: WRITE })).not.toBeChecked();
  await expect(c.getByRole("button", { name: "Connect 2 organizations" })).toBeEnabled();
} };
export const ReadOnlyRequest: Story = { parameters: { fixture: { request: { clientName: "Claude", redirectOrigin: "https://claude.ai", requestedWrite: false, offlineAccess: false } } } };
export const SignInRequired: Story = { parameters: { fixture: { request: { requiresSignIn: true, companies: [] } } } };
export const NoOrganizations: Story = { parameters: { fixture: { request: { companies: [] } } } };
export const NoOrganizationsWithSetupUrl: Story = { parameters: { fixture: { request: { companies: [], setupUrl: "https://my.paperclip.app/orgs/new" } } }, play: async ({ canvasElement }) => {
  const c = within(canvasElement);
  await c.findByText(/This account has no available organizations/);
  await expect(c.queryByRole("link", { name: "Create a hosted organization" })).not.toBeInTheDocument();
  await expect(c.getByRole("button", { name: "Connect organizations" })).toBeDisabled();
} };
export const Loading: Story = { parameters: { fixture: { loading: true } } };
export const UnavailableOrExpired: Story = { parameters: { fixture: { unavailable: true } } };
export const Connecting: Story = { parameters: { fixture: { pending: true } }, play: async context => {
  await chooseOrganization(context);
  const c = within(context.canvasElement);
  await userEvent.click(c.getByRole("button", { name: "Connect 1 organization" }));
  await expect(await c.findByRole("button", { name: "Connecting…" })).toBeDisabled();
} };
export const SaveFailed: Story = { parameters: { fixture: { mutationError: true } }, play: async context => {
  await chooseOrganization(context);
  const c = within(context.canvasElement);
  await userEvent.click(c.getByRole("button", { name: "Connect 1 organization" }));
  await c.findByText("Could not save this change. Please try again.");
  await expect(c.getByRole("checkbox", { name: "Acme Research" })).toBeChecked();
} };
export const SubmitReadOnlyConsent: Story = { play: async context => {
  await chooseOrganization(context);
  const c = within(context.canvasElement);
  await userEvent.click(c.getByRole("checkbox", { name: WRITE }));
  await expect(c.getByRole("checkbox", { name: WRITE })).not.toBeChecked();
  await userEvent.click(c.getByRole("button", { name: "Connect 1 organization" }));
  await expect(consentSubmission).toHaveBeenCalledWith({ decision: "approve", companyIds: [request.companies[0].id], allowWrites: false, allowConfiguration: false });
} };
export const Cancel: Story = { play: async ({ canvasElement }) => {
  await userEvent.click(await within(canvasElement).findByRole("button", { name: "Cancel" }));
  await expect(consentSubmission).toHaveBeenCalledWith({ decision: "deny", allowWrites: false, allowConfiguration: false });
} };
export const Mobile: Story = { globals: { viewport: { value: "mobile1", isRotated: false } }, parameters: { waitForViewport: true } };

/** Cloud has already selected this organization; consent only grants its permissions. */
export const HostedOrganization: Story = { parameters: { fixture: { request: { requestedCompanyId: request.companies[0].id, companies: [request.companies[0]] } } } };
export const HostedConsentCheck: Story = { ...HostedOrganization, play: async ({ canvasElement }) => {
  const c = within(canvasElement);
  await expect(await c.findByText("Acme Research")).toBeVisible();
  await expect(c.queryByRole("radio")).not.toBeInTheDocument();
  await expect(c.queryByText("Design Partners")).not.toBeInTheDocument();
  await expect(c.getByRole("checkbox", { name: "Acme Research" })).toBeChecked();
  await expect(c.getByRole("checkbox", { name: "Acme Research" })).toBeDisabled();
  await expect(c.getByRole("checkbox", { name: WRITE })).toBeChecked();
  await userEvent.click(c.getByRole("button", { name: "Connect 1 organization" }));
  await expect(consentSubmission).toHaveBeenCalledWith({ decision: "approve", companyIds: [request.companies[0].id], allowWrites: true, allowConfiguration: false });
} };
export const HostedReadOnly: Story = { parameters: { fixture: { request: { requestedCompanyId: request.companies[1].id, companies: [request.companies[1]] } } }, play: async ({ canvasElement }) => {
  const c = within(canvasElement);
  await expect(await c.findByText("Design Partners")).toBeVisible();
  await expect(c.queryByRole("radio")).not.toBeInTheDocument();
  await expect(c.getByRole("checkbox", { name: WRITE })).toBeDisabled();
  await expect(c.getByRole("checkbox", { name: WRITE })).not.toBeChecked();
  await expect(c.getByText("Read only")).toBeVisible();
  await expect(c.getByRole("button", { name: "Connect 1 organization" })).toBeEnabled();
} };
export const HostedOrganizationUnavailable: Story = { parameters: { fixture: { request: { requestedCompanyId: request.companies[0].id, companies: [], setupUrl: "https://my.paperclip.app/orgs/new" } } }, play: async ({ canvasElement }) => {
  const c = within(canvasElement);
  await expect(await c.findByText(/selected organization is no longer available/)).toBeVisible();
  await expect(c.getByRole("button", { name: "Connect organizations" })).toBeDisabled();
  await expect(c.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await expect(c.queryByRole("radio")).not.toBeInTheDocument();
  await expect(c.queryByRole("link", { name: "Create a hosted organization" })).not.toBeInTheDocument();
} };


export const ConfigurationConsent: Story = {
  parameters: { fixture: { request: { requestedConfigure: true } } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(await c.findByRole("checkbox", { name: "Acme Research" }));
    const write = c.getByRole("checkbox", { name: WRITE });
    // One write choice covers work and configuration; there is no separate configure box.
    await expect(c.queryByRole("checkbox", { name: /configur/i })).not.toBeInTheDocument();
    await expect(write).toBeChecked();
    await userEvent.click(c.getByRole("button", { name: "Connect 1 organization" }));
    await expect(consentSubmission).toHaveBeenCalledWith(expect.objectContaining({ allowConfiguration: true, allowWrites: true }));
  },
};
export const ConfigurationReadOnlyRole: Story = {
  parameters: { fixture: { request: { requestedConfigure: true, companies: [{ ...request.companies[0], canWrite: false }] } } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await expect(await c.findByRole("checkbox", { name: WRITE })).toBeDisabled();
  },
};

export const ConfigurationOptOut: Story = {
  parameters: { fixture: { request: { requestedConfigure: true } } },
  play: async ({ canvasElement }) => {
    const c = within(canvasElement);
    await userEvent.click(await c.findByRole("checkbox", { name: "Acme Research" }));
    await userEvent.click(c.getByRole("checkbox", { name: WRITE }));
    await expect(c.queryByRole("checkbox", { name: /configur/i })).not.toBeInTheDocument();
    await expect(c.getByRole("checkbox", { name: WRITE })).not.toBeChecked();
    await userEvent.click(c.getByRole("button", { name: "Connect 1 organization" }));
    await expect(consentSubmission).toHaveBeenCalledWith(expect.objectContaining({ allowConfiguration: false, allowWrites: false }));
  },
};

// pt-BR review captures (#167): the consent card has no mixed-language copy.
const PT_BR = { locale: "pt-BR" };
export const PtBrNoneChecked: Story = { parameters: PT_BR };
export const PtBrChoosing: Story = { parameters: PT_BR, play: chooseOrganization };
export const PtBrRequestedOrganization: Story = { parameters: { ...PT_BR, ...HostedOrganization.parameters } };
export const PtBrReadOnly: Story = { parameters: { ...PT_BR, ...HostedReadOnly.parameters } };
export const PtBrConnecting: Story = { parameters: { ...PT_BR, fixture: { pending: true } }, play: async context => {
  await chooseOrganization(context);
  await userEvent.click(within(context.canvasElement).getByRole("button", { name: "Conectar 1 organização" }));
} };
export const PtBrUnavailable: Story = { parameters: { ...PT_BR, fixture: { unavailable: true } } };
export const PtBrSignIn: Story = { parameters: { ...PT_BR, fixture: { request: { requiresSignIn: true, companies: [] } } } };
