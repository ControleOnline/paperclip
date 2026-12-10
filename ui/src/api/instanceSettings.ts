import type {
  InstanceExperimentalSettingsWithManaged,
  AutoUpdateCheckRecord,
  InstanceGeneralSettings,
  InstanceMaintenanceStatus,
  InstanceSettings,
  PatchInstanceSettings,
  PatchInstanceGeneralSettings,
  PatchInstanceExperimentalSettings,
  StartStorageMigrationRequest,
  StorageBackendStatus,
} from "@paperclipai/shared";
import { api } from "./client";

export const instanceSettingsApi = {
  getStorage: () =>
    api.get<StorageBackendStatus>("/instance/storage"),
  startStorageMigration: (input: StartStorageMigrationRequest) =>
    api.post<StorageBackendStatus>("/instance/storage/migration", input),
  get: () =>
    api.get<InstanceSettings>("/instance/settings"),
  update: (patch: PatchInstanceSettings) =>
    api.patch<InstanceSettings>("/instance/settings", patch),
  getGeneral: () =>
    api.get<InstanceGeneralSettings>("/instance/settings/general"),
  updateGeneral: (patch: PatchInstanceGeneralSettings) =>
    api.patch<InstanceGeneralSettings>("/instance/settings/general", patch),
  getExperimental: () =>
    api.get<InstanceExperimentalSettingsWithManaged>("/instance/settings/experimental"),
  updateExperimental: (patch: PatchInstanceExperimentalSettings) =>
    api.patch<InstanceExperimentalSettingsWithManaged>("/instance/settings/experimental", patch),
  getMaintenance: () =>
    api.get<InstanceMaintenanceStatus>("/instance/maintenance"),
  checkAutoUpdate: () =>
    api.post<AutoUpdateCheckRecord>("/instance/maintenance/auto-update/check", {}),
};
