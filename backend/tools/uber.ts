import { z } from "zod";
import { VectorTool, RideOption } from "../types/agentTypes";
import { logger } from "../utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
//  Input schema
// ─────────────────────────────────────────────────────────────────────────────

const RideRequestSchema = z.object({
  pickupLat: z.number().describe("Pickup latitude"),
  pickupLng: z.number().describe("Pickup longitude"),
  dropoffLat: z.number().describe("Dropoff latitude"),
  dropoffLng: z.number().describe("Dropoff longitude"),
  pickupTime: z
    .string()
    .optional()
    .describe("Desired pickup time ISO 8601 (omit for ASAP)"),
});

export type RideRequestInput = z.infer<typeof RideRequestSchema>;

// ─────────────────────────────────────────────────────────────────────────────
//  Core function
// ─────────────────────────────────────────────────────────────────────────────

export async function bookRide(
  params: RideRequestInput,
): Promise<RideOption[]> {
  const apiKey = process.env.UBER_API_KEY;
  const baseUrl = process.env.UBER_API_URL ?? "https://api.uber.com";

  if (apiKey) {
    try {
      const url = new URL("/v1.2/estimates/price", baseUrl);
      url.searchParams.set("start_latitude", String(params.pickupLat));
      url.searchParams.set("start_longitude", String(params.pickupLng));
      url.searchParams.set("end_latitude", String(params.dropoffLat));
      url.searchParams.set("end_longitude", String(params.dropoffLng));

      const res = await fetch(url.toString(), {
        headers: {
          Authorization: `Token ${apiKey}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(8_000),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as {
        prices: Array<{
          display_name: string;
          low_estimate: number;
          high_estimate: number;
          duration: number;
          currency_code: string;
        }>;
      };

      return json.prices.map((p) => ({
        provider: "Uber",
        vehicleType: p.display_name,
        estimatedPickupMinutes: 5,
        estimatedDurationMinutes: Math.ceil(p.duration / 60),
        price: Math.ceil((p.low_estimate + p.high_estimate) / 2),
        currency: p.currency_code,
      }));
    } catch (err) {
      logger.warn(
        { err },
        "[UberTool] API call failed — falling back to mock data",
      );
    }
  }

  // ── Mock fallback ──────────────────────────────────────────────────────────
  return [
    {
      provider: "Uber",
      vehicleType: "UberX",
      estimatedPickupMinutes: 4,
      estimatedDurationMinutes: 38,
      price: 32,
      currency: "GBP",
    },
    {
      provider: "Uber",
      vehicleType: "Uber Black",
      estimatedPickupMinutes: 7,
      estimatedDurationMinutes: 35,
      price: 58,
      currency: "GBP",
    },
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
//  VectorTool export
// ─────────────────────────────────────────────────────────────────────────────

export const uberTool: VectorTool = {
  name: "bookRide",
  description:
    "Estimate and book a ride to an alternative terminal or airport when the user needs ground transport.",
  schema: RideRequestSchema.shape as Record<string, unknown>,
  execute: async (params) => {
    const validated = RideRequestSchema.parse(params);
    logger.info({ validated }, "[UberTool] Requesting ride options");
    return bookRide(validated);
  },
};
