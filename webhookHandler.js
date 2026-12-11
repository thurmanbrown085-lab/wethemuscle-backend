const crypto = require("crypto");
const { syncAllSystemsOnTransmission } = require("./systemSync");

function verifyProcessorSignature(rawBody, sigHeader) {
  const secrets = [process.env.PROCESSOR_WEBHOOK_SECRET, process.env.STRIPE_WEBHOOK_SECRET, process.env.WTM_API_KEY].filter(Boolean);
  if (!secrets.length) return true;
  if (!sigHeader) return false;
  const clean = String(sigHeader).replace(/^sha256=/, "");
  return secrets.some(sec => {
    const exp = crypto.createHmac("sha256", sec).update(rawBody || "").digest("hex");
    return exp.length === clean.length && crypto.timingSafeEqual(Buffer.from(exp), Buffer.from(clean));
  });
}

async function setBusinessFreezeFlag(businessId, flag) {
  if (!process.env.DATABASE_URL) return;
  const { Client } = require("pg");
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  await c.query(`CREATE TABLE IF NOT EXISTS wtm_business_flags (business_id TEXT PRIMARY KEY, flag TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL)`);
  await c.query(
    `INSERT INTO wtm_business_flags (business_id, flag, updated_at) VALUES ($1,$2,$3)
     ON CONFLICT (business_id) DO UPDATE SET flag=EXCLUDED.flag, updated_at=EXCLUDED.updated_at`,
    [businessId || "WE-THE-MUSCLE-LLC", flag, new Date().toISOString()]
  );
  await c.end();
}

async function handleProcessorWebhook(req, res) {
  const rawBody = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : JSON.stringify(req.body || {});
  const sig = req.headers["x-processor-signature"] || "";
  if (!verifyProcessorSignature(rawBody, sig)) {
    return res.status(401).json({ success: false, error: "Invalid signature" });
  }

  const event = Buffer.isBuffer(req.body) ? JSON.parse(rawBody || "{}") : (req.body || {});
  const data = event.data || {};
  const meta = data.metadata || {};
  const invoiceId = meta.invoice_id || data.invoice_id || ("INV-" + Date.now());
  const businessId = meta.business_id || "WE-THE-MUSCLE-LLC";
  const amountCents = Number(data.amount_cents || 0);

  switch (event.type) {
    case "transfer.settled": {
      await syncAllSystemsOnTransmission({
        ledgerId: "TRN-" + (data.id || Date.now()),
        reference: invoiceId,
        poNumber: "PROCESSOR-SETTLED",
        erpVoucherId: data.id || invoiceId,
        party: businessId,
        category: "TRANSFER_SETTLED",
        terms: "SETTLED",
        grossAmount: amountCents / 100,
        totalFees: 0,
        netAmount: amountCents / 100,
        status: "SETTLED",
        metadata: { transferId: data.id, settledAt: new Date().toISOString() }
      });
      break;
    }

    case "ach.debit.failed": {
      const returnCode = data.return_code || "R01";
      let fallbackChargeId = null;

      if (meta.trigger_fallback_card) {
        const cardToken = process.env.WTM_VERIFIED_CARD_TOKEN || "";
        if (cardToken && process.env.STRIPE_SECRET_KEY && amountCents > 0) {
          const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
          const ch = await stripe.paymentIntents.create({
            amount: amountCents,
            currency: "usd",
            payment_method: cardToken,
            confirm: true,
            metadata: { invoice_id: invoiceId, business_id: businessId, fallback_from_transfer: data.id || "" }
          });
          fallbackChargeId = ch.id;
        } else {
          fallbackChargeId = "DRY-CARD-FB-" + Date.now();
        }
      }

      await syncAllSystemsOnTransmission({
        ledgerId: "ACHF-" + (data.id || Date.now()),
        reference: invoiceId,
        poNumber: "ACH-RETURN-" + returnCode,
        erpVoucherId: fallbackChargeId || data.id || invoiceId,
        party: businessId,
        category: fallbackChargeId ? "CARD_DEBIT_FALLBACK" : "ACH_DEBIT_FAILED",
        terms: returnCode,
        grossAmount: -(amountCents / 100),
        totalFees: 0,
        netAmount: -(amountCents / 100),
        status: fallbackChargeId ? "CARD_DEBIT_FALLBACK_PENDING" : "ACH_FAILED_" + returnCode,
        metadata: { failedTransferId: data.id, returnCode, fallbackChargeId }
      });
      break;
    }

    case "card.charge.failed": {
      await setBusinessFreezeFlag(businessId, "ADVANCES_PAUSED_UNPAID_DEBIT");
      await syncAllSystemsOnTransmission({
        ledgerId: "CRDF-" + (data.id || Date.now()),
        reference: invoiceId,
        poNumber: "FREEZE-UNPAID-DEBIT",
        erpVoucherId: data.id || invoiceId,
        party: businessId,
        category: "CARD_CHARGE_FAILED",
        terms: "ACTION_REQUIRED",
        grossAmount: -(amountCents / 100),
        totalFees: 0,
        netAmount: -(amountCents / 100),
        status: "ACTION_REQUIRED",
        metadata: { businessFlag: "ADVANCES_PAUSED_UNPAID_DEBIT", failedChargeId: data.id }
      });
      break;
    }
  }

  return res.status(200).json({ received: true, eventType: event.type || "UNKNOWN", invoiceId });
}

module.exports = { verifyProcessorSignature, handleProcessorWebhook };
