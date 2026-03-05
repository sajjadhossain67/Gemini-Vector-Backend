import { z } from "zod";
import { VectorTool, TrafficInfo } from "../types/agentTypes";
import { logger } from "../utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
//  Input schema
// ─────────────────────────────────────────────────────────────────────────────

const TrafficSchema = z.object({
  origin: z
    .string()
    .describe('Origin address or lat,lng (e.g. "51.5074,-0.1278")'),
  destination: z.string().describe("Destination address or lat,lng"),
  departureTimeIso: z
    .string()
    .optional()
    .describe("Planned departure time ISO 8601"),
});

export type TrafficInput = z.infer<typeof TrafficSchema>;

// ─────────────────────────────────────────────────────────────────────────────
//  Core function
// ─────────────────────────────────────────────────────────────────────────────

export async function calculateTrafficETA(
  params: TrafficInput,
): Promise<TrafficInfo> {
  const apiKey = process.env.TRAFFIC_API_KEY;
  const baseUrl = process.env.TRAFFIC_API_URL ?? "https://maps.googleapis.com";

  if (apiKey) {
    try {
      const url = new URL("/maps/api/distancematrix/json", baseUrl);
      url.searchParams.set("origins", params.origin);
      url.searchParams.set("destinations", params.destination);
      url.searchParams.set("departure_time", "now");
      url.searchParams.set("traffic_model", "best_guess");
      url.searchParams.set("key", apiKey);

      const res = await fetch(url.toString(), {
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const json = (await res.json()) as {
        rows: {
          elements: {
            duration: { value: number };
            duration_in_traffic: { value: number };
            distance: { value: number };
          }[];
        }[];
        status: string;
      };

      const el = json.rows[0]?.elements[0];
      if (!el || json.status !== "OK")
        throw new Error("Unexpected API response shape");

      const baseSeconds = el.duration.value;
      const trafficSeconds = el.duration_in_traffic.value;
      const distanceKm = el.distance.value / 1000;

      const congestionDelta = trafficSeconds - baseSeconds;
      const congestionLevel =
        congestionDelta < 60
          ? "low"
          : congestionDelta < 300
            ? "medium"
            : congestionDelta < 900
              ? "high"
              : "severe";

      return {
        origin: params.origin,
        destination: params.destination,
        currentEtaMinutes: Math.ceil(trafficSeconds / 60),
        trafficDelayMinutes: Math.ceil(congestionDelta / 60),
        distanceKm: Math.round(distanceKm * 10) / 10,
        congestionLevel,
      };
    } catch (err) {
      logger.warn(
        { err },
        "[TrafficTool] API call failed — falling back to mock data",
      );
    }
  }

  // ── Mock fallback ──────────────────────────────────────────────────────────
  return {
    origin: params.origin,
    destination: params.destination,
    currentEtaMinutes: 42,
    trafficDelayMinutes: 12,
    distanceKm: 28.4,
    congestionLevel: "medium",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  VectorTool export
// ─────────────────────────────────────────────────────────────────────────────

export const trafficTool: VectorTool = {
  name: "calculateTrafficETA",
  description:
    "Calculate real-time traffic ETA between two locations to determine if the user can make a connection.",
  schema: TrafficSchema.shape as Record<string, unknown>,
  execute: async (params) => {
    const validated = TrafficSchema.parse(params);
    logger.info({ validated }, "[TrafficTool] Calculating ETA");
    return calculateTrafficETA(validated);
  },
};
