import { logger } from "../utils/logger";
import { Location, TravelSession } from "../types/agentTypes";
import { updateSession, getSession } from "../memory/redisStore";
import { handleMonitoringEvent } from "../agents/travelAgent";

// ─────────────────────────────────────────────────────────────────────────────
//  Location Monitor
//
//  Tracks user location updates and detects when the user is at risk of
//  missing a connection (e.g. still in traffic when gate closes).
// ─────────────────────────────────────────────────────────────────────────────

/** Distance in km that triggers a "you might miss your gate" alert. */
const PROXIMITY_ALERT_KM = 1.0;
const GATE_CLOSE_LEAD_MINUTES = 30;

// ─────────────────────────────────────────────────────────────────────────────
//  Haversine distance
// ─────────────────────────────────────────────────────────────────────────────

function haversineKm(a: Location, b: Location): number {
  const R = 6371;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function toRad(deg: number) {
  return (deg * Math.PI) / 180;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Update user location
// ─────────────────────────────────────────────────────────────────────────────

export async function updateUserLocation(
  sessionId: string,
  location: Location,
): Promise<void> {
  const session = await getSession(sessionId);
  if (!session) return;

  await updateSession(sessionId, { currentLocation: location });

  logger.debug(
    { sessionId, lat: location.lat, lng: location.lng },
    "[LocationMonitor] Location updated",
  );

  await evaluateLocationRisk(session, location);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Evaluate whether the user's position creates a travel risk
// ─────────────────────────────────────────────────────────────────────────────

async function evaluateLocationRisk(
  session: TravelSession,
  current: Location,
): Promise<void> {
  // If user is already in the "Completed" or "Error" state, stop monitoring
  if (session.agentState === "Completed" || session.agentState === "Error")
    return;

  // If we have a detected delay and the user hasn't been alerted yet, trigger
  if (session.detectedDelay && session.agentState === "Monitoring") {
    logger.info(
      { sessionId: session.sessionId },
      "[LocationMonitor] Delay already detected — triggering event",
    );
    await handleMonitoringEvent({
      sessionId: session.sessionId,
      type: "delay_detected",
      detail: session.detectedDelay,
    });
    return;
  }

  // Check if user is dangerously close to gate-close time
  if (session.flightNumber && session.detectedDelay) {
    const newDeparture = session.detectedDelay.newDeparture
      ? new Date(session.detectedDelay.newDeparture)
      : null;

    if (newDeparture) {
      const minutesToGate = (newDeparture.getTime() - Date.now()) / 60_000;
      if (minutesToGate <= GATE_CLOSE_LEAD_MINUTES) {
        logger.warn(
          { sessionId: session.sessionId, minutesToGate },
          "[LocationMonitor] Gate close alert",
        );
        await handleMonitoringEvent({
          sessionId: session.sessionId,
          type: "delay_detected",
          detail: { ...session.detectedDelay, urgency: "HIGH", minutesToGate },
        });
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Background polling loop
//  In a real deployment, locations arrive via push (mobile SDK / WebSocket).
//  This loop allows server-side simulation or integration with a GPS feed.
// ─────────────────────────────────────────────────────────────────────────────

const locationPollers = new Map<string, NodeJS.Timeout>();

export function startLocationPolling(
  sessionId: string,
  fetchLocation: () => Promise<Location | null>,
  intervalMs = 30_000,
): void {
  if (locationPollers.has(sessionId)) return;

  const timer = setInterval(async () => {
    try {
      const loc = await fetchLocation();
      if (loc) await updateUserLocation(sessionId, loc);
    } catch (err) {
      logger.error({ err, sessionId }, "[LocationMonitor] Poll error");
    }
  }, intervalMs);

  locationPollers.set(sessionId, timer);
  logger.info({ sessionId, intervalMs }, "[LocationMonitor] Polling started");
}

export function stopLocationPolling(sessionId: string): void {
  const timer = locationPollers.get(sessionId);
  if (timer) {
    clearInterval(timer);
    locationPollers.delete(sessionId);
    logger.info({ sessionId }, "[LocationMonitor] Polling stopped");
  }
}

export function stopAllLocationPolling(): void {
  for (const [id, timer] of locationPollers) {
    clearInterval(timer);
    locationPollers.delete(id);
  }
}
