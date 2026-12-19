import { Router } from "express";
import { z } from "zod";
import { platformAuthMiddleware, requireAdminPermission } from "../../../../middleware/platform-auth.middleware";
import { validate } from "../../../../middleware/validation.middleware";
import { getWorkers, type WorkerAction } from "../../../../services/monitoring/pm2.service";
import { getRequestMetrics, type MetricRange } from "../../../../services/monitoring/request-metrics.service";
import { getPostgresMetrics, getStorageMetrics, getSystemMetrics, getValkeyMetrics } from "../../../../services/monitoring/server-metrics.service";
import { getQueues, JOB_STATUSES, listJobs, type JobAction, type JobQuery, type QueueAction } from "../../../../services/queue/queue.service";
import { getSocketServers } from "../../../../services/socket/socket-stats.service";
import { currentPlatformUser, sessionMeta } from "../../../../utils/request-context";
import { successResponse } from "../../../../utils/responseHandler";
import { paginationQuerySchema } from "../../../../validations/common.validation";
import { changeJob, changeQueue, changeWorker, getOverview, restartAllWorkers } from "./monitoring-handler";

// Mounted at /superAdmin/monitoring. Everything is read live when a page asks for it.
const router = Router();

router.use(platformAuthMiddleware);

const name = z.string().trim().min(1).max(100);
const workerParams = z.object({ id: z.coerce.number().int().min(0), action: z.enum(["restart", "reload"]) });
const queueParams = z.object({ name, action: z.enum(["pause", "resume", "retry-failed", "clean-failed"]) });
const jobParams = z.object({ queue: name, id: z.string().min(1).max(200), action: z.enum(["retry", "promote", "remove"]) });
const performanceQuery = z.object({ range: z.enum(["1h", "24h", "7d"]).default("1h") });
const jobsQuery = paginationQuerySchema.extend({
  queue: name.optional(),
  status: z.enum(JOB_STATUSES).optional(),
  sort: z.enum(["createdAt", "processedAt", "name", "attemptsMade"]).default("createdAt"),
  direction: z.enum(["asc", "desc"]).default("desc"),
});

router.get("/overview", requireAdminPermission("system.monitoring.view"), async (_req, res) => {
  successResponse(res, "Monitoring overview", await getOverview());
});

router.get("/system", requireAdminPermission("system.monitoring.view"), async (_req, res) => {
  successResponse(res, "System", await getSystemMetrics());
});

router.get("/storage", requireAdminPermission("system.monitoring.view"), async (_req, res) => {
  successResponse(res, "Storage", await getStorageMetrics());
});

router.get("/postgres", requireAdminPermission("system.monitoring.view"), async (_req, res) => {
  successResponse(res, "PostgreSQL", await getPostgresMetrics());
});

router.get("/valkey", requireAdminPermission("system.monitoring.view"), async (_req, res) => {
  successResponse(res, "Valkey", await getValkeyMetrics());
});

router.get("/performance", requireAdminPermission("system.monitoring.view"), validate({ query: performanceQuery }), async (req, res) => {
  successResponse(res, "Performance", await getRequestMetrics((req.query as unknown as { range: MetricRange }).range));
});

router.get("/workers", requireAdminPermission("system.monitoring.view"), async (_req, res) => {
  successResponse(res, "Workers", await getWorkers());
});

router.post("/workers/restart-all", requireAdminPermission("system.monitoring.create_update"), async (req, res) => {
  await restartAllWorkers(currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Every process is restarting");
});

router.post("/workers/:id/:action", requireAdminPermission("system.monitoring.create_update"), validate({ params: workerParams }), async (req, res) => {
  const { id, action } = req.params as unknown as { id: number; action: WorkerAction };
  await changeWorker(id, action, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, action === "reload" ? "Process reloaded" : "Process restarted");
});

router.get("/sockets", requireAdminPermission("system.monitoring.view"), async (_req, res) => {
  successResponse(res, "Live connections", await getSocketServers());
});

router.get("/queues", requireAdminPermission("system.monitoring.view"), async (_req, res) => {
  successResponse(res, "Queues", await getQueues());
});

router.post("/queues/:name/:action", requireAdminPermission("system.monitoring.create_update"), validate({ params: queueParams }), async (req, res) => {
  const params = req.params as unknown as { name: string; action: QueueAction };
  await changeQueue(params.name, params.action, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Queue updated");
});

router.get("/jobs", requireAdminPermission("system.monitoring.view"), validate({ query: jobsQuery }), async (req, res) => {
  successResponse(res, "Jobs", await listJobs(req.query as unknown as JobQuery));
});

router.post("/jobs/:queue/:id/:action", requireAdminPermission("system.monitoring.create_update"), validate({ params: jobParams }), async (req, res) => {
  const { queue, id, action } = req.params as unknown as { queue: string; id: string; action: JobAction };
  await changeJob(queue, id, action, currentPlatformUser(req), sessionMeta(req));
  successResponse(res, "Job updated");
});

export default router;
