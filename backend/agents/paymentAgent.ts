import { logger } from "../utils/logger";
import {
  TravelSession,
  Solution,
  PaymentStatus,
  PaymentVerificationRequest,
  StreamEvent,
} from "../types/agentTypes";
import { getSession, updateSession } from "../memory/redisStore";
import {
  verifyPayment,
  executePayment,
  requiresVerification,
} from "../tools/payments";
import { resumeAgentGraph } from "../graph/stateMachine";

// ─────────────────────────────────────────────────────────────────────────────
//  Event emitter bridge (reuses travelAgent emitters via import)
// ─────────────────────────────────────────────────────────────────────────────

type EmitterFn = (event: StreamEvent) => void;
const sessionEmitters = new Map<string, EmitterFn>();

export function registerPaymentEmitter(sessionId: string, fn: EmitterFn): void {
  sessionEmitters.set(sessionId, fn);
}

export function unregisterPaymentEmitter(sessionId: string): void {
  sessionEmitters.delete(sessionId);
}

function emit(
  sessionId: string,
  event: Omit<StreamEvent, "sessionId" | "timestamp">,
): void {
  const fn = sessionEmitters.get(sessionId);
  if (fn) fn({ ...event, sessionId, timestamp: Date.now() });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Safety guard — amounts > threshold require 3-factor verification
//  Factors: 1) voice biometric  2) spoken phrase  3) payment authorization
// ─────────────────────────────────────────────────────────────────────────────

export async function initiatePaymentFlow(
  sessionId: string,
  solution: Solution,
): Promise<PaymentStatus> {
  const session = await getSession(sessionId);
  if (!session) throw new Error(`Session not found: ${sessionId}`);

  logger.info(
    { sessionId, amount: solution.totalCost },
    "[PaymentAgent] Initiating payment flow",
  );

  // Mark payment as pending
  const pending: PaymentStatus = {
    status: "pending",
    amount: solution.totalCost,
    currency: solution.currency,
    verificationRequired: requiresVerification(solution.totalCost),
  };
  await updateSession(sessionId, { paymentStatus: pending });

  if (requiresVerification(solution.totalCost)) {
    emit(sessionId, {
      type: "payment_required",
      data: {
        amount: solution.totalCost,
        currency: solution.currency,
        message: `Payment of ${solution.currency} ${solution.totalCost} requires voice verification.`,
      },
    });
    // Actual completion happens when verifyAndCharge is called by the WS handler
    return pending;
  }

  // Sub-threshold: charge directly
  return chargeAndResume(session, solution, {
    voiceMatchConfirmed: false,
    confirmationPhrase: "",
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Verify three factors and then execute charge
// ─────────────────────────────────────────────────────────────────────────────

export async function verifyAndCharge(
  req: PaymentVerificationRequest,
): Promise<PaymentStatus> {
  const session = await getSession(req.sessionId);
  if (!session) throw new Error(`Session not found: ${req.sessionId}`);

  logger.info(
    { sessionId: req.sessionId, amount: req.amount },
    "[PaymentAgent] Verifying payment",
  );

  // Step 1 & 2: voice match + confirmation phrase
  const verification = await verifyPayment(
    {
      sessionId: req.sessionId,
      userId: req.userId,
      voiceMatchConfirmed: await performVoiceBiometricCheck(req),
      confirmationPhrase: req.confirmationPhrase ?? "",
      expectedPhrase: "confirm my booking",
    },
    req.solution,
  );

  await updateSession(req.sessionId, { paymentStatus: verification });

  if (verification.status !== "authorized") {
    logger.warn(
      { sessionId: req.sessionId },
      "[PaymentAgent] Verification failed",
    );
    emit(req.sessionId, {
      type: "error",
      data: {
        message: `Payment verification failed: ${verification.failureReason}`,
        payment: verification,
      },
    });
    return verification;
  }

  // Step 3: execute the charge
  return chargeAndResume(session, req.solution, {
    voiceMatchConfirmed: verification.voiceMatchConfirmed ?? false,
    confirmationPhrase: req.confirmationPhrase ?? "",
    paymentMethodId: (req as unknown as { paymentMethodId?: string })
      .paymentMethodId,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Internal: charge then resume the agent graph
// ─────────────────────────────────────────────────────────────────────────────

async function chargeAndResume(
  session: TravelSession,
  solution: Solution,
  ctx: {
    voiceMatchConfirmed: boolean;
    confirmationPhrase: string;
    paymentMethodId?: string;
  },
): Promise<PaymentStatus> {
  const result = await executePayment({
    userId: session.userId,
    sessionId: session.sessionId,
    amount: solution.totalCost,
    currency: solution.currency,
    description: `Vector travel booking: ${solution.description}`,
    paymentMethodId: ctx.paymentMethodId ?? "pm_mock",
  });

  result.voiceMatchConfirmed = ctx.voiceMatchConfirmed;
  result.confirmationPhraseConfirmed =
    ctx.confirmationPhrase.trim().toLowerCase() === "confirm my booking";

  await updateSession(session.sessionId, { paymentStatus: result });

  if (result.status === "completed") {
    logger.info(
      { sessionId: session.sessionId, txId: result.transactionId },
      "[PaymentAgent] Charge succeeded",
    );

    emit(session.sessionId, {
      type: "payment_completed",
      data: {
        transactionId: result.transactionId,
        amount: result.amount,
        currency: result.currency,
      },
    });

    // Resume the state machine  — the executingPlan node is waiting
    await resumeAgentGraph(session.sessionId, "confirm");
  } else {
    logger.error(
      { sessionId: session.sessionId },
      "[PaymentAgent] Charge failed",
    );
    emit(session.sessionId, {
      type: "error",
      data: { message: `Payment failed: ${result.failureReason}` },
    });
  }

  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Voice biometric check stub
//  Replace with your voice-match service (Azure Speaker Recognition, etc.)
// ─────────────────────────────────────────────────────────────────────────────

async function performVoiceBiometricCheck(
  req: PaymentVerificationRequest,
): Promise<boolean> {
  if (!req.voiceData) {
    logger.warn(
      { sessionId: req.sessionId },
      "[PaymentAgent] No voice data provided — voice match skipped",
    );
    return false;
  }

  const voiceApiUrl = process.env.VOICE_MATCH_API_URL;
  if (!voiceApiUrl) {
    // No external service configured — accept in dev mode
    logger.warn(
      "[PaymentAgent] VOICE_MATCH_API_URL not set — auto-approving voice match in dev",
    );
    return process.env.NODE_ENV !== "production";
  }

  try {
    const res = await fetch(`${voiceApiUrl}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId: req.userId, audioBase64: req.voiceData }),
      signal: AbortSignal.timeout(8_000),
    });
    const json = (await res.json()) as { matched: boolean };
    return json.matched === true;
  } catch (err) {
    logger.error({ err }, "[PaymentAgent] Voice match API error");
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Get payment status for a session
// ─────────────────────────────────────────────────────────────────────────────

export async function getPaymentStatus(
  sessionId: string,
): Promise<PaymentStatus | null> {
  const session = await getSession(sessionId);
  return session?.paymentStatus ?? null;
}
