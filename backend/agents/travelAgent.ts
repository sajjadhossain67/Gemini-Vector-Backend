import { ChatOpenAI } from "@langchain/openai";
import { SystemMessage, HumanMessage } from "@langchain/core/messages";
import { v4 as uuidv4 } from "uuid";

import {
  TravelSession,
  AgentMessage,
  StreamEvent,
  MonitoringEventPayload,
} from "../types/agentTypes";
import { logger } from "../utils/logger";
import {
  saveSession,
  getSession,
  updateSession,
  getGraphState,
} from "../memory/redisStore";
import {
  startAgentGraph,
  resumeAgentGraph,
  streamAgentGraph,
} from "../graph/stateMachine";

// ─────────────────────────────────────────────────────────────────────────────
//  Event emitter for streaming to WebSocket layer
// ─────────────────────────────────────────────────────────────────────────────

type EventEmitterFn = (event: StreamEvent) => void;

const sessionEmitters = new Map<string, EventEmitterFn>();

export function registerSessionEmitter(
  sessionId: string,
  emit: EventEmitterFn,
): void {
  sessionEmitters.set(sessionId, emit);
}

export function unregisterSessionEmitter(sessionId: string): void {
  sessionEmitters.delete(sessionId);
}

function emit(
  sessionId: string,
  event: Omit<StreamEvent, "sessionId" | "timestamp">,
): void {
  const fn = sessionEmitters.get(sessionId);
  if (fn) {
    fn({ ...event, sessionId, timestamp: Date.now() });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Session management
// ─────────────────────────────────────────────────────────────────────────────

export async function createSession(payload: {
  userId: string;
  flightNumber?: string;
  origin?: string;
  destination?: string;
}): Promise<TravelSession> {
  const session: TravelSession = {
    sessionId: uuidv4(),
    userId: payload.userId,
    flightNumber: payload.flightNumber,
    origin: payload.origin,
    destination: payload.destination,
    agentState: "Monitoring",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  await saveSession(session);
  logger.info(
    { sessionId: session.sessionId, userId: session.userId },
    "[TravelAgent] Session created",
  );
  return session;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Start agent for a session
// ─────────────────────────────────────────────────────────────────────────────

export async function startTravelAgent(sessionId: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);

  logger.info(
    { sessionId },
    "[TravelAgent] Starting agent graph via streaming",
  );

  emit(sessionId, { type: "state_change", data: { state: "Monitoring" } });

  // Stream events from the graph and forward to WebSocket
  (async () => {
    try {
      for await (const { event, data } of streamAgentGraph(session)) {
        if (event === "on_chain_start") {
          const nodeName: string = (data as { name?: string })?.name ?? "";
          emit(sessionId, {
            type: "agent_reasoning",
            data: { node: nodeName, event: "start" },
          });
        }

        if (event === "on_chain_end") {
          const nodeName: string = (data as { name?: string })?.name ?? "";
          emit(sessionId, {
            type: "agent_reasoning",
            data: {
              node: nodeName,
              event: "end",
              output: (data as { output?: unknown })?.output,
            },
          });

          // Emit typed events for specific nodes
          if (nodeName === "searchingOptions") {
            emit(sessionId, { type: "search_started", data: {} });
          }
          if (nodeName === "proposingSolution") {
            const output = (data as { output?: { proposedSolution?: unknown } })
              ?.output;
            emit(sessionId, {
              type: "proposal_created",
              data: { solution: output?.proposedSolution },
            });
          }
          if (nodeName === "executingPlan") {
            emit(sessionId, { type: "plan_executing", data: {} });
          }
          if (nodeName === "completed") {
            emit(sessionId, { type: "plan_completed", data: {} });
          }
        }

        if (event === "on_chain_error") {
          emit(sessionId, {
            type: "error",
            data: { message: String((data as { error?: unknown })?.error) },
          });
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Interrupt signals are normal — they mean we're waiting for the user
      if (!msg.includes("interrupt")) {
        logger.error({ err, sessionId }, "[TravelAgent] Graph stream error");
        emit(sessionId, { type: "error", data: { message: msg } });
      }
    }
  })();
}

// ─────────────────────────────────────────────────────────────────────────────
//  Handle incoming text / voice commands
// ─────────────────────────────────────────────────────────────────────────────

export async function handleUserText(
  sessionId: string,
  text: string,
): Promise<void> {
  const session = await getSession(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);

  logger.info({ sessionId, text }, "[TravelAgent] Handling user text");

  // Detect disruption intent via lightweight LLM call
  const llm = new ChatOpenAI({
    model: process.env.OPENAI_MODEL ?? "gpt-4o",
    temperature: 0,
    apiKey: process.env.OPENAI_API_KEY,
  });

  const response = await llm.invoke([
    new SystemMessage(`You are a travel disruption detector.
Given the user message below, extract:
1. Whether a disruption is mentioned (delayed flight, missed connection, traffic problem, etc.)
2. The flight number if mentioned (e.g. BA148)
3. The delay in minutes if mentioned (approximate is fine)
Respond ONLY as JSON: { "disruptionDetected": boolean, "flightNumber": string|null, "delayMinutes": number|null, "summary": string }`),
    new HumanMessage(text),
  ]);

  let parsed: {
    disruptionDetected: boolean;
    flightNumber: string | null;
    delayMinutes: number | null;
    summary: string;
  };
  try {
    parsed = JSON.parse(
      (response.content as string).replace(/```json|```/g, "").trim(),
    );
  } catch {
    parsed = {
      disruptionDetected: false,
      flightNumber: null,
      delayMinutes: null,
      summary: text,
    };
  }

  if (parsed.disruptionDetected) {
    const delay = {
      flightNumber: parsed.flightNumber ?? session.flightNumber ?? "UNKNOWN",
      originalDeparture: new Date().toISOString(),
      delayMinutes: parsed.delayMinutes ?? 60,
      reason: parsed.summary,
      detectedAt: Date.now(),
    };

    await updateSession(sessionId, { detectedDelay: delay });

    emit(sessionId, {
      type: "state_change",
      data: { state: "CrisisDetected", delay },
    });

    // Restart agent graph with updated session
    const updatedSession = await getSession(sessionId);
    if (updatedSession) {
      await startAgentGraph(updatedSession);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Handle user confirmation / rejection
// ─────────────────────────────────────────────────────────────────────────────

export async function handleUserConfirmation(
  sessionId: string,
  confirmed: boolean,
): Promise<void> {
  logger.info({ sessionId, confirmed }, "[TravelAgent] User response received");

  const session = await getSession(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);

  const graphState = await getGraphState(sessionId);
  const solution = graphState?.proposedSolution ?? session.chosenSolution;

  if (confirmed && solution?.requiresPaymentVerification) {
    // Kick off payment verification flow before confirming
    emit(sessionId, {
      type: "payment_required",
      data: {
        amount: solution.totalCost,
        currency: solution.currency,
        solution,
      },
    });
    return; // Payment agent will call resumeAgentGraph after verification
  }

  await resumeAgentGraph(sessionId, confirmed ? "confirm" : "reject");

  emit(sessionId, {
    type: confirmed ? "plan_executing" : "search_started",
    data: { confirmed },
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Handle disruption event from background monitoring
// ─────────────────────────────────────────────────────────────────────────────

export async function handleMonitoringEvent(
  payload: MonitoringEventPayload,
): Promise<void> {
  const { sessionId, type, detail } = payload;
  logger.info({ sessionId, type }, "[TravelAgent] Monitoring event received");

  emit(sessionId, { type: "monitoring_update", data: { type, detail } });

  if (type === "delay_detected") {
    await updateSession(sessionId, { detectedDelay: detail });
    const session = await getSession(sessionId);
    if (session) await startAgentGraph(session);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Reasoning log — returns latest agent messages for a session
// ─────────────────────────────────────────────────────────────────────────────

export async function getAgentReasoning(
  sessionId: string,
): Promise<AgentMessage[]> {
  const state = await getGraphState(sessionId);
  return state?.messages ?? [];
}
