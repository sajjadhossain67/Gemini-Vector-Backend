import {
  StateGraph,
  Annotation,
  Send,
  interrupt,
  Command,
  MemorySaver,
  END,
  START,
} from "@langchain/langgraph";
import { ChatOpenAI } from "@langchain/openai";
import {
  HumanMessage,
  SystemMessage,
  AIMessage,
} from "@langchain/core/messages";

import {
  TravelSession,
  AgentState,
  AgentMessage,
  Solution,
  GraphState,
  FlightOption,
  HotelOption,
  RideOption,
  TrafficInfo,
} from "../types/agentTypes";
import { logger } from "../utils/logger";
import { saveGraphState, saveSession } from "../memory/redisStore";
import { getAlternativeFlights } from "../tools/flights";
import { calculateTrafficETA } from "../tools/traffic";
import { checkHotelAvailability } from "../tools/hotels";
import { bookRide } from "../tools/uber";

// ─────────────────────────────────────────────────────────────────────────────
//  LangGraph state annotation
// ─────────────────────────────────────────────────────────────────────────────

const GraphAnnotation = Annotation.Root({
  session: Annotation<TravelSession>({
    reducer: (x, y) => ({ ...x, ...y }),
  }),
  messages: Annotation<AgentMessage[]>({
    reducer: (x, y) => [...x, ...y],
    default: () => [],
  }),
  currentCrisis: Annotation<string | undefined>({
    reducer: (_, y) => y,
  }),
  proposedSolution: Annotation<Solution | undefined>({
    reducer: (_, y) => y,
  }),
  userConfirmed: Annotation<boolean | undefined>({
    reducer: (_, y) => y,
  }),
  searchIteration: Annotation<number>({
    reducer: (x, y) => (y !== undefined ? y : x),
    default: () => 0,
  }),
  // Parallel search sub-results collected via fan-out
  flightResults: Annotation<FlightOption[]>({
    reducer: (_, y) => y ?? [],
    default: () => [],
  }),
  hotelResults: Annotation<HotelOption[]>({
    reducer: (_, y) => y ?? [],
    default: () => [],
  }),
  rideResults: Annotation<RideOption[]>({
    reducer: (_, y) => y ?? [],
    default: () => [],
  }),
  trafficResult: Annotation<TrafficInfo | undefined>({ reducer: (_, y) => y }),
  error: Annotation<string | undefined>({
    reducer: (_, y) => y,
  }),
});

export type GraphStateType = typeof GraphAnnotation.State;

// ─────────────────────────────────────────────────────────────────────────────
//  Helpers
// ─────────────────────────────────────────────────────────────────────────────

function llm() {
  return new ChatOpenAI({
    model: process.env.OPENAI_MODEL ?? "gpt-4o",
    temperature: parseFloat(process.env.OPENAI_TEMPERATURE ?? "0.2"),
    apiKey: process.env.OPENAI_API_KEY,
  });
}

function stateTransitionMessage(
  from: AgentState,
  to: AgentState,
): AgentMessage {
  return {
    role: "system",
    content: `State: ${from} → ${to}`,
    timestamp: Date.now(),
  };
}

async function persistState(state: GraphStateType): Promise<void> {
  const gs: GraphState = {
    session: state.session,
    messages: state.messages,
    currentCrisis: state.currentCrisis,
    proposedSolution: state.proposedSolution,
    userConfirmed: state.userConfirmed,
    searchIteration: state.searchIteration,
    error: state.error,
  };
  await saveGraphState(state.session.sessionId, gs);
  await saveSession({ ...state.session, updatedAt: Date.now() });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Node: Monitoring
//  Continuously watches for disruptions.  Loops until a crisis is found.
// ─────────────────────────────────────────────────────────────────────────────

async function monitoringNode(
  state: GraphStateType,
): Promise<Partial<GraphStateType>> {
  logger.info({ sessionId: state.session.sessionId }, "[SM] Node: Monitoring");

  const updatedSession: TravelSession = {
    ...state.session,
    agentState: "Monitoring",
    updatedAt: Date.now(),
  };

  await persistState({ ...state, session: updatedSession });

  // If a delay is already detected in the session, immediately escalate
  if (state.session.detectedDelay) {
    const crisis = `Flight ${state.session.detectedDelay.flightNumber} is delayed by ${state.session.detectedDelay.delayMinutes} minutes.`;
    return {
      session: { ...updatedSession, agentState: "CrisisDetected" },
      currentCrisis: crisis,
      messages: [stateTransitionMessage("Monitoring", "CrisisDetected")],
    };
  }

  return { session: updatedSession };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Node: CrisisDetected
//  Analyse the disruption and decide what parallel searches to trigger.
// ─────────────────────────────────────────────────────────────────────────────

async function crisisDetectedNode(
  state: GraphStateType,
): Promise<Partial<GraphStateType>> {
  logger.info(
    { sessionId: state.session.sessionId, crisis: state.currentCrisis },
    "[SM] Node: CrisisDetected",
  );

  const systemPrompt = `You are Vector, an AI travel autopilot. 
A disruption has been detected: "${state.currentCrisis}".
The user is travelling from ${state.session.origin ?? "unknown"} to ${state.session.destination ?? "unknown"}.
Briefly acknowledge the disruption and explain that you are now searching for alternatives.`;

  const llmResponse = await llm().invoke([
    new SystemMessage(systemPrompt),
    new HumanMessage(state.currentCrisis ?? "Travel disruption detected"),
  ]);

  const updatedSession: TravelSession = {
    ...state.session,
    agentState: "CrisisDetected",
    updatedAt: Date.now(),
  };

  await persistState({ ...state, session: updatedSession });

  return {
    session: { ...updatedSession, agentState: "SearchingOptions" },
    messages: [
      stateTransitionMessage("CrisisDetected", "SearchingOptions"),
      {
        role: "assistant",
        content: llmResponse.content as string,
        timestamp: Date.now(),
      },
    ],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Parallel search fan-out nodes
//  Each runs independently and writes to its own field in state.
// ─────────────────────────────────────────────────────────────────────────────

async function searchFlightsNode(
  state: GraphStateType,
): Promise<Partial<GraphStateType>> {
  logger.info(
    { sessionId: state.session.sessionId },
    "[SM] Parallel: searchFlights",
  );
  try {
    const results = await getAlternativeFlights({
      origin: state.session.origin ?? "LHR",
      destination: state.session.destination ?? "CDG",
      departureTime: new Date().toISOString(),
      passengers: 1,
    });
    return { flightResults: results };
  } catch (err) {
    logger.error({ err }, "[SM] searchFlightsNode error");
    return { flightResults: [] };
  }
}

async function searchHotelsNode(
  state: GraphStateType,
): Promise<Partial<GraphStateType>> {
  logger.info(
    { sessionId: state.session.sessionId },
    "[SM] Parallel: searchHotels",
  );
  try {
    const checkin = new Date().toISOString();
    const checkout = new Date(Date.now() + 86_400_000).toISOString();
    const results = await checkHotelAvailability({
      cityCode: state.session.origin ?? "LON",
      checkin,
      checkout,
      adults: 1,
      maxResults: 5,
    });
    return { hotelResults: results };
  } catch (err) {
    logger.error({ err }, "[SM] searchHotelsNode error");
    return { hotelResults: [] };
  }
}

async function checkTrafficNode(
  state: GraphStateType,
): Promise<Partial<GraphStateType>> {
  logger.info(
    { sessionId: state.session.sessionId },
    "[SM] Parallel: checkTraffic",
  );
  try {
    const loc = state.session.currentLocation;
    const origin = loc
      ? `${loc.lat},${loc.lng}`
      : (state.session.origin ?? "Heathrow Airport");
    const result = await calculateTrafficETA({
      origin,
      destination: state.session.destination ?? "London City Airport",
    });
    return { trafficResult: result };
  } catch (err) {
    logger.error({ err }, "[SM] checkTrafficNode error");
    return { trafficResult: undefined };
  }
}

async function searchRidesNode(
  state: GraphStateType,
): Promise<Partial<GraphStateType>> {
  logger.info(
    { sessionId: state.session.sessionId },
    "[SM] Parallel: searchRides",
  );
  try {
    const loc = state.session.currentLocation;
    if (!loc) return { rideResults: [] };
    const results = await bookRide({
      pickupLat: loc.lat,
      pickupLng: loc.lng,
      dropoffLat: loc.lat + 0.05, // placeholder — real coordinates from destination
      dropoffLng: loc.lng + 0.05,
    });
    return { rideResults: results };
  } catch (err) {
    logger.error({ err }, "[SM] searchRidesNode error");
    return { rideResults: [] };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Node: SearchingOptions (fan-out coordinator)
// ─────────────────────────────────────────────────────────────────────────────

async function searchingOptionsNode(state: GraphStateType): Promise<Command> {
  logger.info(
    { sessionId: state.session.sessionId },
    "[SM] Node: SearchingOptions (fan-out)",
  );

  const updatedSession: TravelSession = {
    ...state.session,
    agentState: "SearchingOptions",
    updatedAt: Date.now(),
  };
  await persistState({ ...state, session: updatedSession });

  return new Command({
    update: { session: updatedSession },
    goto: [
      new Send("searchFlights", state),
      new Send("searchHotels", state),
      new Send("checkTraffic", state),
      new Send("searchRides", state),
    ],
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Node: ProposingSolution
//  Aggregates parallel results, uses LLM to rank & craft actionable proposal.
// ─────────────────────────────────────────────────────────────────────────────

async function proposingSolutionNode(
  state: GraphStateType,
): Promise<Partial<GraphStateType>> {
  logger.info(
    { sessionId: state.session.sessionId },
    "[SM] Node: ProposingSolution",
  );

  const THRESHOLD = parseFloat(
    process.env.PAYMENT_VERIFICATION_THRESHOLD ?? "50",
  );

  // Build context for the LLM
  const context = JSON.stringify(
    {
      crisis: state.currentCrisis,
      origin: state.session.origin,
      destination: state.session.destination,
      flights: state.flightResults.slice(0, 3),
      hotels: state.hotelResults.slice(0, 2),
      rides: state.rideResults.slice(0, 2),
      traffic: state.trafficResult,
    },
    null,
    2,
  );

  const systemPrompt = `You are Vector, an AI travel autopilot.
Given the travel disruption and search results below, choose the SINGLE BEST solution for the user.
Respond ONLY with a valid JSON object matching this TypeScript interface:
{
  type: 'flight' | 'hotel_and_flight' | 'ride' | 'combined',
  description: string,            // 1-sentence human-readable summary
  flight?: { flightNumber, airline, departure, price, currency },
  hotel?: { name, address, price, currency },
  ride?: { provider, vehicleType, price, currency },
  totalCost: number,
  currency: string,
  reasoning: string               // 2-3 sentences explaining the choice
}`;

  let solution: Solution;
  try {
    const llmResponse = await llm().invoke([
      new SystemMessage(systemPrompt),
      new HumanMessage(context),
    ]);

    const raw = (llmResponse.content as string)
      .replace(/```json|```/g, "")
      .trim();
    const parsed = JSON.parse(raw);

    solution = {
      ...parsed,
      requiresPaymentVerification: parsed.totalCost > THRESHOLD,
    };
  } catch (err) {
    logger.error(
      { err },
      "[SM] LLM proposal failed — using top flight as fallback",
    );
    const best = state.flightResults[0];
    solution = {
      type: "flight",
      description: best
        ? `Book ${best.flightNumber} departing ${best.departure}`
        : "No alternatives found",
      flight: best,
      totalCost: best?.price ?? 0,
      currency: best?.currency ?? "GBP",
      reasoning: "Best available alternative flight.",
      requiresPaymentVerification: (best?.price ?? 0) > THRESHOLD,
    };
  }

  const updatedSession: TravelSession = {
    ...state.session,
    agentState: "ProposingSolution",
    searchResults: {
      flights: state.flightResults,
      hotels: state.hotelResults,
      rides: state.rideResults,
      traffic: state.trafficResult,
      searchedAt: Date.now(),
    },
    updatedAt: Date.now(),
  };

  await persistState({
    ...state,
    session: updatedSession,
    proposedSolution: solution,
  });

  return {
    session: { ...updatedSession, agentState: "WaitingForConfirmation" },
    proposedSolution: solution,
    messages: [
      stateTransitionMessage("ProposingSolution", "WaitingForConfirmation"),
      {
        role: "assistant",
        content: solution.description,
        timestamp: Date.now(),
      },
    ],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Node: WaitingForConfirmation
//  Uses LangGraph interrupt to pause and wait for human input.
// ─────────────────────────────────────────────────────────────────────────────

async function waitingForConfirmationNode(
  state: GraphStateType,
): Promise<Partial<GraphStateType>> {
  logger.info(
    { sessionId: state.session.sessionId },
    "[SM] Node: WaitingForConfirmation — interrupting for user input",
  );

  const updatedSession: TravelSession = {
    ...state.session,
    agentState: "WaitingForConfirmation",
    updatedAt: Date.now(),
  };
  await persistState({ ...state, session: updatedSession });

  // Pause execution — the graph will resume when the websocket handler calls
  // graph.invoke(new Command({ resume: 'confirm' | 'reject' }), config)
  const userResponse: string = interrupt({
    proposal: state.proposedSolution,
    message: "Awaiting user confirmation",
  });

  const confirmed = userResponse === "confirm";

  return {
    session: {
      ...updatedSession,
      agentState: confirmed ? "ExecutingPlan" : "SearchingOptions",
      updatedAt: Date.now(),
    },
    userConfirmed: confirmed,
    searchIteration: confirmed
      ? state.searchIteration
      : state.searchIteration + 1,
    messages: [
      {
        role: "user",
        content: confirmed
          ? "User confirmed the proposal."
          : "User rejected the proposal.",
        timestamp: Date.now(),
      },
    ],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Node: ExecutingPlan
// ─────────────────────────────────────────────────────────────────────────────

async function executingPlanNode(
  state: GraphStateType,
): Promise<Partial<GraphStateType>> {
  logger.info(
    { sessionId: state.session.sessionId },
    "[SM] Node: ExecutingPlan",
  );

  const updatedSession: TravelSession = {
    ...state.session,
    agentState: "ExecutingPlan",
    chosenSolution: state.proposedSolution,
    paymentStatus: {
      status: "pending",
      amount: state.proposedSolution?.totalCost,
      currency: state.proposedSolution?.currency,
      verificationRequired:
        state.proposedSolution?.requiresPaymentVerification ?? false,
    },
    updatedAt: Date.now(),
  };

  await persistState({ ...state, session: updatedSession });

  // Signal to the payment agent that a charge is needed
  const msg: AgentMessage = {
    role: "system",
    content: `PAYMENT_REQUIRED: ${JSON.stringify({
      amount: updatedSession.paymentStatus?.amount,
      currency: updatedSession.paymentStatus?.currency,
      solution: state.proposedSolution,
      requires_verification: updatedSession.paymentStatus?.verificationRequired,
    })}`,
    timestamp: Date.now(),
  };

  return {
    session: updatedSession,
    messages: [msg],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Node: Completed
// ─────────────────────────────────────────────────────────────────────────────

async function completedNode(
  state: GraphStateType,
): Promise<Partial<GraphStateType>> {
  logger.info({ sessionId: state.session.sessionId }, "[SM] Node: Completed");

  const updatedSession: TravelSession = {
    ...state.session,
    agentState: "Completed",
    updatedAt: Date.now(),
  };
  await persistState({ ...state, session: updatedSession });

  return {
    session: updatedSession,
    messages: [stateTransitionMessage("ExecutingPlan", "Completed")],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Conditional edge functions
// ─────────────────────────────────────────────────────────────────────────────

function routeFromMonitoring(state: GraphStateType): string {
  return state.session.detectedDelay ? "crisisDetected" : END;
}

function routeFromWaiting(state: GraphStateType): string {
  if (state.userConfirmed) return "executingPlan";
  // Max 3 search iterations to prevent infinite loops
  if (state.searchIteration >= 3) return END;
  return "searchingOptions";
}

function routeFromExecuting(state: GraphStateType): string {
  return state.session.paymentStatus?.status === "completed"
    ? "completed"
    : "completed";
}

// ─────────────────────────────────────────────────────────────────────────────
//  Graph construction
// ─────────────────────────────────────────────────────────────────────────────

const checkpointer = new MemorySaver();

const workflow = new StateGraph(GraphAnnotation)
  // Register all nodes
  .addNode("monitoring", monitoringNode)
  .addNode("crisisDetected", crisisDetectedNode)
  .addNode("searchingOptions", searchingOptionsNode, {
    ends: ["searchFlights", "searchHotels", "checkTraffic", "searchRides"],
  })
  .addNode("searchFlights", searchFlightsNode)
  .addNode("searchHotels", searchHotelsNode)
  .addNode("checkTraffic", checkTrafficNode)
  .addNode("searchRides", searchRidesNode)
  .addNode("proposingSolution", proposingSolutionNode)
  .addNode("waitingForConfirmation", waitingForConfirmationNode)
  .addNode("executingPlan", executingPlanNode)
  .addNode("completed", completedNode)

  // Entry point
  .addEdge(START, "monitoring")

  // Monitoring → conditional
  .addConditionalEdges("monitoring", routeFromMonitoring, {
    crisisDetected: "crisisDetected",
    [END]: END,
  })

  // Crisis → searching
  .addEdge("crisisDetected", "searchingOptions")

  // Fan-out: searching dispatches parallel nodes via Send in the node itself
  // Fan-in: all parallel nodes converge on proposingSolution
  .addEdge("searchFlights", "proposingSolution")
  .addEdge("searchHotels", "proposingSolution")
  .addEdge("checkTraffic", "proposingSolution")
  .addEdge("searchRides", "proposingSolution")

  // Proposal → waiting
  .addEdge("proposingSolution", "waitingForConfirmation")

  // Waiting → conditional (confirm / reject)
  .addConditionalEdges("waitingForConfirmation", routeFromWaiting, {
    executingPlan: "executingPlan",
    searchingOptions: "searchingOptions",
    [END]: END,
  })

  // Executing → conditional (payment done → completed)
  .addConditionalEdges("executingPlan", routeFromExecuting, {
    completed: "completed",
  })

  .addEdge("completed", END);

export const travelGraph = workflow.compile({ checkpointer });

// ─────────────────────────────────────────────────────────────────────────────
//  Public API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Start the agent graph for a session.
 * Returns a thread config that must be stored and used for resume calls.
 */
export async function startAgentGraph(
  session: TravelSession,
): Promise<{ threadConfig: { configurable: { thread_id: string } } }> {
  const threadConfig = { configurable: { thread_id: session.sessionId } };

  await travelGraph.invoke(
    {
      session,
      messages: [],
      searchIteration: 0,
      flightResults: [],
      hotelResults: [],
      rideResults: [],
    },
    { ...threadConfig, streamMode: "values" },
  );

  return { threadConfig };
}

/**
 * Resume an interrupted graph (e.g., after user confirmation).
 */
export async function resumeAgentGraph(
  sessionId: string,
  userResponse: "confirm" | "reject",
): Promise<void> {
  const threadConfig = { configurable: { thread_id: sessionId } };
  await travelGraph.invoke(new Command({ resume: userResponse }), threadConfig);
}

/**
 * Stream graph execution events for real-time frontend updates.
 */
export async function* streamAgentGraph(
  session: TravelSession,
): AsyncGenerator<{ event: string; data: unknown }> {
  const threadConfig = { configurable: { thread_id: session.sessionId } };

  const stream = travelGraph.streamEvents(
    {
      session,
      messages: [],
      searchIteration: 0,
      flightResults: [],
      hotelResults: [],
      rideResults: [],
    },
    { ...threadConfig, version: "v2" },
  );

  for await (const event of stream) {
    yield { event: event.event, data: event.data };
  }
}

// GraphStateType is already exported inline above
