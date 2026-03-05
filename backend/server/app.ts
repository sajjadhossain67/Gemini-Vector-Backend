import "dotenv/config";
import Fastify, { FastifyInstance } from "fastify";
import fastifyCors from "@fastify/cors";
import fastifyHelmet from "@fastify/helmet";
import fastifyWs from "@fastify/websocket";
import fastifyRL from "@fastify/rate-limit";

import { logger } from "../utils/logger";
import { redisHealthCheck, disconnectRedis } from "../memory/redisStore";
import {
  startDelayDetector,
  stopDelayDetector,
} from "../services/delayDetector";
import { stopAllLocationPolling } from "../services/locationMonitor";
import { registerWebSocketRoutes } from "./websocket";

// ─────────────────────────────────────────────────────────────────────────────
//  Build Fastify app
// ─────────────────────────────────────────────────────────────────────────────

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: logger as unknown as boolean, // Fastify accepts pino instance via logger option
    trustProxy: true,
  });

  // ── Security ───────────────────────────────────────────────────────────────
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: false, // configurable per-env
  });

  await app.register(fastifyCors, {
    origin: process.env.CORS_ORIGIN ?? "*",
    credentials: true,
  });

  await app.register(fastifyRL, {
    max: 100,
    timeWindow: "1 minute",
    errorResponseBuilder: (_req, ctx) => ({
      statusCode: 429,
      error: "Too Many Requests",
      message: `Rate limit exceeded — retry after ${ctx.after}`,
    }),
  });

  // ── WebSocket support ──────────────────────────────────────────────────────
  await app.register(fastifyWs);

  // ── WebSocket routes ───────────────────────────────────────────────────────
  await app.register(registerWebSocketRoutes);

  // ── REST routes ────────────────────────────────────────────────────────────
  app.get("/health", async (_req, reply) => {
    const redisOk = await redisHealthCheck();
    const status = redisOk ? 200 : 503;
    reply.code(status).send({
      status: redisOk ? "ok" : "degraded",
      redis: redisOk,
      timestamp: new Date().toISOString(),
    });
  });

  // Session creation endpoint (REST alternative to WS session_init)
  app.post<{
    Body: {
      userId: string;
      flightNumber?: string;
      origin?: string;
      destination?: string;
    };
  }>(
    "/sessions",
    {
      schema: {
        body: {
          type: "object",
          required: ["userId"],
          properties: {
            userId: { type: "string" },
            flightNumber: { type: "string" },
            origin: { type: "string" },
            destination: { type: "string" },
          },
        },
      },
    },
    async (req, reply) => {
      const { createSession } = await import("../agents/travelAgent");
      const session = await createSession(req.body);
      reply.code(201).send({ sessionId: session.sessionId });
    },
  );

  // Inject a test delay (non-production only)
  app.post<{ Params: { sessionId: string }; Body: { delayMinutes: number } }>(
    "/sessions/:sessionId/inject-delay",
    async (req, reply) => {
      if (process.env.NODE_ENV === "production") {
        return reply.code(403).send({ error: "Not available in production" });
      }
      const { injectDelay } = await import("../services/delayDetector");
      await injectDelay(req.params.sessionId, req.body.delayMinutes ?? 90);
      reply.send({ ok: true });
    },
  );

  // Observability metrics stub (extend with Prometheus / OpenTelemetry)
  app.get("/metrics", async (_req, reply) => {
    reply.send({
      uptime_seconds: Math.floor(process.uptime()),
      active_sessions: 0, // TODO: track via Redis SET
      memory_mb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
    });
  });

  return app;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Bootstrap
// ─────────────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const host = process.env.HOST ?? "0.0.0.0";
  const port = parseInt(process.env.PORT ?? "3000", 10);

  const app = await buildApp();

  // Start background monitors
  startDelayDetector();

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutting down Vector backend...");
    stopDelayDetector();
    stopAllLocationPolling();
    await app.close();
    await disconnectRedis();
    process.exit(0);
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await app.listen({ host, port });
  logger.info({ host, port }, "✈  Vector backend is airborne");
}

main().catch((err) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
