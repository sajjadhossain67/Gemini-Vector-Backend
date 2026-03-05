import Redis from "ioredis";
import { TravelSession, GraphState } from "../types/agentTypes";
import { logger } from "../utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
//  Redis client (singleton)
// ─────────────────────────────────────────────────────────────────────────────

let _client: Redis | null = null;

export function getRedisClient(): Redis {
  if (_client) return _client;

  _client = new Redis({
    host: process.env.REDIS_HOST ?? "localhost",
    port: parseInt(process.env.REDIS_PORT ?? "6379", 10),
    password: process.env.REDIS_PASSWORD || undefined,
    tls: process.env.REDIS_TLS === "true" ? {} : undefined,
    retryStrategy: (times) => Math.min(times * 100, 3000),
    lazyConnect: false,
    enableReadyCheck: true,
  });

  _client.on("connect", () => logger.info("[Redis] Connected"));
  _client.on("ready", () => logger.info("[Redis] Ready"));
  _client.on("error", (err) =>
    logger.error({ err }, "[Redis] Connection error"),
  );
  _client.on("close", () => logger.warn("[Redis] Connection closed"));

  return _client;
}

export async function disconnectRedis(): Promise<void> {
  if (_client) {
    await _client.quit();
    _client = null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Key helpers
// ─────────────────────────────────────────────────────────────────────────────

const SESSION_PREFIX = "vector:session:";
const GRAPH_STATE_PREFIX = "vector:graph:";
const USER_INDEX_PREFIX = "vector:user:sessions:";

/** TTL: 24 hours.  Extended on every write. */
const SESSION_TTL_SECONDS = 60 * 60 * 24;

function sessionKey(sessionId: string) {
  return `${SESSION_PREFIX}${sessionId}`;
}

function graphStateKey(sessionId: string) {
  return `${GRAPH_STATE_PREFIX}${sessionId}`;
}

function userIndexKey(userId: string) {
  return `${USER_INDEX_PREFIX}${userId}`;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Travel session CRUD
// ─────────────────────────────────────────────────────────────────────────────

export async function saveSession(session: TravelSession): Promise<void> {
  const client = getRedisClient();
  const pipeline = client.pipeline();
  pipeline.setex(
    sessionKey(session.sessionId),
    SESSION_TTL_SECONDS,
    JSON.stringify(session),
  );
  // Maintain a set of session IDs per user for lookup
  pipeline.sadd(userIndexKey(session.userId), session.sessionId);
  pipeline.expire(userIndexKey(session.userId), SESSION_TTL_SECONDS);
  await pipeline.exec();
}

export async function getSession(
  sessionId: string,
): Promise<TravelSession | null> {
  const data = await getRedisClient().get(sessionKey(sessionId));
  if (!data) return null;
  try {
    return JSON.parse(data) as TravelSession;
  } catch {
    logger.error({ sessionId }, "[Redis] Failed to parse session JSON");
    return null;
  }
}

export async function deleteSession(sessionId: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session) return;
  const client = getRedisClient();
  const pipeline = client.pipeline();
  pipeline.del(sessionKey(sessionId));
  pipeline.del(graphStateKey(sessionId));
  pipeline.srem(userIndexKey(session.userId), sessionId);
  await pipeline.exec();
}

export async function getSessionsByUser(
  userId: string,
): Promise<TravelSession[]> {
  const client = getRedisClient();
  const sessionIds = await client.smembers(userIndexKey(userId));
  const sessions: TravelSession[] = [];
  for (const id of sessionIds) {
    const s = await getSession(id);
    if (s) sessions.push(s);
  }
  return sessions;
}

/**
 * Convenience method to patch a subset of session fields.
 * Automatically updates `updatedAt`.
 */
export async function updateSession(
  sessionId: string,
  patch: Partial<Omit<TravelSession, "sessionId" | "userId" | "createdAt">>,
): Promise<TravelSession | null> {
  const session = await getSession(sessionId);
  if (!session) return null;
  const updated: TravelSession = {
    ...session,
    ...patch,
    updatedAt: Date.now(),
  };
  await saveSession(updated);
  return updated;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Graph state persistence (for agent resume after reconnect)
// ─────────────────────────────────────────────────────────────────────────────

export async function saveGraphState(
  sessionId: string,
  state: GraphState,
): Promise<void> {
  await getRedisClient().setex(
    graphStateKey(sessionId),
    SESSION_TTL_SECONDS,
    JSON.stringify(state),
  );
}

export async function getGraphState(
  sessionId: string,
): Promise<GraphState | null> {
  const data = await getRedisClient().get(graphStateKey(sessionId));
  if (!data) return null;
  try {
    return JSON.parse(data) as GraphState;
  } catch {
    logger.error({ sessionId }, "[Redis] Failed to parse graph state JSON");
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Health check
// ─────────────────────────────────────────────────────────────────────────────

export async function redisHealthCheck(): Promise<boolean> {
  try {
    const pong = await getRedisClient().ping();
    return pong === "PONG";
  } catch {
    return false;
  }
}
