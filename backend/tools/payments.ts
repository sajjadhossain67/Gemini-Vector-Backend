import { z } from "zod";
import { VectorTool, PaymentStatus, Solution } from "../types/agentTypes";
import { logger } from "../utils/logger";

// ─────────────────────────────────────────────────────────────────────────────
//  Constants
// ─────────────────────────────────────────────────────────────────────────────

const VERIFICATION_THRESHOLD = parseFloat(
  process.env.PAYMENT_VERIFICATION_THRESHOLD ?? "50",
);

// ─────────────────────────────────────────────────────────────────────────────
//  Input schemas
// ─────────────────────────────────────────────────────────────────────────────

const ChargeSchema = z.object({
  userId: z.string(),
  sessionId: z.string(),
  amount: z.number().positive(),
  currency: z.string().length(3).toUpperCase(),
  description: z.string(),
  /** Pre-tokenised payment method ID from the client (Stripe PaymentMethod ID) */
  paymentMethodId: z.string(),
});

export type ChargeInput = z.infer<typeof ChargeSchema>;

const VerifySchema = z.object({
  sessionId: z.string(),
  userId: z.string(),
  voiceMatchConfirmed: z.boolean().default(false),
  confirmationPhrase: z.string().default(""),
  expectedPhrase: z.string().default("confirm my booking"),
});

export type VerifyInput = z.infer<typeof VerifySchema>;

// ─────────────────────────────────────────────────────────────────────────────
//  Requires-verification check
// ─────────────────────────────────────────────────────────────────────────────

export function requiresVerification(amount: number): boolean {
  return amount > VERIFICATION_THRESHOLD;
}

// ─────────────────────────────────────────────────────────────────────────────
//  Three-factor verification
//  Rule: amounts > threshold require voice match + confirmation phrase + auth
// ─────────────────────────────────────────────────────────────────────────────

export async function verifyPayment(
  params: VerifyInput,
  solution: Solution,
): Promise<PaymentStatus> {
  if (!requiresVerification(solution.totalCost)) {
    // Below threshold — auto-authorise
    return {
      status: "authorized",
      verificationRequired: false,
      voiceMatchConfirmed: false,
      confirmationPhraseConfirmed: false,
      paymentAuthorized: true,
    };
  }

  const phraseMatch =
    params.confirmationPhrase.trim().toLowerCase() ===
    params.expectedPhrase.trim().toLowerCase();

  if (!params.voiceMatchConfirmed) {
    logger.warn(
      { sessionId: params.sessionId },
      "[Payments] Voice match not confirmed",
    );
    return {
      status: "verifying",
      verificationRequired: true,
      voiceMatchConfirmed: false,
      confirmationPhraseConfirmed: phraseMatch,
      paymentAuthorized: false,
      failureReason: "Voice match required",
    };
  }

  if (!phraseMatch) {
    logger.warn(
      { sessionId: params.sessionId },
      "[Payments] Confirmation phrase mismatch",
    );
    return {
      status: "verifying",
      verificationRequired: true,
      voiceMatchConfirmed: true,
      confirmationPhraseConfirmed: false,
      paymentAuthorized: false,
      failureReason: "Confirmation phrase did not match",
    };
  }

  // All checks passed
  return {
    status: "authorized",
    verificationRequired: true,
    voiceMatchConfirmed: true,
    confirmationPhraseConfirmed: true,
    paymentAuthorized: true,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  Charge execution
// ─────────────────────────────────────────────────────────────────────────────

export async function executePayment(
  params: ChargeInput,
): Promise<PaymentStatus> {
  const stripeKey = process.env.STRIPE_SECRET_KEY;

  if (stripeKey) {
    try {
      // Stripe paymentIntents.create via raw HTTP (no SDK dependency)
      const body = new URLSearchParams({
        amount: String(Math.round(params.amount * 100)), // Stripe uses smallest unit
        currency: params.currency.toLowerCase(),
        payment_method: params.paymentMethodId,
        description: params.description,
        confirm: "true",
        "metadata[userId]": params.userId,
        "metadata[sessionId]": params.sessionId,
      });

      const res = await fetch("https://api.stripe.com/v1/payment_intents", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${stripeKey}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: body.toString(),
        signal: AbortSignal.timeout(15_000),
      });

      const json = (await res.json()) as {
        id: string;
        status: string;
        error?: { message: string };
      };

      if (!res.ok || json.error) {
        throw new Error(json.error?.message ?? `HTTP ${res.status}`);
      }

      const succeeded = json.status === "succeeded";
      logger.info(
        { transactionId: json.id, status: json.status },
        "[Payments] Stripe charge result",
      );

      return {
        status: succeeded ? "completed" : "failed",
        transactionId: json.id,
        amount: params.amount,
        currency: params.currency,
        verificationRequired: requiresVerification(params.amount),
        paymentAuthorized: succeeded,
        completedAt: succeeded ? Date.now() : undefined,
        failureReason: succeeded ? undefined : `Stripe status: ${json.status}`,
      };
    } catch (err) {
      logger.error({ err }, "[Payments] Stripe API call failed");
      return {
        status: "failed",
        amount: params.amount,
        currency: params.currency,
        verificationRequired: requiresVerification(params.amount),
        paymentAuthorized: false,
        failureReason: String(err),
      };
    }
  }

  // ── Mock fallback (development) ────────────────────────────────────────────
  logger.warn(
    "[Payments] STRIPE_SECRET_KEY not set — simulating successful payment",
  );
  return {
    status: "completed",
    transactionId: `mock-txn-${Date.now()}`,
    amount: params.amount,
    currency: params.currency,
    verificationRequired: requiresVerification(params.amount),
    voiceMatchConfirmed: true,
    confirmationPhraseConfirmed: true,
    paymentAuthorized: true,
    completedAt: Date.now(),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
//  VectorTool export
// ─────────────────────────────────────────────────────────────────────────────

export const paymentsTool: VectorTool = {
  name: "executePayment",
  description:
    "Process a travel booking payment. Amounts above the safety threshold require prior three-factor verification.",
  schema: ChargeSchema.shape as Record<string, unknown>,
  execute: async (params) => {
    const validated = ChargeSchema.parse(params);
    logger.info(
      { sessionId: validated.sessionId, amount: validated.amount },
      "[PaymentsTool] Executing charge",
    );
    return executePayment(validated);
  },
};
