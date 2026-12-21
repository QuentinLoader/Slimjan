import express from "express";
import pool from "../config/db.js";
import { authenticateUser } from "../middleware/auth.middleware.js";
import { PRICING } from "../config/pricing.js";
import {
  BillingStatusError,
  getBillingStatusForUser,
  getPaymentConfirmation,
} from "../services/billingStatus.service.js";
import {
  finalizePaystackPayment,
  initializePaystackTransaction,
  verifyPaystackTransaction,
} from "../services/paystack.service.js";

function buildAppUrl(path, env = process.env) {
  const base = String(env.APP_URL || "https://youscan.addvision.co.za").trim().replace(/\/+$/, "");
  return `${base}${path}`;
}

export function createBillingRouter({
  dbPool = pool,
  pricing = PRICING,
  env = process.env,
  authenticate = authenticateUser,
  initializeTransaction = initializePaystackTransaction,
  verifyTransaction = verifyPaystackTransaction,
  logger = console,
} = {}) {
  const router = express.Router();

  router.get("/payment-status", authenticate, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const reference = req.query.reference;
      let confirmation = await getPaymentConfirmation({
        userId: req.user.userId,
        reference,
        dbPool,
      });

      // If the user already returned from Paystack before the webhook arrived,
      // safely verify once server-side using the same idempotent fulfillment path.
      if (!confirmation.confirmed && confirmation.status === "pending" && env.PAYSTACK_SECRET_KEY) {
        try {
          const verifiedData = await verifyTransaction({
            reference: String(reference),
            secretKey: env.PAYSTACK_SECRET_KEY,
          });
          const verifiedStatus = String(verifiedData?.status || "").toLowerCase();
          if (["success", "failed", "abandoned"].includes(verifiedStatus)) {
            await finalizePaystackPayment({
              paystackData: verifiedData,
              rawPayload: { event: "verify.fallback", data: verifiedData },
              dbPool,
              pricing,
              env,
              logger,
            });
            confirmation = await getPaymentConfirmation({
              userId: req.user.userId,
              reference,
              dbPool,
            });
          }
        } catch (verifyErr) {
          logger.warn("Paystack verify fallback skipped", {
            reference: String(reference || ""),
            reason: verifyErr?.message || "VERIFY_FAILED",
          });
        }
      }

      return res.json({
        confirmed: confirmation.confirmed,
        plan_code: confirmation.plan_code,
        status: confirmation.status,
      });
    } catch (error) {
      return res.status(error instanceof BillingStatusError ? error.status : 500).json({
        code: error instanceof BillingStatusError ? error.code : "PAYMENT_STATUS_FAILED",
      });
    }
  });

  router.get("/status", authenticate, async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const status = await getBillingStatusForUser({ userId: req.user.userId, dbPool, env });
      return res.json(status);
    } catch (err) {
      if (err instanceof BillingStatusError) {
        return res.status(err.status).json({ code: err.code, message: err.message });
      }
      logger.error("BILLING STATUS ERROR:", err?.code || err?.message || "unknown");
      return res.status(500).json({ code: "BILLING_STATUS_FAILED" });
    }
  });

  router.post("/create-payment", authenticate, async (req, res) => {
    try {
      const { planCode } = req.body || {};
      if (!planCode) {
        return res.status(400).json({ error: "Plan code required" });
      }

      const plan = pricing.PLANS[planCode];
      if (!plan || Number(plan.price_cents || 0) <= 0) {
        return res.status(400).json({ error: "Invalid plan" });
      }

      const user = req.user;
      if (!user || !user.userId) {
        return res.status(401).json({ error: "Unauthorized" });
      }

      const secretKey = String(env.PAYSTACK_SECRET_KEY || "").trim();
      if (!secretKey) {
        return res.status(500).json({ error: "Payment configuration error" });
      }

      /*
       * Run user email lookup and supersede of stale pending transactions in parallel
       * to minimize checkout initialization latency.
       */
      const [userResult] = await Promise.all([
        dbPool.query(
          `SELECT id, email FROM users WHERE id = $1 LIMIT 1`,
          [user.userId]
        ),
        dbPool.query(
          `UPDATE payment_transactions
           SET status = CASE
                 WHEN created_at <= NOW() - INTERVAL '15 minutes' THEN 'expired'
                 ELSE 'cancelled'
               END,
               processed_at = NOW(),
               updated_at = NOW()
           WHERE user_id = $1
             AND status = 'pending'
             AND processed_at IS NULL`,
          [user.userId]
        ),
      ]);
      const dbUser = userResult.rows[0];
      if (!dbUser?.email) {
        return res.status(404).json({ error: "User email not found" });
      }

      const amountCents = Number(plan.price_cents);
      const currency = String(pricing.currency || "ZAR").trim().toUpperCase();
      const nowMs = Date.now();
      const transactionReference = `YOUSCAN_${user.userId}_${planCode}_${nowMs}`;
      const callbackUrl = buildAppUrl("/payment-return", env);
      const cancelUrl = buildAppUrl("/payment-cancelled", env);

      const initialized = await initializeTransaction({
        email: dbUser.email,
        amountCents,
        currency,
        reference: transactionReference,
        callbackUrl,
        metadata: {
          user_id: user.userId,
          plan_code: planCode,
          plan_name: plan.name,
          cancel_action: cancelUrl,
        },
        secretKey,
      });

      logger.info("Paystack payment initiated", {
        transactionReference: initialized.reference,
        planCode,
        userId: user.userId,
      });

      await dbPool.query(
        `INSERT INTO payment_transactions (
           provider, transaction_reference, access_code, user_id, plan_code,
           amount_cents, currency_code, customer_email, status, raw_payload,
           created_at, updated_at
         )
         VALUES ('paystack', $1, $2, $3, $4, $5, $6, $7, 'pending', $8::jsonb, NOW(), NOW())`,
        [
          initialized.reference,
          initialized.accessCode,
          user.userId,
          planCode,
          amountCents,
          currency,
          dbUser.email,
          JSON.stringify({
            reference: initialized.reference,
            access_code: initialized.accessCode,
            plan_code: planCode,
            amount_cents: amountCents,
            currency,
          }),
        ]
      );

      return res.json({
        authorization_url: initialized.authorizationUrl,
        reference: initialized.reference,
        access_code: initialized.accessCode,
      });
    } catch (err) {
      logger.error("CREATE PAYSTACK PAYMENT ERROR:", err?.code || err?.message || "unknown");
      return res.status(err?.status || 500).json({ error: "Failed to create payment" });
    }
  });

  return router;
}

export default createBillingRouter();
