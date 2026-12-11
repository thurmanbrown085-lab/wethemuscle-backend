function fallbackRegexParse(rawText = "") {
  const txt = String(rawText || "");
  const invMatch = txt.match(/(?:Invoice|Receipt|Inv)\s*(?:#|No\.?|ID)?[:\s-]*([A-Z0-9-]{3,30})/i);
  const poMatch = txt.match(/(?:PO|Purchase\s*Order)\s*(?:#|No\.?|ID)?[:\s-]*([A-Z0-9-]{3,30})/i);
  const totMatch = txt.match(/(?:Total|Amount\s*Due|Balance\s*Due|Grand\s*Total)[:\s]*\$?\s*([0-9,]+\.[0-9]{2})/i);
  const trackingMatch = txt.match(/\b(1Z[0-9A-Z]{16}|[0-9]{12,22})\b/);

  const invoiceNumber = invMatch ? invMatch[1].trim() : null;
  const poNumber = poMatch ? poMatch[1].trim() : null;
  const totalCents = totMatch ? Math.round(parseFloat(totMatch[1].replace(/,/g, "")) * 100) : null;

  let docType = "MANIFEST";
  if (invoiceNumber) docType = "INVOICE";
  else if (poNumber) docType = "PO";

  return {
    engine: "LOCAL_REGEX_FALLBACK",
    docType,
    invoiceNumber,
    poNumber,
    packageTrackingId: trackingMatch ? trackingMatch[0] : null,
    totalCents
  };
}

async function parseTerminalDocument(fileBuffer, rawTextFallback = "") {
  if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    try {
      const { TextractClient, AnalyzeExpenseCommand } = require("@aws-sdk/client-textract");
      const textract = new TextractClient({ region: process.env.AWS_REGION || "us-east-1" });
      const response = await textract.send(new AnalyzeExpenseCommand({ Document: { Bytes: fileBuffer } }));
      const summaryFields = (response.ExpenseDocuments && response.ExpenseDocuments[0] && response.ExpenseDocuments[0].SummaryFields) || [];
      const getField = (type) => {
        const match = summaryFields.find((f) => f.Type && f.Type.Text === type);
        return (match && match.ValueDetection && match.ValueDetection.Text && match.ValueDetection.Text.trim()) || null;
      };

      const invoiceNumber = getField("INVOICE_RECEIPT_ID");
      const poNumber = getField("PO_NUMBER");
      const rawTotal = getField("TOTAL") || getField("AMOUNT_DUE");
      const totalCents = rawTotal ? Math.round(parseFloat(rawTotal.replace(/[^0-9.-]+/g, "")) * 100) : null;
      const allText = summaryFields.map((f) => (f.ValueDetection && f.ValueDetection.Text) || "").join(" ");
      const trackingMatch = allText.match(/\b(1Z[0-9A-Z]{16}|[0-9]{12,22})\b/);

      let docType = "MANIFEST";
      if (invoiceNumber) docType = "INVOICE";
      else if (poNumber) docType = "PO";

      return {
        engine: "AWS_TEXTRACT",
        docType,
        invoiceNumber,
        poNumber,
        packageTrackingId: trackingMatch ? trackingMatch[0] : null,
        totalCents
      };
    } catch (e) {
      return Object.assign(fallbackRegexParse(rawTextFallback || (fileBuffer ? fileBuffer.toString("utf8") : "")), { awsWarning: e.message });
    }
  }
  return fallbackRegexParse(rawTextFallback || (fileBuffer ? fileBuffer.toString("utf8") : ""));
}

module.exports = { parseTerminalDocument };
