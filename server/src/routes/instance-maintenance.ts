import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { instanceSettingsService, logActivity } from "../services/index.js";
import { forbidden } from "../errors.js";
import { isCloudManagedInstance } from "../services/cloud-instance.js";
import type { AutoUpdateService } from "../services/auto-update.js";
import { assertInstanceAdmin, getActorInfo } from "./authz.js";

/**
 * Maintenance status (auto-update + database backup history) for the
 * instance settings panel, and a manual "check for update now" trigger.
 */
export function instanceMaintenanceRoutes(db: Db, service: AutoUpdateService) {
  const router = Router();

  const assertSelfHosted = () => {
    if (isCloudManagedInstance()) {
      throw forbidden("Updates are platform-managed on cloud-managed instances", {
        code: "maintenance_platform_managed",
      });
    }
  };

  router.get("/instance/maintenance", async (req, res) => {
    assertInstanceAdmin(req);
    assertSelfHosted();
    res.json(await service.getStatus());
  });

  router.post("/instance/maintenance/auto-update/check", async (req, res) => {
    assertInstanceAdmin(req);
    assertSelfHosted();
    const check = await service.check("manual");
    const actor = getActorInfo(req);
    const companyIds = await instanceSettingsService(db).listCompanyIds();
    await Promise.all(
      companyIds.map((companyId) =>
        logActivity(db, {
          companyId,
          actorType: actor.actorType,
          actorId: actor.actorId,
          agentId: actor.agentId,
          runId: actor.runId,
          agentApiKeyId: actor.agentApiKeyId,
          action: "instance.auto_update.checked",
          entityType: "instance_settings",
          entityId: "auto-update",
          details: { outcome: check.outcome, headSha: check.headSha, currentSha: check.currentSha },
        }),
      ),
    );
    res.status(check.outcome === "requested" ? 202 : 200).json(check);
  });

  return router;
}
