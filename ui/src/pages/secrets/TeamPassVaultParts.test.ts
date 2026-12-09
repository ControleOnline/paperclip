import { describe, expect, it } from "vitest";
import {
  EMPTY_TEAMPASS_FORM_FIELDS,
  buildTeamPassConfig,
  teamPassFormError,
  teamPassFormFieldsFromConfig,
} from "./TeamPassVaultParts";

const filled = {
  ...EMPTY_TEAMPASS_FORM_FIELDS,
  tpUrl: " https://pass.example.test ",
  tpLogin: "paperclip",
  tpApiKeySecretId: "11111111-1111-4111-8111-111111111111",
  tpPasswordSecretId: "22222222-2222-4222-8222-222222222222",
  tpFolderId: "7",
  tpFolderLabel: "Companies / Acme",
};

describe("TeamPass vault form", () => {
  it("asks for the first missing piece in plain words", () => {
    expect(teamPassFormError(EMPTY_TEAMPASS_FORM_FIELDS, true)).toMatch(/TeamPass address/);
    expect(teamPassFormError({ ...filled, tpUrl: "pass.example.test" }, true)).toMatch(/https:\/\//);
    expect(teamPassFormError({ ...filled, tpApiKeySecretId: "" }, true)).toMatch(/API key/);
    expect(teamPassFormError({ ...filled, tpFolderId: "" }, true)).toMatch(/folders/);
    expect(teamPassFormError({ ...filled, tpFolderId: "" }, false)).toBeNull();
    expect(teamPassFormError(filled, true)).toBeNull();
  });

  it("round-trips the saved config", () => {
    const config = buildTeamPassConfig(filled);
    expect(config).toEqual({
      url: "https://pass.example.test",
      login: "paperclip",
      apiKeySecretId: filled.tpApiKeySecretId,
      passwordSecretId: filled.tpPasswordSecretId,
      folderId: 7,
      folderLabel: "Companies / Acme",
      cacheTtlSeconds: 60,
      versionCheckEnabled: true,
      versionCheckAgentId: null,
    });
    expect(teamPassFormFieldsFromConfig(config)).toEqual({ ...filled, tpUrl: "https://pass.example.test" });
  });
});
