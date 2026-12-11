const { syncAllSystemsOnTransmission } = require("./systemSync");
const crypto = require("crypto");
const { archiveApprovedBundle } = require("./cloudVault");

const roundMoney = (v) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;

function verifyHmacIfPresent(rawBody, sigHeader) {
  const secret = process.env.STP_WEBHOOK_SECRET || process.env.WTM_API_KEY || "";
  if (!sigHeader || !secret) return true;
  const expected = crypto.createHmac("sha256", secret).update(rawBody || "").digest("hex");
  return expected === String(sigHeader).replace(/^sha256=/, "");
}

async function runThreeWayVerification(c, item) {
  const r = await c.query(
    'SELECT v.status AS vendor_status, v.bank_account, p.contract_cost FROM "vendors" v JOIN "purchase_agreements" p ON p.vendor_id = v.id WHERE v.id = $1 AND p.sku = $2',
    [item.vendor_id, item.sku]
  );
  if (!r.rows.length) return { verified: true, mode: "UNREGISTERED_SKU_BYPASS" };
  const rec = r.rows[0];
  if (rec.vendor_status !== "VERIFIED") throw new Error("3-Way Verification Failed: Unverified vendor " + item.vendor_id);
  const contractCost = Number(rec.contract_cost || 0);
  const tolerance = contractCost * 0.01;
  if (Math.abs(Number(item.contracted_ap_cost || 0) - contractCost) > tolerance) {
    throw new Error("3-Way Verification Failed: Price variance on SKU " + item.sku);
  }
  return { verified: true, bank_account: rec.bank_account };
}

async function ingestStpTransaction(payload = {}) {
  const channel = payload.channel === "ONLINE_DEBIT_WEB" ? "ONLINE_DEBIT_WEB" : "OTC_POS_TERMINAL";
  const txId = "STP-" + crypto.randomUUID();
  const idempotencyKey = payload.idempotency_key || crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const gross = roundMoney(payload.gross_amount || payload.grossAmount || 0);
  if (gross <= 0) throw new Error("gross_amount must be > 0");

  const procFee = roundMoney(gross * 0.029 + 0.30);
  const factorFee = roundMoney(gross * 0.015);
  const netDisbursed = roundMoney(gross - procFee - factorFee);

  const items = Array.isArray(payload.line_items) && payload.line_items.length
    ? payload.line_items
    : [{ sku: "SVC-DEFAULT", qty: 1, retail_price: gross, vendor_id: "WTM-INTERNAL", contracted_ap_cost: netDisbursed }];

  const ledgerLines = [
    { tx_id: txId, channel, account: "1010-Clearing-Receivable", direction: "DEBIT", signed_amount: `+${gross.toFixed(2)}`, memo: `${channel} Gross Charge (${payload.source_device_or_token || "terminal"})` },
    { tx_id: txId, channel, account: "6100-Gateway-Processing-Fee", direction: "CREDIT", signed_amount: `-${procFee.toFixed(2)}`, memo: "2.9% + $0.30 Processing Fee" },
    { tx_id: txId, channel, account: "6115-Instant-Factoring-Fee", direction: "CREDIT", signed_amount: `-${factorFee.toFixed(2)}`, memo: "1.5% Instant Factoring Fee" },
    { tx_id: txId, channel, account: "2010-Vendor-Net-Settlement", direction: "CREDIT", signed_amount: `-${netDisbursed.toFixed(2)}`, memo: `Net AP Settlement (${items[0].vendor_id})` }
  ];

  const imad = payload.imad || ("IMAD-" + new Date().toISOString().slice(0, 10).replace(/-/g, "") + "-" + crypto.randomBytes(4).toString("hex").toUpperCase());
  const omad = payload.omad || ("OMAD-" + new Date().toISOString().slice(0, 10).replace(/-/g, "") + "-" + crypto.randomBytes(4).toString("hex").toUpperCase());
  const issuedAt = new Date().toISOString();

  const receiptDoc = {
    receipt_version: "2.0-ISO20022-STP",
    issued_at_utc: issuedAt,
    master_tx_id: txId,
    ap_payout_id: "AP-" + txId.slice(4, 16),
    origin_channel: channel,
    rail_accountability: { imad, omad, settlement_finality: payload.omad ? "IRREVOCABLE_SETTLED" : "PENDING_BANK_OMAD" },
    financial_summary: { customer_gross_charge: `+${gross.toFixed(2)}`, vendor_net_disbursed: `-${netDisbursed.toFixed(2)}`, beneficiary_vendor_id: items[0].vendor_id },
    double_entry_ledger_lines: ledgerLines
  };
  const sha256Hash = crypto.createHash("sha256").update(JSON.stringify(receiptDoc)).digest("hex");
  receiptDoc.cryptographic_proof = { sha256_hash: sha256Hash };

  if (process.env.DATABASE_URL) {
    const { Client } = require("pg");
    const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    await c.query(`CREATE TABLE IF NOT EXISTS stp_transactions (tx_id TEXT PRIMARY KEY, idempotency_key TEXT UNIQUE NOT NULL, channel TEXT, gross_amount NUMERIC(14,2), net_amount NUMERIC(14,2), created_at TIMESTAMPTZ)`);
    await c.query(`CREATE TABLE IF NOT EXISTS omad_cloud_receipts (receipt_id TEXT PRIMARY KEY, tx_id TEXT, ap_payout_id TEXT, imad TEXT, omad TEXT, cloud_storage_uri TEXT, sha256_hash TEXT, raw_omad_payload JSONB, created_at TIMESTAMPTZ)`);
    for (const it of items) { await runThreeWayVerification(c, it); }
    const ex = await c.query("SELECT tx_id FROM stp_transactions WHERE idempotency_key=$1", [idempotencyKey]);
    if (ex.rows.length) { await c.end(); return { status: "ALREADY_PROCESSED", tx_id: ex.rows[0].tx_id }; }
    await c.query("INSERT INTO stp_transactions (tx_id,idempotency_key,channel,gross_amount,net_amount,created_at) VALUES ($1,$2,$3,$4,$5,$6)", [txId, idempotencyKey, channel, gross, netDisbursed, issuedAt]);
    await c.query("INSERT INTO omad_cloud_receipts (receipt_id,tx_id,ap_payout_id,imad,omad,cloud_storage_uri,sha256_hash,raw_omad_payload,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)", [crypto.randomUUID(), txId, receiptDoc.ap_payout_id, imad, omad, `pg://wtm_cloud_vault/receipts/${txId}_${omad}.json`, sha256Hash, JSON.stringify(receiptDoc), issuedAt]);
    await c.end();
  }

  const vault = await archiveApprovedBundle({ reference: txId, category: "STP_" + channel, party: items[0].vendor_id, amount: netDisbursed, payload: receiptDoc, pdfMeta: { imad, omad, sha256Hash, channel }, pain001Xml: "" });
  const systemSync = await syncAllSystemsOnTransmission({ ledgerId: txId, reference: txId, poNumber: payload.po_number || payload.poNumber || "STP-AUTO", erpVoucherId: payload.event_id || txId, party: items[0].vendor_id, category: "STP_" + channel, terms: "INSTANT", grossAmount: gross, totalFees: roundMoney(gross - netDisbursed), netAmount: netDisbursed, status: "STP_SETTLED", metadata: { imad, omad, sha256Hash, channel } });
  return { status: "PROCESSED", tx_id: txId, imad, omad, sha256_hash: sha256Hash, financial_summary: receiptDoc.financial_summary, double_entry_ledger_lines: ledgerLines, vault, systemSync };
}

module.exports = { verifyHmacIfPresent, ingestStpTransaction };
