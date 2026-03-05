import { z } from "zod";
import { VectorTool, FlightOption } from "../types/agentTypes";
import { logger } from "../utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
//  Input schema
// ─────────────────────────────────────────────────────────────────────────────

const FlightSearchSchema = z.object({
  origin: z
    .string()
    .length(3)
    .toUpperCase()
    .describe("IATA airport code for origin (e.g. LHR)"),
  destination: z
    .string()
    .length(3)
    .toUpperCase()
    .describe("IATA airport code for destination (e.g. CDG)"),
  departureTime: z.string().describe("ISO 8601 earliest departure time"),
  passengers: z.number().int().min(1).max(9).default(1),
});

export type FlightSearchInput = z.infer<typeof FlightSearchSchema>;

// ─────────────────────────────────────────────────────────────────────────────
//  Core function
// ─────────────────────────────────────────────────────────────────────────────

export async function getAlternativeFlights(
  params: FlightSearchInput,
): Promise<FlightOption[]> {
  const baseUrl = process.env.FLIGHTS_API_URL;
  const apiKey = process.env.FLIGHTS_API_KEY;

  if (baseUrl && apiKey) {
    try {
      const url = new URL("/v2/shopping/flight-offers", baseUrl);
      url.searchParams.set("originLocationCode", params.origin);
      url.searchParams.set("destinationLocationCode", params.destination);
      url.searchParams.set("departureDate", params.departureTime.split("T")[0]);
      url.searchParams.set("adults", String(params.passengers));
      url.searchParams.set("max", "5");
      url.searchParams.set("currencyCode", "GBP");

      const res = await fetch(url.toString(), {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        signal: AbortSignal.timeout(10_000),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { data: FlightOption[] };
      logger.info(
        { count: json.data.length },
        "[FlightsTool] API returned results",
      );
      return json.data;
    } catch (err) {
      logger.warn(
        { err },
        "[FlightsTool] API call failed — falling back to mock data",
      );
    }
  }

  // ── Mock data (development / API unavailable) ──────────────────────────────
  return [
    {
      flightNumber: "BA148",
      airline: "British Airways",
      origin: params.origin,
      destination: params.destination,
      departure: new Date(Date.now() + 2 * 3_600_000).toISOString(),
      arrival: new Date(Date.now() + 4 * 3_600_000).toISOString(),
      price: 212,
      currency: "GBP",
      availableSeats: 14,
      duration: "2h 00m",
    },
    {
      flightNumber: "LH3456",
      airline: "Lufthansa",
      origin: params.origin,
      destination: params.destination,
      departure: new Date(Date.now() + 3 * 3_600_000).toISOString(),
      arrival: new Date(Date.now() + 5.5 * 3_600_000).toISOString(),
      price: 189,
      currency: "GBP",
      availableSeats: 6,
      duration: "2h 30m",
    },
    {
      flightNumber: "EZY7890",
      airline: "easyJet",
      origin: params.origin,
      destination: params.destination,
      departure: new Date(Date.now() + 5 * 3_600_000).toISOString(),
      arrival: new Date(Date.now() + 7 * 3_600_000).toISOString(),
      price: 94,
      currency: "GBP",
      availableSeats: 22,
      duration: "2h 00m",
    },
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
//  VectorTool export
// ─────────────────────────────────────────────────────────────────────────────

export const flightsTool: VectorTool = {
  name: "getAlternativeFlights",
  description:
    "Search for alternative flights when the user's original flight is disrupted.",
  schema: FlightSearchSchema.shape as Record<string, unknown>,
  execute: async (params) => {
    const validated = FlightSearchSchema.parse(params);
    logger.info({ validated }, "[FlightsTool] Executing search");
    return getAlternativeFlights(validated);
  },
};
