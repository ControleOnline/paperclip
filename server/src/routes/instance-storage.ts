import { Router } from "express";
import { z } from "zod";
import { STORAGE_PROVIDERS } from "@paperclipai/shared";
import type { Db } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import { storageBackendService } from "../services/storage-backend.js";
import { assertInstanceAdmin } from "./authz.js";

const startStorageMigrationSchema = z.object({
  provider: z.enum(STORAGE_PROVIDERS),
  removeSource: z.boolean().optional(),
}).strict();

/** Instance-admin routes to see and switch where stored objects (attachments, assets) live. */
export function instanceStorageRoutes(db: Db) {
  const router = Router();
  const svc = storageBackendService(db);

  router.get("/instance/storage", async (req, res) => {
    assertInstanceAdmin(req);
    res.json(await svc.getStatus());
  });

  router.post("/instance/storage/migration", validate(startStorageMigrationSchema), async (req, res) => {
    assertInstanceAdmin(req);
    const { status } = await svc.startMigration(req.body);
    res.status(202).json(status);
  });

  return router;
}
