const { dispatchSystemTrigger } = require("./eventDispatcher");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

async function syncAllSystemsOnTransmission(tx = {}) {
  const now = new Date().toISOString();
  const ref = String(tx.reference || tx.coupaInvoiceId || tx.txId || ("WTM-" + Date.now()));
  const po = String(tx.poNumber || "PO-N/A");
  const voucher = String(tx.erpVoucherId || ("ERP-" + ref));
  const status = String(tx.status || "SYNCED_SETTLED");
  const gross = Number(tx.grossAmount || 0);
  const fees = Number(tx.totalFees || 0);
  const net = Number(tx.netAmount ?? (gross - fees));
  const ledgerId = String(tx.ledgerId || ("SYNC-" + crypto.createHash("sha256").update(ref + "|" + po).digest("hex").slice(0, 12)));

  const day = now.slice(0, 10);
  const dir = path.join(__dirname, "cloud-vault", day, ref.replace(/[^a-zA-Z0-9._-]/g, "_"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "master-sync.json"), JSON.stringify({ syncedAt: now, ledgerId, voucher, ref, po, status, gross, fees, net, metadata: tx.metadata || {} }, null, 2), "utf8");

  if (process.env.DATABASE_URL) {
    const { Client } = require("pg");
    const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    await c.query(`CREATE TABLE IF NOT EXISTS wtm_master_register (
      invoice_ref TEXT PRIMARY KEY,
      po_number TEXT,
      erp_voucher_id TEXT,
      party TEXT,
      category TEXT,
      terms TEXT,
      gross_amount NUMERIC(14,2),
      total_fees NUMERIC(14,2),
      net_amount NUMERIC(14,2),
      status TEXT,
      metadata_json JSONB,
      updated_at TIMESTAMPTZ
    )`);
    await c.query(
      `INSERT INTO wtm_master_register (invoice_ref,po_number,erp_voucher_id,party,category,terms,gross_amount,total_fees,net_amount,status,metadata_json,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)
       ON CONFLICT (invoice_ref) DO UPDATE SET
         po_number=EXCLUDED.po_number,
         erp_voucher_id=EXCLUDED.erp_voucher_id,
         party=EXCLUDED.party,
         gross_amount=EXCLUDED.gross_amount,
         total_fees=EXCLUDED.total_fees,
         net_amount=EXCLUDED.net_amount,
         status=EXCLUDED.status,
         metadata_json=wtm_master_register.metadata_json || EXCLUDED.metadata_json,
         updated_at=EXCLUDED.updated_at`,
      [ref, po, voucher, tx.party || "COUNTERPARTY", tx.category || "TRANSMISSION", tx.terms || "INSTANT", gross, fees, net, status, JSON.stringify(tx.metadata || {}), now]
    );
    await c.query(`CREATE TABLE IF NOT EXISTS wtm_portal_ledger (id TEXT PRIMARY KEY, ingested_at TIMESTAMPTZ, category TEXT, reference TEXT, po_number TEXT, party TEXT, terms TEXT, gross_amount NUMERIC, total_fees NUMERIC, net_capital NUMERIC)`);
    await c.query(
      `INSERT INTO wtm_portal_ledger (id,ingested_at,category,reference,po_number,party,terms,gross_amount,total_fees,net_capital)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (id) DO UPDATE SET
         category=EXCLUDED.category,
         po_number=EXCLUDED.po_number,
         terms=EXCLUDED.terms,
         gross_amount=EXCLUDED.gross_amount,
         total_fees=EXCLUDED.total_fees,
         net_capital=EXCLUDED.net_capital`,
      [ledgerId, now, tx.category || "TRANSMISSION", ref, po, tx.party || "COUNTERPARTY", status, gross, fees, net]
    );
    await c.end();
  }
  await dispatchSystemTrigger({ eventType: status, referenceId: ref, summaryText: `${tx.category || "TRANSMISSION"} (${po}) -> ${status}`, displayAmount: (net >= 0 ? "+$" : "-$") + Math.abs(net).toFixed(2) }).catch(()=>{});
  return { synced: true, ledgerId, invoiceRef: ref, poNumber: po, erpVoucherId: voucher, status, updatedAt: now };
}

module.exports = { syncAllSystemsOnTransmission };
