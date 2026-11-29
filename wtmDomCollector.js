(async function(){
  const API = "https://onrender.com";
  const KEY = prompt("Enter WTM API Key (wtm_...):", localStorage.getItem("wtm_api_key") || "");
  if (!KEY) return;
  localStorage.setItem("wtm_api_key", KEY);
  const txt = document.body.innerText || "";
  const vin = (txt.match(/\b[A-HJ-NPR-Z0-9]{17}\b/) || [])[0] || "";
  const parcelId = (txt.match(/(?:APN|Parcel|Tax\s*ID)[:\s#]*([0-9A-Z-]{6,25})/i) || [])[1] || "";
  const color = (txt.match(/(?:Exterior\s*Color|Color)[:\s]*([A-Za-z0-9\s-]{3,25})/i) || [])[1]?.trim() || "";
  const items = [...document.querySelectorAll(".cart-item,[data-cart-item],[class*='cart-item'],[class*='line-item'],tr")].map(el => {
    const t = el.innerText || "";
    const p = (t.match(/\$\s*([0-9,]+\.[0-9]{2})/) || [])[1];
    if (!p) return null;
    const sku = el.dataset?.sku || (t.match(/(?:SKU|Item|Part|Model|UPC|Barcode)[:\s#]*([A-Z0-9-]{4,24})/i) || [])[1] || "";
    const qty = Number((el.querySelector("input[type='number']")?.value || (t.match(/(?:Qty|Quantity)[:\s]*(\d+)/i) || [])[1] || 1));
    const name = (el.querySelector("a,h2,h3,h4,[class*='title'],[class*='name']")?.innerText || t.split("\n")[0]).trim().slice(0, 80);
    return { sku, name, qty, price: parseFloat(p.replace(/,/g, "")) };
  }).filter(Boolean);
  const pagePrice = parseFloat(((txt.match(/(?:Total|Price|Amount)[:\s]*\$\s*([0-9,]+\.[0-9]{2})/i) || [])[1] || "0").replace(/,/g, ""));
  const assetType = vin ? "VEHICLE" : parcelId ? "REAL_ESTATE" : "RETAIL";
  const payload = { assetType, merchant: location.hostname, name: document.title.slice(0, 80), vin, parcelId, color, items, total: items.length ? undefined : pagePrice };
  const r = await fetch(API, { method: "POST", headers: { "Content-Type": "application/json", "x-api-key": KEY }, body: JSON.stringify(payload) });
  alert("WTM DOM Ingest: " + JSON.stringify(await r.json()));
})();
