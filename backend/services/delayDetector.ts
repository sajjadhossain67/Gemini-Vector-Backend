import { logger } from "../utils/logger";
import { DelayInfo } from "../types/agentTypes";
import {
  getSession,
  getSessionsByUser,
  updateSession,
} from "../memory/redisStore";
import { handleMonitoringEvent } from "../agents/travelAgent";

// ─────────────────────────────────────────────────────────────────────────────
//  Delay Detector
//
//  Background service that polls flight-status APIs for active sessions
//  and fires delay events into the travel agent when disruptions are found.
// ─────────────────────────────────────────────────────────────────────────────

const POLL_INTERVAL_MS = parseInt(
  process.env.DELAY_POLL_INTERVAL_MS ?? "60000",
  10,
);
const MIN_DELAY_MINUTES = parseInt(process.env.MIN_DELAY_MINUTES ?? "15", 10);

let globalPoller: NodeJS.Timeout | null = null;
const watchedSessions = new Set<string>();

// ─────────────────────────────────────────────────────────────────────────────
//  Register / unregister sessions for monitoring
// ─────────────────────────────────────────────────────────────────────────────

export function watchSession(sessionId: string): void {
  watchedSessions.add(sessionId);
  logger.info(
    { sessionId },
    "[DelayDetector] Session registered for monitoring",
  );
}

export function unwatchSession(sessionId: string): void {
  watchedSessions.delete(sessionId);
  logger.info({ sessionId }, "[DelayDetector] Session unregistered");
}

// ─────────────────────────────────────────────────────────────────────────────
//  Global poll loop — runs once for all watched sessions
// ─────────────────────────────────────────────────────────────────────────────

export function startDelayDetector(): void {
  if (globalPoller) return;

  globalPoller = setInterval(async () => {
    if (watchedSessions.size === 0) return;
    logger.debug(
      { count: watchedSessions.size },
      "[DelayDetector] Polling flight statuses",
    );

    for (const sessionId of watchedSessions) {
      await checkSessionForDelays(sessionId).catch((err) =>
        logger.error({ err, sessionId }, "[DelayDetector] Check error"),
      );
    }
  }, POLL_INTERVAL_MS);

  logger.info(
    { intervalMs: POLL_INTERVAL_MS },
    "[DelayDetector] Started global poll loop",
  );
}

export function stopDelayDetector(): void {
  if (globalPoller) {
    clearInterval(globalPoller);
    globalPoller = null;
    logger.info("[DelayDetector] Stopped");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Per-session delay check
// ─────────────────────────────────────────────────────────────────────────────

async function checkSessionForDelays(sessionId: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session) {
    unwatchSession(sessionId);
    return;
  }

  // Stop watching completed / error states
  if (session.agentState === "Completed" || session.agentState === "Error") {
    unwatchSession(sessionId);
    return;
  }

  // Already detected a delay — don't re-trigger
  if (session.detectedDelay) return;
  if (!session.flightNumber) return;

  const delay = await fetchFlightStatus(session.flightNumber);
  if (!delay) return;

  if (delay.delayMinutes >= MIN_DELAY_MINUTES) {
    logger.info(
      {
        sessionId,
        flightNumber: session.flightNumber,
        delayMinutes: delay.delayMinutes,
      },
      "[DelayDetector] Delay threshold crossed — firing event",
    );
    await updateSession(sessionId, { detectedDelay: delay });
    await handleMonitoringEvent({
      sessionId,
      type: "delay_detected",
      detail: delay,
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Flight status API call
//  Integration point: replace FLIGHT_STATUS_API_URL / API_KEY with your
//  preferred provider (AviationStack, FlightAware, Cirium, etc.)
// ─────────────────────────────────────────────────────────────────────────────

async function fetchFlightStatus(
  flightNumber: string,
): Promise<DelayInfo | null> {
  const apiUrl = process.env.FLIGHT_STATUS_API_URL;
  const apiKey = process.env.FLIGHT_STATUS_API_KEY;

  if (apiUrl && apiKey) {
    try {
      const url = new URL("/v1/flights", apiUrl);
      url.searchParams.set("flight_iata", flightNumber);
      url.searchParams.set("access_key", apiKey);

      const res = await fetch(url.toString(), {
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const json = (await res.json()) as {
        data?: Array<{
          flight_iata: string;
          departure_scheduled?: string;
          departure_estimated?: string;
          departure_delay?: number;
          flight_status?: string;
        }>;
      };

      const flight = json.data?.[0];
      if (!flight) return null;

      const delayMinutes = flight.departure_delay ?? 0;
      if (delayMinutes <= 0) return null;

      return {
        flightNumber: flight.flight_iata,
        originalDeparture:
          flight.departure_scheduled ?? new Date().toISOString(),
        newDeparture: flight.departure_estimated,
        delayMinutes,
        reason: flight.flight_status ?? "Delay reported by airline",
        detectedAt: Date.now(),
      };
    } catch (err) {
      logger.warn(
        { err, flightNumber },
        "[DelayDetector] Flight status API error",
      );
    }
  }

  // In development with no API key, never synthesise fake delays
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Manual delay injection (for testing / demo)
// ─────────────────────────────────────────────────────────────────────────────

export async function injectDelay(
  sessionId: string,
  delayMinutes: number,
): Promise<void> {
  const session = await getSession(sessionId);
  if (!session || !session.flightNumber) {
    throw new Error(
      `Cannot inject delay: session ${sessionId} has no flightNumber`,
    );
  }

  const delay: DelayInfo = {
    flightNumber: session.flightNumber,
    originalDeparture: new Date().toISOString(),
    newDeparture: new Date(Date.now() + delayMinutes * 60_000).toISOString(),
    delayMinutes,
    reason: "Injected delay for testing",
    detectedAt: Date.now(),
  };

  await updateSession(sessionId, { detectedDelay: delay });
  await handleMonitoringEvent({
    sessionId,
    type: "delay_detected",
    detail: delay,
  });
  logger.info({ sessionId, delayMinutes }, "[DelayDetector] Delay injected");
}
