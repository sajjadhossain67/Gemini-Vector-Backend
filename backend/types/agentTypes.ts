// ─────────────────────────────────────────────────────────────────────────────
//  Vector Agent Types
//  Central type definitions shared across the entire backend.
// ─────────────────────────────────────────────────────────────────────────────

// ── Agent finite-state machine states ────────────────────────────────────────

export type AgentState =
  | "Monitoring"
  | "CrisisDetected"
  | "SearchingOptions"
  | "ProposingSolution"
  | "WaitingForConfirmation"
  | "ExecutingPlan"
  | "Completed"
  | "Error";

// ── Geo / Location ────────────────────────────────────────────────────────────

export interface Location {
  lat: number;
  lng: number;
  address?: string;
  airportCode?: string;
}

// ── Disruption / Delay ───────────────────────────────────────────────────────

export interface DelayInfo {
  flightNumber: string;
  originalDeparture: string;
  newDeparture?: string;
  delayMinutes: number;
  reason?: string;
  detectedAt: number; // Unix ms
}

// ── Flight options ────────────────────────────────────────────────────────────

export interface FlightOption {
  flightNumber: string;
  airline: string;
  origin: string;
  destination: string;
  departure: string; // ISO 8601
  arrival: string; // ISO 8601
  price: number;
  currency: string;
  availableSeats: number;
  duration: string;
}

// ── Hotel options ─────────────────────────────────────────────────────────────

export interface HotelOption {
  hotelId: string;
  name: string;
  address: string;
  price: number; // per night
  currency: string;
  available: boolean;
  rating: number; // 0–5
  checkin: string; // ISO 8601
  checkout: string; // ISO 8601
}

// ── Ride options ──────────────────────────────────────────────────────────────

export interface RideOption {
  provider: string;
  vehicleType: string;
  estimatedPickupMinutes: number;
  estimatedDurationMinutes: number;
  price: number;
  currency: string;
}

// ── Traffic ───────────────────────────────────────────────────────────────────

export interface TrafficInfo {
  origin: string;
  destination: string;
  currentEtaMinutes: number;
  trafficDelayMinutes: number;
  distanceKm: number;
  congestionLevel: "low" | "medium" | "high" | "severe";
}

// ── Aggregated search results ─────────────────────────────────────────────────

export interface SearchResults {
  flights?: FlightOption[];
  hotels?: HotelOption[];
  rides?: RideOption[];
  traffic?: TrafficInfo;
  searchedAt: number; // Unix ms
}

// ── Proposed solution ─────────────────────────────────────────────────────────

export type SolutionType = "flight" | "hotel_and_flight" | "ride" | "combined";

export interface Solution {
  type: SolutionType;
  description: string;
  flight?: FlightOption;
  hotel?: HotelOption;
  ride?: RideOption;
  totalCost: number;
  currency: string;
  reasoning: string;
  /** True when totalCost > PAYMENT_VERIFICATION_THRESHOLD */
  requiresPaymentVerification: boolean;
}

// ── Payment ───────────────────────────────────────────────────────────────────

export type PaymentStatusValue =
  | "pending"
  | "verifying"
  | "authorized"
  | "completed"
  | "failed";

export interface PaymentStatus {
  status: PaymentStatusValue;
  transactionId?: string;
  amount?: number;
  currency?: string;
  verificationRequired: boolean;
  voiceMatchConfirmed?: boolean;
  confirmationPhraseConfirmed?: boolean;
  paymentAuthorized?: boolean;
  completedAt?: number; // Unix ms
  failureReason?: string;
}

// ── Travel session (persisted in Redis) ──────────────────────────────────────

export interface TravelSession {
  sessionId: string;
  userId: string;
  flightNumber?: string;
  origin?: string;
  destination?: string;
  currentLocation?: Location;
  detectedDelay?: DelayInfo;
  searchResults?: SearchResults;
  chosenSolution?: Solution;
  paymentStatus?: PaymentStatus;
  agentState: AgentState;
  createdAt: number; // Unix ms
  updatedAt: number; // Unix ms
}

// ── LangGraph graph state ─────────────────────────────────────────────────────

export interface AgentMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  timestamp: number;
  toolName?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  toolResult?: any;
}

export interface GraphState {
  session: TravelSession;
  messages: AgentMessage[];
  currentCrisis?: string;
  proposedSolution?: Solution;
  userConfirmed?: boolean;
  searchIteration: number;
  error?: string;
}

// ── Tool interface ────────────────────────────────────────────────────────────

export interface VectorTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute(params: Record<string, unknown>): Promise<any>;
}

// ── WebSocket messages (client → server) ─────────────────────────────────────

export type WsClientMessageType =
  | "session_init"
  | "audio_chunk"
  | "text_input"
  | "user_confirm"
  | "user_reject"
  | "ping";

export interface WsClientMessage {
  type: WsClientMessageType;
  sessionId?: string;
  userId?: string;
  /** Base64-encoded audio for audio_chunk */
  audio?: string;
  text?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data?: any;
}

// ── Stream events (server → client) ──────────────────────────────────────────

export type StreamEventType =
  | "state_change"
  | "proposal_created"
  | "search_started"
  | "search_completed"
  | "plan_executing"
  | "plan_completed"
  | "payment_required"
  | "payment_completed"
  | "transcript"
  | "error"
  | "agent_reasoning"
  | "monitoring_update"
  | "pong";

export interface StreamEvent {
  type: StreamEventType;
  sessionId: string;
  timestamp: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: Record<string, any>;
}

// ── Payment verification ──────────────────────────────────────────────────────

export interface PaymentVerificationRequest {
  sessionId: string;
  userId: string;
  amount: number;
  currency: string;
  solution: Solution;
  /** Base64 audio for voice match */
  voiceData?: string;
  confirmationPhrase?: string;
}

// ── Monitoring events ─────────────────────────────────────────────────────────

export interface MonitoringEventPayload {
  sessionId: string;
  type: "delay_detected" | "traffic_alert" | "location_update";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  detail: any;
}
