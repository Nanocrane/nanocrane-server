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

// Actie voor het goede doel (3FM Serious Request, Brandwonden Stichting).
//   ACTIE=uit          zet de gewone Nanocrane-succespagina terug
//   ACTIE_DOEL         streefbedrag in euro (standaard 250)
//   ACTIE_PER_SPEL     deel van elk spel voor het goede doel (standaard het hele bedrag)
const ACTIE_AAN = (process.env.ACTIE || "aan") !== "uit";
const ACTIE_DOEL = Number(process.env.ACTIE_DOEL) || 250;
const SPEL_PRIJS = Number(process.env.SPEL_PRIJS) || 10;
const ACTIE_PER_SPEL = Number(process.env.ACTIE_PER_SPEL) || SPEL_PRIJS;
const OUD_PER_SPEL = 1.5; // wat een spel opbracht voor het goede doel toen de prijs nog €2 was

// Prijs van een spel. SPEL_PRIJS in Railway past hem aan (standaard 10.00).
const PAKKETTEN = {
  "1": { spellen: 1, prijs: SPEL_PRIJS, goedDoel: ACTIE_PER_SPEL, naam: "Nanocrane spel" }
};
const prijsTekst = b => "€" + (Number.isInteger(b) ? String(b) : b.toFixed(2).replace(".", ","));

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
  bestellingen: {}, // eigen code -> { paymentId, gemaakt, soort }
  actie: { spellen: 0, donatieCenten: 0, goedDoelCenten: 0 } // teller voor het goede doel
};

function laadState() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    state.muntenKlaar = Number.isInteger(data.muntenKlaar) && data.muntenKlaar > 0 ? data.muntenKlaar : 0;
    state.verwerkt = Array.isArray(data.verwerkt) ? data.verwerkt : [];
    state.bestellingen = data.bestellingen && typeof data.bestellingen === "object" ? data.bestellingen : {};
    const a = data.actie || {};
    state.actie = {
      spellen: Number.isInteger(a.spellen) && a.spellen > 0 ? a.spellen : 0,
      donatieCenten: Number.isInteger(a.donatieCenten) && a.donatieCenten > 0 ? a.donatieCenten : 0
    };
    // Oudere opslag had alleen het aantal spellen; reken dat om naar centen voor het goede doel
    state.actie.goedDoelCenten = Number.isInteger(a.goedDoelCenten) && a.goedDoelCenten >= 0
      ? a.goedDoelCenten
      : Math.round(state.actie.spellen * OUD_PER_SPEL * 100);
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
  if (payment.metadata && payment.metadata.soort === "donatie") {
    // Extra donatie: telt mee voor het goede doel, maar geeft geen spel
    state.actie.donatieCenten += Math.round(parseFloat(payment.amount.value) * 100);
    bewaarState();
    console.log("Extra donatie ontvangen, totaal opgehaald:", opgehaald());
    return true;
  }
  const pakket = pakketVan(payment);
  state.muntenKlaar += pakket.spellen;
  state.actie.spellen += pakket.spellen;
  state.actie.goedDoelCenten += Math.round(pakket.goedDoel * 100);
  bewaarState();
  console.log("Betaling goedgekeurd, wachtende munten:", state.muntenKlaar, "opgehaald:", opgehaald());
  return true;
}

// Welk pakket hoort bij een betaling (oude betalingen zonder pakket zijn een los spel)
function pakketVan(payment) {
  const id = payment && payment.metadata && String(payment.metadata.pakket || "1");
  return PAKKETTEN[id] || PAKKETTEN["1"];
}

// Totaal opgehaald voor het goede doel, in euro
function opgehaald() {
  return Math.round(state.actie.goedDoelCenten + state.actie.donatieCenten) / 100;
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
        <span class="prijs">${prijsTekst(PAKKETTEN["1"].prijs)}</span>
      </div>
      <div class="kaart">
        <h2>Grijp je prijs!</h2>
        <p>Betaal met je telefoon en de kraan komt meteen tot leven.</p>
      </div>`
  });
}

// Succespagina: gele knijperbak zakt aan een touwtje, laat de knop "Speel nog een keer" vallen en bungelt
const SUCCES_HTML = `<!DOCTYPE html>
<html lang="nl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Klaar, grijpen maar! · Nanocrane</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo+Black&display=swap" rel="stylesheet">
<style>
/* VOICE feestelijk maar volwassen; IDEA een echte knijperbak die je knop aflevert;
   PICTURE gele hydraulische bak aan een touwtje; COLOUR lucht-blauw, geel, donkerblauwe lijnen;
   TYPE Archivo Black; LAYOUT titel boven, bak + knop in het midden van het scherm */
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%}
body{font-family:"Archivo Black","Arial Black",Impact,system-ui,sans-serif;overflow:hidden;min-height:100svh;
  background:linear-gradient(#1f6fe5 0%,#3f97ff 55%,#9cd3ff 100%);-webkit-tap-highlight-color:transparent}
.lucht{position:fixed;inset:0;pointer-events:none;overflow:hidden}
.wolk{position:absolute;left:0;animation:drijf linear infinite}
@keyframes drijf{from{transform:translateX(-220px)}to{transform:translateX(calc(100vw + 40px))}}
main{position:relative;height:100svh;max-width:520px;margin:0 auto;display:flex;flex-direction:column;align-items:center;
  padding:max(26px,env(safe-area-inset-top)) 16px max(20px,env(safe-area-inset-bottom))}
.titel{position:relative;z-index:3;text-align:center;font-weight:400;font-size:clamp(40px,11.5vw,62px);line-height:1.02;color:#fff;letter-spacing:-1px;
  -webkit-text-stroke:3px #14204a;paint-order:stroke fill;text-shadow:0 5px 0 #14204a,0 12px 24px rgba(10,30,90,.35)}
.podium{position:relative;z-index:1;flex:1;width:100%}
.rig,.knop{position:absolute;left:50%;top:-130svh}
.rig{width:330px;margin-left:-165px;z-index:1}
.hanger{position:relative;transform-origin:50% 0}
.touw{position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible;z-index:0;pointer-events:none}
.bak{display:block;width:330px;height:auto;overflow:visible}
.knop{z-index:0;margin-top:60px;width:200px;height:200px;margin-left:-100px;border-radius:50%;transform-origin:50% -60px;
  display:flex;align-items:center;justify-content:center;text-align:center;text-decoration:none;
  background:radial-gradient(circle at 38% 30%,#fff 0,#fff 45%,#e3e8f2 100%);color:#111;border:8px solid #14204a;box-shadow:inset 0 -10px 0 rgba(20,32,74,.12);
  font-size:22px;line-height:1.1;text-transform:uppercase}
.knop:active{filter:brightness(.92)}
/* 1. zakken met de knop  2. schalen open, knop valt  3. lege bak omhoog naar het midden  4. bungelen */
.start .rig{animation:zak 10s both,op 3.8s ease-in-out 11.4s forwards}
.start .knop{animation:zak 10s both,val .9s 10.45s forwards}
.start .schaal-l{animation:open-l .55s cubic-bezier(.3,1.4,.6,1) 10.3s both}
.start .schaal-r{animation:open-r .55s cubic-bezier(.3,1.4,.6,1) 10.3s both}
@keyframes zak{0%{top:-130svh;animation-timing-function:cubic-bezier(.33,.05,.2,1)}100%{top:var(--laag)}}
@keyframes op{from{top:var(--laag)}to{top:var(--midden)}}
@keyframes weg{to{opacity:0}}
@keyframes val{0%{top:var(--laag);animation-timing-function:cubic-bezier(.5,0,1,.6)}
  50%{top:var(--grond);animation-timing-function:ease-out}
  68%{top:calc(var(--grond) - 16px);animation-timing-function:ease-in}
  84%{top:var(--grond);animation-timing-function:ease-out}
  92%{top:calc(var(--grond) - 4px)}100%{top:var(--grond)}}
@keyframes open-l{to{transform:rotate(58deg)}}
@keyframes open-r{to{transform:rotate(-58deg)}}
.hanger{cursor:pointer}
@media (prefers-reduced-motion:reduce){.start .rig{animation:none;top:var(--midden)}.start .knop{animation:none;top:var(--grond)}.start .schaal-l{animation:none;transform:rotate(58deg)}.start .schaal-r{animation:none;transform:rotate(-58deg)}.wolk{animation:none}}
</style></head>
<body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <symbol id="wolk" viewBox="0 0 200 90">
    <path d="M28 82 C6 82 2 56 22 50 C18 28 46 18 60 32 C66 8 104 2 116 28 C132 14 160 22 158 44 C182 42 196 64 182 78 C178 82 172 82 168 82 Z" fill="#fff"/>
    <path d="M22 82 C40 74 160 74 182 78 C178 82 172 82 168 82 L28 82 Z" fill="#d6ebff"/>
  </symbol>
</svg>
<div class="lucht" aria-hidden="true">
  <svg class="wolk" style="top:14%;width:170px;animation-duration:38s;animation-delay:-6s"><use href="#wolk"/></svg>
  <svg class="wolk" style="top:38%;width:120px;animation-duration:52s;animation-delay:-30s;opacity:.85"><use href="#wolk"/></svg>
  <svg class="wolk" style="top:60%;width:200px;animation-duration:44s;animation-delay:-18s"><use href="#wolk"/></svg>
  <svg class="wolk" style="top:82%;width:150px;animation-duration:60s;animation-delay:-44s;opacity:.9"><use href="#wolk"/></svg>
</div>
<main>
  <h1 class="titel">Klaar,<br>grijpen maar!</h1>
  <div class="podium" id="podium">
    <svg class="touw" aria-hidden="true"><path id="touw1" fill="none" stroke="#1b2a5c" stroke-width="3.2" stroke-linecap="round"/><path id="touw2" fill="none" stroke="#7d8db8" stroke-width="1.3" stroke-dasharray="2.5 3.5" stroke-linecap="round"/></svg>
    <div class="rig">
      <div class="hanger">
        <svg class="bak" viewBox="-130 0 260 215" role="img" aria-label="Een gele knijperbak aan een touwtje">
          <defs>
            <linearGradient id="geel" x1="0" x2="1"><stop offset="0" stop-color="#ffd84d"/><stop offset=".55" stop-color="#ffc21a"/><stop offset="1" stop-color="#e69c00"/></linearGradient>
            <linearGradient id="chroom" x1="0" x2="1"><stop offset="0" stop-color="#7d889e"/><stop offset=".45" stop-color="#f4f7fb"/><stop offset="1" stop-color="#8d98ad"/></linearGradient>
          </defs>
          <g stroke="#14204a" stroke-width="3.5" stroke-linejoin="round" stroke-linecap="round">
            <!-- ophangoog en kop -->
            <rect x="-9" y="-4" width="18" height="14" rx="3" fill="#8d98b3"/>
            <rect x="-30" y="8" width="60" height="14" rx="3" fill="url(#geel)"/>
            <path d="M-20 22 L-12 40 H12 L20 22 Z" fill="url(#geel)"/>
            <!-- middenbalk -->
            <rect x="-16" y="38" width="32" height="76" rx="3" fill="url(#geel)"/>
            <rect x="2" y="38" width="14" height="76" fill="#d48d00" stroke="none" opacity=".55"/>
            <!-- ventielblok -->
            <rect x="-14" y="50" width="28" height="18" rx="2" fill="#4a5470"/>
            <circle cx="-6" cy="59" r="2.6" fill="#c9d1e0" stroke-width="1.5"/><circle cx="6" cy="59" r="2.6" fill="#c9d1e0" stroke-width="1.5"/>
          </g>
          <!-- hydraulische slangen -->
          <g fill="none" stroke-linecap="round">
            <path d="M-8 64 C-40 70 -60 46 -56 30 C-52 16 -40 26 -44 44" stroke="#14204a" stroke-width="7"/>
            <path d="M-8 64 C-40 70 -60 46 -56 30 C-52 16 -40 26 -44 44" stroke="#c9d1e0" stroke-width="3"/>
            <path d="M8 64 C40 70 60 46 56 30 C52 16 40 26 44 44" stroke="#14204a" stroke-width="7"/>
            <path d="M8 64 C40 70 60 46 56 30 C52 16 40 26 44 44" stroke="#c9d1e0" stroke-width="3"/>
          </g>
          <g id="schalen">
          <!-- linker schaal + cilinder -->
          <g class="schaal-l" style="transform-origin:-8px 112px;transform-box:view-box">
            <g stroke="#14204a" stroke-width="3.5" stroke-linejoin="round">
              <path d="M-6 108 L-104 92 C-112 128 -114 166 -104 184 Q-74 212 -2 206 Z" fill="url(#geel)"/>
              <path d="M-96 102 L-100 170 Q-80 196 -24 196" fill="none" stroke="#c48500" stroke-width="2.5" opacity=".9"/>
              <path d="M-104 184 Q-74 212 -2 206 L-2 198 Q-70 203 -99 178 Z" fill="#8d98b3" stroke-width="2.5"/>
              <circle cx="-8" cy="112" r="7" fill="#4a5470"/>
              <circle cx="-58" cy="94" r="6" fill="#4a5470"/>
            </g>
          </g>
          <!-- rechter schaal + cilinder -->
          <g class="schaal-r" style="transform-origin:8px 112px;transform-box:view-box">
            <g stroke="#14204a" stroke-width="3.5" stroke-linejoin="round">
              <path d="M6 108 L104 92 C112 128 114 166 104 184 Q74 212 2 206 Z" fill="url(#geel)"/>
              <path d="M6 108 L104 92 C112 128 114 166 104 184 Q74 212 2 206 Z" fill="#c07a00" opacity=".22" stroke="none"/>
              <path d="M96 102 L100 170 Q80 196 24 196" fill="none" stroke="#c48500" stroke-width="2.5" opacity=".9"/>
              <path d="M104 184 Q74 212 2 206 L2 198 Q70 203 99 178 Z" fill="#8d98b3" stroke-width="2.5"/>
              <circle cx="8" cy="112" r="7" fill="#4a5470"/>
              <circle cx="58" cy="94" r="6" fill="#4a5470"/>
            </g>
          </g>
          </g>

          <g class="cilinder">
            <line x1="-32" y1="48" x2="-58" y2="94" stroke="#14204a" stroke-width="12" stroke-linecap="round"><animate class="stang" attributeName="x2" to="-19" begin="indefinite" dur=".4s" fill="freeze"/><animate class="stang" attributeName="y2" to="60" begin="indefinite" dur=".4s" fill="freeze"/></line>
            <line x1="-32" y1="48" x2="-58" y2="94" stroke="url(#chroom)" stroke-width="6" stroke-linecap="round"><animate class="stang" attributeName="x2" to="-19" begin="indefinite" dur=".4s" fill="freeze"/><animate class="stang" attributeName="y2" to="60" begin="indefinite" dur=".4s" fill="freeze"/></line>
            <path d="M-20 22 L-34 52" stroke="#14204a" stroke-width="18" stroke-linecap="round"/>
            <path d="M-20 22 L-34 52" stroke="#ffc21a" stroke-width="12" stroke-linecap="round"/>
          </g>
          <g class="cilinder">
            <line x1="32" y1="48" x2="58" y2="94" stroke="#14204a" stroke-width="12" stroke-linecap="round"><animate class="stang" attributeName="x2" to="19" begin="indefinite" dur=".4s" fill="freeze"/><animate class="stang" attributeName="y2" to="60" begin="indefinite" dur=".4s" fill="freeze"/></line>
            <line x1="32" y1="48" x2="58" y2="94" stroke="url(#chroom)" stroke-width="6" stroke-linecap="round"><animate class="stang" attributeName="x2" to="19" begin="indefinite" dur=".4s" fill="freeze"/><animate class="stang" attributeName="y2" to="60" begin="indefinite" dur=".4s" fill="freeze"/></line>
            <path d="M20 22 L34 52" stroke="#14204a" stroke-width="18" stroke-linecap="round"/>
            <path d="M20 22 L34 52" stroke="#ffc21a" stroke-width="12" stroke-linecap="round"/>
          </g>
        </svg>
      </div>
    </div>
    <a class="knop" href="/betalen">Speel nog<br>een keer</a>
  </div>
</main>
<script>{
const p=document.getElementById('podium');
const zet=()=>{const H=p.clientHeight;const grond=H-14-200-60;const laag=grond-215;const midden=Math.max(-40,Math.min(H*.4-130,grond-228));
  p.style.setProperty('--grond',grond+'px');p.style.setProperty('--laag',laag+'px');p.style.setProperty('--midden',midden+'px')};
zet();addEventListener('resize',zet);
requestAnimationFrame(()=>p.classList.add('start'));
const stil=matchMedia('(prefers-reduced-motion: reduce)').matches;
setTimeout(()=>document.querySelectorAll('.stang').forEach(a=>{try{a.beginElement()}catch(e){}}),stil?0:10300);

// Touw-physics: de bak hangt als slinger aan een touwtje dat buigt en naslingert
const rig=document.querySelector('.rig'),hanger=document.querySelector('.hanger'),knop=document.querySelector('.knop');
const t1=document.getElementById('touw1'),t2=document.getElementById('touw2');
const G=2600,DEMP=.32;
let x=stil?0:-46,v=0,t0=performance.now(),vorig=t0,knopLos=false,losGeduwd=false,vy=0,vorigeY=null;
const loop=nu=>{
  const dt=Math.min(.033,(nu-vorig)/1000);vorig=nu;const t=(nu-t0)/1000;
  const W=p.clientWidth,ax=W/2,ay=-420;
  const hy=rig.offsetTop,L=Math.max(80,hy-ay);
  if(vorigeY!==null)vy=vy*.8+.2*((hy-vorigeY)/Math.max(dt,.001));vorigeY=hy;
  if(!stil){
    const wind=26*Math.sin(t*.8)+14*Math.sin(t*1.9+1);
    v+=(-(G/L)*x-DEMP*v+wind)*dt;x+=v*dt;
    if(!losGeduwd&&t>10.45){losGeduwd=true;v+=x>0?-70:70}
  }
  const hoek=Math.atan2(x,L)-v*.0011;const graden=Math.max(-14,Math.min(14,hoek*57.3));
  const tf='translateX('+x.toFixed(2)+'px) rotate('+graden.toFixed(3)+'deg)';
  hanger.style.transform=tf;
  if(t<10.45)knop.style.transform=tf;else if(!knopLos){knopLos=true;knop.style.transform=''}
  // touw: buigt tegen de beweging in, en wat slap als de bak snel zakt
  const hx=ax+x,mx=(ax+hx)/2-v*.22-x*.25+(vy>40?Math.sin(t*9)*Math.min(10,vy*.02):0),my=(ay+hy)/2;
  const d='M'+ax+' '+ay+' Q'+mx.toFixed(1)+' '+my.toFixed(1)+' '+hx.toFixed(1)+' '+(hy+2);
  t1.setAttribute('d',d);t2.setAttribute('d',d);
  requestAnimationFrame(loop)};
requestAnimationFrame(loop);
hanger.addEventListener('click',e=>{const r=hanger.getBoundingClientRect();v+=(e.clientX<r.left+r.width/2?1:-1)*260});
}</script>
</body></html>
`;

// Actiepagina voor het goede doel: grijpklauw pakt een hartje, de teller telt op
const ACTIE_HTML = `<!DOCTYPE html>
<html lang="nl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Dankjewel, jij helpt mee!</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=Archivo:wght@600;800&display=swap" rel="stylesheet">
<style>
/* VOICE feestelijk maar volwassen; IDEA een echte knijperbak die je knop aflevert;
   PICTURE gele hydraulische bak aan een touwtje; COLOUR lucht-blauw, geel, donkerblauwe lijnen;
   TYPE Archivo Black; LAYOUT titel boven, bak + knop in het midden van het scherm */
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%}
body{font-family:"Archivo Black","Arial Black",Impact,system-ui,sans-serif;overflow:hidden;min-height:100svh;
  background:linear-gradient(#1f6fe5 0%,#3f97ff 55%,#9cd3ff 100%);-webkit-tap-highlight-color:transparent}
.lucht{position:fixed;inset:0;pointer-events:none;overflow:hidden}
.wolk{position:absolute;left:0;animation:drijf linear infinite}
@keyframes drijf{from{transform:translateX(-220px)}to{transform:translateX(calc(100vw + 40px))}}
main{position:relative;height:100svh;max-width:520px;margin:0 auto;display:flex;flex-direction:column;align-items:center;
  padding:max(26px,env(safe-area-inset-top)) 16px max(20px,env(safe-area-inset-bottom))}
.titel{position:relative;z-index:3;text-align:center;font-weight:400;font-size:clamp(34px,10vw,52px);line-height:1.02;color:#fff;letter-spacing:-1px;
  -webkit-text-stroke:3px #14204a;paint-order:stroke fill;text-shadow:0 5px 0 #14204a,0 12px 24px rgba(10,30,90,.35)}
.podium{position:relative;z-index:1;flex:1;width:100%}
.rig,.achter{position:absolute;left:50%;top:-130svh}
.achter{width:150px;margin-left:-75px;z-index:0;pointer-events:none}
.hanger2{transform-origin:50% 0}
.hart{position:absolute;left:50%}
.rig{width:150px;margin-left:-75px;z-index:2}
.hanger{position:relative;transform-origin:50% 0}
.touw{position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible;z-index:0;pointer-events:none}
.bak{display:block;width:150px;height:auto;overflow:visible}
.hart{z-index:1;margin-top:96px;width:116px;height:110px;margin-left:-58px;transform-origin:50% -96px;top:var(--laag)}
.hart svg{display:block;width:100%;height:100%;overflow:visible}
.hart.klop svg{animation:klop 1.1s ease-in-out infinite}
@keyframes klop{0%,40%,100%{transform:scale(1)}15%{transform:scale(1.12)}28%{transform:scale(.97)}}
.kaart{position:absolute;left:6px;right:6px;bottom:166px;z-index:3;background:#fff;border:5px solid #14204a;border-radius:26px;box-shadow:0 7px 0 #14204a;padding:14px 18px;text-align:center;font-family:Archivo,system-ui,sans-serif;color:#14204a}
.kaart .lbl{font-weight:800;font-size:15px;color:#4a5470}
.kaart .bedrag{font-family:"Archivo Black";font-size:44px;line-height:1.05;letter-spacing:-1px;display:inline-block}
.kaart .bedrag.bump{animation:bump .5s cubic-bezier(.3,1.6,.6,1)}
@keyframes bump{0%{transform:scale(1)}40%{transform:scale(1.18)}100%{transform:scale(1)}}
.balk{height:20px;border:3px solid #14204a;border-radius:20px;background:#e6ecf7;margin:10px 0 6px;overflow:hidden}
.balk i{display:block;height:100%;width:var(--vol,40%);background:repeating-linear-gradient(-45deg,#ff3d57 0 10px,#ff6b7f 10px 20px);border-right:3px solid #14204a;}
.kaart .doel{display:flex;justify-content:space-between;font-weight:800;font-size:14px;color:#4a5470}
.kaart .uitleg{font-weight:600;font-size:13.5px;color:#4a5470;margin-top:8px;line-height:1.3}
.plus{position:absolute;left:78%;white-space:nowrap;z-index:4;font-family:"Archivo Black";font-size:30px;color:#ff3d57;-webkit-text-stroke:2px #14204a;paint-order:stroke fill;opacity:0;pointer-events:none;transform:translateX(-50%)}
.plus.op{animation:plus 1.6s ease-out forwards}
@keyframes plus{0%{opacity:0;transform:translate(-50%,10px) scale(.6)}20%{opacity:1;transform:translate(-50%,-10px) scale(1.1)}100%{opacity:0;transform:translate(-50%,-70px) scale(1)}}
.knoppen{position:absolute;left:6px;right:6px;bottom:0;z-index:3;display:flex;align-items:center;justify-content:space-between;gap:14px;opacity:0;transform:translateY(30px);transition:opacity .6s,transform .7s cubic-bezier(.3,1.5,.5,1)}
.knoppen.toon{opacity:1;transform:none}
.bal{width:140px;height:140px;flex:none;border-radius:50%;background:radial-gradient(circle at 38% 30%,#fff 0,#fff 45%,#e3e8f2 100%);border:7px solid #14204a;box-shadow:0 7px 0 #14204a;
  display:flex;align-items:center;justify-content:center;text-align:center;font-size:16px;line-height:1.1;text-transform:uppercase;color:#14204a;text-decoration:none}
.doneer{flex:1;min-height:78px;border-radius:40px;background:#ff3d57;color:#fff;border:5px solid #14204a;box-shadow:0 7px 0 #14204a;display:flex;align-items:center;justify-content:center;gap:8px;
  font-size:20px;line-height:1.05;text-align:center;padding:0 12px;-webkit-text-stroke:1.5px #14204a;paint-order:stroke fill;text-decoration:none}
.bal:active,.doneer:active{translate:0 5px;box-shadow:0 2px 0 #14204a}
/* 1. zakken met de knop  2. schalen open, knop valt  3. lege bak omhoog naar het midden  4. bungelen */
.start .rig,.start .achter{animation:zak 7s both,op 3.2s ease-in-out 8s forwards}
.start .hart{animation:op 3.2s ease-in-out 8s forwards}
.schaal-l{transform:rotate(30deg);transform-origin:0 0}
.start .schaal-l{animation:dicht-l .6s cubic-bezier(.3,1.4,.6,1) 7.2s both}
.schaal-r{transform:rotate(-30deg);transform-origin:0 0}
.start .schaal-r{animation:dicht-r .6s cubic-bezier(.3,1.4,.6,1) 7.2s both}
@keyframes zak{0%{top:-130svh;animation-timing-function:cubic-bezier(.33,.05,.2,1)}100%{top:var(--laag)}}
@keyframes op{from{top:var(--laag)}to{top:var(--midden)}}
@keyframes weg{to{opacity:0}}
@keyframes val{0%{top:var(--laag);animation-timing-function:cubic-bezier(.5,0,1,.6)}
  50%{top:var(--grond);animation-timing-function:ease-out}
  68%{top:calc(var(--grond) - 16px);animation-timing-function:ease-in}
  84%{top:var(--grond);animation-timing-function:ease-out}
  92%{top:calc(var(--grond) - 4px)}100%{top:var(--grond)}}
@keyframes dicht-l{from{transform:rotate(30deg)}to{transform:rotate(4deg)}}
@keyframes dicht-r{from{transform:rotate(-30deg)}to{transform:rotate(-4deg)}}
.hanger{cursor:pointer}
@media (prefers-reduced-motion:reduce){.start .rig,.start .achter{animation:none;top:var(--midden)}.start .hart{animation:none;top:var(--midden)}.start .schaal-l{animation:none;transform:rotate(4deg)}.start .schaal-r{animation:none;transform:rotate(-4deg)}.wolk{animation:none}}
</style></head>
<body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true">
  <symbol id="wolk" viewBox="0 0 200 90">
    <path d="M28 82 C6 82 2 56 22 50 C18 28 46 18 60 32 C66 8 104 2 116 28 C132 14 160 22 158 44 C182 42 196 64 182 78 C178 82 172 82 168 82 Z" fill="#fff"/>
    <path d="M22 82 C40 74 160 74 182 78 C178 82 172 82 168 82 L28 82 Z" fill="#d6ebff"/>
  </symbol>
</svg>
<div class="lucht" aria-hidden="true">
  <svg class="wolk" style="top:14%;width:170px;animation-duration:38s;animation-delay:-6s"><use href="#wolk"/></svg>
  <svg class="wolk" style="top:38%;width:120px;animation-duration:52s;animation-delay:-30s;opacity:.85"><use href="#wolk"/></svg>
  <svg class="wolk" style="top:60%;width:200px;animation-duration:44s;animation-delay:-18s"><use href="#wolk"/></svg>
  <svg class="wolk" style="top:82%;width:150px;animation-duration:60s;animation-delay:-44s;opacity:.9"><use href="#wolk"/></svg>
</div>
<main>
  <h1 class="titel">Dankjewel,<br>jij helpt mee!</h1>
  <div class="podium" id="podium">
    <svg class="touw" aria-hidden="true"><path id="touw1" fill="none" stroke="#1b2a5c" stroke-width="3.2" stroke-linecap="round"/><path id="touw2" fill="none" stroke="#7d8db8" stroke-width="1.3" stroke-dasharray="2.5 3.5" stroke-linecap="round"/></svg>
    <div class="achter" aria-hidden="true"><div class="hanger2"><svg class="bak" viewBox="-75 0 150 170">  <path d="M0 44 C 2 70 4 96 0 120 C -2 130 -8 134 -12 130" fill="none" stroke="#14204a" stroke-width="13" stroke-linecap="round"/>
  <path d="M0 44 C 2 70 4 96 0 120 C -2 130 -8 134 -12 130" fill="none" stroke="#c9d1e0" stroke-width="6" stroke-linecap="round"/></svg></div></div>
    <div class="rig">
      <div class="hanger">
        <svg class="bak" viewBox="-75 0 150 170" role="img" aria-label="Een grijpklauw zoals in een grijpautomaat">
  <defs><linearGradient id="chroom" x1="0" x2="1"><stop offset="0" stop-color="#7d889e"/><stop offset=".45" stop-color="#f4f7fb"/><stop offset="1" stop-color="#8d98ad"/></linearGradient>
  <linearGradient id="chroomV" x1="0" x2="1"><stop offset="0" stop-color="#9aa5ba"/><stop offset=".4" stop-color="#ffffff"/><stop offset="1" stop-color="#8d98ad"/></linearGradient></defs>
  <g transform="translate(-12 42)"><g class="schaal-l" ><path d="M0 0 C -22 18 -34 52 -30 88 C -28 104 -18 114 -6 110" fill="none" stroke="#14204a" stroke-width="15" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M0 0 C -22 18 -34 52 -30 88 C -28 104 -18 114 -6 110" fill="none" stroke="url(#chroom)" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/></g></g>
  <g transform="translate(12 42)"><g class="schaal-r" ><path d="M0 0 C 22 18 34 52 30 88 C 28 104 18 114 6 110" fill="none" stroke="#14204a" stroke-width="15" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M0 0 C 22 18 34 52 30 88 C 28 104 18 114 6 110" fill="none" stroke="url(#chroom)" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/></g></g>
  <g stroke="#14204a" stroke-width="4" stroke-linejoin="round">
    <rect x="-7" y="-2" width="14" height="10" rx="3" fill="#8d98b3"/>
    <rect x="-24" y="6" width="48" height="34" rx="10" fill="url(#chroomV)"/>
    <rect x="-28" y="34" width="56" height="12" rx="6" fill="#ff3d57"/>
    <circle cx="-12" cy="40" r="4" fill="#4a5470" stroke-width="2"/><circle cx="12" cy="40" r="4" fill="#4a5470" stroke-width="2"/>
  </g>
  <path d="M-14 12 v20" stroke="#fff" stroke-width="4" stroke-linecap="round" opacity=".8"/>
</svg>
      </div>
    </div>
    <div class="hart"><svg viewBox="0 0 200 190" aria-hidden="true"><path d="M100 182 C30 130 6 96 6 60 C6 28 30 8 58 8 C78 8 92 20 100 34 C108 20 122 8 142 8 C170 8 194 28 194 60 C194 96 170 130 100 182 Z" fill="#ff3d57" stroke="#14204a" stroke-width="8" stroke-linejoin="round"/><path d="M40 48 C44 34 56 26 68 26" fill="none" stroke="#fff" stroke-width="9" stroke-linecap="round" opacity=".55"/><g transform="rotate(-24 100 98)"><rect x="38" y="78" width="124" height="40" rx="20" fill="#f6c99b" stroke="#14204a" stroke-width="6"/><rect x="80" y="78" width="40" height="40" fill="#efb27a" stroke="#14204a" stroke-width="4"/><g fill="#c98a52"><circle cx="90" cy="90" r="2.4"/><circle cx="100" cy="90" r="2.4"/><circle cx="110" cy="90" r="2.4"/><circle cx="90" cy="106" r="2.4"/><circle cx="100" cy="106" r="2.4"/><circle cx="110" cy="106" r="2.4"/></g></g></svg></div>
    <div class="plus" id="plus">+ € 1,50</div>
    <div class="kaart" id="kaart">
      <div class="lbl">Samen opgehaald</div>
      <div class="bedrag" id="bedrag">__VAN_TEKST__</div>
      <div class="balk" id="balk"><i></i></div>
      <div class="doel"><span id="pct">51%</span><span id="doel">doel __DOEL_TEKST__</span></div>
      <div class="uitleg">__UITLEG__</div>
    </div>
    <div class="knoppen" id="knoppen">
      <a class="bal" href="/betalen">Speel nog<br>een keer</a>
      <a class="doneer" href="/doneer"><svg width="26" height="24" viewBox="0 0 200 190" aria-hidden="true"><path d="M100 182 C30 130 6 96 6 60 C6 28 30 8 58 8 C78 8 92 20 100 34 C108 20 122 8 142 8 C170 8 194 28 194 60 C194 96 170 130 100 182 Z" fill="#fff" stroke="#14204a" stroke-width="16"/></svg>Doneer<br>€ 1 extra</a>
    </div>
  </div>
</main>
<script>{
const p=document.getElementById('podium');
const kaartEl=document.getElementById('kaart');
const zet=()=>{const kt=kaartEl.offsetTop;const laag=kt-34-96;const grond=laag;const midden=Math.max(-40,laag-115);
  document.getElementById('plus').style.top=(kt-44)+'px';
  p.style.setProperty('--grond',grond+'px');p.style.setProperty('--laag',laag+'px');p.style.setProperty('--midden',midden+'px')};
zet();addEventListener('resize',zet);
requestAnimationFrame(()=>p.classList.add('start'));
const stil=matchMedia('(prefers-reduced-motion: reduce)').matches;
void(0)&&setTimeout(()=>document.querySelectorAll('.stang').forEach(a=>{try{a.beginElement()}catch(e){}}),stil?0:10300);

// Touw-physics: de bak hangt als slinger aan een touwtje dat buigt en naslingert
const rig=document.querySelector('.rig'),hanger=document.querySelector('.hanger'),hanger2=document.querySelector('.hanger2'),knop=document.querySelector('.hart');
const t1=document.getElementById('touw1'),t2=document.getElementById('touw2');
const G=2600,DEMP=.32;
let x=stil?0:-46,v=0,t0=performance.now(),vorig=t0,knopLos=false,losGeduwd=false,vy=0,vorigeY=null;
const loop=nu=>{
  const dt=Math.min(.033,(nu-vorig)/1000);vorig=nu;const t=(nu-t0)/1000;
  const W=p.clientWidth,ax=W/2,ay=-420;
  const hy=rig.offsetTop,L=Math.max(80,hy-ay);
  if(vorigeY!==null)vy=vy*.8+.2*((hy-vorigeY)/Math.max(dt,.001));vorigeY=hy;
  if(!stil){
    const wind=26*Math.sin(t*.8)+14*Math.sin(t*1.9+1);
    v+=(-(G/L)*x-DEMP*v+wind)*dt;x+=v*dt;
    if(!losGeduwd&&t>7.5){losGeduwd=true;v+=x>0?-40:40}
  }
  const hoek=Math.atan2(x,L)-v*.0011;const graden=Math.max(-14,Math.min(14,hoek*57.3));
  const tf='translateX('+x.toFixed(2)+'px) rotate('+graden.toFixed(3)+'deg)';
  hanger.style.transform=tf;hanger2.style.transform=tf;
  if(t>7.5)knop.style.transform=tf;
  // touw: buigt tegen de beweging in, en wat slap als de bak snel zakt
  const hx=ax+x,mx=(ax+hx)/2-v*.22-x*.25+(vy>40?Math.sin(t*9)*Math.min(10,vy*.02):0),my=(ay+hy)/2;
  const d='M'+ax+' '+ay+' Q'+mx.toFixed(1)+' '+my.toFixed(1)+' '+hx.toFixed(1)+' '+(hy+2);
  t1.setAttribute('d',d);t2.setAttribute('d',d);
  requestAnimationFrame(loop)};
requestAnimationFrame(loop);
// na de landing: hart klopt, bedrag telt op, balk groeit, knoppen verschijnen
const DOEL=__DOEL__,VAN=__VAN__,ERBIJ=__ERBIJ__;
const fmtK=b=>'€ '+b.toLocaleString('nl-NL',{maximumFractionDigits:0});document.getElementById('doel').textContent='doel '+fmtK(DOEL);
const fmt=b=>'€ '+b.toLocaleString('nl-NL',{minimumFractionDigits:2,maximumFractionDigits:2});
const bedragEl=document.getElementById('bedrag'),balk=document.getElementById('balk'),pct=document.getElementById('pct');
const zetBalk=b=>{balk.style.setProperty('--vol',Math.min(100,Math.max(4,b/DOEL*100))+'%');pct.textContent=Math.floor(b/DOEL*100)+'%'};
zetBalk(VAN);bedragEl.textContent=fmt(VAN);
setTimeout(()=>{
  knop.classList.add('klop');document.getElementById('plus').classList.add('op');
  const t1s=performance.now();const tel=nu=>{const f=Math.min(1,(nu-t1s)/1400);const e=1-Math.pow(1-f,3);bedragEl.textContent=fmt(VAN+ERBIJ*e);zetBalk(VAN+ERBIJ*e);if(f<1)requestAnimationFrame(tel);else{bedragEl.classList.add('bump');zetBalk(VAN+ERBIJ)}};requestAnimationFrame(tel);
},stil?0:9200);
setTimeout(()=>document.getElementById('knoppen').classList.add('toon'),stil?0:10400);
hanger.addEventListener('click',e=>{const r=hanger.getBoundingClientRect();v+=(e.clientX<r.left+r.width/2?1:-1)*260});
}</script>
</body></html>
`;

const euro = (b, decimalen = 2) => "€ " + b.toLocaleString("nl-NL", { minimumFractionDigits: decimalen, maximumFractionDigits: decimalen });

function actiePagina(erbij) {
  const totaal = opgehaald();
  const van = Math.max(0, Math.round((totaal - erbij) * 100) / 100);
  return ACTIE_HTML
    .replace("__DOEL__", String(ACTIE_DOEL))
    .replace("__VAN__", String(van))
    .replace("__ERBIJ__", String(erbij))
    .replace("__VAN_TEKST__", euro(van))
    .replace("__DOEL_TEKST__", euro(ACTIE_DOEL, 0))
    .replace("__UITLEG__", ACTIE_PER_SPEL >= SPEL_PRIJS
      ? "Het volledige bedrag van elk spel gaat naar de Brandwonden Stichting."
      : euro(ACTIE_PER_SPEL) + " van elk spel gaat naar de Brandwonden Stichting. De rest dekt de kosten.");
}

function succesPagina(pakket = PAKKETTEN["1"]) {
  return ACTIE_AAN ? actiePagina(pakket.goedDoel) : SUCCES_HTML;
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
    const pakketId = PAKKETTEN[req.query.pakket] ? String(req.query.pakket) : "1";
    const pakket = PAKKETTEN[pakketId];

    const payment = await mollieClient.payments.create({
      amount: {
        currency: "EUR",
        value: pakket.prijs.toFixed(2)
      },
      description: pakket.naam,
      redirectUrl: BASE_URL + "/betaald?code=" + code,
      webhookUrl: BASE_URL + "/webhook",
      metadata: { code, pakket: pakketId }
    });

    state.bestellingen[code] = { paymentId: payment.id, gemaakt: Date.now() };
    bewaarState();

    res.redirect(payment.getCheckoutUrl());
  } catch (error) {
    console.log(error);
    stuurPagina(res, misluktPagina("fout"), 500);
  }
});


// Extra donatie van € 1 voor het goede doel (geeft geen spel)
app.get("/doneer", async (req, res) => {
  try {
    const code = crypto.randomBytes(12).toString("hex");
    const payment = await mollieClient.payments.create({
      amount: { currency: "EUR", value: "1.00" },
      description: "Extra donatie Brandwonden Stichting",
      redirectUrl: BASE_URL + "/betaald?code=" + code,
      webhookUrl: BASE_URL + "/webhook",
      metadata: { code, soort: "donatie" }
    });
    state.bestellingen[code] = { paymentId: payment.id, gemaakt: Date.now(), soort: "donatie" };
    bewaarState();
    res.redirect(payment.getCheckoutUrl());
  } catch (error) {
    console.log(error);
    stuurPagina(res, misluktPagina("fout"), 500);
  }
});


// Stand van de teller, bijvoorbeeld voor een scherm bij de kraan
app.get("/teller", (req, res) => {
  res.set("Cache-Control", "no-store").json({
    opgehaald: opgehaald(),
    doel: ACTIE_DOEL,
    spellen: state.actie.spellen,
    donaties: state.actie.donatieCenten / 100
  });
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
      if (bestelling.soort === "donatie") return stuurPagina(res, actiePagina(1));
      return stuurPagina(res, succesPagina(pakketVan(payment)));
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
