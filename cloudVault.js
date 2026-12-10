const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

async function archiveApprovedBundle({ reference, category, party, amount, payload, pdfMeta, pain001Xml }) {
  const ref = String(reference || ("WTM-" + Date.now())).replace(/[^a-zA-Z0-9._-]/g, "_");
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.join(__dirname, "cloud-vault", day, ref);
  fs.mkdirSync(dir, { recursive: true });

  const jsonStr = JSON.stringify(payload || {}, null, 2);
  const metaObj = Object.assign({ archivedAt: new Date().toISOString(), reference: ref, category, party, amount, format: "PDF+JSON+PAIN001" }, pdfMeta || {});
  const metaStr = JSON.stringify(metaObj, null, 2);
  const xmlStr = String(pain001Xml || "");
  const sha256 = crypto.createHash("sha256").update(jsonStr + metaStr + xmlStr).digest("hex");

  fs.writeFileSync(path.join(dir, "payload.json"), jsonStr, "utf8");
  fs.writeFileSync(path.join(dir, "pdf-metadata.json"), metaStr, "utf8");
  if (xmlStr) fs.writeFileSync(path.join(dir, "pain001.xml"), xmlStr, "utf8");

  if (process.env.DATABASE_URL) {
    const { Client } = require("pg");
    const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    await c.query(`CREATE TABLE IF NOT EXISTS wtm_cloud_vault (
      id SERIAL PRIMARY KEY,
      archived_at TIMESTAMPTZ NOT NULL,
      reference TEXT NOT NULL,
      category TEXT,
      party TEXT,
      amount NUMERIC(14,2),
      sha256 TEXT NOT NULL,
      payload_json JSONB NOT NULL,
      pdf_meta_json JSONB NOT NULL,
      pain001_xml TEXT
    )`);
    await c.query(
      "INSERT INTO wtm_cloud_vault (archived_at, reference, category, party, amount, sha256, payload_json, pdf_meta_json, pain001_xml) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9)",
      [metaObj.archivedAt, ref, category || "APPROVED", party || "", Number(amount || 0), sha256, jsonStr, metaStr, xmlStr]
    );
    await c.end();
  }
  return { archived: true, folder: `cloud-vault/${day}/${ref}`, sha256, storedInPostgres: Boolean(process.env.DATABASE_URL) };
}

module.exports = { archiveApprovedBundle };
