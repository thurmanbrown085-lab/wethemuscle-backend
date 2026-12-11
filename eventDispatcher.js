const crypto = require("crypto");
const sseClients = new Set();

function registerSseClient(req, res) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "Connection": "keep-alive" });
  res.write("retry: 3000\n\n");
  sseClients.add(res);
  req.on("close", () => sseClients.delete(res));
}

function broadcastCorrespondence(entry) {
  const frame = `event: correspondence\ndata: ${JSON.stringify(entry)}\n\n`;
  for (const client of sseClients) {
    try { client.write(frame); } catch (_) { sseClients.delete(client); }
  }
}

async function dispatchSystemTrigger({
  eventType = "STP_EVENT",
  businessId = "WE-THE-MUSCLE-LLC",
  referenceId,
  summaryText,
  displayAmount = null,
  attachmentKey = null
}) {
  const timestamp = new Date().toISOString();
  const auditId = "AUD-" + crypto.randomUUID();
  const correspondenceId = "COR-" + crypto.randomUUID();
  const ref = String(referenceId || ("REF-" + Date.now()));
  const summary = String(summaryText || eventType.replace(/_/g, " "));
  const previewUrl = attachmentKey ? `/api/documents/${encodeURIComponent(ref)}/signed-preview` : null;

  const entry = {
    id: correspondenceId,
    auditId,
    businessId,
    eventType,
    referenceId: ref,
    channel: "PORTAL_AND_EMAIL",
    summary,
    amountBadge: displayAmount || null,
    previewUrl,
    createdAt: timestamp
  };

  if (process.env.DATABASE_URL) {
    const { Client } = require("pg");
    const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    await c.query(`CREATE TABLE IF NOT EXISTS wtm_cloud_audit_logs (audit_id TEXT PRIMARY KEY, business_id TEXT, event_type TEXT, reference_id TEXT, summary_text TEXT, display_amount TEXT, attachment_key TEXT, created_at TIMESTAMPTZ)`);
    await c.query(`CREATE TABLE IF NOT EXISTS wtm_correspondence (correspondence_id TEXT PRIMARY KEY, business_id TEXT, audit_id TEXT, reference_id TEXT, event_type TEXT, channel TEXT, summary TEXT, amount_badge TEXT, preview_url TEXT, created_at TIMESTAMPTZ)`);
    await c.query("INSERT INTO wtm_cloud_audit_logs VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [auditId, businessId, eventType, ref, summary, displayAmount, attachmentKey, timestamp]);
    await c.query("INSERT INTO wtm_correspondence VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", [correspondenceId, businessId, auditId, ref, eventType, "PORTAL_AND_EMAIL", summary, displayAmount, previewUrl, timestamp]);
    await c.end();
  }

  broadcastCorrespondence(entry);

  if (process.env.RESEND_API_KEY && process.env.WTM_NOTIFY_EMAIL) {
    const portalBase = process.env.RENDER_EXTERNAL_URL || "https://onrender.com";
    await fetch("https://resend.com", {
      method: "POST",
      headers: { "Authorization": `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.WTM_FROM_EMAIL || "noreply@wethemuscleglobal.com",
        to: process.env.WTM_NOTIFY_EMAIL.split(",").map(s => s.trim()),
        subject: `[STP Update] ${eventType.replace(/_/g, " ")} — Ref #${ref}`,
        html: `<p><strong>Status Update:</strong> ${summary}</p>${displayAmount ? `<p><strong>Net Adjustment / Settlement:</strong> ${displayAmount}</p>` : ""}<p><strong>Timestamp (UTC):</strong> ${timestamp}</p><p><a href="${portalBase}/?correspondence=${correspondenceId}">View Verified Record &amp; Documents in Portal</a></p>`
      })
    }).catch(() => {});
  }

  return { auditId, correspondenceId, entry };
}

module.exports = { registerSseClient, dispatchSystemTrigger };
