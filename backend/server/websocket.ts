import { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { v4 as uuidv4 } from "uuid";

import { logger } from "../utils/logger";
import {
  WsClientMessage,
  StreamEvent,
  TravelSession,
} from "../types/agentTypes";
import {
  createSession,
  startTravelAgent,
  handleUserText,
  handleUserConfirmation,
  registerSessionEmitter,
  unregisterSessionEmitter,
} from "../agents/travelAgent";
import {
  registerPaymentEmitter,
  unregisterPaymentEmitter,
  verifyAndCharge,
} from "../agents/paymentAgent";
import {
  accumulateAudioChunk,
  transcribeBuffer,
  transcribeBase64,
  matchesConfirmationPhrase,
  matchesCancellationPhrase,
} from "../services/speechProcessor";
import { updateUserLocation } from "../services/locationMonitor";
import { watchSession, unwatchSession } from "../services/delayDetector";
import { getSession } from "../memory/redisStore";

// ─────────────────────────────────────────────────────────────────────────────
//  Auth helper
// ─────────────────────────────────────────────────────────────────────────────

function validateAuthToken(token: string | undefined): boolean {
  const expected = process.env.API_AUTH_TOKEN;
  if (!expected) return true; // Auth enforcement is opt-in via env
  return token === expected;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Connection context
// ─────────────────────────────────────────────────────────────────────────────

interface ConnectionCtx {
  socketId: string;
  sessionId: string | null;
  userId: string | null;
  ws: WebSocket;
  heartbeat: NodeJS.Timeout;
}

// ─────────────────────────────────────────────────────────────────────────────
//  WebSocket route registration
// ─────────────────────────────────────────────────────────────────────────────

export async function registerWebSocketRoutes(
  app: FastifyInstance,
): Promise<void> {
  const HEARTBEAT_MS = parseInt(
    process.env.WS_HEARTBEAT_INTERVAL_MS ?? "30000",
    10,
  );

  app.get("/ws", { websocket: true }, (socket, req) => {
    // ── Auth ──────────────────────────────────────────────────────────────
    const authHeader = req.headers["authorization"] as string | undefined;
    const token = authHeader?.startsWith("Bearer ")
      ? authHeader.slice(7)
      : undefined;

    if (!validateAuthToken(token)) {
      logger.warn({ ip: req.ip }, "[WS] Unauthorised connection rejected");
      socket.close(4001, "Unauthorised");
      return;
    }

    const ctx: ConnectionCtx = {
      socketId: uuidv4(),
      sessionId: null,
      userId: null,
      ws: socket,
      heartbeat: setInterval(() => {
        if (socket.readyState === 1 /* WebSocket.OPEN */) {
        }
      }, HEARTBEAT_MS),
    };

    logger.info({ socketId: ctx.socketId }, "[WS] Client connected");

    // ── Emit helper ────────────────────────────────────────────────────────
    function sendEvent(event: StreamEvent): void {
      if (socket.readyState === 1 /* WebSocket.OPEN */) {
      }
    }

    // ── Message handler ────────────────────────────────────────────────────
    socket.on("message", async (raw: Buffer | string) => {
      let msg: WsClientMessage;
      try {
        msg = JSON.parse(raw.toString()) as WsClientMessage;
      } catch {
        sendEvent({
          type: "error",
          sessionId: ctx.sessionId ?? "",
          timestamp: Date.now(),
          data: { message: "Invalid JSON" },
        });
        return;
      }

      try {
        await handleMessage(msg, ctx, sendEvent);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(
          { err, socketId: ctx.socketId },
          "[WS] Message handler error",
        );
        sendEvent({
          type: "error",
          sessionId: ctx.sessionId ?? "",
          timestamp: Date.now(),
          data: { message },
        });
      }
    });

    // ── Pong ────────────────────────────────────────────────────────────────
    socket.on("pong", () => {
      logger.debug({ socketId: ctx.socketId }, "[WS] Pong received");
    });

    // ── Disconnect ─────────────────────────────────────────────────────────
    socket.on("close", (code: number, reason: Buffer) => {
      clearInterval(ctx.heartbeat);
      if (ctx.sessionId) {
        unregisterSessionEmitter(ctx.sessionId);
        unregisterPaymentEmitter(ctx.sessionId);
      }
      logger.info(
        {
          socketId: ctx.socketId,
          sessionId: ctx.sessionId,
          code,
          reason: reason.toString(),
        },
        "[WS] Client disconnected",
      );
    });

    socket.on("error", (err: Error) => {
      logger.error({ err, socketId: ctx.socketId }, "[WS] Socket error");
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Message dispatch
// ─────────────────────────────────────────────────────────────────────────────

async function handleMessage(
  msg: WsClientMessage,
  ctx: ConnectionCtx,
  sendEvent: (e: StreamEvent) => void,
): Promise<void> {
  switch (msg.type) {
    // ── session_init ──────────────────────────────────────────────────────────
    case "session_init": {
      const userId = msg.userId ?? uuidv4();
      ctx.userId = userId;

      // Resume existing session or create a new one
      let session: TravelSession | null = msg.sessionId
        ? await getSession(msg.sessionId)
        : null;

      if (!session) {
        const payload = msg.data as
          | {
              flightNumber?: string;
              origin?: string;
              destination?: string;
            }
          | undefined;

        session = await createSession({
          userId,
          flightNumber: payload?.flightNumber,
          origin: payload?.origin,
          destination: payload?.destination,
        });
      }

      ctx.sessionId = session.sessionId;

      // Wire up event emitters for this connection
      registerSessionEmitter(session.sessionId, sendEvent);
      registerPaymentEmitter(session.sessionId, sendEvent);

      // Register session for background delay monitoring
      watchSession(session.sessionId);

      sendEvent({
        type: "state_change",
        sessionId: session.sessionId,
        timestamp: Date.now(),
        data: { state: session.agentState, session },
      });

      // Start/resume agent
      await startTravelAgent(session.sessionId);
      break;
    }

    // ── audio_chunk ───────────────────────────────────────────────────────────
    case "audio_chunk": {
      if (!ctx.sessionId) break;
      if (!msg.audio) break;

      const shouldFlush = accumulateAudioChunk(ctx.sessionId, msg.audio);

      if (shouldFlush) {
        const transcript = await transcribeBuffer(ctx.sessionId);
        if (transcript) {
          await routeTranscript(ctx.sessionId, transcript, sendEvent);
        }
      }
      break;
    }

    // ── text_input ────────────────────────────────────────────────────────────
    case "text_input": {
      if (!ctx.sessionId) break;
      if (!msg.text) break;

      await routeTranscript(ctx.sessionId, msg.text, sendEvent);
      break;
    }

    // ── user_confirm ──────────────────────────────────────────────────────────
    case "user_confirm": {
      if (!ctx.sessionId) break;
      await handleUserConfirmation(ctx.sessionId, true);
      break;
    }

    // ── user_reject ───────────────────────────────────────────────────────────
    case "user_reject": {
      if (!ctx.sessionId) break;
      await handleUserConfirmation(ctx.sessionId, false);
      break;
    }

    // ── ping ──────────────────────────────────────────────────────────────────
    case "ping": {
      sendEvent({
        type: "pong",
        sessionId: ctx.sessionId ?? "",
        timestamp: Date.now(),
        data: {},
      });
      break;
    }

    default: {
      logger.warn(
        { type: (msg as WsClientMessage).type },
        "[WS] Unknown message type",
      );
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Transcript routing
//  Decides whether the transcript is a command, a confirmation, or general text
// ─────────────────────────────────────────────────────────────────────────────

async function routeTranscript(
  sessionId: string,
  transcript: string,
  sendEvent: (e: StreamEvent) => void,
): Promise<void> {
  // Echo transcript to frontend for rendering
  sendEvent({
    type: "transcript",
    sessionId,
    timestamp: Date.now(),
    data: { text: transcript },
  });

  // Check if the transcript is a confirmation/cancellation in context of a proposal
  const session = await getSession(sessionId);

  if (session?.agentState === "WaitingForConfirmation") {
    if (matchesConfirmationPhrase(transcript)) {
      await handleUserConfirmation(sessionId, true);
      return;
    }
    if (matchesCancellationPhrase(transcript)) {
      await handleUserConfirmation(sessionId, false);
      return;
    }
  }

  // Check if the transcript includes location data
  const locationData = extractLocationFromText(transcript);
  if (locationData) {
    await updateUserLocation(sessionId, locationData);
  }

  // General travel intent handling
  await handleUserText(sessionId, transcript);
}

// ─────────────────────────────────────────────────────────────────────────────
//  Lightweight location extractor from natural language
//  ("I'm at 51.5074, -0.1278") — a real impl would use an NLP entity extractor
// ─────────────────────────────────────────────────────────────────────────────

function extractLocationFromText(
  text: string,
): { lat: number; lng: number } | null {
  const coordPattern = /(-?\d{1,3}\.\d+),\s*(-?\d{1,3}\.\d+)/;
  const match = text.match(coordPattern);
  if (match) {
    const lat = parseFloat(match[1]);
    const lng = parseFloat(match[2]);
    if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      return { lat, lng };
    }
  }
  return null;
}
