const { Pool } = require("pg");
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const nachaTranslator = require("./nachaTranslator");
const tpsEngine = require("./tpsThirdPartyEngine");
const { ingestTerminalDocument } = require("./documentIngestionService");
const { initRelationalSchema } = require("./dbSchemaInit");
initRelationalSchema().catch(e=>console.error("[SCHEMA]",e.message));
const { parseTerminalDocument } = require("./ocrService");
const { registerSseClient, dispatchSystemTrigger } = require("./eventDispatcher");
const { handleProcessorWebhook } = require("./webhookHandler");
const { processFactoringSettlement } = require("./settlementService");
const { syncAllSystemsOnTransmission } = require("./systemSync");
const { verifyHmacIfPresent, ingestStpTransaction } = require("./stpEngine");
const { executeFivePhase } = require("./fivePhaseEngine");
const { archiveApprovedBundle } = require("./cloudVault");
const {parseFactoringBatchXml,parseBankStatementXml,reconcileThreeWay}=require("./reconcileEngine");
const fs=require("fs"),{buildPain001,parsePain002Status}=require("./iso20022Mapper");
function xmlTag(x, re) { const m = x.match(re); return m && m.length > 1 ? m.pop() : ""; }
const{emitTelemetry,withRetryBackoff,pushToDlq,mountSafetyRoutes}=require("./safetyNet");require("dotenv").config();const express=require("express"),path=require("path"),crypto=require("crypto"),{handleWebRequest,runCoupaSync}=require("./coupaHandler"),app=express(),PORT=process.env.PORT||10000,HOST=process.env.HOST||"0.0.0.0";app.post("/webhook",express.raw({type:"application/json"}),async(req,res)=>{const stripe=require("stripe")(process.env.STRIPE_SECRET_KEY),sig=req.headers["stripe-signature"];try{const ev=stripe.webhooks.constructEvent(req.body,sig,process.env.STRIPE_WEBHOOK_SECRET);if(["payment_intent.succeeded","charge.succeeded","issuing_transaction.created"].includes(ev.type)){const o2=ev.data.object,amt2=Number(((o2.amount_received||o2.amount||0)/100).toFixed(2));if(amt2>0){await ingestStpTransaction({event_id:ev.id,idempotency_key:"WH-"+ev.id,channel:ev.type==="issuing_transaction.created"?"OTC_POS_TERMINAL":"ONLINE_DEBIT_WEB",source_device_or_token:o2.id||ev.type,gross_amount:amt2,line_items:[{sku:ev.type.toUpperCase(),qty:1,retail_price:amt2,vendor_id:(o2.metadata&&o2.metadata.vendor_id)||"WE-THE-MUSCLE-LLC",contracted_ap_cost:amt2}]}).catch(()=>{});}}if(ev.type==="payment_intent.succeeded"||ev.type==="charge.succeeded"){const o=ev.data.object,amt=Number(((o.amount_received||o.amount||0)/100).toFixed(2)),inv=(o.metadata&&o.metadata.invoice_id)||o.invoice||o.id;console.log("[LEDGER]",inv,amt);await saveRec({id:"stripe-"+o.id,ingestedAt:new Date().toISOString(),category:"STRIPE_SETTLEMENT",reference:inv,poNumber:(o.metadata&&o.metadata.po_number)||"STRIPE-PAY",party:o.receipt_email||(o.billing_details&&o.billing_details.name)||"STRIPE_CUSTOMER",terms:"Instant",grossAmount:amt,totalFees:0,netCapital:amt}).catch(()=>{});}return res.status(200).json({received:true})}catch(e){return res.status(400).send("Webhook Error: "+e.message)}});async function forwardToCoupa(req,res){try{const u=req.protocol+"://"+(req.get("host")||"localhost")+req.originalUrl,chunks=[];for await(const c of req)chunks.push(c);const b=Buffer.concat(chunks),wr=new Request(u,{method:req.method,headers:req.headers,body:req.method==="GET"||req.method==="HEAD"?undefined:b}),wres=await withRetryBackoff(async()=>{const r=await handleWebRequest(wr.clone());if(r.status>=500)throw new Error("Upstream "+r.status);return r},{pipeline:"coupa_gateway",endpoint:req.originalUrl,idempotencyKey:req.headers["x-idempotency-key"]||"",payload:{url:u,method:req.method,body:b.toString("utf8")}});const rBuf=Buffer.from(await wres.arrayBuffer());if(req.originalUrl.includes("/webhooks/coupa")&&wres.status===200){const raw=b.toString("utf8"),poId=xmlTag(raw,/orderID="([^"]+)"/i)||"COUPA-PO",invId=xmlTag(raw,/invoiceID="([^"]+)"/i)||poId||"COUPA-"+Date.now(),sku=xmlTag(raw,/<SupplierPartID>([^<]+)<\/SupplierPartID>/i)||invId;const isCr=/purpose="creditMemo"/i.test(raw);let amt=parseFloat((xmlTag(raw,/<NetAmount>\s*<Money[^>]*>([-0-9.,]+)<\/Money>/i)||xmlTag(raw,/<Money[^>]*>([-0-9.,]+)<\/Money>/i)||"0").replace(/,/g,""))||0;if(isCr&&amt>0)amt=-Math.abs(amt);await saveRec({id:"coupa-"+invId,ingestedAt:new Date().toISOString(),category:isCr?"COUPA_CREDIT_MEMO":"COUPA_CXML",reference:sku,poNumber:poId,party:"COUPA_SUPPLIER_PORTAL",terms:isCr?"Credit Adjustment":"Net 30",grossAmount:amt,totalFees:0,netCapital:amt}).catch(()=>{});}res.status(wres.status);wres.headers.forEach((v,k)=>res.setHeader(k,v));return res.send(rBuf)}catch(e){return res.status(500).json({status:"Error",message:e.message})}}app.all(["/api/transmissions/smartlink","/api/webhooks/coupa","/api/cron/coupa-sync"],forwardToCoupa);app.use(express.json({limit:"1mb"}));app.use((req,res,next)=>{if(req.method==="POST"&&req.body&&Object.keys(req.body).length){const ts=new Date().toISOString(),raw=JSON.stringify(req.body);fs.appendFile("payload_records.log",`[${ts}] ${req.originalUrl} ${raw}\n`,()=>{});if(process.env.DATABASE_URL){(async()=>{try{const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("CREATE TABLE IF NOT EXISTS wtm_payload_audit (id SERIAL PRIMARY KEY,logged_at TIMESTAMPTZ,endpoint TEXT,payload JSONB)");await c.query("INSERT INTO wtm_payload_audit (logged_at,endpoint,payload) VALUES ($1,$2,$3::jsonb)",[ts,req.originalUrl,raw]);await c.end();}catch(_){}})();}}next();});app.use(express.static(__dirname));app.get("/",(req,res)=>res.sendFile(path.join(__dirname,"index.html")));

app.get("/api/health",(req,res)=>res.status(200).json({status:"WTM Unified Gateway Active"}));app.post("/api/create-settlement-intent",async(req,res)=>{try{const stripe=require("stripe")(process.env.STRIPE_SECRET_KEY),{amount,invoiceId,tx_type,transactionType}=req.body,cents=Math.round(Math.abs(parseFloat(amount)||0)*100);if(!cents)return res.status(400).json({success:false,error:"Invalid amount"});const pi=await stripe.paymentIntents.create({amount:cents,currency:"usd",payment_method_types:["us_bank_account"],payment_method_options:{us_bank_account:{financial_connections:{permissions:["payment_method","balances","ownership","transactions"]}}},metadata:{invoice_id:invoiceId||"WTM-"+Date.now(),reconciliation_type:tx_type||transactionType||"settlement",company:"WE THE MUSCLE LLC"}});return res.status(200).json({success:true,id:pi.id,transactionId:pi.id,clientSecret:pi.client_secret})}catch(e){return res.status(500).json({success:false,error:e.message})}});const mem=[];const guard=(req,res,next)=>{const k=process.env.WTM_API_KEY,p=req.headers["x-api-key"]||req.query.key;return k&&p!==k?res.status(401).json({success:false,error:"Unauthorized"}):next()};
app.post("/api/ar/checkout-link",guard,async(req,res)=>{try{const st=require("stripe")(process.env.STRIPE_SECRET_KEY),b=req.body||{},cents=Math.round(Math.abs(parseFloat(b.amount)||0)*100);if(!cents)return res.status(400).json({success:false,error:"Invalid amount"});const base=process.env.RENDER_EXTERNAL_URL||"https://onrender.com";const sess=await st.checkout.sessions.create({mode:"payment",payment_method_types:["card","us_bank_account"],line_items:[{price_data:{currency:"usd",unit_amount:cents,product_data:{name:b.description||("Invoice "+(b.invoiceId||"WTM-AR"))}},quantity:1}],metadata:{invoice_id:b.invoiceId||"WTM-"+Date.now(),po_number:b.poNumber||"AR-LINK",company:"WE THE MUSCLE LLC"},success_url:base+"/?paid=1&invoice="+encodeURIComponent(b.invoiceId||""),cancel_url:base+"/?canceled=1"});return res.status(200).json({success:true,sessionId:sess.id,checkoutUrl:sess.url});}catch(e){return res.status(500).json({success:false,error:e.message});}});

app.get("/api/stripe/balance",guard,async(req,res)=>{try{const st=require("stripe")(process.env.STRIPE_SECRET_KEY),bal=await st.balance.retrieve();return res.status(200).json({success:true,available:bal.available,pending:bal.pending});}catch(e){return res.status(500).json({success:false,error:e.message});}});
async function saveRec(r){mem.unshift(r);if(!process.env.DATABASE_URL)return;const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("CREATE TABLE IF NOT EXISTS wtm_portal_ledger (id TEXT PRIMARY KEY,ingested_at TIMESTAMPTZ,category TEXT,reference TEXT,po_number TEXT,party TEXT,terms TEXT,gross_amount NUMERIC,total_fees NUMERIC,net_capital NUMERIC)");await c.query("INSERT INTO wtm_portal_ledger VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING",[r.id,r.ingestedAt,r.category,r.reference,r.poNumber,r.party,r.terms,r.grossAmount,r.totalFees,r.netCapital]);await c.end()}app.post("/api/ingest-terminal-payload",guard,async(req,res)=>{try{const{orderDetails:o,financialBreakdown:f}=req.body||{};if(!o||!f)return res.status(400).json({success:false,error:"Invalid payload"});const g=Math.abs(parseFloat(f.grossAmount)||0),th=Math.max(0,parseFloat(f.techHours)||0),mh=Math.max(0,parseFloat(f.managementHours)||0),rail=f.paymentRail==="ach"?"ach":"card",tf=+(th*150).toFixed(2),mf=+(mh*100).toFixed(2),af=g>0?50:0,trf=g>0?1.5:0,sf=g>0?(rail==="ach"?+Math.min(g*0.008,5).toFixed(2):+(g*0.029+0.3).toFixed(2)):0,tot=+(tf+mf+af+trf+sf).toFixed(2),neg=f.reconciliationMode==="NEGATIVE_RECONCILIATION"||Number(f.grossAmount)<0,sg=neg?-g:g,net=+(sg-tot).toFixed(2);const rec={id:"po-"+crypto.randomUUID(),ingestedAt:new Date().toISOString(),category:neg?"RECONCILIATION":"SETTLEMENT",reference:o.productOrContent||"PO",poNumber:o.poNumber||"N/A",party:o.projectName||"PROJECT TAKEOFF",terms:"Net "+(f.netTermsDays||0),grossAmount:sg,totalFees:tot,netCapital:net};await saveRec(rec);return res.status(200).json({success:true,verifiedFinancials:{grossAmount:sg,totalFees:tot,netSettlementAmount:net}})}catch(e){return res.status(500).json({success:false,error:e.message})}});app.post("/api/ingest-factoring-payload",guard,async(req,res)=>{try{const{factoringDetails:d={},factoringBreakdown:b={}}=req.body||{},face=Math.abs(parseFloat(b.invoiceFaceValue)||0),adv=Math.min(100,Math.max(0,parseFloat(b.advancePercent)||80)),days=parseInt(b.netTermsDays,10)||0,rate=days>=60?0.04:days>=30?0.025:days>=15?0.015:0.01,tot=+((face*rate)+(parseFloat(b.fees?.upfrontOperationalFees)||0)).toFixed(2),net=+((face*(adv/100))-tot).toFixed(2);const rec={id:"fac-"+crypto.randomUUID(),ingestedAt:new Date().toISOString(),category:"FACTORING",reference:d.invoiceNumber||"INV",poNumber:d.poNumber||"N/A",party:d.accountDebtor||"CLIENT",terms:"Net "+days,grossAmount:face,totalFees:tot,netCapital:net};await saveRec(rec);return res.status(200).json({success:true,record:rec})}catch(e){return res.status(500).json({success:false,error:e.message})}});app.delete("/api/ledger/test-rows",guard,async(req,res)=>{try{mem.splice(0,mem.length);if(!process.env.DATABASE_URL)return res.status(200).json({success:true,deleted:0});const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();const r1=await c.query("DELETE FROM wtm_portal_ledger WHERE party='TEST DEBTOR' OR reference LIKE 'TEST-%'");await c.query("DELETE FROM oltp_transmissions WHERE idempotency_key LIKE '%test%' OR idempotency_key LIKE '%live-cxml%' OR tx_id IN ('PO-88410','PO-99201')").catch(()=>{});await c.end();return res.status(200).json({success:true,deleted:r1.rowCount})}catch(e){return res.status(500).json({success:false,error:e.message})}});app.post("/api/treasury/reconcile-3way",guard,async(req,res)=>{try{const b=req.body||{};const fRows=parseFactoringBatchXml(b.factoringXml||"");const bRows=parseBankStatementXml(b.bankXml||"");let lRows=mem;if(process.env.DATABASE_URL){const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();const r=await c.query("SELECT * FROM wtm_portal_ledger ORDER BY ingested_at DESC LIMIT 500");lRows=r.rows;const out=reconcileThreeWay({ledgerRows:lRows,factoringRows:fRows,bankRows:bRows});for(const item of out.results){if(item.id)await c.query("UPDATE wtm_portal_ledger SET terms=LEFT($1,60) WHERE id=$2",[item.status+(item.bankStatus?":"+item.bankStatus:""),item.id]);}await c.end();if(process.env.ACCOUNTING_WEBHOOK_URL){fetch(process.env.ACCOUNTING_WEBHOOK_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({source:"WTM_3WAY_TREASURY",...out})}).catch(()=>{});}return res.status(200).json({success:true,factoringParsed:fRows.length,bankParsed:bRows.length,...out});}const out=reconcileThreeWay({ledgerRows:lRows,factoringRows:fRows,bankRows:bRows});return res.status(200).json({success:true,factoringParsed:fRows.length,bankParsed:bRows.length,...out});}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.all("/api/accounting/auto-import",guard,async(req,res)=>{try{let lRows=mem;if(process.env.DATABASE_URL){const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();const r=await c.query("SELECT * FROM wtm_portal_ledger ORDER BY ingested_at DESC LIMIT 500");await c.end();lRows=r.rows;}const out=reconcileThreeWay({ledgerRows:lRows,factoringRows:parseFactoringBatchXml(req.body?.factoringXml||""),bankRows:parseBankStatementXml(req.body?.bankXml||"")});return res.status(200).json({success:true,entity:"WE THE MUSCLE LLC",generatedAt:new Date().toISOString(),journalEntries:out.results.map(r=>r.journalEntry),summary:out.summary});}catch(e){return res.status(500).json({success:false,error:e.message});}});
app.post("/api/iso20022/pain002/sample",guard,(req,res)=>{try{const{generateSamplePain002}=require("./iso20022Mapper"),b=req.body||{};const xml=generateSamplePain002(b.origMsgId||("MSG-"+Date.now()),b.origPmtInfId,b.status||"ACCP");return res.status(200).json({success:true,xml});}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.post("/api/iso20022/pain008",guard,(req,res)=>{try{const{buildPain008}=require("./iso20022Mapper");return res.status(200).json({success:true,xml:buildPain008(req.body||{})});}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.post("/api/iso20022/pain002",guard,express.text({type:["application/xml","text/xml","text/plain","*/*"]}),async(req,res)=>{try{const xml=typeof req.body==="string"?req.body:(req.body&&req.body.xml)||"";const st=parsePain002Status(xml);const ref=(st.transactions&&st.transactions.endToEndId)||st.orgnlMsgId;if(ref&&process.env.DATABASE_URL){const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("UPDATE wtm_portal_ledger SET terms=LEFT($1,60) WHERE reference=$2 OR po_number=$2",[("BANK:"+st.primaryStatus+(st.transactions?.reasonCode?":"+st.transactions.reasonCode:"")),ref]);await c.end();}return res.status(200).json({success:true,...st});}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.post("/api/ingest-dom-cart",guard,async(req,res)=>{try{const b=req.body||{},items=Array.isArray(b.items)?b.items:[];const total=items.reduce((a,x)=>a+(Number(x.price||0)*(Number(x.qty||1)||1)),0)||Number(b.total||0);const assetTag=b.vin?("VIN:"+b.vin):b.parcelId?("APN:"+b.parcelId):(items?.sku||"DOM-CART");const desc=[b.assetType||"RETAIL",b.name||items?.name,b.color,b.vin,b.parcelId,b.barcode].filter(Boolean).join(" | ").slice(0,120);const rec={id:"DOM-"+Date.now(),ingestedAt:new Date().toISOString(),category:(b.assetType||"RETAIL").toUpperCase(),reference:assetTag,poNumber:b.poNumber||b.orderId||"DOM-WEB",party:b.merchant||b.seller||"DOM CAPTURE",terms:desc||"DOM_CAPTURED",grossAmount:Number(total.toFixed(2)),totalFees:0,netCapital:Number(total.toFixed(2))};mem.unshift(rec);if(process.env.DATABASE_URL){const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("INSERT INTO wtm_portal_ledger (id,ingested_at,category,reference,po_number,party,terms,gross_amount,total_fees,net_capital) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",[rec.id,rec.ingestedAt,rec.category,rec.reference,rec.poNumber,rec.party,rec.terms,rec.grossAmount,rec.totalFees,rec.netCapital]);await c.end();}return res.status(200).json({success:true,record:rec,itemCount:items.length});}catch(e){return res.status(500).json({success:false,error:e.message});}});app.post("/api/iso20022/map",guard,(req,res)=>{try{const xml=buildPain001(req.body||{});res.setHeader("Content-Type","application/xml");return res.status(200).send(xml);}catch(e){return res.status(400).json({success:false,error:e.message});}});app.delete("/api/ledger/test-rows",guard,async(req,res)=>{try{mem=mem.filter(x=>x.party!=="TEST DEBTOR"&&!String(x.reference||"").startsWith("TEST-"));if(process.env.DATABASE_URL){const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("DELETE FROM wtm_portal_ledger WHERE party='TEST DEBTOR' OR reference LIKE 'TEST-%'");await c.end();}return res.status(200).json({success:true,cleaned:true});}catch(e){return res.status(500).json({success:false,error:e.message});}});
app.delete("/api/ledger/test-rows",guard,async(req,res)=>{try{mem=mem.filter(x=>x.party!=="TEST DEBTOR"&&!String(x.reference||"").startsWith("TEST-"));if(process.env.DATABASE_URL){const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("DELETE FROM wtm_portal_ledger WHERE party='TEST DEBTOR' OR reference LIKE 'TEST-%'");await c.end();}return res.status(200).json({success:true,cleaned:true});}catch(e){return res.status(500).json({success:false,error:e.message});}});
app.post("/stp/ingest-transaction",guard,async(req,res)=>{try{const sig=req.headers["x-signature"];if(sig&&!verifyHmacIfPresent(JSON.stringify(req.body||{}),sig))return res.status(401).json({success:false,error:"Invalid cryptographic signature"});return res.status(200).json(await ingestStpTransaction(req.body||{}));}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.post("/api/documents/ingest",guard,async(req,res)=>{try{const b=req.body||{};const buf=b.fileBase64?Buffer.from(b.fileBase64,"base64"):Buffer.from(b.rawText||"","utf8");return res.status(200).json(await ingestTerminalDocument({fileBuffer:buf,mimeType:b.mimeType||"application/pdf",fileName:b.fileName||"document.pdf",rawText:b.rawText||"",businessId:b.businessId||"WE-THE-MUSCLE-LLC",terminalDirection:b.terminalDirection||"INBOUND",intakeChannel:b.intakeChannel||"API",executeLive:Boolean(b.executeLive)}));}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.get("/api/documents/:id/signed-preview",guard,async(req,res)=>{try{if(!process.env.DATABASE_URL)return res.status(404).json({success:false,error:"No DB"});const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();const q=await c.query('SELECT "id","docType","poNumber","invoiceNumber","packageTrackingId","totalCents","matchStatus","createdAt" FROM "TerminalDocument" WHERE "id"=$1',[req.params.id]);await c.end();return q.rows.length?res.status(200).json({success:true,expiresInSeconds:300,document:q.rows[0]}):res.status(404).json({success:false,error:"Not found"});}catch(e){return res.status(500).json({success:false,error:e.message});}});
app.post("/api/ocr/parse-document",guard,async(req,res)=>{try{const b=req.body||{};const buf=b.fileBase64?Buffer.from(b.fileBase64,"base64"):Buffer.from(b.rawText||"","utf8");const parsed=await parseTerminalDocument(buf,b.rawText||"");return res.status(200).json({success:true,parsed});}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.post("/api/processor/webhook",handleProcessorWebhook);
app.post("/api/settlement/factor",guard,async(req,res)=>{try{const b=req.body||{};return res.status(200).json(await processFactoringSettlement({invoiceId:b.invoiceId,businessId:b.businessId||"WE-THE-MUSCLE-LLC",executeLive:Boolean(b.executeLive)}));}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.post("/api/pipeline/execute",guard,async(req,res)=>{try{const out=await executeFivePhase(req.body||{});if(process.env.DATABASE_URL){const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("INSERT INTO wtm_portal_ledger (id,ingested_at,category,reference,po_number,party,terms,gross_amount,total_fees,net_capital) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING",["5P-"+out.idempotencyKey.slice(0,12),new Date().toISOString(),"FIVE_PHASE_SETTLEMENT",out.coupaInvoiceId,out.poNumber,(req.body&&req.body.party)||"CORPORATE_BUYER","INSTANT|"+out.erpVoucherId,out.calc.netPrincipal,out.calc.fees.totalFees,out.calc.exactBankDeposit]);await c.end();}return res.status(200).json(out);}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.post("/api/pipeline/attach-omad",guard,async(req,res)=>{try{const b=req.body||{};if(!b.reference||!b.omadTrace)return res.status(400).json({success:false,error:"reference and omadTrace required"});if(process.env.DATABASE_URL){const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("UPDATE wtm_cloud_vault SET pdf_meta_json = pdf_meta_json || $1::jsonb WHERE reference = $2",[JSON.stringify({omadTrace:b.omadTrace,verifiedAt:new Date().toISOString(),institutionalStatus:"VERIFIED_SETTLED"}),b.reference]);await c.query("UPDATE wtm_master_register SET status='VERIFIED_SETTLED', metadata_json = metadata_json || $1::jsonb, updated_at=$2 WHERE invoice_ref=$3",[JSON.stringify({omadTrace:b.omadTrace}),new Date().toISOString(),b.reference]);await c.query("UPDATE wtm_portal_ledger SET terms='VERIFIED_SETTLED' WHERE reference=$1",[b.reference]);await c.end();}return res.status(200).json({success:true,reference:b.reference,omadTrace:b.omadTrace,institutionalStatus:"VERIFIED_SETTLED"});}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.get("/api/correspondence/stream",guard,registerSseClient);
app.get("/api/correspondence",guard,async(req,res)=>{try{if(!process.env.DATABASE_URL)return res.status(200).json({success:true,items:[]});const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("CREATE TABLE IF NOT EXISTS wtm_correspondence (correspondence_id TEXT PRIMARY KEY,business_id TEXT,audit_id TEXT,reference_id TEXT,event_type TEXT,channel TEXT,summary TEXT,amount_badge TEXT,preview_url TEXT,created_at TIMESTAMPTZ)");const q=await c.query("SELECT * FROM wtm_correspondence ORDER BY created_at DESC LIMIT 50");await c.end();return res.status(200).json({success:true,items:q.rows});}catch(e){return res.status(500).json({success:false,error:e.message});}});
app.get("/api/register",guard,async(req,res)=>{try{if(!process.env.DATABASE_URL)return res.status(200).json({success:true,items:[]});const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("CREATE TABLE IF NOT EXISTS wtm_master_register (invoice_ref TEXT PRIMARY KEY,po_number TEXT,erp_voucher_id TEXT,party TEXT,category TEXT,terms TEXT,gross_amount NUMERIC(14,2),total_fees NUMERIC(14,2),net_amount NUMERIC(14,2),status TEXT,metadata_json JSONB,updated_at TIMESTAMPTZ)");const q=await c.query("SELECT * FROM wtm_master_register ORDER BY updated_at DESC LIMIT 100");await c.end();return res.status(200).json({success:true,items:q.rows});}catch(e){return res.status(500).json({success:false,error:e.message});}});
app.get("/api/vault",guard,async(req,res)=>{try{if(!process.env.DATABASE_URL)return res.status(200).json({success:true,items:[]});const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("CREATE TABLE IF NOT EXISTS wtm_cloud_vault (id SERIAL PRIMARY KEY,archived_at TIMESTAMPTZ NOT NULL,reference TEXT NOT NULL,category TEXT,party TEXT,amount NUMERIC(14,2),sha256 TEXT NOT NULL,payload_json JSONB NOT NULL,pdf_meta_json JSONB NOT NULL,pain001_xml TEXT)");const r=await c.query("SELECT id,archived_at,reference,category,party,amount,sha256,pdf_meta_json FROM wtm_cloud_vault ORDER BY id DESC LIMIT 100");await c.end();return res.status(200).json({success:true,items:r.rows});}catch(e){return res.status(500).json({success:false,error:e.message});}});
app.post("/api/documents/ingest",guard,async(req,res)=>{try{const b=req.body||{};const buf=b.fileBase64?Buffer.from(b.fileBase64,"base64"):Buffer.from(b.rawText||"","utf8");return res.status(200).json(await ingestTerminalDocument({fileBuffer:buf,mimeType:b.mimeType||"application/pdf",fileName:b.fileName||"document.pdf",rawText:b.rawText||"",businessId:b.businessId||"WE-THE-MUSCLE-LLC",terminalDirection:b.terminalDirection||"INBOUND",intakeChannel:b.intakeChannel||"API",executeLive:Boolean(b.executeLive)}));}catch(e){return res.status(400).json({success:false,error:e.message});}});
app.get("/api/documents/:id/signed-preview",guard,async(req,res)=>{try{if(!process.env.DATABASE_URL)return res.status(404).json({success:false,error:"No DB"});const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();const q=await c.query("SELECT id,docType,poNumber,invoiceNumber,packageTrackingId,totalCents,matchStatus,createdAt FROM \"TerminalDocument\" WHERE id=$1",[req.params.id]);await c.end();return q.rows.length?res.status(200).json({success:true,expiresInSeconds:300,document:q.rows[0]}):res.status(404).json({success:false,error:"Not found"});}catch(e){return res.status(500).json({success:false,error:e.message});}});
app.get("/api/schema/status",guard,async(req,res)=>{try{return res.status(200).json(await initRelationalSchema());}catch(e){return res.status(500).json({success:false,error:e.message});}});
app.get("/api/ledger",guard,async(req,res)=>{try{if(!process.env.DATABASE_URL)return res.status(200).json({success:true,records:mem});const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();await c.query("CREATE TABLE IF NOT EXISTS wtm_portal_ledger (id TEXT PRIMARY KEY,ingested_at TIMESTAMPTZ,category TEXT,reference TEXT,po_number TEXT,party TEXT,terms TEXT,gross_amount NUMERIC,total_fees NUMERIC,net_capital NUMERIC)");const r=await c.query("SELECT * FROM wtm_portal_ledger ORDER BY ingested_at DESC LIMIT 100");await c.end();return res.status(200).json({success:true,records:r.rows.map(x=>({ingestedAt:new Date(x.ingested_at).toISOString(),category:x.category,reference:x.reference,poNumber:x.po_number,party:x.party,terms:x.terms,grossAmount:Number(x.gross_amount),totalFees:Number(x.total_fees),netCapital:Number(x.net_capital)}))})}catch(e){return res.status(500).json({success:false,error:e.message})}});app.get("/api/cron/daily-backup",async(req,res)=>{const sec=process.env.CRON_SECRET,tok=req.headers["x-cron-secret"]||req.query.secret;if(sec&&tok!==sec)return res.status(401).json({success:false,error:"Unauthorized cron"});try{let rows=mem;if(process.env.DATABASE_URL){const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();const r=await c.query("SELECT * FROM wtm_portal_ledger ORDER BY ingested_at DESC LIMIT 1000");await c.end();rows=r.rows.map(x=>({ingestedAt:new Date(x.ingested_at).toISOString(),category:x.category,reference:x.reference,poNumber:x.po_number,party:x.party,terms:x.terms,grossAmount:Number(x.gross_amount),totalFees:Number(x.total_fees),netCapital:Number(x.net_capital)}));}const tot=rows.reduce((a,r)=>({gross:a.gross+r.grossAmount,fees:a.fees+r.totalFees,net:a.net+r.netCapital,neg:a.neg+(r.grossAmount<0?r.grossAmount:0)}),{gross:0,fees:0,net:0,neg:0});const q=v=>`"${String(v??"").replace(/"/g,'""')}"`;const csv="Time,Type,Reference,PO,Party,Terms,Gross,Fees,NetCapital\n"+rows.map(r=>[r.ingestedAt,r.category,r.reference,r.poNumber,r.party,r.terms,r.grossAmount,r.totalFees,r.netCapital].map(q).join(",")).join("\n");let emailed=false;if(process.env.SMTP_HOST&&process.env.SMTP_USER&&process.env.SMTP_PASS){const nm=require("nodemailer"),tr=nm.createTransport({host:process.env.SMTP_HOST,port:Number(process.env.SMTP_PORT||587),secure:false,auth:{user:process.env.SMTP_USER,pass:process.env.SMTP_PASS}});await tr.sendMail({from:process.env.SMTP_USER,to:process.env.BACKUP_EMAIL||process.env.SMTP_USER,subject:"WTM Daily Ledger Backup - "+new Date().toISOString().slice(0,10),text:`Gross: ${tot.gross.toFixed(2)} | Fees: ${tot.fees.toFixed(2)} | Net Capital: ${tot.net.toFixed(2)}`,attachments:[{filename:"wtm-daily-backup.csv",content:csv}]});emailed=true;}return res.status(200).json({success:true,emailed,count:rows.length,totals:tot,csv});}catch(e){return res.status(500).json({success:false,error:e.message})}});app.get("/api/export-csv",guard,async(req,res)=>{try{let rows=mem;if(process.env.DATABASE_URL){const{Client}=require("pg"),c=new Client({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false}});await c.connect();const r=await c.query("SELECT * FROM wtm_portal_ledger ORDER BY ingested_at DESC LIMIT 1000");await c.end();rows=r.rows.map(x=>({ingestedAt:new Date(x.ingested_at).toISOString(),category:x.category,reference:x.reference,poNumber:x.po_number,party:x.party,terms:x.terms,grossAmount:Number(x.gross_amount),totalFees:Number(x.total_fees),netCapital:Number(x.net_capital)}));}const q=v=>`"${String(v??"").replace(/"/g,'""')}"`;res.setHeader("Content-Type","text/csv");res.setHeader("Content-Disposition","attachment; filename=wtm-ledger.csv");return res.send("Time,Type,Reference,PO,Party,Terms,Gross,Fees,NetCapital\n"+rows.map(r=>[r.ingestedAt,r.category,r.reference,r.poNumber,r.party,r.terms,r.grossAmount,r.totalFees,r.netCapital].map(q).join(",")).join("\n"));}catch(e){return res.status(500).json({success:false,error:e.message})}});const multer=require("multer"),upload=multer({storage:multer.memoryStorage(),limits:{fileSize:8*1024*1024}});app.post("/api/scan-sku",guard,upload.single("photo"),(req,res)=>require("./scanHandler").handleScanUpload(req,res,{handleWebRequest,saveRec}));mountSafetyRoutes(app,guard,{coupa_gateway:async(p,ik)=>{const r=await handleWebRequest(new Request(p.url,{method:p.method||"POST",headers:{"Content-Type":"application/json","x-idempotency-key":ik||"replay-"+Date.now()},body:p.method==="GET"?undefined:p.body}));return r.json()},stripe_settlement:async(p)=>{const st=require("stripe")(process.env.STRIPE_SECRET_KEY);return st.paymentIntents.create(p)}});setInterval(()=>runCoupaSync().catch(e=>console.error(e.message)),15*60*1000);
app.post("/api/tps/clients", guard, async (req, res) => {
  try {
    await tpsEngine.initTpsTables(pool);
    const c = tpsEngine.validateClientOnboarding(req.body || {});
    await pool.query(`
      INSERT INTO wtm_tps_clients (
        client_id, legal_name, nacha_company_name, nacha_company_id, ein,
        articles_verified, beneficial_owners, kyb_status, ofac_status,
        msa_signed, nacha_addendum_signed, sandbox_approved,
        settlement_routing, settlement_account,
        daily_exposure_cap, multiday_exposure_cap, monthly_volume_cap,
        return_fee_usd, unauthorized_return_fee_usd
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
      ON CONFLICT (client_id) DO UPDATE SET
        kyb_status = EXCLUDED.kyb_status,
        ofac_status = EXCLUDED.ofac_status,
        msa_signed = EXCLUDED.msa_signed,
        nacha_addendum_signed = EXCLUDED.nacha_addendum_signed,
        sandbox_approved = EXCLUDED.sandbox_approved,
        daily_exposure_cap = EXCLUDED.daily_exposure_cap,
        multiday_exposure_cap = EXCLUDED.multiday_exposure_cap,
        monthly_volume_cap = EXCLUDED.monthly_volume_cap
    `, [
      c.clientId, c.legalName, c.nachaCompanyName, c.nachaCompanyId, c.ein,
      c.articlesVerified, JSON.stringify(c.beneficialOwners), c.kybStatus, c.ofacStatus,
      c.msaSigned, c.nachaAddendumSigned, c.sandboxApproved,
      c.settlementRouting, c.settlementAccount,
      c.dailyExposureCap, c.multidayExposureCap, c.monthlyVolumeCap,
      c.returnFeeUsd, c.unauthorizedReturnFeeUsd
    ]);
    res.json({ success: true, client: c, cutoffStatus: tpsEngine.getEasternTimeInfo() });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/tps/evaluate-batch", guard, async (req, res) => {
  try {
    await tpsEngine.initTpsTables(pool);
    const { clientId, batchId, batchMode = "LIVE", secCode = "CCD", totalCredit = 0, totalDebit = 0, entryCount = 1, isNestedTps = false } = req.body || {};
    const cRes = await pool.query("SELECT * FROM wtm_tps_clients WHERE client_id = $1", [clientId]);
    if (!cRes.rows.length) return res.status(404).json({ error: "TPS_CLIENT_NOT_FOUND" });
    const client = cRes.rows[0];
    const rollRes = await pool.query(`
      SELECT
        COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '1 day' THEN total_credit + total_debit ELSE 0 END), 0) AS daily_total,
        COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '3 days' THEN total_credit + total_debit ELSE 0 END), 0) AS multiday_total,
        COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '30 days' THEN total_credit + total_debit ELSE 0 END), 0) AS monthly_total
      FROM wtm_tps_batches WHERE client_id = $1 AND status LIKE 'APPROVED%'
    `, [clientId]);
    const r = rollRes.rows[0];
    const evalRes = tpsEngine.evaluateBatchCompliance(client, { batchMode, secCode, totalCredit, totalDebit, isNestedTps }, {
      dailyTotal: r.daily_total, multidayTotal: r.multiday_total, monthlyTotal: r.monthly_total
    });
    const bId = batchId || `BATCH-${Date.now()}`;
    await pool.query(`
      INSERT INTO wtm_tps_batches (batch_id, client_id, batch_mode, sec_code, total_debit, total_credit, entry_count, settlement_window, status, hold_reason)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    `, [bId, clientId, batchMode, secCode, totalDebit, totalCredit, entryCount, evalRes.cutoff?.windowType || "HELD", evalRes.status, evalRes.holdReason]);
    res.json({ batchId: bId, ...evalRes });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});


app.post("/api/tps/map-erp", guard, (req, res) => {
  try {
    const { erpRecords = [], fieldMap = {}, defaultDirection = "CREDIT" } = req.body || {};
    if (!Array.isArray(erpRecords) || !erpRecords.length) {
      return res.status(400).json({ error: "ERP_RECORDS_REQUIRED" });
    }
    const entries = erpRecords.map((row, idx) => {
      const routing = String(row[fieldMap.routing || "routingNumber"] || row.routing || "").replace(/\D/g, "").padStart(9, "0");
      const account = String(row[fieldMap.account || "accountNumber"] || row.account || "").trim();
      const amount = Number(row[fieldMap.amount || "amount"] ?? 0);
      const receiverName = String(row[fieldMap.name || "vendorName"] || row.customerName || row.name || `COUNTERPARTY_${idx + 1}`).trim();
      const receiverId = String(row[fieldMap.reference || "invoiceNumber"] || row.id || `INV-${idx + 1}`).trim();
      const dir = String(row[fieldMap.direction || "direction"] || defaultDirection).toUpperCase();
      if (routing.length !== 9 || !account) {
        throw new Error(`ERP_ROW_${idx + 1}_INVALID: Valid 9-digit routing and account number required.`);
      }
      return { routing, account, amount, receiverName, receiverId, isDebit: dir === "DEBIT" };
    });
    res.json({ success: true, mappedCount: entries.length, entries });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/tps/generate-nacha", guard, async (req, res) => {
  try {
    await tpsEngine.initTpsTables(pool);
    const {
      clientId,
      batchMode = "PRENOTE_000",
      secCode = "CCD",
      pain001Xml,
      entries: rawEntries = [],
      companyEntryDescription = "SETTLEMENT",
      fileIdModifier = "A"
    } = req.body || {};

    const cRes = await pool.query("SELECT * FROM wtm_tps_clients WHERE client_id = $1", [clientId]);
    if (!cRes.rows.length) return res.status(404).json({ error: "TPS_CLIENT_NOT_FOUND" });
    const client = cRes.rows[0];

    let parsedEntries = pain001Xml ? nachaTranslator.parsePain001Entries(pain001Xml) : [...rawEntries];
    if (!parsedEntries.length) {
      parsedEntries = [{
        routing: client.settlement_routing,
        account: client.settlement_account,
        amount: batchMode === "TEST_001" ? 0.01 : 0.00,
        receiverName: client.legal_name,
        receiverId: batchMode === "TEST_001" ? "TEST001" : "PRENOTE000",
        prenote: batchMode === "PRENOTE_000",
        isDebit: false
      }];
    } else if (batchMode === "PRENOTE_000") {
      parsedEntries = parsedEntries.map(e => ({ ...e, amount: 0.00, prenote: true }));
    } else if (batchMode === "TEST_001") {
      parsedEntries = parsedEntries.map(e => ({ ...e, amount: 0.01, prenote: false }));
    }

    const totalCredit = parsedEntries.filter(e => !e.isDebit).reduce((acc, e) => acc + Number(e.amount || 0), 0);
    const totalDebit = parsedEntries.filter(e => e.isDebit).reduce((acc, e) => acc + Number(e.amount || 0), 0);

    const rollRes = await pool.query(`
      SELECT
        COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '1 day' THEN total_credit + total_debit ELSE 0 END), 0) AS daily_total,
        COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '3 days' THEN total_credit + total_debit ELSE 0 END), 0) AS multiday_total,
        COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '30 days' THEN total_credit + total_debit ELSE 0 END), 0) AS monthly_total
      FROM wtm_tps_batches WHERE client_id = $1 AND status LIKE 'APPROVED%'
    `, [clientId]);
    const r = rollRes.rows[0];

    const compliance = tpsEngine.evaluateBatchCompliance(client, { batchMode, secCode, totalCredit, totalDebit }, {
      dailyTotal: r.daily_total, multidayTotal: r.multiday_total, monthlyTotal: r.monthly_total
    });

    const bId = `NACHA-${client.nacha_company_id}-${Date.now()}`;
    await pool.query(`
      INSERT INTO wtm_tps_batches (batch_id, client_id, batch_mode, sec_code, total_debit, total_credit, entry_count, settlement_window, status, hold_reason)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    `, [bId, clientId, batchMode, secCode, totalDebit, totalCredit, parsedEntries.length, compliance.cutoff?.windowType || "HELD", compliance.status, compliance.holdReason]);

    if (!compliance.approved) {
      return res.status(403).json({ batchId: bId, ...compliance });
    }

    const nacha = nachaTranslator.buildNachaTpsFile({
      clientCompanyName: client.nacha_company_name,
      clientCompanyId: client.nacha_company_id,
      secCode,
      companyEntryDescription,
      fileIdModifier,
      entries: parsedEntries
    });

    res.json({ success: true, batchId: bId, compliance, nacha });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.listen(PORT,HOST,()=>console.log("WTM Unified Gateway on "+HOST+":"+PORT));