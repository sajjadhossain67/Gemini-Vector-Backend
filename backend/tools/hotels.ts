import { z } from "zod";
import { VectorTool, HotelOption } from "../types/agentTypes";
import { logger } from "../utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
//  Input schema
// ─────────────────────────────────────────────────────────────────────────────

const HotelSearchSchema = z.object({
  cityCode: z
    .string()
    .length(3)
    .toUpperCase()
    .describe("IATA city/airport code (e.g. LON)"),
  checkin: z.string().describe("Check-in date ISO 8601"),
  checkout: z.string().describe("Check-out date ISO 8601"),
  adults: z.number().int().min(1).max(9).default(1),
  maxResults: z.number().int().min(1).max(20).default(5),
});

export type HotelSearchInput = z.infer<typeof HotelSearchSchema>;

// ─────────────────────────────────────────────────────────────────────────────
//  Core function
// ─────────────────────────────────────────────────────────────────────────────

export async function checkHotelAvailability(
  params: HotelSearchInput,
): Promise<HotelOption[]> {
  const baseUrl = process.env.HOTELS_API_URL ?? process.env.FLIGHTS_API_URL;
  const apiKey = process.env.HOTELS_API_KEY ?? process.env.FLIGHTS_API_KEY;

  if (baseUrl && apiKey) {
    try {
      const searchUrl = new URL("/v3/shopping/hotel-offers", baseUrl);
      searchUrl.searchParams.set("cityCode", params.cityCode);
      searchUrl.searchParams.set("checkInDate", params.checkin.split("T")[0]);
      searchUrl.searchParams.set("checkOutDate", params.checkout.split("T")[0]);
      searchUrl.searchParams.set("adults", String(params.adults));
      searchUrl.searchParams.set("max", String(params.maxResults));
      searchUrl.searchParams.set("currency", "GBP");

      const res = await fetch(searchUrl.toString(), {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10_000),
      });

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = (await res.json()) as { data: HotelOption[] };
      return json.data;
    } catch (err) {
      logger.warn(
        { err },
        "[HotelsTool] API call failed — falling back to mock data",
      );
    }
  }

  // ── Mock fallback ──────────────────────────────────────────────────────────
  return [
    {
      hotelId: "LON1234",
      name: "The Heathrow Grand",
      address: "Bath Rd, Sipson, West Drayton UB7 0DU",
      price: 149,
      currency: "GBP",
      available: true,
      rating: 4.2,
      checkin: params.checkin,
      checkout: params.checkout,
    },
    {
      hotelId: "LON5678",
      name: "Premier Inn London Heathrow",
      address: "Shepiston Lane, Hayes, Middlesex UB3 1LP",
      price: 89,
      currency: "GBP",
      available: true,
      rating: 3.8,
      checkin: params.checkin,
      checkout: params.checkout,
    },
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
//  VectorTool export
// ─────────────────────────────────────────────────────────────────────────────

export const hotelsTool: VectorTool = {
  name: "checkHotelAvailability",
  description:
    "Search for available hotels near an airport when the user needs overnight accommodation due to a disruption.",
  schema: HotelSearchSchema.shape as Record<string, unknown>,
  execute: async (params) => {
    const validated = HotelSearchSchema.parse(params);
    logger.info({ validated }, "[HotelsTool] Checking availability");
    return checkHotelAvailability(validated);
  },
};
