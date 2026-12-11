const crypto = require("crypto");
const { syncAllSystemsOnTransmission } = require("./systemSync");

async function processFactoringSettlement({ invoiceId, businessId = "WE-THE-MUSCLE-LLC", executeLive = false }) {
  if (!invoiceId) throw new Error("invoiceId is required");

  let advanceCents = 0, feeCents = 0, clawbackCents = 0, version = 1;
  if (process.env.DATABASE_URL) {
    const { Client } = require("pg");
    const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();await c.query("CREATE TABLE IF NOT EXISTS wtm_master_register (invoice_ref TEXT PRIMARY KEY,po_number TEXT,erp_voucher_id TEXT,party TEXT,category TEXT,terms TEXT,gross_amount NUMERIC(14,2),total_fees NUMERIC(14,2),net_amount NUMERIC(14,2),status TEXT,metadata_json JSONB,updated_at TIMESTAMPTZ)");
    const r = await c.query("SELECT gross_amount, total_fees, net_amount, metadata_json FROM wtm_master_register WHERE invoice_ref = $1", [invoiceId]);
    if (r.rows.length) {
      advanceCents = Math.round(Number(r.rows[0].gross_amount || 0) * 100);
      feeCents = Math.round(Number(r.rows[0].total_fees || 0) * 100);
      clawbackCents = Math.round(Number((r.rows[0].metadata_json && r.rows[0].metadata_json.clawbackAmount) || 0) * 100);
      version = Number((r.rows[0].metadata_json && r.rows[0].metadata_json.version) || 1);
    }
    await c.end();
  }

  const netAmountCents = advanceCents - feeCents - clawbackCents;
  if (netAmountCents === 0) {
    return { status: "SETTLED_ZERO_NET", displayMessage: "Settled with $0.00 net transfer" };
  }

  const idempotencyKey = crypto.createHash("sha256").update(`${invoiceId}-${version}`).digest("hex");
  const upicRouting = process.env.WTM_UPIC_ABA || process.env.WTM_DEBTOR_ABA || "072403473";
  const upicAcctMasked = "****" + String(process.env.WTM_UPIC_ACCT || process.env.WTM_DEBTOR_ACCT || "0000").slice(-4);
  const debitTokenConfigured = Boolean(process.env.WTM_DEBIT_BANK_TOKEN);

  if (netAmountCents > 0) {
    let transferId = "DRY-CR-" + idempotencyKey.slice(0, 12);
    if (executeLive && process.env.STRIPE_SECRET_KEY) {
      const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
      const po = await stripe.payouts.create({
        amount: netAmountCents,
        currency: "usd",
        metadata: { invoice_id: invoiceId, business_id: businessId, rail: "UPIC_ACH_CREDIT", upic_routing: upicRouting }
      }, { idempotencyKey });
      transferId = po.id;
    }

    const displayAmount = (netAmountCents / 100).toFixed(2);
    await syncAllSystemsOnTransmission({
      ledgerId: "SET-" + idempotencyKey.slice(0, 12),
      reference: invoiceId,
      poNumber: "UPIC-CREDIT",
      erpVoucherId: transferId,
      party: businessId,
      category: "ACH_CREDIT_UPIC",
      terms: "INSTANT",
      grossAmount: advanceCents / 100,
      totalFees: (feeCents + clawbackCents) / 100,
      netAmount: netAmountCents / 100,
      status: "PAYOUT_INITIATED",
      metadata: { direction: "CREDIT", transferId, destinationMasked: upicAcctMasked, version: version + 1 }
    });

    return { status: "PAYOUT_INITIATED", direction: "CREDIT", displayAmount, transferId, destinationMasked: upicAcctMasked };
  }

  const debitAmountCents = Math.abs(netAmountCents);
  let transferId = "DRY-DR-" + idempotencyKey.slice(0, 12);
  if (executeLive && process.env.STRIPE_SECRET_KEY && debitTokenConfigured) {
    const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
    const pi = await stripe.paymentIntents.create({
      amount: debitAmountCents,
      currency: "usd",
      payment_method: process.env.WTM_DEBIT_BANK_TOKEN,
      confirm: true,
      metadata: { invoice_id: invoiceId, business_id: businessId, trigger_fallback_card: "true" }
    }, { idempotencyKey });
    transferId = pi.id;
  }

  const displayAmount = `-${(debitAmountCents / 100).toFixed(2)}`;
  await syncAllSystemsOnTransmission({
    ledgerId: "SET-" + idempotencyKey.slice(0, 12),
    reference: invoiceId,
    poNumber: "DEBIT-WHITELIST",
    erpVoucherId: transferId,
    party: businessId,
    category: "ACH_DEBIT_ADJUSTMENT",
    terms: "INSTANT",
    grossAmount: -(debitAmountCents / 100),
    totalFees: 0,
    netAmount: -(debitAmountCents / 100),
    status: "ADJUSTMENT_PROCESSING",
    metadata: { direction: "DEBIT", transferId, trigger_fallback_card: true, version: version + 1 }
  });

  return { status: "ADJUSTMENT_PROCESSING", direction: "DEBIT", displayAmount, transferId };
}

module.exports = { processFactoringSettlement };
