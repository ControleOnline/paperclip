/**
 * Concurrency Configuration API Routes
 * GET /api/companies/{id}/concurrency/config
 * POST /api/companies/{id}/concurrency/config
 * GET /api/companies/{id}/concurrency/status
 */

import { Router, Request, Response } from "express";
import {
  getConcurrencyConfig,
  setConcurrencyConfig,
  getStatus,
  initConcurrencyLimits,
  type ConcurrencyConfig
} from "../services/agent-concurrency-limits.js";
import { requireAuth } from "../middleware/auth.js";
import { requireCompanyAccess } from "../middleware/company-access.js";

const router = Router();

// Initialize on startup
router.use(async (req, res, next) => {
  const companyId = req.params.companyId;
  if (companyId) {
    await initConcurrencyLimits(companyId).catch(console.error);
  }
  next();
});

/**
 * GET /api/companies/:companyId/concurrency/config
 * Get current concurrency configuration
 */
router.get(
  "/companies/:companyId/concurrency/config",
  requireAuth,
  requireCompanyAccess,
  async (req: Request, res: Response) => {
    try {
      const config = await getConcurrencyConfig(req.params.companyId);
      res.json(config);
    } catch (err) {
      console.error("Failed to get concurrency config", err);
      res.status(500).json({ error: "Failed to get config" });
    }
  }
);

/**
 * POST /api/companies/:companyId/concurrency/config
 * Update concurrency configuration
 * Required roles: manager, devops, cto
 */
router.post(
  "/companies/:companyId/concurrency/config",
  requireAuth,
  requireCompanyAccess,
  async (req: Request, res: Response) => {
    try {
      const { userId, role } = req.user;
      const allowedRoles = ["manager", "devops", "cto"];

      if (!allowedRoles.includes(role)) {
        return res.status(403).json({ error: "Insufficient permissions" });
      }

      const updated = await setConcurrencyConfig(
        req.params.companyId,
        req.body,
        userId
      );

      res.json({ success: true, config: updated });
    } catch (err: any) {
      console.error("Failed to update concurrency config", err);
      res.status(400).json({ error: err.message || "Failed to update config" });
    }
  }
);

/**
 * GET /api/companies/:companyId/concurrency/status
 * Get current concurrency status (realtime)
 */
router.get(
  "/companies/:companyId/concurrency/status",
  requireAuth,
  requireCompanyAccess,
  (req: Request, res: Response) => {
    try {
      const status = getStatus();
      res.json(status);
    } catch (err) {
      console.error("Failed to get concurrency status", err);
      res.status(500).json({ error: "Failed to get status" });
    }
  }
);

export default router;
