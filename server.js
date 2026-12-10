const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { createMollieClient } = require("@mollie/api-client");
 
const app = express();
 
const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || "https://nanocrane-server-production.up.railway.app";
 
// Stel deze in bij Railway -> Variables:
//   MOLLIE_API_KEY  (test_... of live_...)
//   MUNT_TOKEN      (een lang willekeurig wachtwoord, zelfde als in de ESP32-sketch)
//   DATA_DIR        (map op het Railway-volume, bijv. /data)
const MUNT_TOKEN = process.env.MUNT_TOKEN;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "state.json");
 
const mollieClient = createMollieClient({
  apiKey: process.env.MOLLIE_API_KEY
});
 
if (!MUNT_TOKEN) {
  console.log("WAARSCHUWING: MUNT_TOKEN is niet ingesteld, /munt is niet beveiligd!");
}
if (!process.env.DATA_DIR) {
  console.log("WAARSCHUWING: DATA_DIR is niet ingesteld. Zonder Railway-volume gaan munten verloren bij een nieuwe deploy.");
}
 
 
// ---------------------------------------------------------------------------
// Opslag: alles wat een herstart moet overleven staat in één JSON-bestand.
// ---------------------------------------------------------------------------
 
const MAX_VERWERKT = 5000;                     // genoeg om dubbele webhooks te herkennen
const BESTELLING_BEWAARTIJD = 48 * 3600 * 1000; // 48 uur
 
let state = {
  muntenKlaar: 0,  // betaalde spellen die nog niet naar de machine zijn gestuurd
  verwerkt: [],    // Mollie payment-id's die al geteld zijn
  bestellingen: {} // eigen code -> { paymentId, gemaakt }
};
 
function laadState() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    state.muntenKlaar = Number.isInteger(data.muntenKlaar) && data.muntenKlaar > 0 ? data.muntenKlaar : 0;
    state.verwerkt = Array.isArray(data.verwerkt) ? data.verwerkt : [];
    state.bestellingen = data.bestellingen && typeof data.bestellingen === "object" ? data.bestellingen : {};
    console.log("Opslag geladen:", state.muntenKlaar, "munten klaar,", state.verwerkt.length, "betalingen verwerkt");
  } catch (error) {
    if (error.code === "ENOENT") {
      console.log("Nog geen opslagbestand, ik begin met een lege stand.");
    } else {
      console.log("Opslagbestand kon niet gelezen worden:", error.message);
    }
  }
}
 
function bewaarState() {
  // Oude bestellingen en een te lange lijst opruimen
  const grens = Date.now() - BESTELLING_BEWAARTIJD;
  for (const [code, b] of Object.entries(state.bestellingen)) {
    if (b.gemaakt < grens) delete state.bestellingen[code];
  }
  if (state.verwerkt.length > MAX_VERWERKT) {
    state.verwerkt = state.verwerkt.slice(-MAX_VERWERKT);
  }
 
  // Eerst naar een tijdelijk bestand, dan hernoemen: zo is het bestand nooit half geschreven
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = STATE_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE_FILE);
}
 
laadState();
 
// Telt een betaalde betaling precies één keer, hoe vaak je dit ook aanroept.
function verwerkBetaling(payment) {
  if (payment.status !== "paid") return false;
  if (state.verwerkt.includes(payment.id)) {
    console.log("Betaling al verwerkt:", payment.id);
    return false;
  }
  state.verwerkt.push(payment.id);
  state.muntenKlaar++;
  bewaarState();
  console.log("Betaling goedgekeurd, wachtende munten:", state.muntenKlaar);
  return true;
}
 
 
// ---------------------------------------------------------------------------
// Feestelijke pagina's
// ---------------------------------------------------------------------------
 
const RAY_KLEUREN = ["#ff2d6f", "#ff8a1f", "#a8d400", "#14d36b", "#12b5c9", "#1f5bff", "#8a2cff", "#e52bd8"];
const DONKER = "#0a0f2c";
 
// Regenboog-zonnestralen met donkere banen ertussen
const stralen = (() => {
  const delen = [];
  const n = 24;
  const stap = 360 / n;
  for (let i = 0; i < n; i++) {
    const begin = i * stap;
    const kleur = RAY_KLEUREN[i % RAY_KLEUREN.length];
    delen.push(`${kleur} ${begin}deg ${begin + stap * 0.62}deg`);
    delen.push(`${DONKER} ${begin + stap * 0.62}deg ${begin + stap}deg`);
  }
  return `conic-gradient(from 0deg, ${delen.join(", ")})`;
})();
 
function sterretjes(aantal) {
  const kleuren = ["#ffffff", "#ffffff", "#ffe066", "#7dffb3", "#ff8ae2"];
  let html = "";
  for (let i = 0; i < aantal; i++) {
    const x = (i * 37 + 11) % 100;
    const y = (i * 61 + 7) % 100;
    const grootte = 10 + ((i * 7) % 16);
    const vertraging = ((i * 0.37) % 3).toFixed(2);
    const kleur = kleuren[i % kleuren.length];
    html += `<span class="ster" style="left:${x}%;top:${y}%;width:${grootte}px;height:${grootte}px;animation-delay:${vertraging}s;--k:${kleur}"></span>`;
  }
  return html;
}
 
function confetti(aantal) {
  let html = "";
  for (let i = 0; i < aantal; i++) {
    const x = (i * 53 + 5) % 100;
    const kleur = RAY_KLEUREN[i % RAY_KLEUREN.length];
    const duur = (3 + ((i * 0.71) % 3)).toFixed(2);
    const vertraging = ((i * 0.29) % 4).toFixed(2);
    const draai = (i * 47) % 360;
    html += `<i class="snipper" style="left:${x}%;background:${kleur};animation-duration:${duur}s;animation-delay:-${vertraging}s;--r:${draai}deg"></i>`;
  }
  return html;
}
 
const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%}
body{
  font-family:"Arial Rounded MT Bold","Nunito","Baloo 2","Fredoka","Segoe UI Rounded",ui-rounded,"SF Pro Rounded",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  color:#10213a;background:${DONKER};overflow-x:hidden;min-height:100svh;
  -webkit-tap-highlight-color:transparent;
}
.stralen{position:fixed;inset:-60vmax;z-index:0;background:${stralen};animation:draai 60s linear infinite}
.stralen::after{content:"";position:absolute;inset:0;background:radial-gradient(circle at center,rgba(10,15,44,0) 0,rgba(10,15,44,.15) 25%,rgba(10,15,44,.55) 55%)}
@keyframes draai{to{transform:rotate(360deg)}}
.sterren{position:fixed;inset:0;z-index:1;pointer-events:none}
.ster{position:absolute;background:var(--k);opacity:0;animation:twinkel 3s ease-in-out infinite;
  clip-path:polygon(50% 0,60% 40%,100% 50%,60% 60%,50% 100%,40% 60%,0 50%,40% 40%)}
@keyframes twinkel{0%,100%{opacity:0;transform:scale(.3) rotate(0)}50%{opacity:1;transform:scale(1) rotate(45deg)}}
.snipper{position:fixed;top:-20px;width:10px;height:16px;border-radius:3px;z-index:1;border:2px solid ${DONKER};
  animation:val linear infinite;pointer-events:none}
@keyframes val{0%{transform:translateY(-5vh) rotate(var(--r))}100%{transform:translateY(110vh) rotate(calc(var(--r) + 720deg))}}
main{position:relative;z-index:2;min-height:100svh;max-width:520px;margin:0 auto;
  padding:max(28px,env(safe-area-inset-top)) 20px max(28px,env(safe-area-inset-bottom));
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:22px;text-align:center}
.titel{font-size:clamp(44px,13vw,72px);line-height:1;font-weight:900;color:#fff;letter-spacing:.5px;
  -webkit-text-stroke:3px ${DONKER};paint-order:stroke fill;
  text-shadow:0 5px 0 ${DONKER},0 8px 18px rgba(0,0,0,.45);animation:wiebel 2.4s ease-in-out infinite}
.titel.klein{font-size:clamp(36px,10vw,56px)}
@keyframes wiebel{0%,100%{transform:rotate(-3deg) scale(1)}50%{transform:rotate(3deg) scale(1.05)}}
.bel{display:flex;flex-direction:column;align-items:center;justify-content:center;border-radius:50%;
  border:6px solid ${DONKER};box-shadow:0 8px 0 ${DONKER},0 14px 30px rgba(0,0,0,.4);color:${DONKER};font-weight:900;text-decoration:none}
.knop{display:inline-flex;align-items:center;justify-content:center;gap:10px;min-height:68px;padding:14px 34px;
  border-radius:999px;border:5px solid ${DONKER};box-shadow:0 7px 0 ${DONKER};font-size:clamp(22px,6.5vw,30px);font-weight:900;
  text-decoration:none;color:${DONKER};background:#06d6a0;transition:transform .08s,box-shadow .08s;font-family:inherit;cursor:pointer}
.knop:active{transform:translateY(6px);box-shadow:0 1px 0 ${DONKER}}
.knop.wit{background:#fff}
.knop.geel{background:#ffd166}
.groot{width:min(78vw,300px);height:min(78vw,300px);background:#06d6a0;font-size:clamp(46px,14vw,66px);line-height:.95;animation:pomp 1.6s ease-in-out infinite}
.groot small{display:block;font-size:17px;font-weight:700;margin-top:10px;opacity:.75}
@keyframes pomp{0%,100%{transform:scale(1)}50%{transform:scale(1.06)}}
.kaart{width:100%;background:#fff;border:5px solid ${DONKER};border-radius:34px;box-shadow:0 8px 0 ${DONKER};padding:22px 22px 24px}
.kaart h2{font-size:clamp(24px,7vw,32px);font-weight:900;line-height:1.1;margin-bottom:8px}
.kaart p{font-size:18px;font-weight:700;color:#425170;line-height:1.35}
.hartjes{font-size:22px;letter-spacing:2px;margin:6px 0 2px}
.knoppen{display:flex;flex-direction:column;gap:16px;width:100%;align-items:stretch}
.prijs{position:absolute;top:-14px;right:-18px;background:#ffd166;border:5px solid ${DONKER};border-radius:999px;
  padding:6px 14px;font-size:22px;font-weight:900;transform:rotate(12deg);box-shadow:0 4px 0 ${DONKER}}
.kraan{width:min(80vw,320px);height:auto;overflow:hidden;filter:drop-shadow(0 10px 18px rgba(0,0,0,.45))}
.spinner{width:56px;height:56px;border-radius:50%;border:8px solid #e6ebf5;border-top-color:#06d6a0;margin:6px auto 14px;animation:draai 1s linear infinite}
.klein-tekst{font-size:14px;color:#fff;opacity:.85;font-weight:700;text-shadow:0 2px 0 ${DONKER}}
.klein-tekst a{color:#fff}
 
/* Kraan-animatie (succespagina): zakken, grijpen, ophijsen */
.zakker{animation:zak 5s ease-in-out infinite}
.arm-l{animation:arm-l 5s ease-in-out infinite}
.arm-r{animation:arm-r 5s ease-in-out infinite}
.knuffel{animation:hijs 5s ease-in-out infinite}
.rail-wagen{animation:wagen 5s ease-in-out infinite}
@keyframes zak{0%,8%{transform:translateY(0)}38%,52%{transform:translateY(128px)}82%,100%{transform:translateY(0)}}
@keyframes arm-l{0%,6%{transform:rotate(0)}14%,40%{transform:rotate(28deg)}50%,92%{transform:rotate(12deg)}100%{transform:rotate(0)}}
@keyframes arm-r{0%,6%{transform:rotate(0)}14%,40%{transform:rotate(-28deg)}50%,92%{transform:rotate(-12deg)}100%{transform:rotate(0)}}
@keyframes hijs{0%,52%{transform:translateY(0);opacity:1}82%{transform:translateY(-128px);opacity:1}
  90%{transform:translateY(-128px) scale(1.15);opacity:1}95%{transform:translateY(-128px) scale(.2);opacity:0}96%{transform:translateY(0);opacity:0}100%{opacity:1}}
@keyframes wagen{0%,100%{transform:translateX(0)}4%{transform:translateX(-6px)}8%{transform:translateX(0)}}
.knuffel-bob{animation:bob 1.2s ease-in-out infinite}
@keyframes bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-4px)}}
 
/* Lege, wiebelende grijper (mislukt- en wachtpagina) */
.slinger{animation:slinger 2.2s ease-in-out infinite}
@keyframes slinger{0%,100%{transform:rotate(-12deg)}50%{transform:rotate(12deg)}}
 
@media (prefers-reduced-motion:reduce){*{animation-duration:0s!important;animation-iteration-count:1!important}}
`;
 
// Grijper: hub met twee armen. Wordt in meerdere tekeningen hergebruikt.
function grijper() {
  return `
    <g>
      <rect x="-26" y="-10" width="52" height="30" rx="12" fill="#ffd166" stroke="${DONKER}" stroke-width="5"/>
      <circle cx="-10" cy="5" r="4" fill="${DONKER}"/>
      <circle cx="10" cy="5" r="4" fill="${DONKER}"/>
      <g transform="translate(-16 18)"><g class="arm-l">
        <path d="M0 0 C -14 14 -26 34 -20 58 C -18 66 -8 70 -2 64" fill="none" stroke="${DONKER}" stroke-width="15" stroke-linecap="round"/>
        <path d="M0 0 C -14 14 -26 34 -20 58 C -18 66 -8 70 -2 64" fill="none" stroke="#c9d3e6" stroke-width="7" stroke-linecap="round"/>
      </g></g>
      <g transform="translate(16 18)"><g class="arm-r">
        <path d="M0 0 C 14 14 26 34 20 58 C 18 66 8 70 2 64" fill="none" stroke="${DONKER}" stroke-width="15" stroke-linecap="round"/>
        <path d="M0 0 C 14 14 26 34 20 58 C 18 66 8 70 2 64" fill="none" stroke="#c9d3e6" stroke-width="7" stroke-linecap="round"/>
      </g></g>
      <circle cx="0" cy="-10" r="9" fill="#ff5d8f" stroke="${DONKER}" stroke-width="5"/>
    </g>`;
}
 
function kraanSvg() {
  return `
  <svg class="kraan" viewBox="0 0 300 380" role="img" aria-label="Een grijper van een kraan zakt naar beneden en pakt een knuffel">
    <!-- Knuffel op de bodem -->
    <g class="knuffel" style="transform-origin:150px 300px">
      <g class="knuffel-bob">
        <circle cx="122" cy="262" r="16" fill="#ff8ae2" stroke="${DONKER}" stroke-width="5"/>
        <circle cx="178" cy="262" r="16" fill="#ff8ae2" stroke="${DONKER}" stroke-width="5"/>
        <circle cx="150" cy="300" r="44" fill="#ff8ae2" stroke="${DONKER}" stroke-width="6"/>
        <ellipse cx="150" cy="312" rx="20" ry="14" fill="#ffd1f2"/>
        <circle cx="134" cy="292" r="6" fill="${DONKER}"/><circle cx="166" cy="292" r="6" fill="${DONKER}"/>
        <circle cx="136" cy="290" r="2" fill="#fff"/><circle cx="168" cy="290" r="2" fill="#fff"/>
        <path d="M140 314 Q150 324 160 314" fill="none" stroke="${DONKER}" stroke-width="4" stroke-linecap="round"/>
        <circle cx="122" cy="308" r="6" fill="#ff5d8f" opacity=".6"/><circle cx="178" cy="308" r="6" fill="#ff5d8f" opacity=".6"/>
      </g>
    </g>
 
    <!-- Kabel + grijper die zakken (afgeknipt onder de rail) -->
    <clipPath id="onderRail"><rect x="0" y="27" width="300" height="400"/></clipPath>
    <g clip-path="url(#onderRail)"><g class="zakker">
      <rect x="146" y="-130" width="8" height="214" rx="4" fill="${DONKER}"/>
      <rect x="148" y="-130" width="4" height="214" fill="#9aa7c2"/>
      <g transform="translate(150 94)">${grijper()}</g>
    </g></g>
 
    <!-- Rail en wagentje bovenaan (ligt over de kabel heen) -->
    <rect x="10" y="14" width="280" height="26" rx="13" fill="#06d6a0" stroke="${DONKER}" stroke-width="6"/>
    <g fill="${DONKER}"><circle cx="40" cy="27" r="4"/><circle cx="80" cy="27" r="4"/><circle cx="220" cy="27" r="4"/><circle cx="260" cy="27" r="4"/></g>
    <g class="rail-wagen">
      <rect x="118" y="30" width="64" height="34" rx="12" fill="#fff" stroke="${DONKER}" stroke-width="6"/>
      <circle cx="136" cy="47" r="5" fill="#ff2d6f"/><circle cx="150" cy="47" r="5" fill="#ffd166"/><circle cx="164" cy="47" r="5" fill="#14d36b"/>
    </g>
  </svg>`;
}
 
function legeGrijperSvg() {
  return `
  <svg class="kraan" viewBox="0 0 300 250" style="width:min(60vw,230px)" role="img" aria-label="Een lege grijper die heen en weer slingert">
    <g class="slinger" style="transform-origin:150px 40px">
      <rect x="146" y="30" width="8" height="120" rx="4" fill="${DONKER}"/>
      <rect x="148" y="30" width="4" height="120" fill="#9aa7c2"/>
      <g transform="translate(150 160)">${grijper()}</g>
    </g>
    <rect x="10" y="14" width="280" height="26" rx="13" fill="#fff" stroke="${DONKER}" stroke-width="6"/>
  </svg>`;
}
 
function pagina({ titel, inhoud, extraHead = "", feest = false }) {
  return `<!DOCTYPE html>
<html lang="nl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="${DONKER}">
<title>${titel} · Nanocrane</title>
${extraHead}
<style>${CSS}</style>
</head>
<body>
<div class="stralen" aria-hidden="true"></div>
<div class="sterren" aria-hidden="true">${sterretjes(22)}${feest ? confetti(36) : ""}</div>
<main>
${inhoud}
</main>
</body>
</html>`;
}
 
function startPagina() {
  return pagina({
    titel: "Speel!",
    inhoud: `
      <h1 class="titel">Nanocrane!</h1>
      <div style="position:relative">
        <a class="bel groot" href="/betalen">Speel!<small>tik om te betalen</small></a>
        <span class="prijs">€2</span>
      </div>
      <div class="kaart">
        <h2>Grijp je prijs!</h2>
        <p>Betaal met je telefoon en de kraan komt meteen tot leven.</p>
      </div>`
  });
}
 
function succesPagina() {
  return pagina({
    titel: "Succes!",
    feest: true,
    inhoud: `
      <h1 class="titel">Succes!</h1>
      ${kraanSvg()}
      <div class="kaart">
        <div class="hartjes">🧡💖❤️</div>
        <h2>Betaald, de kraan staat klaar!</h2>
        <p>Loop naar de Nanocrane en grijp je prijs. Veel plezier!</p>
      </div>
      <div class="knoppen">
        <a class="knop wit" href="/betalen">Nog een keer spelen</a>
      </div>`
  });
}
 
function wachtPagina(code, poging) {
  const volgende = `/betaald?code=${encodeURIComponent(code)}&poging=${poging + 1}`;
  return pagina({
    titel: "Even geduld",
    extraHead: `<meta http-equiv="refresh" content="3;url=${volgende}">`,
    inhoud: `
      <h1 class="titel klein">Even geduld…</h1>
      ${legeGrijperSvg()}
      <div class="kaart">
        <div class="spinner" aria-hidden="true"></div>
        <h2>We wachten op je bank</h2>
        <p>Zodra je betaling binnen is, springt deze pagina vanzelf op groen. Niet weggaan!</p>
      </div>
      <p class="klein-tekst">Duurt het lang? <a href="${volgende}">Tik hier om opnieuw te kijken</a></p>`
  });
}
 
const MISLUKT_TEKSTEN = {
  canceled: ["Geannuleerd", "Je hebt de betaling afgebroken. Geen zorgen, er is niets afgeschreven."],
  expired: ["Te laat!", "De betaling is verlopen omdat het te lang duurde. Er is niets afgeschreven."],
  failed: ["Dat ging mis", "De betaling is niet gelukt. Er is niets afgeschreven."],
  traag: ["Geen bevestiging", "We hebben nog geen bevestiging van je bank gekregen. Is er toch geld afgeschreven? Dan start de kraan alsnog zodra de betaling binnenkomt."],
  onbekend: ["Niet gevonden", "We konden deze betaling niet terugvinden. Probeer het gerust opnieuw."],
  fout: ["Oeps, storing", "Er ging iets mis bij het starten van de betaling. Probeer het zo nog een keer."]
};
 
function misluktPagina(reden) {
  const [kop, uitleg] = MISLUKT_TEKSTEN[reden] || MISLUKT_TEKSTEN.failed;
  return pagina({
    titel: "Betaling niet gelukt",
    inhoud: `
      <h1 class="titel">Oeps!</h1>
      ${legeGrijperSvg()}
      <div class="kaart">
        <div class="hartjes">💔</div>
        <h2>${kop}</h2>
        <p>${uitleg}</p>
      </div>
      <div class="knoppen">
        <a class="knop" href="/betalen">Probeer opnieuw</a>
        <a class="knop wit" href="/">Terug naar start</a>
      </div>`
  });
}
 
function stuurPagina(res, html, status = 200) {
  res.status(status).set("Cache-Control", "no-store").type("html").send(html);
}
 
 
// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
 
// Startpagina
app.get("/", (req, res) => {
  stuurPagina(res, startPagina());
});
 
 
// Maak een betaling (hier wijst de QR-code naartoe)
app.get("/betalen", async (req, res) => {
  try {
    // Eigen code in de terugkeer-URL, zodat we op /betaald weten welke betaling het was
    const code = crypto.randomBytes(12).toString("hex");
 
    const payment = await mollieClient.payments.create({
      amount: {
        currency: "EUR",
        value: "2.00"
      },
      description: "Nanocrane spel",
      redirectUrl: BASE_URL + "/betaald?code=" + code,
      webhookUrl: BASE_URL + "/webhook",
      metadata: { code }
    });
 
    state.bestellingen[code] = { paymentId: payment.id, gemaakt: Date.now() };
    bewaarState();
 
    res.redirect(payment.getCheckoutUrl());
  } catch (error) {
    console.log(error);
    stuurPagina(res, misluktPagina("fout"), 500);
  }
});
 
 
// Pagina na betaling: vraag de echte status op bij Mollie
const MAX_POGINGEN = 40; // 40 x 3 seconden = 2 minuten wachten
 
app.get("/betaald", async (req, res) => {
  const code = String(req.query.code || "");
  const poging = Math.max(0, parseInt(req.query.poging, 10) || 0);
  const bestelling = /^[a-f0-9]{24}$/.test(code) ? state.bestellingen[code] : null;
 
  if (!bestelling) {
    return stuurPagina(res, misluktPagina("onbekend"), 404);
  }
 
  try {
    const payment = await mollieClient.payments.get(bestelling.paymentId);
 
    if (payment.status === "paid") {
      // Komt de webhook later (of nooit), dan tellen we hem hier al. Dubbel tellen kan niet.
      verwerkBetaling(payment);
      return stuurPagina(res, succesPagina());
    }
 
    if (["open", "pending", "authorized"].includes(payment.status)) {
      if (poging >= MAX_POGINGEN) return stuurPagina(res, misluktPagina("traag"));
      return stuurPagina(res, wachtPagina(code, poging));
    }
 
    // canceled, expired, failed
    return stuurPagina(res, misluktPagina(payment.status));
  } catch (error) {
    console.log(error);
    // Bij een storing gewoon even wachten en opnieuw proberen
    if (poging >= MAX_POGINGEN) return stuurPagina(res, misluktPagina("fout"), 500);
    return stuurPagina(res, wachtPagina(code, poging));
  }
});
 
 
// Mollie meldt hier de betaling
app.post("/webhook", express.urlencoded({ extended: true }), async (req, res) => {
  try {
    const paymentId = req.body.id;
    console.log("Webhook ontvangen:", paymentId);
 
    // Altijd opnieuw bij Mollie opvragen, nooit op de webhook zelf vertrouwen
    const payment = await mollieClient.payments.get(paymentId);
 
    if (payment.status === "paid") {
      verwerkBetaling(payment);
    } else {
      console.log("Betaling niet betaald:", payment.status);
    }
 
    res.send("OK");
  } catch (error) {
    console.log(error);
    res.status(500).send("Fout");
  }
});
 
 
// ESP32 controleert hier: /munt?key=JOUW_TOKEN
app.get("/munt", (req, res) => {
  if (MUNT_TOKEN && req.query.key !== MUNT_TOKEN) {
    return res.status(403).send("NEE");
  }
 
  if (state.muntenKlaar > 0) {
    state.muntenKlaar--;
    bewaarState();
    console.log("Munt doorgegeven aan ESP32, nog wachtend:", state.muntenKlaar);
    res.send("JA");
  } else {
    res.send("NEE");
  }
});
 
 
app.listen(PORT, () => {
  console.log("Server gestart op poort " + PORT);
});
 
