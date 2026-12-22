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
//   ACTIE_DOEL         streefbedrag in euro (standaard 1000)
//   ACTIE_NAAM         naam van de actie; een nieuwe naam zet de teller op 0 (standaard beats-for-benefit-2)
//   ACTIE_PER_SPEL     deel van elke betaling voor het goede doel (standaard het hele bedrag)
const ACTIE_AAN = (process.env.ACTIE || "aan") !== "uit";
const ACTIE_DOEL = Number(process.env.ACTIE_DOEL) || 1000;
const ACTIE_NAAM = process.env.ACTIE_NAAM || "beats-for-benefit-2";
const SPEL_PRIJS = Number(process.env.SPEL_PRIJS) || 5;       // prijs van één betaling
const SPELLEN_PER_BETALING = Number.parseInt(process.env.SPELLEN_PER_BETALING, 10) || 2; // de machine geeft 2 credits per puls
const PULSEN_PER_BETALING = Number.parseInt(process.env.PULSEN_PER_BETALING, 10) || 1; // pulsen naar de machine per betaling
const ACTIE_PER_SPEL = Number(process.env.ACTIE_PER_SPEL) || SPEL_PRIJS;
const OUD_PER_SPEL = 1.5; // wat een spel opbracht voor het goede doel toen de prijs nog €2 was

// Eén betaling: SPEL_PRIJS (standaard 5.00) geeft SPELLEN_PER_BETALING spellen (standaard 2).
const PAKKETTEN = {
  "1": { spellen: SPELLEN_PER_BETALING, pulsen: PULSEN_PER_BETALING, prijs: SPEL_PRIJS, goedDoel: ACTIE_PER_SPEL, naam: "Nanocrane " + SPELLEN_PER_BETALING + "x spelen" }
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
  actie: { naam: ACTIE_NAAM, spellen: 0, donatieCenten: 0, goedDoelCenten: 0 } // teller voor het goede doel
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
    state.actie.naam = a.naam || "";
    // Nieuwe actie: teller begint weer bij 0
    if (state.actie.naam !== ACTIE_NAAM) {
      console.log("Nieuwe actie", ACTIE_NAAM, "- teller op 0 (vorige stand: " + opgehaald() + " euro)");
      state.actie = { naam: ACTIE_NAAM, spellen: 0, donatieCenten: 0, goedDoelCenten: 0 };
      bewaarState();
    }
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
