const crypto = require("crypto");
const { syncAllSystemsOnTransmission } = require("./systemSync");

function calculateSixtyFortySplit(netAmountCents) {
  const beneficiaryCents = Math.round(netAmountCents * 0.60);
  const businessCents = netAmountCents - beneficiaryCents;
  const benRouting = process.env.WTM_BENEFICIARY_ABA || "072403473";
  const benAcctMasked = "****" + String(process.env.WTM_BENEFICIARY_ACCT || "0000").slice(-4);
  const bizAcctMasked = "****" + String(process.env.WTM_UPIC_ACCT || process.env.WTM_DEBTOR_ACCT || "9405").slice(-4);

  return {
    splitRule: "60_40_BENEFICIARY_OPERATING_SPLIT",
    beneficiary: {
      name: "Thurman Brown",
      role: "BENEFICIARY_AND_PROGRAM_ADMINISTRATOR",
      address: "2713 Gamma Lane, Flint, MI 48506",
      percentage: 60,
      amountCents: beneficiaryCents,
      amount: (beneficiaryCents / 100).toFixed(2),
      routing: benRouting,
      accountMasked: benAcctMasked
    },
    operatingBusiness: {
      name: "WE THE MUSCLE LLC",
      role: "THIRD_PARTY_SERVICE_PROVIDER_AND_RESERVE",
      ein: "92-1922354",
      address: "905 S. Dort Hwy, Flint, MI 48503",
      percentage: 40,
      amountCents: businessCents,
      amount: (businessCents / 100).toFixed(2),
      routing: process.env.WTM_UPIC_ABA || process.env.WTM_DEBTOR_ABA || "072403473",
      wireAba: process.env.WTM_WIRE_ABA || "044000024",
      accountMasked: bizAcctMasked
    }
  };
}

async function processFactoringSettlement({ invoiceId, businessId = "WE-THE-MUSCLE-LLC", executeLive = false }) {
  if (!invoiceId) throw new Error("invoiceId is required");

  let advanceCents = 0, feeCents = 0, clawbackCents = 0, version = 1;
  if (process.env.DATABASE_URL) {
    const { Client } = require("pg");
    const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    await c.query("CREATE TABLE IF NOT EXISTS wtm_master_register (invoice_ref TEXT PRIMARY KEY,po_number TEXT,erp_voucher_id TEXT,party TEXT,category TEXT,terms TEXT,gross_amount NUMERIC(14,2),total_fees NUMERIC(14,2),net_amount NUMERIC(14,2),status TEXT,metadata_json JSONB,updated_at TIMESTAMPTZ)");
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
    return { status: "SETTLED_ZERO_NET", displayMessage: "Settled with $0.00 net transfer", splitAllocation: calculateSixtyFortySplit(0) };
  }

  const splitAllocation = calculateSixtyFortySplit(netAmountCents);
  const idempotencyKey = crypto.createHash("sha256").update(`${invoiceId}-${version}`).digest("hex");
  const upicRouting = process.env.WTM_UPIC_ABA || process.env.WTM_DEBTOR_ABA || "072403473";
  const upicAcctMasked = "****" + String(process.env.WTM_UPIC_ACCT || process.env.WTM_DEBTOR_ACCT || "9405").slice(-4);
  const debitTokenConfigured = Boolean(process.env.WTM_DEBIT_BANK_TOKEN);

  if (netAmountCents > 0) {
    let transferId = "DRY-CR-" + idempotencyKey.slice(0, 12);
    if (executeLive && process.env.STRIPE_SECRET_KEY) {
      const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
      const po = await stripe.payouts.create({
        amount: netAmountCents,
        currency: "usd",
        metadata: {
          invoice_id: invoiceId,
          business_id: businessId,
          rail: "UPIC_ACH_CREDIT",
          upic_routing: upicRouting,
          beneficiary_name: "Thurman Brown",
          beneficiary_share_60: splitAllocation.beneficiary.amount,
          business_share_40: splitAllocation.operatingBusiness.amount
        }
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
      metadata: {
        direction: "CREDIT",
        transferId,
        destinationMasked: upicAcctMasked,
        splitAllocation,
        version: version + 1
      }
    });

    return {
      status: "PAYOUT_INITIATED",
      direction: "CREDIT",
      displayAmount,
      transferId,
      destinationMasked: upicAcctMasked,
      splitAllocation
    };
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
      metadata: {
        invoice_id: invoiceId,
        business_id: businessId,
        trigger_fallback_card: "true",
        beneficiary_share_60: splitAllocation.beneficiary.amount,
        business_share_40: splitAllocation.operatingBusiness.amount
      }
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
    metadata: {
      direction: "DEBIT",
      transferId,
      trigger_fallback_card: true,
      splitAllocation,
      version: version + 1
    }
  });

  return {
    status: "ADJUSTMENT_PROCESSING",
    direction: "DEBIT",
    displayAmount,
    transferId,
    splitAllocation
  };
}

module.exports = { processFactoringSettlement, calculateSixtyFortySplit };
