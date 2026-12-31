import { useState, useEffect, useCallback, useMemo, useRef, Component, Fragment } from "react";

class ErrorBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  render() {
    if (this.state.error) {
      return (
        <div style={{padding:40,fontFamily:"monospace",background:"#fff0f0",minHeight:"100vh"}}>
          <h2 style={{color:"#dc2626"}}>{tx("App fout gevonden:")}</h2>
          <pre style={{background:"#fee2e2",padding:20,borderRadius:8,overflow:"auto",fontSize:13,color:"#7f1d1d"}}>
            {this.state.error.toString() + "\n\n" + (this.state.error.stack || "")}
          </pre>
        </div>
      );
    }
    return this.props.children;
  }
}
import { supabase } from "./supabaseClient";
import { t as vertaal, TALEN } from "./translations";
import { AutoModule, AutoFormulierLos } from "./AutoModule";
import { FietsModule } from "./FietsModule";
import { HuurbetalingenModule, HuurBetalingInline } from "./HuurbetalingenModule";
import { BijlageUploader, BijlageWeergave, uploadBijlages } from "./BijlageUploader";
import { BerichtenModule } from "./BerichtenModule";
import { BorgModule, berekenStartWeekVanAankomst, weekPlusN } from "./BorgModule";
import { HandleidingModule } from "./HandleidingModule";
import { KledingModule, KledingUitgifteInline } from "./KledingModule";
import { CodesModule } from "./CodesModule";
import HuurcontractenModule from "./HuurcontractenModule";
import SnfModule from "./SnfModule";
import WeekDatePicker from "./WeekDatePicker";
import { MedewerkerKiezer, naamProbleem, normaliseerNaam, vernieuwMedewerkerNamen } from "./MedewerkerKiezer";
import { tx, zetTaal, dbTekst, txv } from "./i18n";

// Kamers altijd op kamernummer tonen (1, 1.2, 2, 2.2, 3 …), ongeacht de volgorde
// waarin ze zijn toegevoegd. Vergelijkt per deel ("1.10" komt dus na "1.9").
// Niet-numerieke kamernamen komen achteraan, alfabetisch.
export function vergelijkKamerNr(a, b) {
  const delen = v => String(v ?? "").split(".").map(d => parseInt(d, 10));
  const da = delen(a), db = delen(b);
  const aNum = !isNaN(da[0]), bNum = !isNaN(db[0]);
  if (aNum !== bNum) return aNum ? -1 : 1;
  if (!aNum) return String(a).localeCompare(String(b));
  for (let i = 0; i < Math.max(da.length, db.length); i++) {
    const x = isNaN(da[i]) ? -1 : da[i], y = isNaN(db[i]) ? -1 : db[i];
    if (x !== y) return x - y;
  }
  return 0;
}
export const sorteerKamers = kamers => [...(kamers || [])].sort((a, b) => vergelijkKamerNr(a?.k, b?.k));

// ─── KAMER-WRITES: race-vrije helper ───────────────────────────────────────
// BUGFIX (2026-08-07, zie commit 009d81b): elke plek die een kamerstatus
// wijzigt deed voorheen "lees lokale houses-state -> map -> schrijf HELE
// kamers-kolom terug". Twee van zulke writes op hetzelfde pand kort na elkaar
// overschreven elkaar, omdat beide op dezelfde, inmiddels verouderde lokale
// kopie waren gebaseerd. Dat deed Robert Cincu en Patrik Gombkötö volledig
// uit het systeem verdwijnen bij een verhuizing binnen hetzelfde pand.
//
// patchKamer() leest daarom ALTIJD eerst vers uit de database (nooit de
// React-state `houses`) vlak voordat hij schrijft, en kan in 1 write meerdere
// kamers van hetzelfde pand tegelijk aanpassen (bijv. naar- én van-kamer bij
// een verhuizing). Gebruik deze functie voor ELKE wijziging aan
// woningen.kamers — nooit meer rechtstreeks huis.kamers.map(...) + update.
//
// wijzigingenPerKamer: { [kamerNr]: {...velden om te overschrijven} }
// Voorbeeld: patchKamer(20, { "3": {naam:"Jan", status:"Bezet"} })
// Meerdere kamers tegelijk (zelfde pand): patchKamer(20, { "3": {...}, "5.2": {...} })
async function patchKamer(woningId, wijzigingenPerKamer) {
  if (!woningId || !wijzigingenPerKamer || Object.keys(wijzigingenPerKamer).length === 0) return false;
  const { data: vers, error: readErr } = await supabase.from("woningen").select("kamers").eq("id", woningId).single();
  if (readErr || !vers) { console.error("patchKamer: kon woning niet vers lezen", woningId, readErr); return false; }
  const nk = (vers.kamers || []).map(k => wijzigingenPerKamer[k.k] ? { ...k, ...wijzigingenPerKamer[k.k] } : k);
  const { error } = await supabase.from("woningen").update({ kamers: nk }).eq("id", woningId);
  if (error) { console.error("patchKamer: write mislukt", woningId, error); return false; }
  return true;
}

// ─── VEILIG KAMER VRIJMAKEN ────────────────────────────────────────────────
// BUGFIX (2026-09-08, Pawel Spandel- en Golebiewski-incident): de TakenView-
// checkbox-flow (isVertrek / isVerhuizingControle hieronder) zette een kamer
// tot nu toe altijd BLIND op {status:"Beschikbaar", naam:""} zodra de laatste
// checklist-stap werd afgevinkt — ook als die taak al weken open had gestaan
// en de kamer inmiddels allang aan een NIEUWE bewoner was toegewezen.
// updateMeldingStatus had voor hetzelfde vertrek-scenario al wél een guard
// (kamer.status==="Controle", zie Fase 1 hierboven) — dit codepad (de weg die
// huismeesters in de praktijk gebruiken) had 'm niet. 2x bevestigde schade:
// een net ingetrokken bewoner verdween volledig uit het systeem.
//
// Deze helper leest daarom vlak vóór het schrijven vers uit Supabase wat er
// nu in de kamer staat, en maakt 'm ALLEEN vrij als er niemand anders
// inmiddels is ingetrokken (status "Controle", of leeg/geen naam). Staat er
// al een andere naam in? Dan wordt de kamer NIET aangepast — er gaat een
// bericht naar backoffice en de aanroeper krijgt {ok:false, huidigeNaam}
// terug zodat de UI een duidelijke waarschuwing kan tonen i.p.v. de kamer
// stilletjes leeg te maken.
// BUGFIX (13-10-2026, Marian Valentin Dirtu, Nijverheidsweg 9 K2): de kamer stond nog op naam van
// de vertrekkende medewerker zelf, maar met status "Lopend" (teruggezet door een verhuizing-taak die
// pas NA het vertrek werd afgevinkt). De guard zag dat als "bezet door een ander" en liet de kamer
// staan. Nu: staat de vertrekkende zelf nog in de kamer (verwachteNaam), dan mag de kamer vrij.
async function veiligKamerVrijmaken(woningId, kamerNr, reden, verwachteNaam) {
  if (!woningId || !kamerNr) return { ok: false, reden: "geen_woning_of_kamer" };
  const { data: vers, error: readErr } = await supabase.from("woningen").select("adres, kamers").eq("id", woningId).single();
  if (readErr || !vers) { console.error("veiligKamerVrijmaken: kon woning niet vers lezen", woningId, readErr); return { ok: false, reden: "leesfout" }; }
  const kamer = (vers.kamers || []).find(k => k.k === kamerNr);
  const zelfdePersoon = verwachteNaam && kamer?.naam && kamer.naam.trim().toLowerCase() === String(verwachteNaam).trim().toLowerCase();
  const bezetDoorAnder = kamer && kamer.naam && kamer.status !== "Controle" && !zelfdePersoon;
  if (!bezetDoorAnder) {
    const success = await patchKamer(woningId, { [kamerNr]: { status: "Beschikbaar", naam: "", controleOp: "" } });
    return { ok: success };
  }
  // Conflict: kamer staat al op naam van iemand anders — NIET aanpassen.
  await supabase.from("berichten").insert([{
    tekst: `⚠ Kamerconflict: checklist "${reden}" wilde kamer ${kamerNr} (${vers.adres||""}) vrijmaken, maar daar zit inmiddels ${kamer.naam} in (status: ${kamer.status}). Kamer NIET aangepast — controleer handmatig of de oude checklist nog klopt.`,
    van: "Systeem",
    aan: null,
    onderwerp: `⚠ Kamerconflict bij vrijmaken — ${vers.adres||""} K${kamerNr}`,
    koppeling_type: "kamerconflict",
    koppeling_id: woningId,
    koppeling_label: `${vers.adres||""} K${kamerNr}`,
    gelezen_door: [],
  }]);
  return { ok: false, huidigeNaam: kamer.naam, huidigeStatus: kamer.status };
}

// Is er voor deze medewerker een vertrekmelding aangemaakt NA het gegeven moment?
// Gebruikt om te voorkomen dat een verouderde verhuizing-/aankomststap een al
// vertrokken medewerker weer in een kamer zet (Dirtu-case, 13-10-2026).
async function heeftVertrekNa(medewerker, sinds) {
  if (!medewerker) return false;
  let q = supabase.from("meldingen").select("id").eq("type", "vertrek").ilike("medewerker", medewerker.trim()).limit(1);
  if (sinds) q = q.gt("created_at", sinds);
  const { data } = await q;
  return !!(data && data.length);
}

// Borgplan laten meeverhuizen (04-11-2026, Grzegorz Najda: verhuisd van Nijverheidsweg 5 K2 naar
// Celebestraat 1 K2, maar zijn borgplan bleef op Goor staan). Het borgplan is gekoppeld aan
// woning_id + kamer; bij een later vertrek zoekt de borgafhandeling (VertrekInfo in BorgModule)
// de vertrekmelding op die woning/kamer — met een oud adres wordt die nooit gevonden.
// Bedragen, termijnen en status blijven ongemoeid: alleen het adres schuift mee.
async function borgplanMeeverhuizen(medewerker, naarWoningId, naarKamer) {
  if (!medewerker || !naarWoningId || !naarKamer) return;
  const { data: plannen } = await supabase.from("borg_plannen")
    .select("id,woning_id,kamer").ilike("naam_medewerker", medewerker.trim()).eq("status", "actief");
  const teVerplaatsen = (plannen||[]).filter(p => p.woning_id !== naarWoningId || String(p.kamer) !== String(naarKamer));
  for (const p of teVerplaatsen) {
    const { error } = await supabase.from("borg_plannen").update({ woning_id: naarWoningId, kamer: naarKamer }).eq("id", p.id);
    if (!error) {
      await supabase.from("activiteiten").insert([{
        type: "borg_verhuisd",
        omschrijving: `🛡️ Borgplan ${medewerker} meeverhuisd naar nieuwe kamer K${naarKamer} (was woning ${p.woning_id||"?"} K${p.kamer||"?"})`,
        gedaan_door: "Systeem",
        extra: { plan_id: p.id, van_woning_id: p.woning_id, van_kamer: p.kamer, naar_woning_id: naarWoningId, naar_kamer: naarKamer },
      }]);
    } else console.error("borgplanMeeverhuizen: update mislukt", p.id, error);
  }
}

// ─── EMAILJS ──────────────────────────────────────────────────────────────────
const EMAILJS_SERVICE  = process.env.REACT_APP_EMAILJS_SERVICE  || "";
const EMAILJS_TEMPLATE = process.env.REACT_APP_EMAILJS_TEMPLATE || "";
const EMAILJS_PUBLIC   = process.env.REACT_APP_EMAILJS_PUBLIC   || "";

async function stuurMail(params) {
  try {
    const res = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        service_id:  EMAILJS_SERVICE,
        template_id: EMAILJS_TEMPLATE,
        user_id:     EMAILJS_PUBLIC,
        template_params: params,
      }),
    });
    if (!res.ok) console.error("EmailJS fout:", await res.text());
  } catch (e) {
    console.error("EmailJS fout:", e);
  }
}

// ─── KLEUREN HUISSTIJL ────────────────────────────────────────────────────────
const C = {
  blauw:     "#1B3A6B", blauwDark: "#132b52", blauwLight:"#2a52a0",
  groen:     "#4A9B3C", groenDark: "#357a2b", groenLight:"#5cb84d",
  bg:        "#f0f4f8", card: "#ffffff", border: "#d1dbe8",
  text:      "#1a2b47", muted: "#6b7a8d", dark: "#0d1f3c",
};

// Gebruikers komen uit Supabase — geen localStorage meer

// ─── STATUS KLEUREN ───────────────────────────────────────────────────────────
const STATUS_MAP = {
  "Lopend":            { bg:"#4A9B3C18", text:"#357a2b", dot:"#4A9B3C" },
  "Vakantie":          { bg:"#14b8a618", text:"#0f766e", dot:"#14b8a6" },
  "Ziek":              { bg:"#eab30818", text:"#a16207", dot:"#eab308" },
  "Beschikbaar":       { bg:"#1B3A6B18", text:"#1B3A6B", dot:"#2a52a0" },
  "Gereserveerd":      { bg:"#f59e0b18", text:"#b45309", dot:"#f59e0b" },
  "Controle":          { bg:"#ef444418", text:"#b91c1c", dot:"#ef4444" },
  "Niet beschikbaar":  { bg:"#8b5cf618", text:"#6d28d9", dot:"#8b5cf6" },
  "Moet aan het werk": { bg:"#f9731618", text:"#c2410c", dot:"#f97316" },
  "Moet weg":          { bg:"#be123c18", text:"#9f1239", dot:"#be123c" },
  "Vertrokken":        { bg:"#71717a18", text:"#3f3f46", dot:"#71717a" },
};
const STATUSSEN = Object.keys(STATUS_MAP);

// Hoe wordt de huur van een bewoner verrekend? Per persoon, op de actieve huurovereenkomst
// (kolom huurovereenkomsten.huur_inhouding; gaat mee bij verhuizing via huurovereenkomsten_sync).
// salaris = ingehouden op het loon van de medewerker; marge = verwerkt in de marge/het tarief
// richting opdrachtgever (niet op de loonstrook). Leeg = nog niet vastgelegd.
const HUUR_INHOUDING = {
  salaris: { label: "Via salaris", icon: "💼", kleur: "#1d4ed8", bg: "#dbeafe" },
  marge:   { label: "Via marge",   icon: "📈", kleur: "#7c3aed", bg: "#ede9fe" },
};
// Zelfde normalisatie als de gegenereerde kolom huurovereenkomsten.naam_sleutel.
function normaliseerNaamSleutel(naam) { return String(naam||"").trim().replace(/\s+/g," ").toLowerCase(); }
function HuurInhoudingBadge({ waarde, leegTonen = false }) {
  const h = HUUR_INHOUDING[waarde];
  if (!h) return leegTonen
    ? <span title={tx("Huur: niet vastgelegd")} style={{padding:"2px 6px",borderRadius:4,background:"#fef3c7",color:"#b45309",fontSize:10,fontWeight:600,whiteSpace:"nowrap",flexShrink:0}}>{tx("💶 ?")}</span>
    : null;
  return <span title={tx(h.label)} style={{padding:"2px 6px",borderRadius:4,background:h.bg,color:h.kleur,fontSize:10,fontWeight:600,whiteSpace:"nowrap",flexShrink:0}}>{tx(h.icon)}</span>;
}

// Bij wie is de bewoner in dienst? Zelfde veld als in Huurcontracten (huurovereenkomsten.werkgever).
const WERKGEVERS = {
  KTP: { label: "KTP Backoffice", kleur: "#1e3a6e", bg: "#1e3a6e18" },
  FP:  { label: "Flexpedia",      kleur: "#0f766e", bg: "#ccfbf1" },
};
function WerkgeverBadge({ waarde }) {
  const w = WERKGEVERS[waarde];
  return <span title={w ? w.label : tx("Werkgever: niet vastgelegd")} style={{padding:"2px 6px",borderRadius:4,background:w?w.bg:"#fef3c7",color:w?w.kleur:"#b45309",fontSize:10,fontWeight:700,whiteSpace:"nowrap",flexShrink:0}}>{w ? waarde : "🏢 ?"}</span>;
}

// Woning gaat eruit (kolommen woningen.afstoten_per + geen_nieuwe_aankomsten, 15-12-2026).
// Rood balkje zodra een van beide is gezet; geen_nieuwe_aankomsten blokkeert nieuwe
// reserveringen, aankomsten en verhuizingen naar de woning (zie addMelding).
function woningGaatEruit(h) { return !!(h && (h.afstoten_per || h.geen_nieuwe_aankomsten)); }
function aankomstGeblokkeerd(h) { return !!h?.geen_nieuwe_aankomsten; }
function AfstotenBalk({ huis, style }) {
  if (!woningGaatEruit(huis)) return null;
  return (
    <div style={{background:"#dc2626",color:"white",borderRadius:6,padding:"5px 10px",fontSize:11.5,fontWeight:700,lineHeight:1.35,...style}}>
      {tx("🔻 Woning gaat eruit")}{huis.afstoten_per?` ${tx("per")} ${fmtDateJaar(huis.afstoten_per)}`:""}
      {aankomstGeblokkeerd(huis)&&<> · {tx("⛔ geen nieuwe aankomsten")}</>}
    </div>
  );
}

// Kamers met deze status tellen mee als "bezet" (bewoner is er nog steeds, alleen tijdelijk anders)
function isBezetStatus(status) { return status === "Lopend" || status === "Ziek"; }

// Per status: optioneel datumveld + hoe dat datumveld heet/eruitziet + wat de automatische
// controletaak moet zeggen zodra de datum verstreken is en de status niet is bijgewerkt.
const STATUS_DATUM = {
  // vanVeld/vanLabel: optionele begindatum (alleen vakantie: wanneer vertrokken). Telt niet mee
  // voor de automatische controle-taak; die kijkt alleen naar `veld` (datum terug).
  "Vakantie": { veld:"vakantieTot",  icon:"🏖", label:"Datum terug", kleur:"#0f766e", vanVeld:"vakantieVan", vanLabel:"Datum vertrek",
    taakTitel:(k)=>`Controleer terugkomst vakantie — ${k.naam||"kamer "+k.k}`,
    taakTekst:(k,h)=>`${k.naam||"Bewoner"} zou terug moeten zijn van vakantie op ${k.vakantieTot} (kamer ${k.k}, ${h.adres}, ${h.stad}). Controleer of dit klopt en zet de kamerstatus terug naar "Lopend", of pas de datum aan als het nog niet zover is.` },
  "Ziek": { veld:"ziekTot", icon:"🤒", label:"Verwachte hersteldatum", kleur:"#a16207",
    taakTitel:(k)=>`Controleer herstel — ${k.naam||"kamer "+k.k}`,
    taakTekst:(k,h)=>`${k.naam||"Bewoner"} zou hersteld/terug moeten zijn op ${k.ziekTot} (kamer ${k.k}, ${h.adres}, ${h.stad}). Controleer de status en werk deze bij.` },
  "Moet weg": { veld:"moetWegVoor", icon:"📦", label:"Uiterlijke vertrekdatum", kleur:"#9f1239",
    taakTitel:(k)=>`Controleer vertrek — ${k.naam||"kamer "+k.k}`,
    taakTekst:(k,h)=>`${k.naam||"Bewoner"} moest voor ${k.moetWegVoor} weg zijn uit kamer ${k.k} (${h.adres}, ${h.stad}). Controleer of dit is gebeurd en werk de kamerstatus bij.` },
  // geenTaak: Controle-status krijgt GEEN automatische taak meer. De echte controle loopt al via de
  // vertrek-/verhuizingstaak (met checklist); een extra "Voer controle uit"-taak was dubbel werk.
  "Controle": { veld:"controleOp", icon:"🔍", label:"Datum controle", kleur:"#b91c1c", geenTaak:true,
    taakTitel:(k)=>`Voer controle uit — kamer ${k.k}`,
    taakTekst:(k,h)=>`Geplande controledatum (${k.controleOp}) voor kamer ${k.k} (${h.adres}, ${h.stad}) is verstreken en de status staat nog op "Controle". Voer de controle uit en werk de status bij.` },
  // rol: aankomsten zijn werk van de collega's, niet van de huismeester (29-09-2026)
  "Gereserveerd": { veld:"aankomstDatum", icon:"📅", label:"Verwachte aankomstdatum", kleur:"#b45309", rol:"collega",
    taakTitel:(k)=>`Controleer aankomst — ${k.naam||"kamer "+k.k}`,
    taakTekst:(k,h)=>`${k.naam||"Bewoner"} zou aangekomen moeten zijn op ${k.aankomstDatum} in kamer ${k.k} (${h.adres}, ${h.stad}), maar de kamer staat nog op "Gereserveerd". Controleer of de aankomst heeft plaatsgevonden en werk de kamerstatus bij naar "Lopend", of pas de datum aan als de aankomst is verzet.` },
};
const STATUS_DATUM_VELDEN = Object.values(STATUS_DATUM).flatMap(c=>c.vanVeld?[c.vanVeld,c.veld]:[c.veld]); // alle mogelijke datumvelden, voor het opschonen bij opslaan

// Bewaar alleen het datumveld dat bij de huidige status hoort; maak de rest leeg.
// Voorkomt dat een oude "terugkomstdatum" blijft hangen nadat de status is gewijzigd.
function sanitizeKamerDatums(waarden) {
  const schoon = {...waarden};
  STATUS_DATUM_VELDEN.forEach(v => { schoon[v] = ""; });
  const dc = STATUS_DATUM[waarden.status];
  if (dc) schoon[dc.veld] = waarden[dc.veld] || "";
  if (dc?.vanVeld) schoon[dc.vanVeld] = waarden[dc.vanVeld] || "";
  return schoon;
}

// "vanaf 01-07 · terug 21-07" voor statussen met een begindatum (vakantie), anders alleen de einddatum.
function statusPeriodeTekst(dc, k) {
  const van = dc?.vanVeld ? k[dc.vanVeld] : null;
  const tot = k[dc.veld];
  if (van && tot) return `${tx("weg")} ${van} · ${tx("terug")} ${tot}`;
  if (van) return `${tx("weg")} ${van} · ${tx("terug onbekend")}`;
  return tot || "";
}

// Datumvelden bij een status: bij vakantie twee (vertrek + terug), anders één.
function StatusDatumVelden({ dc, waarden, onChange, compact = false }) {
  const lblStyle = {fontSize:10,fontWeight:600,color:dc.kleur,display:"block",marginBottom:3,textTransform:"uppercase",letterSpacing:".5px"};
  const inStyle = compact ? {fontSize:12,padding:"6px 10px"} : {fontSize:12};
  const van = dc.vanVeld ? waarden[dc.vanVeld] : null;
  const tot = waarden[dc.veld];
  const veld = (key, label) => (
    <div style={{flex:1,minWidth:130}}>
      <label style={lblStyle}>{tx(dc.icon)} {tx(label)}</label>
      <WeekDatePicker className="fi" value={waarden[key]||""} onChange={v=>onChange(key, v)} style={inStyle}/>
    </div>
  );
  return (
    <div style={{marginBottom:8}}>
      <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
        {dc.vanVeld && veld(dc.vanVeld, dc.vanLabel)}
        {veld(dc.veld, dc.label)}
      </div>
      {van && tot && van > tot && <div style={{fontSize:11,color:"#c2410c",marginTop:4}}>{tx("⚠️ Datum vertrek ligt na datum terug.")}</div>}
    </div>
  );
}

// ─── CHECKLIST FALLBACK (worden geladen uit Supabase) ────────────────────────
// Items worden dynamisch geladen — hier alleen lege arrays als fallback
const CHECKLIST_WEKELIJKS_FB = [];
const CHECKLIST_4WEKELIJKS_FB = [];
const CHECKLIST_KWARTAAL_FB = [];

// ─── DAGINDELING HUISMEESTER ──────────────────────────────────────────────────
const DAGPLANNING = {
  ma: { label: "Maandag", kleur: C.blauw,    icon: "🔍", focus: "Kamers controleren & meldingen verwerken", taken: ["Openstaande meldingen doornemen in de app", "Vertrokken kamers controleren en vrijgeven", "Schade of problemen documenteren via de app", "Planning week doornemen"] },
  di: { label: "Dinsdag", kleur: "#7c3aed",  icon: "🔧", focus: "Kleine klusjes – Noord omgeving", taken: ["Lamp vervangen indien gemeld", "Rookmelders controleren", "Kleine reparaties afhandelen", "Woningen: Coevorden, De Krim, Rijssen"] },
  wo: { label: "Woensdag", kleur: C.groen,   icon: "🔧", focus: "Kleine klusjes – Midden omgeving", taken: ["Lamp vervangen indien gemeld", "Lekkages/vocht controleren", "Kleine reparaties afhandelen", "Woningen: Goor, Rijssen"] },
  do: { label: "Donderdag", kleur: "#f59e0b", icon: "🔧", focus: "Kleine klusjes – Zuid omgeving", taken: ["Lamp vervangen indien gemeld", "Sloten en deuren controleren", "Kleine reparaties afhandelen", "Woningen: Almelo, Enschede"] },
  vr: { label: "Vrijdag", kleur: "#ef4444",  icon: "✅", focus: "Controles & administratie", taken: ["Wekelijkse checklist afvinken", "Meldingen afsluiten in de app", "Weekrapportage bijwerken"] },
};

// ─── HELPERS ─────────────────────────────────────────────────────────────────
function fmtDate(d) { const dt = typeof d==="string"?new Date(d):d; return dt.toLocaleDateString("nl-NL",{day:"2-digit",month:"2-digit"}); }
function fmtDateJaar(d) { if(!d) return "—"; const dt = typeof d==="string"?new Date(d):d; return dt.toLocaleDateString("nl-NL",{day:"2-digit",month:"2-digit",year:"numeric"}); }
// 15-10-2026: reservering die 3+ dagen over de verwachte aankomstdatum is en nog open staat
// = aankomst nooit geregistreerd (case Kamil Wozniak: woonde 4 weken op K2 zonder kamer/borg).
// Geeft het aantal dagen over datum terug, of 0 als het (nog) geen signaal is.
const RESERVERING_VERLOPEN_DAGEN = 3;
function reserveringDagenOver(m) {
  if (!m || m.type !== "reservering" || m.status !== "open" || !m.datum) return 0;
  const nu = new Date(); const vandaag = Date.UTC(nu.getFullYear(), nu.getMonth(), nu.getDate());
  const [y, mm, d] = String(m.datum).slice(0, 10).split("-").map(Number);
  if (!y || !mm || !d) return 0;
  const dagen = Math.round((vandaag - Date.UTC(y, mm - 1, d)) / 86400000);
  return dagen >= RESERVERING_VERLOPEN_DAGEN ? dagen : 0;
}
function fmtTime(d) { const dt = typeof d==="string"?new Date(d):d; return dt.toLocaleTimeString("nl-NL",{hour:"2-digit",minute:"2-digit"}); }
function fmtFull(d) { return `${fmtDate(d)} ${fmtTime(d)}`; }
function todayISO() { return new Date().toISOString().slice(0,10); }
// 20-11-2026 (Kasper Eduard Christian, Am Busch 43-5 K1): een reservering met verwachte aankomst
// 21-11 werd op 19-11 "zelf afgehandeld" met notitie "Komt later aan" -> kamer ging direct op
// Lopend. Afhandelen van een reservering mag de kamer alleen op Lopend zetten als de aankomstdatum
// bereikt is. Kamerdatum gaat voor (die is actueel), anders de datum op de melding.
function aankomstNogInToekomst(kamer, melding) {
  const d = kamer?.aankomstDatum || melding?.datum;
  return !!d && d > todayISO();
}


// 20-11-2026 (verzoek Harald, besluit Liset): inschrijfplicht gemeente op 2 adressen.
const INSCHRIJFPLICHT_WONING_IDS = [10, 5]; // 10 = Deldensestraat 25 Goor, 5 = Rietstraat 28 Almelo
const TAAKTYPE_INSCHRIJVING = "inschrijving_gemeente";
function lokaleDatumISO(d) { return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`; }
function plusDagenISO(iso, n) { const [y,m,d] = String(iso).slice(0,10).split("-").map(Number); return lokaleDatumISO(new Date(y, m-1, d+n)); }
function taakNogVerborgen(t) { return t?.type === TAAKTYPE_INSCHRIJVING && t.status !== "gedaan" && t.ingepland_op && t.ingepland_op > lokaleDatumISO(new Date()); }
function dagVanDeWeek() { return ["zo","ma","di","wo","do","vr","za"][new Date().getDay()]; }

// ─── MAIN APP ─────────────────────────────────────────────────────────────────
function App() {
  // Sessie = { token, gebruiker:{id,naam,rol} }. Het token wordt door de database gecontroleerd
  // (app_sessie_check). De oude sleutel "ktp_sessie" (zonder token) wordt genegeerd en opgeruimd.
  const [sessie, setSessie] = useState(() => {
    try {
      localStorage.removeItem("ktp_sessie");
      const s = localStorage.getItem("ktp_sessie_v2");
      const obj = s ? JSON.parse(s) : null;
      return obj && obj.token && obj.gebruiker ? obj : null;
    } catch { return null; }
  });
  const gebruikerEcht = sessie?.gebruiker || null;
  // "Bekijk als"-modus (alleen Liset): de app toont zich zoals een andere rol hem ziet, om collega's te helpen.
  // Alleen weergave in de browser — rechten in de database blijven die van Liset, acties worden op haar naam gelogd.
  const kanBekijkenAls = gebruikerEcht?.naam?.trim().toLowerCase() === "liset";
  const [bekijkAlsRol, setBekijkAlsRol] = useState(null);
  const gebruiker = gebruikerEcht && kanBekijkenAls && bekijkAlsRol
    ? { ...gebruikerEcht, rol: bekijkAlsRol, bekijkModus: true } : gebruikerEcht;
  const sessieToken = sessie?.token || null;
  // null = niets; { verplicht, oudePin? } = scherm "nieuwe pincode kiezen" tonen
  const [pinWijzigen, setPinWijzigen] = useState(null);
  const [taal, setTaal] = useState(() => { try { return localStorage.getItem("ktp_taal")||"nl"; } catch { return "nl"; } });
  zetTaal(taal); // centrale taal voor tx() — moet vóór het renderen van de schermen staan
  useEffect(() => { try { document.documentElement.lang = taal; } catch {} }, [taal]);
  const [gebruikers, setGebruikers] = useState([]);
  const [houses, setHouses] = useState([]);
  const [gearchiveerdeHouses, setGearchiveerdeHouses] = useState([]);
  const [meldingen, setMeldingen] = useState([]);
  const [taken, setTaken] = useState([]);
  const [checklists, setChecklists] = useState([]);
  const [checklistItems, setChecklistItems] = useState([]);
  const [activiteiten, setActiviteiten] = useState([]);
  const [dagplanningDB, setDagplanningDB] = useState([]);
  const [autoMeldingenApp, setAutoMeldingenApp] = useState([]);
  const [ongelzenAutoReacties, setOngelzenAutoReacties] = useState(0);
  const [ongelzenBerichten, setOngelzenBerichten] = useState(0);
  // SNF-controleur (gebruikers.snf_controleur, bv. Liane): ziet de SNF-tab en mag herstelpunten goed-/afkeuren.
  // Apart opgehaald: ontbreekt de kolom (nog), dan faalt alleen dit en niet de gebruikerslijst/login.
  const [snfControleur, setSnfControleur] = useState(false);
  const [loading, setLoading] = useState(true);
  const [tab, setTabState] = useState("melding");
  function setTab(t) {
    try { localStorage.setItem("ktp_tab", t); } catch {}
    // Nieuwe app-versie klaar? Dan bij wisselen van menu automatisch vernieuwen: het vorige scherm
    // verdwijnt toch al, dus er gaat geen half ingevuld formulier verloren. Tab en login blijven bewaard.
    if (nieuweVersie) { window.location.reload(); return; }
    setTabState(t);
  }
  const [toast, setToast] = useState(null);

  // Herstel tab na refresh op basis van opgeslagen waarde
  useEffect(() => {
    try {
      const opgeslagenTab = localStorage.getItem("ktp_tab");
      if (opgeslagenTab) setTabState(opgeslagenTab);
    } catch {}
  }, []);

  const loadChecklistItems = useCallback(async () => {
    const { data, error } = await supabase.from("checklist_items").select("*").eq("actief", true).order("type").order("volgorde");
    if (error) { console.error("checklist_items:", error); return; }
    setChecklistItems(data || []);
  }, []);

  const loadActiviteiten = useCallback(async () => {
    const { data, error } = await supabase.from("activiteiten").select("*").order("created_at", { ascending: false }).limit(200);
    if (error) { console.error("activiteiten:", error); return; }
    setActiviteiten(data || []);
  }, []);

  const loadOngelzenBerichten = useCallback(async (naam) => {
    if (!naam) return;
    const { data } = await supabase.from("berichten").select("id, gelezen_door, aan, van")
      .or(`aan.is.null,aan.eq.${naam},van.eq.${naam}`);
    const ongelezen = (data || []).filter(b => !(b.gelezen_door || []).includes(naam)).length;
    setOngelzenBerichten(ongelezen);
  }, []);

  const loadAutoMeldingenApp = useCallback(async () => {
    try {
      const { data } = await supabase.from("auto_meldingen")
        .select("*")
        .in("actie", ["storing", "reservering"])
        .eq("status", "open")
        .order("created_at", { ascending: false });
      setAutoMeldingenApp(data || []);
    } catch(e) { /* niet kritiek, app blijft werken */ }
  }, []);

  const loadOngelzenAutoReacties = useCallback(async (naam) => {
    const { data } = await supabase.from("auto_meldingen")
      .select("id").eq("reactie_gelezen", false).not("backoffice_reactie", "is", null).eq("ingediend_door", naam||"");
    setOngelzenAutoReacties(data?.length || 0);
  }, []);

  // Keep-alive: ping database elke 3 dagen zodat Supabase niet pauzeert
  useEffect(() => {
    const keepAlive = async () => {
      try {
        await supabase.from("gebruikers").select("id").limit(1);
        console.log("✓ Supabase keep-alive ping");
      } catch(e) { console.log("Keep-alive mislukt:", e); }
    };
    keepAlive(); // Direct bij opstarten
    const interval = setInterval(keepAlive, 1000 * 60 * 60 * 24 * 3); // elke 3 dagen
    return () => clearInterval(interval);
  }, []);

  const loadDagplanning = useCallback(async () => {
    const { data, error } = await supabase.from("dagplanning").select("*").order("volgorde");
    if (error) { console.error("dagplanning:", error); return; }
    setDagplanningDB(data || []);
  }, []);

  const loadGebruikers = useCallback(async () => {
    // Alleen niet-gevoelige kolommen: pincodes worden nooit meer naar de browser gestuurd
    const { data, error } = await supabase.from("gebruikers").select("id,naam,rol,actief").eq("actief", true).order("rol").order("naam");
    if (error) { console.error("gebruikers:", error); return; }
    setGebruikers(data || []);
  }, []);

  const loadHouses = useCallback(async () => {
    const { data, error } = await supabase.from("woningen").select("*").order("stad").order("adres").neq("gearchiveerd", true);
    if (error) { console.error(error); return; }
    setHouses(data.map(h => ({ ...h, kamers: sorteerKamers(h.kamers) })));
  }, []);

  const loadGearchiveerdeHouses = useCallback(async () => {
    const { data, error } = await supabase.from("woningen").select("*").order("stad").order("adres").eq("gearchiveerd", true);
    if (error) { console.error(error); return; }
    setGearchiveerdeHouses(data.map(h => ({ ...h, kamers: sorteerKamers(h.kamers) })));
  }, []);

  const loadMeldingen = useCallback(async () => {
    const { data, error } = await supabase.from("meldingen").select("*").order("created_at", { ascending: false });
    if (error) { console.error(error); return; }
    setMeldingen(data);
  }, []);

  const loadTaken = useCallback(async () => {
    const { data, error } = await supabase.from("taken").select("*").order("created_at", { ascending: false });
    if (error) { console.error("taken:", error); return; }
    setTaken((data || []).filter(t => !taakNogVerborgen(t)));
  }, []);

  const loadChecklists = useCallback(async () => {
    const { data, error } = await supabase.from("checklists").select("*").order("created_at", { ascending: false });
    if (error) { console.error("checklists:", error); return; }
    setChecklists(data || []);
  }, []);

  useEffect(() => {
    async function init() {
      setLoading(true);
      try {
        await Promise.all([loadGebruikers(), loadHouses(), loadGearchiveerdeHouses(), loadMeldingen(), loadTaken(), loadChecklists(), loadChecklistItems(), loadActiviteiten(), loadDagplanning()]);
      } catch(e) {
        console.error("Init fout:", e);
      }
      setLoading(false);
      loadAutoMeldingenApp();
    }
    init();
  }, [loadGebruikers, loadHouses, loadMeldingen, loadTaken, loadChecklists, loadChecklistItems, loadActiviteiten, loadAutoMeldingenApp]);

  // Realtime met herverbinding (2026-10-12): de kanalen werden 1x geopend en daarna nooit meer
  // gecontroleerd. Viel de verbinding weg (wifi, slaapstand, Supabase-timeout), dan kwamen er
  // stil geen wijzigingen meer binnen. Nu: bij een storing opnieuw verbinden (5s, 10s, 20s ... max 60s)
  // en zodra het kanaal weer actief is de tabel opnieuw ophalen, zodat gemiste wijzigingen binnenkomen.
  useEffect(() => {
    const tabellen = [
      ["mel-rt","meldingen",loadMeldingen], ["won-rt","woningen",loadHouses], ["tak-rt","taken",loadTaken],
      ["chk-rt","checklists",loadChecklists], ["gbr-rt","gebruikers",loadGebruikers], ["chi-rt","checklist_items",loadChecklistItems],
      ["act-rt","activiteiten",loadActiviteiten], ["dag-rt","dagplanning",loadDagplanning],
    ];
    let gestopt = false;
    const kanalen = {}, timers = {}, pogingen = {}, gemist = {};
    const verbind = (naam, tabel, laad) => {
      // Unieke naam per poging: een oud kanaal dat offline niet netjes afsluit blijft anders hergebruikt.
      const ch = supabase.channel(`${naam}-${Date.now()}`)
        .on("postgres_changes",{event:"*",schema:"public",table:tabel},()=>laad())
        .subscribe(status => {
          if (gestopt || kanalen[naam] !== ch) return;
          if (status === "SUBSCRIBED") {
            if (gemist[naam]) laad(); // wijzigingen tijdens de storing alsnog ophalen
            gemist[naam] = false; pogingen[naam] = 0;
          } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
            gemist[naam] = true;
            if (timers[naam]) return;
            const wacht = Math.min(60000, 5000 * 2 ** (pogingen[naam] || 0));
            pogingen[naam] = (pogingen[naam] || 0) + 1;
            timers[naam] = setTimeout(() => {
              timers[naam] = null;
              if (gestopt || ch.state === "joined") return; // supabase heeft zelf al herverbonden
              kanalen[naam] = null;
              supabase.removeChannel(ch).catch(()=>{});
              verbind(naam, tabel, laad);
            }, wacht);
          }
        });
      kanalen[naam] = ch;
    };
    tabellen.forEach(([naam, tabel, laad]) => verbind(naam, tabel, laad));
    return () => {
      gestopt = true;
      Object.values(timers).forEach(t => t && clearTimeout(t));
      Object.values(kanalen).forEach(ch => ch && supabase.removeChannel(ch));
    };
  }, [loadHouses, loadMeldingen, loadTaken, loadChecklists, loadGebruikers, loadChecklistItems, loadActiviteiten, loadDagplanning]);

  // Her-synchroniseren (2026-10-08): de realtime-verbinding valt weg als een laptop slaapt of
  // een tab dagen openstaat, en gemiste wijzigingen kwamen daarna nooit meer binnen (Log liep
  // 13 meldingen achter). Nu: bij terugkomen in de tab, focus of netwerk terug alles opnieuw
  // ophalen — max. 1x per 30 sec om de database niet te belasten.
  const laatsteSync = useRef(Date.now());
  // Nieuwe-versie-check (2026-10-12): een tabblad dat dagen openstaat draait de OUDE app-code,
  // dus ook oude fixes ontbreken. Bij elke her-sync vergelijken we de main-JS van de server met
  // die van dit tabblad; anders tonen we een balk "Nieuwe versie — klik om te vernieuwen".
  const [nieuweVersie, setNieuweVersie] = useState(false);
  const mijnBundel = useRef((document.querySelector('script[src*="/static/js/main."]')||{}).src?.match(/main\.[a-z0-9]+\.js/)?.[0]||null);
  const checkVersie = useCallback(async () => {
    if (!mijnBundel.current) return; // lokaal (npm start): geen hash
    try {
      const html = await fetch("/index.html", { cache: "no-store" }).then(r => r.text());
      const server = html.match(/main\.[a-z0-9]+\.js/)?.[0];
      if (server && server !== mijnBundel.current) setNieuweVersie(true);
    } catch {}
  }, []);
  // Alles opnieuw ophalen (max. 1x per 30 sec). Ook aangeroepen bij wisselen van menu-tab,
  // zodat Log/Woningen nooit oude gegevens tonen als de realtime-verbinding stil is gevallen.
  const herlaadAlles = useCallback((forceer=false) => {
    if (!forceer && Date.now() - laatsteSync.current < 30000) return;
    laatsteSync.current = Date.now();
    loadMeldingen(); loadTaken(); loadActiviteiten(); loadHouses(); loadChecklists();
    checkVersie();
  }, [loadMeldingen, loadTaken, loadActiviteiten, loadHouses, loadChecklists, checkVersie]);
  useEffect(() => {
    const herlaad = () => {
      if (document.visibilityState !== "visible") return;
      herlaadAlles();
    };
    document.addEventListener("visibilitychange", herlaad);
    window.addEventListener("focus", herlaad);
    window.addEventListener("online", herlaad);
    const iv = setInterval(herlaad, 10 * 60 * 1000); // vangnet als de tab lang op de voorgrond staat
    return () => { document.removeEventListener("visibilitychange", herlaad); window.removeEventListener("focus", herlaad); window.removeEventListener("online", herlaad); clearInterval(iv); };
  }, [herlaadAlles]);
  // Bij elk wisselen van menu-tab verversen (zelfde 30-sec-rem).
  useEffect(() => { herlaadAlles(); }, [tab, herlaadAlles]);

  // Statuscontrole: als het datumveld van Vakantie/Ziek/Moet weg/Controle is verstreken,
  // automatisch een taak aanmaken voor de huismeester om te controleren of de status nog klopt.
  // Dubbele taken worden voorkomen via een sessie-guard + check op reeds openstaande taken.
  const statusCheckGedaan = useRef(new Set());
  useEffect(() => {
    if (loading) return;
    const vandaag = todayISO();
    houses.forEach(h => {
      (h.kamers || []).forEach(k => {
        const dc = STATUS_DATUM[k.status];
        if (!dc || dc.geenTaak) return;
        const datum = k[dc.veld];
        if (!datum || datum > vandaag) return;
        const guardKey = `${h.id}-${k.k}-${k.status}-${datum}`;
        if (statusCheckGedaan.current.has(guardKey)) return;
        statusCheckGedaan.current.add(guardKey);
        const taakTitel = dc.taakTitel(k);
        // Check rechtstreeks in de database (niet in de lokale 'taken'-lijst: die is door de
        // Supabase-limiet van 1000 rijen niet volledig). Een taak telt als "al gedaan" als hij
        // nog open staat, óf als hij op/na de huidige statusdatum is aangemaakt (ook als hij al
        // is afgevinkt). Zo komt een afgevinkte controle niet na elke refresh terug; pas als de
        // datum wordt aangepast en die nieuwe datum weer verstrijkt, volgt een nieuwe taak.
        supabase.from("taken").select("id")
          .eq("woning_id", h.id).eq("kamer", k.k).eq("titel", taakTitel)
          .or(`status.eq.open,created_at.gte.${datum}`)
          .limit(1)
          .then(({ data: bestaand, error: chkErr }) => {
            if (chkErr || (bestaand && bestaand.length > 0)) return;
            supabase.from("taken").insert([{
              titel: taakTitel,
              omschrijving: dc.taakTekst(k, h),
              woning_id: h.id, kamer: k.k, prioriteit: "normaal", voor_rol: dc.rol || "huismeester",
              status: "open", aangemaakt_door: "Systeem (statuscontrole)",
            }]).then(({ error }) => { if (!error) loadTaken(); });
          });
      });
    });
  }, [houses, loading, loadTaken]);

  // Opruimen: statuscontrole-taken die niet meer kloppen met de kamer automatisch sluiten.
  // Aanleiding 13-10-2026 (Katarzyna Bulinska): reservering geannuleerd en kamer op Beschikbaar
  // gezet, maar "Controleer aankomst" bleef open + geblokkeerd hangen en wekte de indruk dat er
  // nog ergens een reservering liep. Werkt voor elke oorzaak: annulering, verplaatsing, handmatige
  // statuswijziging, andere naam op de kamer of een datum die naar de toekomst is verzet.
  // Altijd met verse kamerdata uit de database (niet de lokale state), zodat een geldige taak
  // nooit op basis van verouderde gegevens wordt gesloten.
  const opruimBezig = useRef(false);
  useEffect(() => {
    if (loading || opruimBezig.current) return;
    opruimBezig.current = true;
    (async () => {
      try {
        const { data: open } = await supabase.from("taken")
          .select("id, titel, woning_id, kamer, huismeester_opmerking")
          .eq("status", "open").eq("aangemaakt_door", "Systeem (statuscontrole)");
        if (!open || open.length === 0) return;
        const woningIds = [...new Set(open.map(t => t.woning_id).filter(Boolean))];
        const { data: ws, error } = await supabase.from("woningen").select("id, adres, kamers").in("id", woningIds);
        if (error || !ws) return;
        const vandaag = todayISO();
        let gesloten = 0;
        for (const t of open) {
          const w = ws.find(x => x.id === t.woning_id);
          if (!w) continue; // woning onbekend: niet automatisch sluiten, liever handmatig bekijken
          const kamer = (w.kamers || []).find(k => k.k === t.kamer);
          const dc = kamer ? STATUS_DATUM[kamer.status] : null;
          const datum = dc ? kamer[dc.veld] : null;
          const nogGeldig = dc && !dc.geenTaak && datum && datum <= vandaag && dc.taakTitel(kamer) === t.titel;
          if (nogGeldig) continue;
          // Vertrek gemeld (kamer naar "Controle"): de signaaltaak "Controleer vertrek" is dan
          // vervangen door de echte controletaak "Kamer controleren na vertrek". Expliciet zo
          // benoemen, anders leest het als "gecontroleerd" terwijl er nog niets is nagekeken
          // (aanleiding 14-12-2026, Dariusz Szarntke).
          const vervangen = kamer && kamer.status === "Controle" && t.titel.startsWith("Controleer vertrek");
          const reden = vervangen ? `nog NIET gecontroleerd — vervangen door taak "Kamer controleren na vertrek" (huismeester)`
            : !kamer ? "kamer bestaat niet meer"
            : (!dc || dc.geenTaak) ? `kamer staat nu op "${kamer.status}"`
            : dc.taakTitel(kamer) !== t.titel ? `kamer staat nu op naam van ${kamer.naam || "niemand"} (${kamer.status})`
            : `datum verzet naar ${datum || "(leeg)"}`;
          const { data: upd, error: upErr } = await supabase.from("taken").update({
            status: "gedaan", geblokkeerd: false,
            afgehandeld_op: new Date().toISOString(), afgehandeld_door: "Systeem (statuscontrole)",
            huismeester_opmerking: [t.huismeester_opmerking, `Automatisch gesloten: ${reden}`].filter(Boolean).join(" | "),
          }).eq("id", t.id).eq("status", "open").select("id");
          if (upErr || !upd || upd.length === 0) continue; // al door een ander apparaat gesloten
          gesloten++;
          await supabase.from("activiteiten").insert([{
            type: "taak_afgehandeld", gedaan_door: "Systeem (statuscontrole)",
            omschrijving: vervangen
              ? `🔁 Signaaltaak vervangen: ${t.titel} — ${w.adres} K${t.kamer} (${reden})`
              : `🧹 Taak automatisch gesloten: ${t.titel} — ${w.adres} K${t.kamer} (${reden})`,
            extra: { taak_id: t.id },
          }]);
        }
        if (gesloten > 0) { loadTaken(); loadActiviteiten(); }
      } finally {
        opruimBezig.current = false;
      }
    })();
  }, [houses, loading, loadTaken, loadActiviteiten]);

  function showToast(msg, type="ok") { setToast({msg,type}); setTimeout(()=>setToast(null),3500); }

  function bewaarSessie(s) {
    try { if (s) localStorage.setItem("ktp_sessie_v2", JSON.stringify(s)); else localStorage.removeItem("ktp_sessie_v2"); } catch {}
    setSessie(s);
  }

  // res = antwoord van app_login: { token, gebruiker, pin_moet_wijzigen }
  function login(res, oudePin) {
    const g = res.gebruiker;
    bewaarSessie({ token: res.token, gebruiker: g });
    setBekijkAlsRol(null);
    setPinWijzigen(res.pin_moet_wijzigen ? { verplicht: true, oudePin } : null);
    setTab(g.rol==="collega"||g.rol==="financieel"?"taken":g.rol==="huismeester"?"todo":"taken");
    loadOngelzenAutoReacties(g.naam);
    loadOngelzenBerichten(g.naam);
  }

  function wisselTaal(nieuweTaal) {
    setTaal(nieuweTaal);
    try { localStorage.setItem("ktp_taal", nieuweTaal); } catch {}
  }
  function logout() {
    if (sessieToken) supabase.rpc("app_logout", { p_token: sessieToken }).then(()=>{}, ()=>{});
    try { localStorage.removeItem("ktp_sessie"); localStorage.removeItem("ktp_tab"); } catch {}
    bewaarSessie(null);
    setPinWijzigen(null);
    setBekijkAlsRol(null);
  }

  // Sessiecontrole: bij openen, elke 5 minuten en zodra de app weer op de voorgrond komt.
  // Gedeactiveerde gebruiker, verlopen sessie of "iedereen uitloggen" => direct uitgelogd.
  useEffect(() => {
    if (!sessieToken) return;
    let actief = true;
    const check = async () => {
      const { data, error } = await supabase.rpc("app_sessie_check", { p_token: sessieToken });
      if (!actief || error) return; // netwerkfout: niet uitloggen, volgende keer opnieuw
      if (!data?.ok) {
        try { localStorage.removeItem("ktp_sessie_v2"); localStorage.removeItem("ktp_tab"); } catch {}
        setSessie(null); setPinWijzigen(null);
        setToast({ msg: "Je bent uitgelogd. Log opnieuw in.", type: "err" }); setTimeout(()=>setToast(null), 5000);
        return;
      }
      if (data.pin_moet_wijzigen) setPinWijzigen(p => p || { verplicht: true });
      setSessie(prev => {
        if (!prev || prev.token !== sessieToken) return prev;
        const g = data.gebruiker;
        if (g && (g.naam !== prev.gebruiker.naam || g.rol !== prev.gebruiker.rol)) {
          const nieuw = { ...prev, gebruiker: g };
          try { localStorage.setItem("ktp_sessie_v2", JSON.stringify(nieuw)); } catch {}
          return nieuw;
        }
        return prev;
      });
    };
    check();
    const iv = setInterval(check, 5 * 60 * 1000);
    const opVoorgrond = () => { if (document.visibilityState === "visible") check(); };
    document.addEventListener("visibilitychange", opVoorgrond);
    window.addEventListener("focus", opVoorgrond);
    return () => { actief = false; clearInterval(iv); document.removeEventListener("visibilitychange", opVoorgrond); window.removeEventListener("focus", opVoorgrond); };
  }, [sessieToken]);
  useEffect(() => {
    const id = sessie?.gebruiker?.id;
    if (!id) { setSnfControleur(false); return; }
    supabase.from("gebruikers").select("snf_controleur").eq("id", id).maybeSingle()
      .then(({ data }) => setSnfControleur(!!data?.snf_controleur), () => setSnfControleur(false));
  }, [sessie?.gebruiker?.id]);
  // Gebruikersbeheer loopt via beveiligde databasefuncties (alleen backoffice, gecontroleerd op sessie)
  async function gebruikerRpc(fn, params, okTekst) {
    const { data, error } = await supabase.rpc(fn, { p_token: sessieToken, ...params });
    if (error || !data?.ok) { showToast(data?.fout || "Actie mislukt (geen rechten of sessie verlopen)", "err"); return false; }
    if (okTekst) showToast(okTekst);
    await loadGebruikers(); return true;
  }
  async function voegGebruikerToe(g) {
    return gebruikerRpc("app_gebruiker_opslaan", { p_id: null, p_naam: g.naam, p_rol: g.rol, p_tijdelijke_pin: g.pin }, `✓ ${g.naam} toegevoegd — geef de tijdelijke pincode persoonlijk door`);
  }
  async function updateGebruiker(id, updates) {
    return gebruikerRpc("app_gebruiker_opslaan", { p_id: id, p_naam: updates.naam, p_rol: updates.rol, p_tijdelijke_pin: updates.pin || null },
      updates.pin ? "✓ Opgeslagen — tijdelijke pincode ingesteld, bestaande sessies uitgelogd" : "✓ Opgeslagen");
  }
  async function verwijderGebruiker(id) {
    return gebruikerRpc("app_gebruiker_deactiveren", { p_id: id }, "✓ Gebruiker verwijderd en direct uitgelogd");
  }
  async function iedereenUitloggen(nieuwePinVerplicht) {
    return gebruikerRpc("app_iedereen_uitloggen", { p_nieuwe_pin_verplicht: nieuwePinVerplicht },
      nieuwePinVerplicht ? "✓ Iedereen wordt uitgelogd en moet een nieuwe pincode kiezen" : "✓ Iedereen wordt uitgelogd");
  }

  async function addMelding(m) {
    // Blokkade (15-12-2026): woning gaat eruit → geen nieuwe reserveringen/aankomsten/verhuizingen.
    // Uitzondering: aankomst van iemand die al een reservering op die kamer had (staat er al op).
    if (["aankomst","reservering","verhuizing"].includes(m.type)) {
      const doel = houses.find(h => h.id === Number(m.huisId));
      if (aankomstGeblokkeerd(doel)) {
        const kamerObj = (doel.kamers || []).find(k => k.k === m.kamer);
        const hadReservering = m.type === "aankomst" && kamerObj?.status === "Gereserveerd"
          && normaliseerNaam(kamerObj.naam || "").toLowerCase() === normaliseerNaam(m.medewerker || "").toLowerCase();
        if (!hadReservering) {
          showToast(txv("⛔ {0} gaat eruit: geen nieuwe aankomsten. Kies een andere woning.", doel.adres), "err");
          return;
        }
      }
    }
    // Guard: voorkom dubbele aankomstmelding voor dezelfde persoon + datum.
    // Geannuleerde meldingen tellen niet mee (2026-11-11, Mircea Craciun: aankomst K3 geannuleerd,
    // nieuwe aankomst K2 op dezelfde datum werd geweigerd).
    if (m.type === "aankomst" && m.medewerker) {
      const { data: dubbel } = await supabase.from("meldingen")
        .select("id").eq("type","aankomst").eq("medewerker",m.medewerker).eq("datum",m.datum)
        .neq("status","geannuleerd").limit(1);
      if (dubbel && dubbel.length > 0) {
        showToast(txv("Er bestaat al een aankomstmelding voor {0} op {1}", m.medewerker, m.datum), "err");
        return;
      }
    }
    // Waarschuwing (2026-10-13): aankomstmelding terwijl er al een open verhuizing loopt.
    // Aanleiding: Kamil Pelkowski — verhuizing Coevorderweg 135 K6 -> Krommendijk 14 K3 stond
    // open, en er werd daarnaast een aankomstmelding voor Krommendijk K3 gemaakt -> dubbele
    // taken (aankomst begeleiden + verwerken) naast de verhuistaken. Een verhuizing dekt de
    // aankomst op het nieuwe adres al. Geen harde blokkade: in een uitzonderingsgeval kan het
    // toch bewust, maar standaard (Annuleren) wordt er niets aangemaakt.
    if (m.type === "aankomst" && m.medewerker) {
      const { data: openVerhuizing } = await supabase.from("meldingen")
        .select("id, datum, woning_id, kamer, van_woning_id, van_kamer")
        .eq("type","verhuizing").ilike("medewerker", m.medewerker.trim())
        .not("status","in","(afgehandeld,verwerkt,geannuleerd)")
        .order("created_at",{ascending:false}).limit(1);
      const v = openVerhuizing && openVerhuizing[0];
      if (v) {
        const adres = id => houses.find(h => h.id === id)?.adres || "?";
        const ok = window.confirm(
          `Let op: er staat al een open verhuizing voor ${m.medewerker}:\n` +
          `${adres(v.van_woning_id)} K${v.van_kamer || "?"} → ${adres(v.woning_id)} K${v.kamer || "?"} (${v.datum || "geen datum"})\n\n` +
          `Een verhuizing dekt de aankomst op het nieuwe adres al. Een extra aankomstmelding geeft dubbele taken.\n\n` +
          `OK = toch een aparte aankomstmelding maken\nAnnuleren = niets aanmaken (aanbevolen)`
        );
        if (!ok) { showToast(txv("Geen aankomstmelding aangemaakt — verhuizing #{0} loopt al", v.id)); return; }
      }
    }
    // Guard (2026-10-08): voorkom een tweede vertrekmelding voor dezelfde persoon + kamer
    // zolang er nog één openstaat. Aanleiding: Lynn meldde Michal Kocon (Coevorderweg 135 K3)
    // een dag later opnieuw af om een opmerking kwijt te kunnen -> 2 open meldingen + 2
    // controletaken voor één vertrek. Nu wordt de opmerking/controle aan de bestaande melding
    // toegevoegd en gelogd, i.p.v. een nieuwe melding met nieuwe taken.
    if (m.type === "vertrek" && m.medewerker) {
      const { data: bestaand } = await supabase.from("meldingen")
        .select("id,opmerkingen,kamer_schoon,sleutel_terug,datum")
        .eq("type","vertrek").eq("medewerker",m.medewerker)
        .eq("woning_id",m.huisId).eq("kamer",m.kamer)
        .not("status","in","(afgehandeld,verwerkt)")
        .order("created_at",{ascending:false}).limit(1);
      const ex = bestaand && bestaand[0];
      if (ex) {
        const stempel = `${new Date().toLocaleDateString("nl-NL")} ${gebruiker.naam}`;
        const extraTekst = [
          m.opmerkingen || "",
          (m.kamerSchoon && ex.kamer_schoon && m.kamerSchoon!==ex.kamer_schoon) ? `kamer schoon: ${m.kamerSchoon}` : "",
          (m.sleutelTerug && ex.sleutel_terug && m.sleutelTerug!==ex.sleutel_terug) ? `sleutel terug: ${m.sleutelTerug}` : "",
        ].filter(Boolean).join(" · ");
        const upd = {};
        if (extraTekst) upd.opmerkingen = ex.opmerkingen ? `${ex.opmerkingen}\n[${stempel}] ${extraTekst}` : `[${stempel}] ${extraTekst}`;
        if (!ex.kamer_schoon && m.kamerSchoon) upd.kamer_schoon = m.kamerSchoon;
        if (!ex.sleutel_terug && m.sleutelTerug) upd.sleutel_terug = m.sleutelTerug;
        if (Object.keys(upd).length > 0) {
          const { error: updErr } = await supabase.from("meldingen").update(upd).eq("id", ex.id);
          if (updErr) { showToast(tx("Fout bij opslaan"),"err"); return; }
          await logActiviteit("melding_aangevuld",
            `📝 Vertrekmelding aangevuld: ${m.medewerker} — K${m.kamer}${extraTekst?` · ${extraTekst}`:""}`,
            { melding_id: ex.id, naam: m.medewerker });
          await loadMeldingen();
          showToast(txv("Er stond al een vertrekmelding voor {0} — je opmerking is daaraan toegevoegd", m.medewerker));
        } else {
          showToast(txv("Er staat al een open vertrekmelding voor {0} (K{1}) — niets nieuws toegevoegd", m.medewerker, m.kamer), "err");
        }
        return;
      }
    }
    const inschrijfplicht = ["aankomst","reservering","verhuizing"].includes(m.type)
      && INSCHRIJFPLICHT_WONING_IDS.includes(Number(m.huisId))
      && !(m.type === "verhuizing" && Number(m.vanHuisId) === Number(m.huisId));
    if (inschrijfplicht) {
      const ih = houses.find(h => h.id === Number(m.huisId));
      window.alert(
        `⚠️ Inschrijving gemeente VERPLICHT\n\n` +
        `${m.medewerker || "De bewoner"} komt te wonen op ${ih ? `${ih.adres}, ${ih.stad}` : "dit adres"}.\n` +
        `Bewoners van dit adres moeten zich VERPLICHT inschrijven bij de gemeente.\n\n` +
        `Vertel dit de medewerker nu.\n` +
        `7 dagen na aankomst krijg jij een taak om het bewijs van inschrijving op te vragen.`
      );
    }
    const { data: nieuweMelding, error } = await supabase.from("meldingen").insert([{
      type:m.type, medewerker:m.medewerker, datum:m.datum, woning_id:m.huisId,
      kamer:m.kamer, wie_regelt:m.wieRegelt||null, sleutel_terug:m.sleutelTerug||null,
      kamer_schoon:m.kamerSchoon||null, sleutel_aantal:m.sleutelAantal||null,
      opmerkingen:m.opmerkingen||null, ingediend_door:gebruiker.naam, status:"open",
      voor_rol:m.type==="reservering"?"iedereen":(m.voor_rol||"backoffice"), van_woning_id:m.vanHuisId||null, van_kamer:m.vanKamer||null,
    }]).select().single();
    if (error) { showToast(tx("Fout bij opslaan"),"err"); return; }
    // Koppeling: elke taak die hieronder wordt aangemaakt voor deze melding krijgt
    // melding_id mee, zodat afvinken van de taak automatisch de melding kan sluiten
    // (zie cascadeMeldingAfhandelen in updateTaak) — voorkomt dat je hetzelfde
    // event op meerdere schermen los moet afvinken.
    const meldingId = nieuweMelding?.id || null;

    // Bij aankomst: taak voor de collega (begeleiden + bevestigen) en backoffice (verwerken).
    // Sinds 29-09-2026 doet de collega die de aankomst aanmaakt (belt met de medewerker) ook
    // de begeleiding/sleuteluitgifte. De vroegere losse taken "Aankomst begeleiden" (huismeester)
    // en "Aankomst bevestigen" (collega) zijn samengevoegd tot één taak: één gebeurtenis, één vinkje.
    if (m.type === "aankomst" && m.medewerker) {
      const sleutels = m.sleutelAantal || 1;
      await supabase.from("taken").insert([
        {
          titel: `Aankomst begeleiden & bevestigen — ${m.medewerker}`,
          omschrijving: `${m.medewerker} komt aan op ${m.datum}. Reik ${sleutels} sleutel${sleutels>1?"s":""} uit, begeleid de aankomst en vink af zodra de medewerker daadwerkelijk is aangekomen.`,
          woning_id: m.huisId || null,
          kamer: m.kamer || null,
          prioriteit: "hoog",
          voor_rol: "collega",
          status: "open",
          aangemaakt_door: gebruiker.naam,
          melding_id: meldingId,
        },
        {
          titel: `Aankomst verwerken in administratie — ${m.medewerker}`,
          omschrijving: `${m.medewerker} komt aan op ${m.datum}. Verwerk in systemen: huurcontract, borgplan, kamerstatus.`,
          woning_id: m.huisId || null,
          kamer: m.kamer || null,
          prioriteit: "hoog",
          voor_rol: "backoffice",
          status: "open",
          aangemaakt_door: gebruiker.naam,
          melding_id: meldingId,
        },
      ]);
    }

    if (inschrijfplicht && m.type !== "reservering" && m.medewerker) {
      const { data: alOpen } = await supabase.from("taken").select("id")
        .eq("type", TAAKTYPE_INSCHRIJVING).ilike("titel", `%${m.medewerker.trim()}%`).neq("status","gedaan").limit(1);
      if (!alOpen || alOpen.length === 0) {
        const ih = houses.find(h => h.id === Number(m.huisId));
        const basis = m.datum || lokaleDatumISO(new Date());
        await supabase.from("taken").insert([{
          titel: `Inschrijving gemeente controleren — ${m.medewerker}`,
          omschrijving:
            `${m.medewerker} woont sinds ${basis} op ${ih ? `${ih.adres}, ${ih.stad}` : "dit adres"}${m.kamer ? `, kamer ${m.kamer}` : ""}. ` +
            `Op dit adres is inschrijving bij de gemeente VERPLICHT.\n\n` +
            `1. Vraag de medewerker om bewijs van inschrijving (brief of bevestiging van de gemeente met dit adres).\n` +
            `2. Ingeschreven? Noteer in de notitie de datum van inschrijving en vink de taak af. Sla geen kopie van het bewijs op.\n` +
            `3. Niet ingeschreven? Zeg dat de medewerker zich alsnog moet inschrijven. Doet hij/zij dat niet, dan kan hij/zij niet in deze woning blijven. Noteer wat je hebt afgesproken en controleer het opnieuw.`,
          woning_id: Number(m.huisId) || null, kamer: m.kamer || null,
          prioriteit: "hoog", voor_rol: "collega", status: "open",
          type: TAAKTYPE_INSCHRIJVING, ingepland_op: plusDagenISO(basis, 7),
          aangemaakt_door: gebruiker.naam, melding_id: null,
        }]);
      }
    }

    // Bij aankomst: automatisch openstaande reservering voor zelfde persoon/kamer verwerken
    if (m.type === "aankomst" && m.huisId && m.kamer) {
      await supabase.from("meldingen").update({
        status: "verwerkt",
        afgehandeld_door: gebruiker.naam,
        afgehandeld_op: new Date().toISOString(),
        notitie: "Automatisch verwerkt bij aankomst",
      }).eq("type", "reservering")
        .eq("woning_id", m.huisId)
        .eq("kamer", m.kamer)
        .eq("status", "open");
    }

    // Bij daadwerkelijk vertrek via het overzicht (picker): de gekoppelde vertrek_aankondiging
    // en de bijbehorende "Vertrek inplannen"-taak automatisch afsluiten. Zonder dit blijven het
    // wezen — precies de bugklasse die al meerdere keren is opgetreden bij losse afhandelstappen
    // die niet de actuele status van een gekoppeld record bijwerken (zie o.a. de reservering- en
    // aankomst-annuleerflows hierboven/hieronder).
    if (m.type === "vertrek" && m.gekoppeldeVertrekAankondigingId) {
      await supabase.from("meldingen").update({
        status: "afgehandeld",
        afgehandeld_door: gebruiker.naam,
        afgehandeld_op: new Date().toISOString(),
        notitie: `Automatisch afgehandeld — opgevolgd door daadwerkelijk vertrek (melding #${meldingId})`,
      }).eq("id", m.gekoppeldeVertrekAankondigingId).eq("status", "open");
      await supabase.from("taken").update({
        status: "gedaan",
        afgehandeld_door: "Automatisch (vertrek verwerkt)",
        afgehandeld_op: new Date().toISOString(),
        notitie: `Automatisch afgesloten — vertrek is verwerkt via melding #${meldingId}`,
      }).eq("melding_id", m.gekoppeldeVertrekAankondigingId).neq("status", "gedaan");
    }

    // Bij aankomst: direct borgplan aanmaken
    if (m.type === "aankomst" && m.medewerker) {
      const { data: bestaand } = await supabase.from("borg_plannen")
        .select("id").eq("naam_medewerker", m.medewerker).eq("status","actief").limit(1);
      if (!bestaand || bestaand.length === 0) {
        const sleutels = m.sleutelAantal || 1;
        const { data: fietsen } = await supabase.from("fietsen")
          .select("id").eq("naam_medewerker", m.medewerker).eq("status","In gebruik").limit(1);
        const heeftFiets = fietsen && fietsen.length > 0;
        // Startweek = 2 weken na de kalenderweek van aankomst (niet het moment van verwerken van de melding).
        const { week: startWeek, jaar: startJaar } = berekenStartWeekVanAankomst(m.datum);
        const termijnData = [];
        if (sleutels === 1) {
          termijnData.push({omschrijving:"Borg sleutel (week 1/2)",bedrag:50});
          termijnData.push({omschrijving:"Borg sleutel (week 2/2)",bedrag:50});
        } else if (sleutels >= 2) {
          termijnData.push({omschrijving:"Borg sleutels (week 1/4)",bedrag:50});
          termijnData.push({omschrijving:"Borg sleutels (week 2/4)",bedrag:50});
          termijnData.push({omschrijving:"Borg sleutels (week 3/4)",bedrag:50});
          termijnData.push({omschrijving:"Borg sleutels (week 4/4)",bedrag:30});
        }
        if (heeftFiets) {
          termijnData.push({omschrijving:"Borg fiets (week 1/2)",bedrag:50});
          termijnData.push({omschrijving:"Borg fiets (week 2/2)",bedrag:50});
        }
        const totaalBorg = termijnData.reduce((s,t)=>s+t.bedrag,0);
        if (totaalBorg > 0) {
          const { data: plan2 } = await supabase.from("borg_plannen").insert([{
            naam_medewerker: m.medewerker,
            woning_id: m.huisId || null,
            kamer: m.kamer || null,
            aankomst_datum: m.datum || null,
            sleutels: sleutels,
            heeft_fiets: heeftFiets,
            totaal_borg: totaalBorg,
            ingehouden: 0,
            status: "actief",
            aangemaakt_door: gebruiker.naam,
            opmerkingen: `Aankomst ingediend door: ${gebruiker.naam}`,
          }]).select().single();
          if (plan2) {
            const rows = termijnData.map((termijn,i) => {
              const { week, jaar } = weekPlusN(startWeek, startJaar, i);
              return { plan_id: plan2.id, naam_medewerker: m.medewerker, week_nummer: week, jaar, bedrag: termijn.bedrag, type: "inhouden", omschrijving: termijn.omschrijving, status: "open" };
            });
            await supabase.from("borg_termijnen").insert(rows);
            await supabase.from("berichten").insert([{
              tekst: `Borgplan aangemaakt voor ${m.medewerker}: €${totaalBorg} in ${termijnData.length} termijnen. Ingediend door: ${gebruiker.naam}.`,
              van: "Systeem", aan: null,
              onderwerp: `🔐 Borgplan aangemaakt — ${m.medewerker}`,
              koppeling_type: "melding",
              koppeling_label: `Aankomst ${m.medewerker}`,
              gelezen_door: [],
            }]);
          }
        }
      }
    }

    // Kamerstatus bijwerken
    const huis = houses.find(h=>h.id===m.huisId);
    // BUGFIX (2026-08-07): bij verhuizing binnen HETZELFDE pand (van- en naar-kamer in dezelfde
    // woning) mogen naar-kamer en van-kamer niet met 2 losse supabase-updates worden weggeschreven.
    // Beide updates baseerden zich op dezelfde, ongewijzigde lokale `houses`-snapshot: de 2e write
    // (van-kamer) overschreef daardoor de volledige kamers-kolom opnieuw vanaf de OUDE snapshot en
    // gooide de zojuist gezette naar-kamer-wijziging weg. Resultaat: de nieuwe kamer viel terug naar
    // zijn oude ("Beschikbaar") status en de medewerker leek volledig verdwenen — precies wat er
    // gebeurde bij Robert Cincu (K3→K2D) en Patrik Gombkötö (K5.2→K3), beiden binnen pand Misterstraat
    // 160 (woning_id 20). Fix: als van- en naar-kamer in dezelfde woning liggen, in ÉÉN map-pass en
    // ÉÉN write verwerken. Alleen bij een verhuizing naar een ANDER pand blijven het twee aparte
    // (onafhankelijke) records/writes.
    const zelfdeWoningVerhuizing = m.type==="verhuizing" && m.vanHuisId && m.vanHuisId===m.huisId;
    // BUGFIX (29-09-2026, Dawid Pawlowski, Am Busch 43-1): hier werd de VOLLEDIGE kamers-array
    // uit de lokale `houses`-snapshot teruggeschreven. Twee aankomsten in hetzelfde pand kort na
    // elkaar (Pawlowski K1.2 en Dobies K2, 20 sec. uit elkaar) → de 2e write overschreef de 1e met
    // de oude status "Gereserveerd". Nu via patchKamer(): verse read, alleen de betreffende kamer(s).
    if (huis && m.kamer) {
      let naarPatch = null;
      if (m.type==="aankomst")                 naarPatch = {naam:m.medewerker,status:"Lopend",aankomstDatum:""}; // spookdatum voorkomen als kamer eerder Gereserveerd stond
      else if (m.type==="reservering")         naarPatch = {naam:m.medewerker,status:"Gereserveerd",aankomstDatum:m.datum||""}; // "Verwachte aankomstdatum" meteen zichtbaar via STATUS_DATUM
      else if (m.type==="vertrek")             naarPatch = {status:"Controle",controleOp:m.datum||""}; // Altijd Controle tot huismeester heeft afgevinkt
      // 19-11-2026: vertrek_aankondiging verandert de kamer NIET meer. Voorheen ging de kamer naar
      // "Gereserveerd": de vertrekkende bewoner telde dan niet meer als bezet en de kamer leek een
      // reservering (Michal Gregier, Am Busch 43-1). Pas de echte vertrekmelding zet de kamer op Controle.
      else if (m.type==="verhuizing")          naarPatch = {naam:m.medewerker,status:"Gereserveerd",aankomstDatum:m.datum||""}; // Naar-kamer reserveren tot verhuizing is afgerond
      const patch = {};
      if (naarPatch) patch[m.kamer] = naarPatch;
      if (zelfdeWoningVerhuizing && m.vanKamer) patch[m.vanKamer] = {status:"Controle",naam:"",controleOp:m.datum||""};
      await patchKamer(m.huisId, patch);
    }
    // Bij verhuizing naar een ANDER pand: van-kamer apart bijwerken (ander record).
    if (m.type==="verhuizing" && m.vanHuisId && m.vanKamer && !zelfdeWoningVerhuizing) {
      await patchKamer(m.vanHuisId, { [m.vanKamer]: {status:"Controle",naam:"",controleOp:m.datum||""} });
    }

    // ── E-mail sturen ──────────────────────────────────────────────────────
    const typeIcons = {
      aankomst:"🚗 Aankomst", vertrek:"🧳 Vertrek",
      reservering:"📅 Reservering", verhuizing:"📦 Verhuizing",
      overig:"💬 Overig",
    };
    const huisNaam = huis ? `${huis.adres}, ${huis.stad}` : "Onbekend";
    let opmerkingenTxt = m.opmerkingen || "—";
    if (m.type==="vertrek") {
      opmerkingenTxt += `\nSleutel terug: ${m.sleutelTerug||"?"}`;
      opmerkingenTxt += `\nKamer schoon: ${m.kamerSchoon||"?"}`;
    }
    stuurMail({
      type:         typeIcons[m.type] || m.type,
      type_icon:    typeIcons[m.type]?.split(" ")[0] || "📋",
      medewerker:   m.medewerker,
      woning:       huisNaam,
      kamer:        `Kamer ${m.kamer}`,
      datum:        m.datum,
      ingediend_door: gebruiker.naam,
      opmerkingen:  opmerkingenTxt,
    });

    // Bij verhuizing: automatisch TWee taken aanmaken — één voor huismeester, één voor backoffice
    if (m.type === "verhuizing") {
      const vanHuis = houses.find(h => h.id === m.vanHuisId);
      const naarHuisVerh = houses.find(h => h.id === m.huisId);
      // FIX: m.sleutelAantal is het aantal sleutels van de NIEUWE kamer.
      // Voor de inlever-controle van de OUDE kamer: pak het werkelijk uitgereikte aantal
      // uit het actieve borgplan, anders de standaard van de oude woning.
      let inleverSleutels = vanHuis?.standaard_sleutels || 1;
      const { data: oudPlan } = await supabase.from("borg_plannen").select("sleutels")
        .eq("naam_medewerker", m.medewerker).eq("woning_id", m.vanHuisId).eq("status","actief")
        .order("id",{ascending:false}).limit(1).maybeSingle();
      if (oudPlan?.sleutels) inleverSleutels = oudPlan.sleutels;
      const sleutelAantal = m.sleutelAantal || 1;
      const context = `${m.medewerker} | Van: ${vanHuis?.adres||"?"} K${m.vanKamer} → Naar: ${naarHuisVerh?.adres||"?"} K${m.kamer}`;

      await supabase.from("taken").insert([
        // Taak 1: Huismeester — fysieke controle kamer + sleutels
        {
          titel: `Kamer controleren na verhuizing — ${m.medewerker}`,
          omschrijving: `${context}. Controleer: kamer schoon + ${inleverSleutels} sleutel${inleverSleutels>1?"s":""} ingeleverd.`,
          woning_id: m.vanHuisId || null,
          kamer: m.vanKamer || null,
          prioriteit: "hoog",
          voor_rol: "huismeester",
          status: "open",
          aangemaakt_door: gebruiker.naam,
          huismeester_opmerking: `Verwacht: ${inleverSleutels} sleutel${inleverSleutels>1?"s":""}. Kamer schoon afvinken voor afronding.`,
          melding_id: meldingId,
        },
        // Taak 2: Backoffice — administratieve verwerking
        {
          titel: `Verhuizing verwerken in administratie — ${m.medewerker}`,
          omschrijving: `${context}. Verwerk: huurcontract, borgplan, kamerstatus bijwerken in systemen. Check of extra borg of km-vergoeding aanpassing nodig is.`,
          woning_id: m.huisId || null,
          kamer: m.kamer || null,
          prioriteit: "hoog",
          voor_rol: "backoffice",
          status: "open",
          aangemaakt_door: gebruiker.naam,
          melding_id: meldingId,
        },
        // Taak 3: Collega — sleutel uitreiken bij nieuwe kamer (was huismeester, sinds 29-09-2026 collega)
        {
          titel: `Verhuizing voltooid — sleutel uitreiken ${m.medewerker}`,
          omschrijving: `${m.medewerker} trekt in bij ${naarHuisVerh?.adres||""} K${m.kamer} (nieuwe kamer). Reik sleutel(s) uit of kies "Geen sleutel" als er geen slot op zit, vink "Medewerker woont nu in deze kamer" af en klik op ✓ Gedaan.`,
          woning_id: m.huisId || null,
          kamer: m.kamer || null,
          prioriteit: "hoog",
          voor_rol: "collega",
          status: "open",
          aangemaakt_door: gebruiker.naam,
          huismeester_opmerking: `Sleutels uitreiken bij nieuwe kamer. Noteer hoeveel sleutels (1 of 2).`,
          melding_id: meldingId,
        },
      ]);
    }

    // Bij vertrek aankondiging (sinds 20-10-2026): taak voor de MELDER zelf, niet meer voor
    // backoffice. De melder heeft het contact met de medewerker en bevestigt dus ook dat hij
    // echt weg is. Dat bevestigen = het daadwerkelijke vertrek melden (knop "🧳 Is vertrokken"
    // op de taak), waarna de huismeester pas zijn controletaak krijgt. ingepland_op = verwachte
    // vertrekdatum, zodat de taak op deadline sorteert. "Gedaan" zonder vertrekmelding wordt
    // geblokkeerd in updateTaak — anders sluit de cascade de aankondiging zonder dat de kamer
    // wordt vrijgegeven of de huismeester een taak krijgt.
    if (m.type === "vertrek_aankondiging") {
      await supabase.from("taken").insert([{
        titel: `Vertrek bevestigen — ${m.medewerker}`,
        omschrijving: `${m.medewerker} vertrekt naar verwachting op ${m.datum}. Is de medewerker echt weg? Klik dan op "🧳 Is vertrokken" en vul het vertrek in — de huismeester krijgt daarna automatisch zijn controletaak.`,
        woning_id: m.huisId || null,
        kamer: m.kamer || null,
        prioriteit: "middel",
        voor_rol: gebruiker.rol === "backoffice" ? "backoffice" : "collega",
        ingepland_op: m.datum || null,
        status: "open",
        aangemaakt_door: gebruiker.naam,
        melding_id: meldingId,
      }]);
    }

    // Bij daadwerkelijk vertrek: automatisch controletaak voor huismeester
    if (m.type === "vertrek") {
      const sleutels = m.sleutelAantal || 1;
      await supabase.from("taken").insert([{
        titel: `Kamer controleren na vertrek — ${m.medewerker}`,
        omschrijving: `${m.medewerker} is vertrokken uit K${m.kamer}. Controleer: kamer schoon + ${sleutels} sleutel${sleutels>1?"s":""} ingeleverd. Daarna kamer op Beschikbaar zetten.`,
        woning_id: m.huisId || null,
        kamer: m.kamer || null,
        prioriteit: "hoog",
        voor_rol: "huismeester",
        status: "open",
        aangemaakt_door: gebruiker.naam,
        melding_id: meldingId,
      }]);
    }

    showToast(tx("✓ Melding verzonden"));
  }

  async function logActiviteit(type, omschrijving, extra={}) {
    await supabase.from("activiteiten").insert([{ type, omschrijving, gedaan_door: gebruiker.naam, extra }]);
    await loadActiviteiten();
  }

  async function updateMeldingStatus(id, newStatus, notitie="") {
    const m = meldingen.find(m=>m.id===id);
    const huis = houses.find(h=>h.id===m?.woning_id);

    // Check (2026-08-10): vertrek afhandelen mag niet stilzwijgend voorbijgaan aan een
    // nog ACTIEF borgplan — anders blijft de medewerker in de wekelijkse borginhoudingen
    // staan terwijl hij al weg is, en wordt de borg nooit teruggeboekt (zie Karbowski-case).
    if ((newStatus==="verwerkt"||newStatus==="afgehandeld") && m?.type==="vertrek" && m?.medewerker) {
      const { data: openBorgplannen } = await supabase
        .from("borg_plannen")
        .select("id,totaal_borg,ingehouden,status")
        .eq("naam_medewerker", m.medewerker)
        .eq("status", "actief");
      if (openBorgplannen && openBorgplannen.length > 0) {
        const plan = openBorgplannen[0];
        const resterend = Number(plan.totaal_borg) - Number(plan.ingehouden);
        const doorgaan = window.confirm(
          `⚠️ ${m.medewerker} heeft nog een ACTIEF borgplan: €${Number(plan.ingehouden).toFixed(2)} ingehouden van €${Number(plan.totaal_borg).toFixed(2)}, nog €${resterend.toFixed(2)} niet verwerkt.\n\n` +
          `Als je deze vertrekmelding nu afhandelt zonder het borgplan af te sluiten, blijft ${m.medewerker} in de wekelijkse borginhoudingen staan en wordt de borg niet teruggeboekt.\n\n` +
          `Ga naar Borg → Alle plannen → sluit het plan van ${m.medewerker} af (archiveren of terugbetalen), en registreer zo nodig een terugbetaling via "Extra post".\n\n` +
          `OK = toch nu afhandelen (bijv. als je het borgplan al apart regelt)\nAnnuleren = eerst het borgplan regelen`
        );
        if (!doorgaan) return;
      }
    }

    // BUGFIX (27-10-2026, Marcin Jurczyk + Katarzyna Bulinska, Morsweg 3 K1.2/K1, meldingen
    // #540 e.v.): een vertrek-aankondiging werd via "✓ Zelf afgehandeld" op de meldingkaart
    // gesloten (notitie "."). Daarmee werd het vertrek nooit gemeld → geen controletaak voor de
    // huismeester, kamer niet vrijgegeven, en de taak "Vertrek bevestigen" bleef open met een
    // "Is vertrokken"-knop die niet meer werkte. De taak-route was al dichtgezet (20-10-2026,
    // zie updateTaak), de melding-route niet. Alleen backoffice mag een aankondiging nog los
    // sluiten (bijv. medewerker blijft toch).
    if ((newStatus==="verwerkt"||newStatus==="afgehandeld") && m?.type==="vertrek_aankondiging" && gebruiker?.rol!=="backoffice") {
      showToast(tx("Een vertrek-aankondiging sluit je niet zelf af. Gebruik \"🧳 Is vertrokken\" op de taak \"Vertrek bevestigen\" — blijft de medewerker toch, kies daar \"Kan niet\"."), "err");
      return;
    }

    // Check (2026-08-25): een melding mag niet stilzwijgend op "afgehandeld"/"verwerkt" gezet
    // worden terwijl een automatisch aangemaakte controletaak (bijv. "Kamer controleren na
    // vertrek") nog open staat — anders oogt alles klaar terwijl de kamer nooit fysiek is
    // gecontroleerd. Case: Marcelo Melo Alves, Spaarnestraat 84 K3, melding #373 (21-08-2026) —
    // de melding werd via de "✓ Afhandelen"-knop op de meldingkaart afgehandeld, los van taak
    // #562 die nog open stond. Zelfde patroon eerder al gesignaleerd bij de taken-audit van
    // 07-08-2026 ("nog te onderzoeken") — dit dicht die opening voor alle meldingtypes.
    // 20-11-2026: reservering afhandelen vóór de aankomstdatum. Afhandelen betekende "is aangekomen"
    // en zette de kamer op Lopend — ook als de medewerker nog moest komen (Kasper Eduard Christian).
    // Nu: waarschuwen, en de kamer blijft op Gereserveerd (zie guard verderop).
    if ((newStatus==="verwerkt"||newStatus==="afgehandeld") && m?.type==="reservering" && huis && m?.kamer) {
      const kamerNu = huis.kamers.find(k=>k.k===m.kamer);
      if (aankomstNogInToekomst(kamerNu, m)) {
        const d = kamerNu?.aankomstDatum || m.datum;
        const doorgaan = window.confirm(
          `⚠️ De verwachte aankomst van ${m.medewerker} is pas op ${d}.\n\n` +
          `Komt de medewerker later? Annuleer dan en gebruik "📅 Aankomstdatum wijzigen" op de melding.\n\n` +
          `Handel je toch af, dan blijft kamer ${m.kamer} op "Gereserveerd" staan. Op de aankomstdatum komt de taak "Controleer aankomst" om de aankomst te bevestigen.\n\n` +
          `OK = toch afhandelen (kamer blijft Gereserveerd)\nAnnuleren = niet afhandelen`
        );
        if (!doorgaan) return;
      }
    }

    if (newStatus==="verwerkt"||newStatus==="afgehandeld") {
      const { data: openGekoppeldeTaken } = await supabase
        .from("taken")
        .select("id,titel")
        .eq("melding_id", id)
        .neq("status", "gedaan")
        .in("voor_rol", ["huismeester", "collega"]);
      if (openGekoppeldeTaken && openGekoppeldeTaken.length > 0) {
        const takenLijst = openGekoppeldeTaken.map(t => `• ${t.titel}`).join("\n");
        const doorgaan = window.confirm(
          `⚠️ Bij deze melding staat nog ${openGekoppeldeTaken.length===1?"een taak":`${openGekoppeldeTaken.length} taken`} open:\n\n${takenLijst}\n\n` +
          `Als je de melding nu afhandelt zonder de taak/taken af te ronden, oogt alles klaar terwijl bijv. de kamer nog niet gecontroleerd is.\n\n` +
          `OK = toch nu afhandelen (taak wordt apart afgerond)\nAnnuleren = eerst de taak/taken afronden`
        );
        if (!doorgaan) return;
      }
    }

    const { error } = await supabase.from("meldingen").update({status:newStatus,afgehandeld_door:gebruiker.naam,afgehandeld_op:new Date().toISOString(),notitie:notitie||null}).eq("id",id);
    if (error) showToast(tx("Fout bij updaten"),"err");
    else {
      showToast(tx("✓ Status bijgewerkt"));
      await loadMeldingen();
      const statusTekst = newStatus==="afgehandeld"?"✅ Afgehandeld":newStatus==="verwerkt"?"📋 Verwerkt":newStatus==="in_behandeling"?"🔄 In behandeling":"📝 Status gewijzigd";
      logActiviteit("melding_status", `${statusTekst}: ${m?.medewerker||"?"} — ${m?.type||""} — ${huis?.adres||"?"} K${m?.kamer||"?"}${notitie?` (${notitie})`:""}`, {melding_id:id, status:newStatus});

      // Als aankomst verwerkt wordt → ook openstaande reservering sluiten
      if ((newStatus==="verwerkt"||newStatus==="afgehandeld") && m?.type==="aankomst" && m?.woning_id && m?.kamer) {
        await supabase.from("meldingen").update({
          status: "verwerkt",
          afgehandeld_door: gebruiker.naam,
          afgehandeld_op: new Date().toISOString(),
          notitie: "Automatisch verwerkt bij aankomst",
        }).eq("type", "reservering")
          .eq("woning_id", m.woning_id)
          .eq("kamer", m.kamer)
          .eq("status", "open");
      }

      // Als aankomst verwerkt wordt → automatisch borgplan aanmaken
      // Guard: niet nogmaals draaien als de melding al verwerkt/afgehandeld was (voorkomt dubbele borgtermijnen)
      if ((newStatus==="verwerkt"||newStatus==="afgehandeld") && m?.type==="aankomst" && m?.status!=="verwerkt" && m?.status!=="afgehandeld") {
        const sleutels = m.sleutel_aantal || 1;
        // Check of er al een borgplan bestaat voor deze persoon + kamer
        const { data: bestaand } = await supabase.from("borg_plannen")
          .select("id").eq("naam_medewerker", m.medewerker).eq("status","actief").limit(1);
        if (bestaand && bestaand.length > 0) {
          // Al een borgplan (bijv. van fiets) — voeg sleutels toe als termijnen
          const bestaandPlanId = bestaand[0].id;
          const sleutelTermijnen = [];
          if (sleutels === 1) {
            sleutelTermijnen.push({omschrijving:"Borg sleutel (week 1/2)",bedrag:50});
            sleutelTermijnen.push({omschrijving:"Borg sleutel (week 2/2)",bedrag:50});
          } else if (sleutels >= 2) {
            sleutelTermijnen.push({omschrijving:"Borg sleutels (week 1/4)",bedrag:50});
            sleutelTermijnen.push({omschrijving:"Borg sleutels (week 2/4)",bedrag:50});
            sleutelTermijnen.push({omschrijving:"Borg sleutels (week 3/4)",bedrag:50});
            sleutelTermijnen.push({omschrijving:"Borg sleutels (week 4/4)",bedrag:30});
          }
          // Guard: alleen toevoegen als dit plan nog géén sleutel-termijnen heeft (voorkomt dubbele borg bij dubbele meldingen)
          const { data: alSleutels } = await supabase.from("borg_termijnen")
            .select("id").eq("plan_id", bestaandPlanId).ilike("omschrijving", "%sleutel%").limit(1);
          if (sleutelTermijnen.length > 0 && (!alSleutels || alSleutels.length === 0)) {
            const extraTotaal = sleutelTermijnen.reduce((s,t)=>s+t.bedrag,0);
            // Zoek laatste week van bestaande termijnen zodat we daarna plannen
            const { data: bestaandeTermijnen } = await supabase.from("borg_termijnen")
              .select("week_nummer,jaar").eq("plan_id",bestaandPlanId).order("jaar").order("week_nummer");
            // Standaard: week ná de kalenderweek van aankomst. Zijn er al termijnen op dit plan
            // (bijv. fiets-borg), sluit dan aan ná de laatst geplande week.
            let { week: startWeekSleutel, jaar: startJaarSleutel } = berekenStartWeekVanAankomst(m.datum);
            if (bestaandeTermijnen && bestaandeTermijnen.length > 0) {
              const laatste = bestaandeTermijnen[bestaandeTermijnen.length-1];
              ({ week: startWeekSleutel, jaar: startJaarSleutel } = weekPlusN(laatste.week_nummer, laatste.jaar, 1));
            }
            const rows = sleutelTermijnen.map((t,i) => {
              const { week, jaar } = weekPlusN(startWeekSleutel, startJaarSleutel, i);
              return { plan_id: bestaandPlanId, naam_medewerker: m.medewerker, week_nummer: week, jaar, bedrag: t.bedrag, type: "inhouden", omschrijving: t.omschrijving, status: "open" };
            });
            const { error: termijnFout } = await supabase.from("borg_termijnen").insert(rows);
            if (termijnFout) { showToast(tx("Fout: borgtermijnen niet aangemaakt — totaal niet opgehoogd"), "err"); }
            // Update totaal_borg en sleutels op bestaand plan (alleen als termijnen gelukt zijn)
            const { data: huidigPlan } = termijnFout ? { data: null } : await supabase.from("borg_plannen").select("totaal_borg,sleutels").eq("id",bestaandPlanId).single();
            if (huidigPlan) {
              await supabase.from("borg_plannen").update({
                totaal_borg: Number(huidigPlan.totaal_borg) + extraTotaal,
                sleutels: sleutels,
              }).eq("id", bestaandPlanId);
            }
          }
        } else {
          // Nog geen borgplan — maak nieuw aan
          // Check of persoon een fiets heeft
          const { data: fietsen } = await supabase.from("fietsen")
            .select("id").eq("naam_medewerker", m.medewerker).eq("status","In gebruik").limit(1);
          const heeftFiets = fietsen && fietsen.length > 0;
          // Bereken termijnen
          // Startweek = 2 weken na de kalenderweek van aankomst (niet het moment van verwerken van de melding).
          const { week: startWeek, jaar: startJaar } = berekenStartWeekVanAankomst(m.datum);
          const termijnData = [];
          if (sleutels === 1) {
            termijnData.push({omschrijving:"Borg sleutel (week 1/2)",bedrag:50});
            termijnData.push({omschrijving:"Borg sleutel (week 2/2)",bedrag:50});
          } else if (sleutels >= 2) {
            termijnData.push({omschrijving:"Borg sleutels (week 1/4)",bedrag:50});
            termijnData.push({omschrijving:"Borg sleutels (week 2/4)",bedrag:50});
            termijnData.push({omschrijving:"Borg sleutels (week 3/4)",bedrag:50});
            termijnData.push({omschrijving:"Borg sleutels (week 4/4)",bedrag:30});
          }
          if (heeftFiets) {
            termijnData.push({omschrijving:"Borg fiets (week 1/2)",bedrag:50});
            termijnData.push({omschrijving:"Borg fiets (week 2/2)",bedrag:50});
          }
          const totaalBorg = termijnData.reduce((s,t)=>s+t.bedrag,0);
          if (totaalBorg > 0) {
            const { data: plan2 } = await supabase.from("borg_plannen").insert([{
              naam_medewerker: m.medewerker,
              woning_id: m.woning_id || null,
              kamer: m.kamer || null,
              aankomst_datum: m.datum || null,
              sleutels: sleutels,
              heeft_fiets: heeftFiets,
              totaal_borg: totaalBorg,
              ingehouden: 0,
              status: "actief",
              aangemaakt_door: gebruiker.naam,
              opmerkingen: `Aankomst ingediend door: ${m.ingediend_door || gebruiker.naam}`,
            }]).select().single();
            if (plan2) {
              const rows = termijnData.map((termijn,i) => {
                const { week, jaar } = weekPlusN(startWeek, startJaar, i);
                return { plan_id: plan2.id, naam_medewerker: m.medewerker, week_nummer: week, jaar, bedrag: termijn.bedrag, type: "inhouden", omschrijving: termijn.omschrijving, status: "open" };
              });
              await supabase.from("borg_termijnen").insert(rows);

              // Stuur bericht naar backoffice dat borgplan aangemaakt is
              await supabase.from("berichten").insert([{
                tekst: `Borgplan aangemaakt voor ${m.medewerker}: €${totaalBorg} in ${termijnData.length} termijnen. Aankomst ingediend door: ${m.ingediend_door || gebruiker.naam}.`,
                van: "Systeem",
                aan: null,
                onderwerp: `🔐 Borgplan aangemaakt — ${m.medewerker}`,
                koppeling_type: "melding",
                koppeling_id: id,
                koppeling_label: `Aankomst ${m.medewerker} — ${huis?.adres||""}${m.kamer?` K${m.kamer}`:""}`,
                gelezen_door: [],
              }]);
            }
          }
        } // end if bestaand else
      }

      // Als er een notitie is → stuur bericht naar collega die de melding heeft ingediend
      if (notitie && notitie.trim() && m?.ingediend_door && m.ingediend_door !== gebruiker.naam) {
        const typeLabel = m.type==="aankomst"?"Aankomst":m.type==="vertrek"?"Vertrek":m.type==="reservering"?"Reservering":"Melding";
        await supabase.from("berichten").insert([{
          tekst: notitie.trim(),
          van: gebruiker.naam,
          aan: m.ingediend_door,
          onderwerp: `${statusTekst} — ${typeLabel} ${m.medewerker}`,
          koppeling_type: "melding",
          koppeling_id: id,
          koppeling_label: `${typeLabel} — ${m.medewerker} — ${huis?.adres||""}${m.kamer?` K${m.kamer}`:""}`,
          gelezen_door: [gebruiker.naam],
        }]);
        stuurMail({
          type: `💬 Reactie op ${typeLabel.toLowerCase()}melding`,
          type_icon: "💬",
          medewerker: m.ingediend_door,
          woning: huis ? `${huis.adres}, ${huis.stad}` : "—",
          kamer: m.kamer ? `Kamer ${m.kamer}` : "—",
          datum: new Date().toISOString().slice(0,10),
          ingediend_door: gebruiker.naam,
          opmerkingen: notitie.trim(),
        });
      }

      // Als vertrek verwerkt wordt: zet kamerstatus terug naar Beschikbaar
      // BUGFIX (Fase 1, 2026-08-07): via patchKamer() i.p.v. rechtstreeks de
      // mogelijk verouderde lokale kamers-array terugschrijven.
      if ((newStatus==="verwerkt"||newStatus==="afgehandeld") && m?.type==="vertrek" && huis) {
        const kamer = huis.kamers.find(k=>k.k===m.kamer);
        if (kamer && kamer.status==="Controle") {
          await patchKamer(huis.id, { [m.kamer]: { status: "Beschikbaar", naam: "", controleOp: "" } });
          await loadHouses();
        }
      }

      // BUGFIX (2026-08-21): als een reservering wordt afgehandeld/verwerkt zonder dat
      // daar een aparte "aankomst"-melding aan te pas kwam (bijv. direct op "Afhandelen"
      // geklikt in Taken & Meldingen), bleef de kamerstatus voor altijd op "Gereserveerd"
      // staan — er was nergens code die 'm daarna naar "Lopend" zette. De enige plek waar
      // dat wél gebeurde was bij het aanmaken van een nieuwe aankomstmelding (addMelding).
      // Zie ktp_woningbeheer_verhuizing_bug-notitie: dit is dezelfde bugklasse als eerder
      // bij vertrek/verhuizing — een handmatige afhandelstap moet de kamerstatus altijd
      // direct meenemen, nooit afhankelijk laten van een aparte, ontkoppelde vervolgstap.
      // Case: Marcelo Melo Alves, Spaarnestraat 84 K3, melding #358.
      if ((newStatus==="verwerkt"||newStatus==="afgehandeld") && m?.type==="reservering" && huis && m?.kamer) {
        const kamer = huis.kamers.find(k=>k.k===m.kamer);
        // 20-11-2026: niet op Lopend als de aankomstdatum nog in de toekomst ligt.
        if (kamer && kamer.status==="Gereserveerd" && !aankomstNogInToekomst(kamer, m)) {
          await patchKamer(huis.id, { [m.kamer]: { status: "Lopend", aankomstDatum: "" } });
          await loadHouses();
        }
      }

      // Bij vertrek afgehandeld: nog OPEN aankomst-taken/-melding voor dezelfde
      // medewerker+woning+kamer automatisch sluiten. Zonder deze check kon een
      // "Aankomst bevestigen"- of "Aankomst begeleiden"-taak dagen later alsnog
      // afgevinkt worden voor iemand die alweer vertrokken was — dat wekte de
      // valse indruk dat hij nog gehuisvest is (zie Ciszek/Rogalsk, Am Busch 43-5,
      // beiden aangekomen 06-08-2026, alweer vertrokken 07-08-2026, maar
      // "Aankomst bevestigen" pas op 10-08-2026 nog handmatig afgevinkt).
      if ((newStatus==="verwerkt"||newStatus==="afgehandeld") && m?.type==="vertrek" && m?.medewerker && m?.woning_id && m?.kamer) {
        const { data: aankomstMelding } = await supabase.from("meldingen")
          .select("id,status")
          .eq("type", "aankomst").eq("medewerker", m.medewerker)
          .eq("woning_id", m.woning_id).eq("kamer", m.kamer)
          .order("id", { ascending: false }).limit(1).maybeSingle();
        if (aankomstMelding?.id) {
          const { data: openAankomstTaken } = await supabase.from("taken")
            .select("id").eq("melding_id", aankomstMelding.id).neq("status", "gedaan");
          if (openAankomstTaken && openAankomstTaken.length > 0) {
            await supabase.from("taken").update({
              status: "gedaan",
              afgehandeld_door: "Automatisch (vertrek al verwerkt)",
              afgehandeld_op: new Date().toISOString(),
              notitie: `Automatisch geannuleerd: ${m.medewerker} is alweer vertrokken voordat deze aankomst-taak was afgerond.`,
            }).in("id", openAankomstTaken.map(t => t.id));
            await loadTaken();
            showToast(txv("ℹ️ {0} openstaande aankomst-taak/taken voor {1} automatisch geannuleerd (al vertrokken)", openAankomstTaken.length, m.medewerker));
          }
          if (aankomstMelding.status === "open" || aankomstMelding.status === "in_behandeling") {
            await supabase.from("meldingen").update({
              status: "afgehandeld",
              afgehandeld_door: "Automatisch (vertrek al verwerkt)",
              afgehandeld_op: new Date().toISOString(),
              notitie: `Automatisch afgehandeld: ${m.medewerker} is alweer vertrokken.`,
            }).eq("id", aankomstMelding.id);
            await loadMeldingen();
          }
        }
      }

      // Als verhuizing verwerkt wordt: zet naar-kamer op Bezet en van-kamer op Controle
      // BUGFIX (2026-08-07): zelfde dubbele-write-race als hierboven bij addMelding — als naar- en
      // van-kamer in dezelfde woning liggen, in 1 write combineren, anders overschrijft de 2e call
      // de 1e (zie uitgebreide toelichting bij addMelding, zelfde incident).
      if ((newStatus==="verwerkt"||newStatus==="afgehandeld") && m?.type==="verhuizing") {
        // BUGFIX (29-09-2026): naar-kamer werd "Bezet" (oude status, telt niet als bewoond) i.p.v.
        // "Lopend", en aankomstDatum bleef staan. Nu Lopend + datum leeg, via patchKamer (verse read).
        // Van-kamer: alleen naar Controle als die NIET al is vrijgegeven/opnieuw bewoond door iemand anders.
        const { data: versNaar } = await supabase.from("woningen").select("kamers").eq("id", m.woning_id).maybeSingle();
        const naarKamerNu = (versNaar?.kamers||[]).find(k=>k.k===m.kamer);
        const patchNaar = {};
        // BUGFIX (13-10-2026, Dirtu): niet terugzetten op Lopend als de medewerker na deze verhuizing al vertrokken is.
        const alVertrokken = await heeftVertrekNa(m.medewerker, m.created_at);
        if (m.kamer && !alVertrokken && (!naarKamerNu || naarKamerNu.status==="Gereserveerd" || naarKamerNu.status==="Bezet" || naarKamerNu.naam===m.medewerker)) {
          patchNaar[m.kamer] = {naam:m.medewerker,status:"Lopend",aankomstDatum:""};
        }
        const zelfdeWoningAfhandelen = m.van_woning_id && m.woning_id===m.van_woning_id;
        const vanPatch = (vk) => (vk && (vk.naam===m.medewerker || !vk.naam) && vk.status!=="Beschikbaar") ? {status:"Controle",naam:""} : null;
        if (zelfdeWoningAfhandelen && m.van_kamer) {
          const vp = vanPatch((versNaar?.kamers||[]).find(k=>k.k===m.van_kamer));
          if (vp) patchNaar[m.van_kamer] = vp;
        }
        if (m.woning_id) await patchKamer(m.woning_id, patchNaar);
        if (m.van_woning_id && m.van_kamer && !zelfdeWoningAfhandelen) {
          const { data: versVan } = await supabase.from("woningen").select("kamers").eq("id", m.van_woning_id).maybeSingle();
          const vp = vanPatch((versVan?.kamers||[]).find(k=>k.k===m.van_kamer));
          if (vp) await patchKamer(m.van_woning_id, { [m.van_kamer]: vp });
        }
        if (!alVertrokken) await borgplanMeeverhuizen(m.medewerker, m.woning_id, m.kamer);
        await loadHouses();
      }
    }
  }

  async function addTaak(taak) {
    const { data: nieuw, error } = await supabase.from("taken").insert([{...taak, aangemaakt_door: gebruiker.naam, status:"open"}]).select("id").maybeSingle();
    if (error) { showToast(tx("Fout bij opslaan taak"),"err"); return false; }
    // Log (2026-10-27): handmatig aangemaakte taken kwamen niet in het Log-overzicht
    // zolang niemand ze had aangeraakt — daardoor niet terug te vinden (Vitens-taak Morsweg).
    const huis = houses.find(h=>h.id===taak.woning_id);
    const rolLabel = taak.voor_rol ? ` (voor ${taak.voor_rol})` : "";
    logActiviteit("taak_aangemaakt", `➕ Taak aangemaakt: ${taak.titel||"?"}${rolLabel}${huis?` — ${huis.adres}`:" — Algemeen"}${taak.kamer?` K${taak.kamer}`:""}`, {taak_id:nieuw?.id||null, voor_rol:taak.voor_rol||null});
    showToast(tx("✓ Taak toegevoegd")); await loadTaken(); return true;
  }

  // Sluit automatisch de gekoppelde melding wanneer alle huismeester-taken die
  // eraan hangen zijn afgerond. Zo hoef je hetzelfde event (bijv. een aankomst
  // of verhuizing) niet apart af te vinken in de melding én in de taak — één
  // keer afvinken volstaat en het verdwijnt overal (Taken & Meldingen, Mijn
  // werkdag, Weekplanning) omdat die schermen allemaal dezelfde data tonen.
  async function cascadeMeldingAfhandelen(meldingId) {
    if (!meldingId) return;
    const { data: melding } = await supabase.from("meldingen").select("id,status,type,medewerker,woning_id,kamer,datum,created_at").eq("id", meldingId).maybeSingle();
    // 04-11-2026: ook "geaccepteerd" (ingepland) en "in_behandeling". Voorheen alleen "open",
    // waardoor vertrekmelding #557 (Pavel Craciun) na een inplanactie eeuwig bleef hangen terwijl
    // de kamercontrole al gedaan was — en backoffice ziet huismeester-meldingen niet om ze te sluiten.
    if (!melding || !["open","geaccepteerd","in_behandeling"].includes(melding.status)) return;
    const { data: nogOpen } = await supabase.from("taken").select("id")
      .eq("melding_id", meldingId).in("voor_rol", ["huismeester", "collega"]).neq("status", "gedaan");
    if (nogOpen && nogOpen.length === 0) {
      await supabase.from("meldingen").update({
        status: "afgehandeld",
        afgehandeld_door: "Automatisch (gekoppelde taak afgerond)",
        afgehandeld_op: new Date().toISOString(),
        notitie: "Automatisch afgehandeld: gekoppelde huismeester-taak is afgevinkt",
      }).eq("id", meldingId);
      // BUGFIX (29-09-2026, Julian Guzowski / Martyna Baraniecka): deze automatische afhandeling
      // liep buiten updateMelding om, dus de naar-kamer van een verhuizing bleef eeuwig op
      // "Gereserveerd" staan → dagelijks nieuwe "Controleer aankomst"-taken. Nu: naar-kamer
      // van verhuizing/reservering direct op Lopend, mits die kamer nog bij deze medewerker hoort.
      if ((melding.type==="verhuizing" || melding.type==="reservering") && melding.woning_id && melding.kamer) {
        const { data: w } = await supabase.from("woningen").select("kamers").eq("id", melding.woning_id).maybeSingle();
        const k = (w?.kamers||[]).find(x=>x.k===melding.kamer);
        // 20-11-2026: niet op Lopend als de aankomstdatum nog in de toekomst ligt.
        if (k && k.status==="Gereserveerd" && k.naam===melding.medewerker && !aankomstNogInToekomst(k, melding)) {
          await patchKamer(melding.woning_id, { [melding.kamer]: { status:"Lopend", aankomstDatum:"" } });
          await loadHouses();
        }
        if (melding.type==="verhuizing" && !(await heeftVertrekNa(melding.medewerker, melding.created_at))) {
          await borgplanMeeverhuizen(melding.medewerker, melding.woning_id, melding.kamer);
        }
      }
      // BUGFIX (13-10-2026, Dirtu): een vertrekmelding die hier automatisch dichtgaat moet de kamer
      // ook vrijgeven — dat gebeurde alleen via updateMelding, en die route wordt hier overgeslagen.
      if (melding.type==="vertrek" && melding.woning_id && melding.kamer) {
        const res = await veiligKamerVrijmaken(melding.woning_id, melding.kamer, `Vertrek ${melding.medewerker} (automatisch afgehandeld)`, melding.medewerker);
        if (!res.ok && res.huidigeNaam) showToast(txv("⚠ Kamer {0} niet leeggemaakt — {1} zit er al in. Backoffice is gewaarschuwd.", melding.kamer, res.huidigeNaam), "err");
        await loadHouses();
      }
      await loadMeldingen();
    }
  }

  async function updateTaak(id, updates) {
    const t = taken.find(t=>t.id===id);
    const huis = houses.find(h=>h.id===t?.woning_id);
    // Statuscontrole-taken mogen pas op "gedaan" als de kamer echt is bijgewerkt.
    // Anders blijft de kamer op bv. "Gereserveerd" met een verlopen datum staan en is
    // de data stil fout. Verse check in de database, niet op de lokale state.
    if (updates.status==="gedaan" && t?.aangemaakt_door==="Systeem (statuscontrole)" && t?.woning_id) {
      const { data: w } = await supabase.from("woningen").select("kamers").eq("id", t.woning_id).single();
      const kamer = (w?.kamers||[]).find(k => k.k === t.kamer);
      const dc = kamer ? STATUS_DATUM[kamer.status] : null;
      const datum = dc ? kamer[dc.veld] : null;
      if (dc && !dc.geenTaak && datum && datum <= todayISO() && dc.taakTitel(kamer) === t.titel) {
        // "Controleer aankomst" (Gereserveerd): afvinken = bevestigen dat de medewerker er is.
        // Dan meteen de kamer op Lopend zetten i.p.v. blokkeren (29-09-2026, Julian Guzowski:
        // taak kwam 9x terug omdat afvinken de kamerstatus niet meenam).
        if (kamer.status === "Gereserveerd") {
          const ok = window.confirm(
            txv("Is {0} aangekomen in kamer {1}?", kamer.naam||tx("de medewerker"), t.kamer) + "\n\n" +
            tx("OK = kamer op \"Lopend\" zetten en taak afsluiten") + "\n" +
            tx("Annuleren = niet aangekomen (pas dan de verwachte aankomstdatum aan in het woningoverzicht)")
          );
          if (!ok) return;
          const gelukt = await patchKamer(t.woning_id, { [t.kamer]: { status: "Lopend", aankomstDatum: "" } });
          if (!gelukt) { showToast(tx("Kamer bijwerken mislukt — taak niet afgesloten"), "err"); return; }
          logActiviteit("kamer_status", `🏠 ${huis?.adres||"?"} K${t.kamer} — ${kamer.naam||"?"}: Gereserveerd → Lopend (aankomst bevestigd via taak)`, {taak_id:id});
          await loadHouses();
        } else {
        showToast(txv("Kamer {0} staat nog op \"{1}\" (datum {2}). Werk eerst de kamerstatus bij of pas de datum aan.", t.kamer, kamer.status, datum), "err");
        return;
        }
      }
    }
    // Vertrek-aankondigingstaak mag niet los op "gedaan": dan sluit de cascade de aankondiging
    // zonder vertrekmelding → kamer blijft bezet en huismeester krijgt geen controletaak.
    // Backoffice mag wel (bv. medewerker blijft toch → aankondiging vervalt).
    if (updates.status==="gedaan" && isVertrekBevestigTaak(t?.titel) && gebruiker?.rol!=="backoffice") {
      showToast(txv("Gebruik \"🧳 Is vertrokken\" om het vertrek te melden. Blijft {0} toch? Kies \"Kan niet\", dan sluit backoffice het af.", t?.titel?.split("— ")[1]||"de medewerker"), "err");
      return;
    }
    // Verwijder notitie uit updates als de kolom niet bestaat
    const safeUpdates = {...updates};
    const { error } = await supabase.from("taken").update(safeUpdates).eq("id",id);
    if (error) {
      // Probeer nogmaals zonder notitie veld als fallback
      const { notitie, ...updates2 } = safeUpdates;
      const { error: error2 } = await supabase.from("taken").update(updates2).eq("id",id);
      if (error2) { showToast(tx("Fout"),"err"); return; }
    }
    showToast(tx("✓ Opgeslagen")); await loadTaken();
    if (updates.status==="gedaan" && t?.melding_id) {
      await cascadeMeldingAfhandelen(t.melding_id);
    }
    // 17-11-2026: huismeester-taak voor een autostoring afgevinkt → auto-melding automatisch verwerkt,
    // zodat de backoffice hem niet nog eens hoeft af te vinken.
    if (updates.status==="gedaan" && t?.auto_melding_id) {
      await supabase.from("auto_meldingen").update({
        status: "verwerkt",
        afgehandeld_door: updates.afgehandeld_door || gebruiker.naam,
        afgehandeld_op: new Date().toISOString(),
        notitie: `Automatisch verwerkt: huismeester-taak afgevinkt${updates.notitie ? ` — "${updates.notitie}"` : ""}`,
      }).eq("id", t.auto_melding_id).eq("status", "open");
      loadAutoMeldingenApp();
    }
    if (updates.status==="gedaan") {
      let extraLog = "";
      // Lees checkbox-vinkjes uit t.notitie (bijv. Kamer schoon, Sleutel ingeleverd)
      if (t && t.notitie) {
        if (t.notitie.indexOf('[✓ schoon]') > -1) extraLog += ' | Kamer schoon ✓';
        if (t.notitie.indexOf('[✓ sleutel1]') > -1) extraLog += ' | Sleutel 1 ingeleverd ✓';
        if (t.notitie.indexOf('[✓ sleutel2]') > -1) extraLog += ' | Sleutel 2 ingeleverd ✓';
        if (t.notitie.indexOf('[✓ kamer_klaar]') > -1) extraLog += ' | Woont in nieuwe kamer ✓';
        if (t.notitie.indexOf('[✓ geen_sleutel]') > -1) extraLog += ' | Geen sleutel (deur zonder slot)';
      }
      if (updates.extra_info) {
        try {
          const ei = JSON.parse(updates.extra_info);
          if (ei.woning_schoon) extraLog += ` | 🧹 Schoon: ${ei.woning_schoon}`;
          if (ei.sleutel_terug) extraLog += ` | 🔑 Sleutel: ${ei.sleutel_terug}`;
          if (ei.opmerkingen) extraLog += ` | "${ei.opmerkingen}"`;
        } catch(e) {}
      }
      logActiviteit("taak_gedaan", `✅ Taak gedaan: ${t?.titel||"?"}${updates.notitie?` — "${updates.notitie}"`:""}${extraLog}${huis?` — ${huis.adres}`:" — Algemeen"}${t?.kamer?` K${t.kamer}`:""}`, {taak_id:id, notitie:updates.notitie||null});
      stuurMail({
        type: "✅ Taak afgevinkt",
        type_icon: "✅",
        medewerker: updates.afgehandeld_door || "—",
        woning: huis ? `${huis.adres}, ${huis.stad}` : "Algemeen",
        kamer: t?.kamer ? `Kamer ${t.kamer}` : "—",
        datum: new Date().toISOString().slice(0,10),
        ingediend_door: updates.afgehandeld_door || gebruiker.naam,
        opmerkingen: `Taak: ${t?.titel||"?"}${updates.notitie ? `. Opmerking: ${updates.notitie}` : ""}`,
      });
    } else {
      // Overige taakwijzigingen (opmerking, blokkade, inplannen, opgepakt, heropenen) stuurden
      // tot 18-09-2026 wel een e-mail vanuit de aanroepende component (TakenView/accepteerTaak),
      // maar schreven NOOIT een activiteiten-regel: die logica zat losstaand naast onUpdate() en
      // werd per plek makkelijk vergeten. Vanaf nu centraal in updateTaak zelf, zodat elke
      // taakwijziging automatisch in het Log-overzicht terechtkomt, ook toekomstige call sites.
      const huisLabel = huis ? ` — ${huis.adres}` : "";
      const kamerLabel = t?.kamer ? ` K${t.kamer}` : "";
      if (updates.status === "geaccepteerd") {
        logActiviteit("taak_geaccepteerd", `📅 Taak ingepland: ${t?.titel||"?"} — gepland op ${updates.geaccepteerd_op ? new Date(updates.geaccepteerd_op).toLocaleDateString("nl-NL") : "n.t.b."} door ${updates.geaccepteerd_door||gebruiker.naam}${updates.geaccepteerd_opmerking?`. Opmerking: ${updates.geaccepteerd_opmerking}`:""}${huisLabel}${kamerLabel}`, {taak_id:id});
      } else if (updates.status === "open" && updates.geblokkeerd) {
        logActiviteit("taak_geblokkeerd", `🚫 Taak geblokkeerd: ${t?.titel||"?"} — ${updates.blokkade_reden||updates.huismeester_opmerking||"—"}${huisLabel}${kamerLabel}`, {taak_id:id});
      } else if (updates.status === "bezig") {
        logActiviteit("taak_bezig", `🔄 Taak opgepakt: ${t?.titel||"?"} door ${gebruiker.naam}${huisLabel}${kamerLabel}`, {taak_id:id});
      } else if (updates.status === "open" && updates.afgehandeld_door === null && t?.status === "gedaan") {
        logActiviteit("taak_heropend", `↩️ Taak heropend: ${t?.titel||"?"} door ${gebruiker.naam}${huisLabel}${kamerLabel}`, {taak_id:id});
      } else if (!updates.status && (updates.huismeester_opmerking !== undefined || updates.ingepland_op !== undefined)) {
        logActiviteit("taak_opmerking", `💬 Opmerking op taak: ${t?.titel||"?"}${updates.huismeester_opmerking?`. Opmerking: ${updates.huismeester_opmerking}`:""}${updates.ingepland_op?`. Ingepland op: ${new Date(updates.ingepland_op).toLocaleDateString("nl-NL")}`:""}${huisLabel}${kamerLabel}`, {taak_id:id});
      }
    }
  }

  async function addWoning(w) {
    const { error } = await supabase.from("woningen").insert([w]);
    if (error) { showToast(tx("Fout bij toevoegen woning"),"err"); return false; }
    showToast(tx("✓ Woning toegevoegd")); await loadHouses(); return true;
  }

  // Velden op woningniveau die je direct kunt bewerken (buiten de kamers-array om).
  const WONING_AUDIT_VELDEN = [
    { key: "adres",              label: "Adres" },
    { key: "postcode",           label: "Postcode" },
    { key: "stad",                label: "Stad" },
    { key: "standaard_sleutels", label: "Standaard sleutels" },
    { key: "afstoten_per",       label: "Woning gaat eruit per" },
    { key: "geen_nieuwe_aankomsten", label: "Geen nieuwe aankomsten" },
  ];

  function woningVeldWijzigingen(oud, nieuw) {
    return WONING_AUDIT_VELDEN
      .filter(f => (oud?.[f.key] ?? "") !== (nieuw?.[f.key] ?? ""))
      .map(f => `${f.label}: "${oud?.[f.key] ?? "—"}" → "${nieuw?.[f.key] ?? "—"}"`);
  }

  // Vergelijkt de kamers-array voor/na zodat we exact kunnen loggen welke kamer
  // en welk veld (bewoner/bedrijf/status) direct is aangepast, buiten de meldingen-flow om.
  function woningKamerWijzigingen(oud, nieuw) {
    const oudeKamers = oud?.kamers || [];
    const nieuweKamers = nieuw?.kamers || [];
    const oudeMap = new Map(oudeKamers.map(k => [k.k, k]));
    const nieuweMap = new Map(nieuweKamers.map(k => [k.k, k]));
    const wijzigingen = [];
    for (const [nr, nk] of nieuweMap) {
      const ok = oudeMap.get(nr);
      if (!ok) { wijzigingen.push(`Kamer ${nr} toegevoegd`); continue; }
      ["naam", "bedrijf", "status"].forEach(f => {
        if ((ok[f] || "") !== (nk[f] || "")) {
          wijzigingen.push(`K${nr} ${f}: "${ok[f] || "—"}" → "${nk[f] || "—"}"`);
        }
      });
    }
    for (const [nr] of oudeMap) {
      if (!nieuweMap.has(nr)) wijzigingen.push(`Kamer ${nr} verwijderd`);
    }
    return wijzigingen;
  }

  async function logWoningActiviteit(type, omschrijving, extra) {
    await supabase.from("activiteiten").insert([{ type, omschrijving, gedaan_door: gebruiker.naam, extra }]);
  }

  // oudeWoning is optioneel: alleen meegeven vanaf een direct bewerkformulier (beheer/kamer
  // rechtstreeks aanpassen). Aanroepen vanuit de meldingen-/taken-flow geven dit bewust NIET
  // mee — die wijzigingen zijn al te herleiden via de bijbehorende melding/taak (ingediend_door
  // / afgehandeld_door), dus we loggen dan niet nogmaals (voorkomt dubbele/ruisvolle regels).
  async function updateWoning(id, updates, oudeWoning) {
    // BUGFIX (Fase 1, 2026-08-07): als `updates.kamers` wordt meegegeven, NIET de door de
    // aanroeper opgebouwde array blind wegschrijven — die is gebouwd op lokale, mogelijk
    // verouderde `houses`-state (zelfde risico als de verhuizing-race, commit 009d81b).
    // In plaats daarvan: bereken wat er ECHT gewijzigd is t.o.v. `oudeWoning` (kamer
    // toegevoegd/verwijderd/aangepast) en pas alleen dat verschil toe op de meest recente
    // kamers-data uit de database. Dit dekt in 1x alle aanroepers van updateWoning die
    // kamers bewerken (WoningBeheer, medewerkersprofiel, reservering-annuleren) — zie
    // plan_kamers_datamodel.md, Fase 1.
    let finalUpdates = updates;
    if (updates.kamers) {
      const { data: vers, error: readErr } = await supabase.from("woningen").select("kamers").eq("id", id).single();
      if (readErr || !vers) { showToast(tx("Fout bij opslaan"),"err"); return false; }
      const oudeMap = new Map((oudeWoning?.kamers || []).map(k => [k.k, k]));
      const nieuweMap = new Map((updates.kamers || []).map(k => [k.k, k]));
      const verwijderd = [...oudeMap.keys()].filter(nr => !nieuweMap.has(nr));
      const gewijzigdOfNieuw = [...nieuweMap.entries()].filter(([nr, k]) => {
        const ok = oudeMap.get(nr);
        return !ok || JSON.stringify(ok) !== JSON.stringify(k);
      });
      const nk = (vers.kamers || []).filter(k => !verwijderd.includes(k.k));
      for (const [nr, nieuweWaarde] of gewijzigdOfNieuw) {
        const idx = nk.findIndex(k => k.k === nr);
        if (idx >= 0) nk[idx] = nieuweWaarde; else nk.push(nieuweWaarde);
      }
      finalUpdates = { ...updates, kamers: nk };
    }
    const payload = { ...finalUpdates, bijgewerkt_door: gebruiker.naam, updated_at: new Date().toISOString() };
    const { error } = await supabase.from("woningen").update(payload).eq("id",id);
    if (error) { showToast(tx("Fout bij opslaan"),"err"); return false; }

    if (oudeWoning) {
      const wijzigingen = updates.kamers
        ? woningKamerWijzigingen(oudeWoning, updates)
        : woningVeldWijzigingen(oudeWoning, updates);
      if (wijzigingen.length) {
        await logWoningActiviteit(
          "woning_bewerkt",
          `🏠 Woning bewerkt: ${oudeWoning.adres || id} — ${wijzigingen.join(", ")}`,
          { woning_id: id, wijzigingen }
        );
      }
    }
    showToast(tx("✓ Opgeslagen")); await loadHouses(); return true;
  }

  async function archiveerWoning(id, adres) {
    const { error } = await supabase.from("woningen").update({ gearchiveerd: true, bijgewerkt_door: gebruiker.naam, updated_at: new Date().toISOString() }).eq("id",id);
    if (error) { showToast(tx("Fout bij archiveren"),"err"); return false; }
    await logWoningActiviteit("woning_gearchiveerd", `🗃 Woning gearchiveerd: ${adres || id}`, { woning_id: id });
    showToast(tx("✓ Woning gearchiveerd")); await loadHouses(); await loadGearchiveerdeHouses(); return true;
  }
  async function terugzetWoning(id, adres) {
    const { error } = await supabase.from("woningen").update({ gearchiveerd: false, bijgewerkt_door: gebruiker.naam, updated_at: new Date().toISOString() }).eq("id",id);
    if (error) { showToast(tx("Fout bij terugzetten"),"err"); return false; }
    await logWoningActiviteit("woning_teruggezet", `↩️ Woning teruggezet uit archief: ${adres || id}`, { woning_id: id });
    showToast(tx("✓ Woning teruggezet")); await loadHouses(); await loadGearchiveerdeHouses(); return true;
  }

  async function slaChecklistOp(type, week, items, huisId) {
    const key = `${type}_${week}_${huisId||"all"}`;
    const bestaand = checklists.find(c=>c.sleutel===key);
    const huis = houses.find(h=>h.id===huisId);
    if (bestaand) {
      await supabase.from("checklists").update({items,bijgewerkt_door:gebruiker.naam,updated_at:new Date().toISOString()}).eq("id",bestaand.id);
    } else {
      await supabase.from("checklists").insert([{sleutel:key,type,week_jaar:week,woning_id:huisId||null,items,aangemaakt_door:gebruiker.naam}]);
    }
    await loadChecklists();
    const typeLabel = type==="wekelijks"?"📋 Wekelijkse":type==="4wekelijks"?"📅 4-wekelijkse":"🏆 Kwartaal";
    logActiviteit("checklist", `${typeLabel} checklist opgeslagen: ${items.length} items afgevinkt${huis?` — ${huis.adres}`:""}`, {type, week, items_count: items.length});
  }

  const openMeldingen = meldingen.filter(m=>m.status==="open" && (gebruiker?.rol!=="backoffice" || m.voor_rol==="backoffice") && (gebruiker?.rol!=="huismeester" || (m.type!=="reservering" && m.type!=="aankomst" && m.type!=="vertrek_aankondiging")));
  const rol = gebruiker?.rol;
  const openTaken = taken.filter(t=>t.status==="open" && (rol==="backoffice" ? t.voor_rol==="backoffice" : t.voor_rol==="iedereen" || t.voor_rol===rol || !t.voor_rol || (rol==="collega" && t.voor_rol==="huismeester" && isKamerControleTaak(t))));
  const mijnMeldingen = meldingen.filter(m=>m.ingediend_door===gebruiker?.naam);
  // BUGFIX 14-10-2026: badge op "Taken & Meldingen" telde voor collega's ALLE ooit ingediende
  // meldingen (ook afgehandeld/verwerkt/geannuleerd) — bij Hans 62 terwijl er 11 openstonden.
  // Het cijfer kon daardoor nooit omlaag. Nu alleen meldingen die nog lopen.
  const mijnMeldingenOpenAantal = mijnMeldingen.filter(m=>m.status==="open"||m.status==="geaccepteerd"||m.status==="in_behandeling").length;
  const mijnOverzichtOpen = mijnMeldingen.filter(m=>m.status!=="afgehandeld"&&m.status!=="verwerkt"&&m.status!=="geannuleerd").length
    + taken.filter(t=>t.voor_rol==="collega"&&t.status!=="gedaan").length;
  const naam = gebruiker?.naam;
  const isLiset = ["liset","warscha"].includes(naam?.trim().toLowerCase()) && !gebruiker?.bekijkModus;
  function wisselBekijkAls(nieuweRol) {
    const r = nieuweRol || null;
    setBekijkAlsRol(r);
    const effRol = r || gebruikerEcht?.rol;
    setTab(effRol==="collega"||effRol==="financieel"?"taken":effRol==="huismeester"?"todo":"taken");
  }
  // Gebruikers & pincodes beheren (reset bij vergeten pincode): hele backoffice
  const magGebruikersBeheren = rol==="backoffice";
  // Backoffice heeft geen Dashboard/Handleiding meer: oude opgeslagen tab omzetten naar Taken
  useEffect(()=>{ if(rol==="backoffice"&&(tab==="dashboard"||tab==="handleiding")) setTab("taken"); },[rol,tab]);

  // Mobiel: menu is één horizontaal scrollbare rij — houd de actieve tab in beeld (zonder de pagina te verschuiven)
  const tabnavRef = useRef(null);
  useEffect(() => {
    const nav = tabnavRef.current; const el = nav?.querySelector(".tp.act");
    if (nav && el && nav.scrollWidth > nav.clientWidth) nav.scrollLeft = el.offsetLeft - nav.clientWidth/2 + el.offsetWidth/2;
  }, [tab, rol]);

  if (loading) return <LoadingScreen />;
  if (!gebruiker) return <LoginScreen gebruikers={gebruikers} onLogin={login} taal={taal} onTaalWissel={wisselTaal}/>;
  if (pinWijzigen) return <PinWijzigenScreen token={sessieToken} naam={gebruiker.naam} verplicht={pinWijzigen.verplicht} oudePin={pinWijzigen.oudePin}
    onKlaar={()=>{ setPinWijzigen(null); showToast(tx("✓ Nieuwe pincode opgeslagen")); }} onAnnuleer={()=>setPinWijzigen(null)} onLogout={logout}/>;

  const rolIcon = rol==="backoffice"?"📊":rol==="huismeester"?"🏠":rol==="financieel"?"💶":"👤";
  const totalNotifs = openMeldingen.length + openTaken.length;
  const todoAantal = rol==="huismeester" ? huismeesterTodoItems(taken, meldingen).length : 0;

  return (
    <div style={{minHeight:"100vh",background:C.bg,color:C.text,fontFamily:"'Inter','Segoe UI',sans-serif"}}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&display=swap');
        * { box-sizing:border-box; margin:0; padding:0; }
        ::-webkit-scrollbar{width:6px} ::-webkit-scrollbar-track{background:${C.bg}} ::-webkit-scrollbar-thumb{background:${C.border};border-radius:3px}
        button{cursor:pointer;font-family:inherit} input,textarea,select{font-family:inherit}
        .fl{font-size:11px;font-weight:600;color:${C.muted};letter-spacing:.8px;text-transform:uppercase;margin-bottom:6px;display:block}
        .fi{width:100%;background:white;border:1.5px solid ${C.border};border-radius:8px;color:${C.text};padding:10px 14px;font-size:14px;outline:none;transition:border .2s}
        .fi:focus{border-color:${C.blauw};box-shadow:0 0 0 3px ${C.blauw}18}
        .fs{width:100%;background:white;border:1.5px solid ${C.border};border-radius:8px;color:${C.text};padding:10px 14px;font-size:14px;outline:none;appearance:none}
        .card{background:${C.card};border:1px solid ${C.border};border-radius:14px;padding:22px;box-shadow:0 1px 4px rgba(27,58,107,.06)}
        .btn-b{background:${C.blauw};color:white;border:none;border-radius:8px;padding:11px 22px;font-size:14px;font-weight:600;transition:background .2s}
        .btn-b:hover{background:${C.blauwLight}} .btn-b:disabled{background:#aab4c4;cursor:not-allowed}
        .btn-g{background:${C.groen};color:white;border:none;border-radius:8px;padding:11px 22px;font-size:14px;font-weight:600;transition:background .2s}
        .btn-g:hover{background:${C.groenLight}} .btn-g:disabled{background:#aab4c4;cursor:not-allowed}
        .btn-out{background:transparent;border:1.5px solid ${C.border};color:${C.muted};border-radius:8px;padding:9px 18px;font-size:13px;font-weight:500;transition:all .2s}
        .btn-out:hover{border-color:${C.blauw};color:${C.blauw}}
        .btn-r{background:#dc2626;color:white;border:none;border-radius:8px;padding:7px 14px;font-size:12px;font-weight:600}
        .btn-r:hover{background:#b91c1c}
        .tabnav{display:flex;flex-wrap:wrap;gap:4px;padding:2px 0 8px} .tabnav .tp{background:rgba(255,255,255,.08)} .tabnav .tp.act{background:${C.groen}} @media(max-width:767px){.tabnav{flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none;gap:6px;padding:2px 0 10px;margin:0 -12px;padding-left:12px;padding-right:12px;-webkit-mask-image:linear-gradient(90deg,#000 88%,transparent);mask-image:linear-gradient(90deg,#000 88%,transparent)} .tabnav::-webkit-scrollbar{display:none} .tabnav .tp{flex-shrink:0;padding:9px 12px;font-size:13px;border-radius:20px} .hdr-row{height:auto!important;padding:6px 0;flex-wrap:wrap;row-gap:6px} .hdr-right{flex-shrink:1!important;flex-wrap:wrap;justify-content:flex-end;min-width:0;gap:4px!important} .hdr-bekijk{max-width:92px}}
        .tp{background:none;border:none;color:rgba(255,255,255,.7);padding:6px 9px;border-radius:20px;font-size:11.5px;font-weight:500;transition:all .2s;white-space:nowrap}
        .tp.act{background:${C.groen};color:white;font-weight:700}
        .tp:hover{color:white}
        .badge{display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:20px;font-size:11px;font-weight:600}
        .mc{background:white;border:1px solid ${C.border};border-radius:10px;padding:14px;margin-bottom:10px;box-shadow:0 1px 3px rgba(27,58,107,.05)}
        .rt{border:2px solid ${C.border};border-radius:10px;padding:10px 6px;text-align:center;cursor:pointer;transition:all .2s;flex:1;background:white;min-width:0}
        .rt.sel{border-color:${C.blauw};background:${C.blauw}10}
        .cr{display:flex;align-items:center;gap:8px;padding:8px 0;border-bottom:1px solid ${C.border};flex-wrap:wrap}
        .cr:last-child{border-bottom:none}
        .cb{padding:5px 12px;border-radius:6px;font-size:12px;font-weight:600;border:1.5px solid;cursor:pointer;background:white}
        .cb.ja{border-color:${C.groen};color:${C.groen}} .cb.ja.s{background:${C.groen};color:white}
        .cb.nee{border-color:#ef4444;color:#ef4444} .cb.nee.s{background:#ef4444;color:white}
        .br{display:flex;align-items:center;gap:8px;padding:8px 10px;border-radius:8px;border:1px solid ${C.border};margin-bottom:6px;background:${C.bg};flex-wrap:wrap}
        .chk-item{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border-radius:8px;margin-bottom:6px;background:${C.bg};border:1px solid ${C.border};cursor:pointer;transition:all .15s}
        .chk-item.done{background:#f0fdf4;border-color:${C.groen}40}
        .chk-item:hover{border-color:${C.blauw}60}
        .taak-card{background:white;border:1px solid ${C.border};border-radius:10px;padding:14px;margin-bottom:8px;border-left:4px solid ${C.groen}}
        .taak-card.urgent{border-left-color:#ef4444}
        .taak-card.gedaan{border-left-color:#aab4c4;opacity:.7}
        .upload-zone{border:2px dashed ${C.border};border-radius:10px;padding:16px;text-align:center;cursor:pointer;transition:all .2s;background:${C.bg}}
        .upload-zone:hover,.upload-zone.dragover{border-color:${C.blauw};background:${C.blauw}08}
        .bijlage-chip{display:inline-flex;align-items:center;gap:6px;background:${C.bg};border:1px solid ${C.border};border-radius:20px;padding:4px 10px;font-size:12px;margin:3px}
        @media(max-width:700px){
          .card{padding:14px;border-radius:10px}
          .fi,.fs{padding:10px 12px;font-size:16px}
          .g2col{grid-template-columns:1fr!important}
          .g4col{grid-template-columns:1fr 1fr!important}
          .hide-mobile{display:none!important}
          .show-mobile{display:block!important}
          .upl-zone{padding:12px!important}
        }
        .show-mobile{display:none}
        @media(max-width:767px){
          /* Pagina mag nooit zijwaarts schuiven; brede onderdelen scrollen zelf */
          html,body{overflow-x:clip}
          .appheader{position:static!important}
          img,video,canvas{max-width:100%;height:auto}
          .m-g1{grid-template-columns:1fr!important}
          .m-g1>*,.m-g3>*{min-width:0}
          input[type=date],input[type=datetime-local]{min-width:0;max-width:100%}
          .m-g2{grid-template-columns:1fr 1fr!important}
          .m-g3{grid-template-columns:repeat(3,1fr)!important}
          .m-scroll-x{overflow-x:auto;-webkit-overflow-scrolling:touch;max-width:100%}
          .m-row{min-width:680px}
          *:has(> .m-row){overflow-x:auto!important;-webkit-overflow-scrolling:touch}
          .subtabs{overflow-x:auto;flex-wrap:nowrap;scrollbar-width:none}
          .subtabs::-webkit-scrollbar{display:none}
          .subtabs>button{flex-shrink:0;white-space:nowrap;padding-left:12px!important;padding-right:12px!important}
          .btn-b,.btn-g,.btn-out{min-height:42px}
        }
      `}</style>

      {nieuweVersie && <div onClick={()=>window.location.reload()} title={tx("Klik om de nieuwste versie te laden")}
        style={{position:"sticky",top:0,zIndex:10000,background:"#f59e0b",color:"white",padding:"8px 14px",fontWeight:700,fontSize:13,textAlign:"center",cursor:"pointer"}}>
        {tx("🔄 Er is een nieuwe versie van de app — klik hier of kies een ander menu om bij te werken (je gegevens blijven bewaard)")}
      </div>}
      {toast && <div style={{position:"fixed",bottom:16,right:16,left:16,zIndex:9999,background:toast.type==="ok"?C.groen:"#dc2626",color:"white",padding:"12px 18px",borderRadius:10,fontWeight:600,fontSize:14,boxShadow:"0 8px 30px rgba(0,0,0,.2)",textAlign:"center"}}>{tx(toast.msg)}</div>}

      {/* TOPBAR — mobiel scrollbaar */}
      <div className="appheader" style={{background:C.blauw,borderBottom:`2px solid ${C.groen}`,position:"sticky",top:0,zIndex:100,boxShadow:"0 2px 12px rgba(27,58,107,.3)"}}>
        <div style={{maxWidth:1400,margin:"0 auto",padding:"0 12px"}}>
          {/* Logo + user rij */}
          <div className="hdr-row" style={{display:"flex",alignItems:"center",justifyContent:"space-between",height:48,gap:8}}>
            <div style={{background:"white",borderRadius:7,padding:"3px 9px",display:"flex",alignItems:"center",flexShrink:0}}>
              <span style={{fontWeight:900,fontSize:13,color:C.blauw}}>{tx("KTP")}</span>
              <span className="hide-mobile" style={{fontWeight:900,fontSize:13,color:C.groen,marginLeft:3}}>{tx("INTERFLEX")}</span>
            </div>
            <div className="hdr-right" style={{display:"flex",alignItems:"center",gap:6,flexShrink:0}}>
              {/* Taalschakelaar */}
              <div style={{display:"flex",gap:2}}>
                {Object.entries(TALEN).map(([code, info])=>(
                  <button key={code} onClick={()=>wisselTaal(code)}
                    style={{background:taal===code?"rgba(255,255,255,.35)":"rgba(255,255,255,.1)",border:"none",borderRadius:6,padding:"4px 7px",fontSize:11,fontWeight:700,color:"white",cursor:"pointer",fontFamily:"inherit",opacity:taal===code?1:.7}}>
                    {(()=>{ const [vlag, ...rest] = info.label.split(" "); return <><span className="hide-mobile">{vlag} </span>{rest.join(" ")}</>; })()}
                  </button>
                ))}
              </div>
              <div style={{background:"rgba(255,255,255,.15)",borderRadius:16,padding:"4px 10px",display:"flex",alignItems:"center",gap:5,minWidth:0}}>
                <span className="hide-mobile" style={{fontSize:12}}>{tx(rolIcon)}</span>
                <span style={{fontSize:12,color:"white",fontWeight:600}}>{tx(naam)}</span>
              </div>
              {kanBekijkenAls && (
                <select className="hdr-bekijk" value={bekijkAlsRol||""} onChange={e=>wisselBekijkAls(e.target.value)} title={tx("Bekijk de app zoals een andere rol hem ziet")}
                  style={{background:bekijkAlsRol?"#fbbf24":"rgba(255,255,255,.15)",color:bekijkAlsRol?"#1f2937":"white",border:"none",borderRadius:7,padding:"5px 6px",fontSize:12,fontWeight:700,fontFamily:"inherit",cursor:"pointer"}}>
                  <option value="" style={{color:"#1f2937"}}>{tx("👁 Eigen weergave")}</option>
                  <option value="collega" style={{color:"#1f2937"}}>{tx("👁 Als collega")}</option>
                  <option value="huismeester" style={{color:"#1f2937"}}>{tx("👁 Als huismeester")}</option>
                  <option value="financieel" style={{color:"#1f2937"}}>{tx("👁 Als financieel")}</option>
                </select>
              )}
              <button style={{background:"rgba(255,255,255,.15)",border:"none",borderRadius:7,padding:"5px 10px",fontSize:12,color:"white",cursor:"pointer",fontFamily:"inherit"}} onClick={()=>setPinWijzigen({ verplicht:false })} title={tx("Pincode wijzigen")}>🔑</button>
              <button style={{background:"rgba(255,255,255,.15)",border:"none",borderRadius:7,padding:"5px 10px",fontSize:12,color:"white",cursor:"pointer",fontFamily:"inherit"}} onClick={logout}>↩</button>
            </div>
          </div>
          {gebruiker?.bekijkModus && (
            <div style={{background:"#fbbf24",color:"#1f2937",borderRadius:8,padding:"6px 12px",margin:"0 0 6px",fontSize:12,fontWeight:700,display:"flex",alignItems:"center",justifyContent:"space-between",gap:10,flexWrap:"wrap"}}>
              <span>{tx("👁 Je bekijkt de app als")} <u>{tx(bekijkAlsRol)}</u>{tx(". Wat je hier doet, wordt gewoon op jouw naam uitgevoerd en gelogd.")}</span>
              <button onClick={()=>wisselBekijkAls(null)} style={{background:"#1f2937",color:"white",border:"none",borderRadius:6,padding:"4px 10px",fontSize:12,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>{tx("↩ Terug naar eigen weergave")}</button>
            </div>
          )}
          {/* Tab navigatie — horizontaal scrollbaar op mobiel */}
          <div className="tabnav" ref={tabnavRef}>
            {rol==="collega" && (<>
              <button className={`tp ${tab==="taken"?"act":""}`} onClick={()=>setTab("taken")}>{tx("📋 Taken & Meldingen")} {(openTaken.length+mijnMeldingenOpenAantal)>0&&<Notif n={openTaken.length+mijnMeldingenOpenAantal}/>}</button>
              <button className={`tp ${tab==="mijn_overzicht"?"act":""}`} onClick={()=>setTab("mijn_overzicht")}>{tx("📊 Mijn overzicht")} {mijnOverzichtOpen>0&&<Notif n={mijnOverzichtOpen}/>}</button>
              {snfControleur&&<button className={`tp ${tab==="snf"?"act":""}`} onClick={()=>setTab("snf")}>{tx("🧯 SNF")}</button>}
              <button className={`tp ${tab==="woningen"?"act":""}`} onClick={()=>setTab("woningen")}>{tx("🏠 Woningen")}</button>
              <button className={`tp ${tab==="codes"?"act":""}`} onClick={()=>setTab("codes")}>{tx("🔑 Codes")}</button>
              <button className={`tp ${tab==="autos"?"act":""}`} onClick={()=>setTab("autos")}>{tx("🚗 Auto's")} {ongelzenAutoReacties>0&&<Notif n={ongelzenAutoReacties}/>}</button>
              <button className={`tp ${tab==="fietsen"?"act":""}`} onClick={()=>setTab("fietsen")}>{tx("🚲 Fietsen")}</button>
              <button className={`tp ${tab==="huurbetalingen"?"act":""}`} onClick={()=>setTab("huurbetalingen")}>{tx("💶 Huur")}</button>
              <button className={`tp ${tab==="huismeesterplanning"?"act":""}`} onClick={()=>setTab("huismeesterplanning")}>{tx("📅 Planning")}</button>
              <button className={`tp ${tab==="borg"?"act":""}`} onClick={()=>setTab("borg")}>{tx("🛡️ Inhoudingen")}</button>
              <button className={`tp ${tab==="medewerker360"?"act":""}`} onClick={()=>setTab("medewerker360")}>{tx("👤 Medewerker")}</button>
              <button className={`tp ${tab==="berichten"?"act":""}`} onClick={()=>setTab("berichten")}>{tx("💬 Berichten")} {ongelzenBerichten>0&&<Notif n={ongelzenBerichten}/>}</button>
              <button className={`tp ${tab==="handleiding"?"act":""}`} onClick={()=>setTab("handleiding")}>{tx("📖 Handleiding")}</button>
              <button className={`tp ${tab==="kleding"?"act":""}`} onClick={()=>setTab("kleding")}>{tx("👕 Kleding")}</button>
            </>)}
            {rol==="huismeester" && (<>
              <button className={`tp ${tab==="todo"?"act":""}`} onClick={()=>setTab("todo")} style={{fontWeight:800}}>{tx("✅ To-do")} {todoAantal>0&&<Notif n={todoAantal}/>}</button>
              <button className={`tp ${tab==="dagplanning"?"act":""}`} onClick={()=>setTab("dagplanning")}>{tx("📅 Mijn dag")} {totalNotifs>0&&<Notif n={totalNotifs}/>}</button>
              <button className={`tp ${tab==="taken"?"act":""}`} onClick={()=>setTab("taken")}>{tx("📋 Taken & Meldingen")} {(openTaken.length+openMeldingen.filter(m=>m.voor_rol==="huismeester"||!m.voor_rol).length)>0&&<Notif n={openTaken.length+openMeldingen.filter(m=>m.voor_rol==="huismeester"||!m.voor_rol).length}/>}</button>
              <button className={`tp ${tab==="woningen"?"act":""}`} onClick={()=>setTab("woningen")}>{tx("🏠 Woningen")}</button>
              <button className={`tp ${tab==="snf"?"act":""}`} onClick={()=>setTab("snf")}>{tx("🧯 SNF")}</button>
              <button className={`tp ${tab==="codes"?"act":""}`} onClick={()=>setTab("codes")}>{tx("🔑 Codes")}</button>
              <button className={`tp ${tab==="autos"?"act":""}`} onClick={()=>setTab("autos")}>{tx("🚗 Auto's")} {ongelzenAutoReacties>0&&<Notif n={ongelzenAutoReacties}/>}</button>
              <button className={`tp ${tab==="fietsen"?"act":""}`} onClick={()=>setTab("fietsen")}>{tx("🚲 Fietsen")}</button>
              <button className={`tp ${tab==="huurbetalingen"?"act":""}`} onClick={()=>setTab("huurbetalingen")}>{tx("💶 Huur")}</button>
              <button className={`tp ${tab==="borg"?"act":""}`} onClick={()=>setTab("borg")}>{tx("🛡️ Inhoudingen")}</button>
              <button className={`tp ${tab==="medewerker360"?"act":""}`} onClick={()=>setTab("medewerker360")}>{tx("👤 Medewerker")}</button>
              <button className={`tp ${tab==="berichten"?"act":""}`} onClick={()=>setTab("berichten")}>{tx("💬 Berichten")} {ongelzenBerichten>0&&<Notif n={ongelzenBerichten}/>}</button>
              <button className={`tp ${tab==="handleiding"?"act":""}`} onClick={()=>setTab("handleiding")}>{tx("📖 Handleiding")}</button>
              <button className={`tp ${tab==="kleding"?"act":""}`} onClick={()=>setTab("kleding")}>{tx("👕 Kleding")}</button>
            </>)}
            {rol==="financieel" && (<>
              <button className={`tp ${tab==="taken"?"act":""}`} onClick={()=>setTab("taken")}>{tx("📋 Taken & Meldingen")} {(openTaken.length+mijnMeldingenOpenAantal)>0&&<Notif n={openTaken.length+mijnMeldingenOpenAantal}/>}</button>
              <button className={`tp ${tab==="mijn_overzicht"?"act":""}`} onClick={()=>setTab("mijn_overzicht")}>{tx("📊 Mijn overzicht")} {mijnOverzichtOpen>0&&<Notif n={mijnOverzichtOpen}/>}</button>
              <button className={`tp ${tab==="huurbetalingen"?"act":""}`} onClick={()=>setTab("huurbetalingen")}>{tx("💶 Huur")}</button>
              <button className={`tp ${tab==="woningen"?"act":""}`} onClick={()=>setTab("woningen")}>{tx("🏠 Woningen")}</button>
              <button className={`tp ${tab==="snf"?"act":""}`} onClick={()=>setTab("snf")}>{tx("🧯 SNF")}</button>
              <button className={`tp ${tab==="codes"?"act":""}`} onClick={()=>setTab("codes")}>{tx("🔑 Codes")}</button>
              <button className={`tp ${tab==="autos"?"act":""}`} onClick={()=>setTab("autos")}>{tx("🚗 Auto's")}</button>
              <button className={`tp ${tab==="fietsen"?"act":""}`} onClick={()=>setTab("fietsen")}>{tx("🚲 Fietsen")}</button>
              <button className={`tp ${tab==="huismeesterplanning"?"act":""}`} onClick={()=>setTab("huismeesterplanning")}>{tx("📅 Planning")}</button>
              <button className={`tp ${tab==="borg"?"act":""}`} onClick={()=>setTab("borg")}>{tx("🛡️ Inhoudingen")}</button>
              <button className={`tp ${tab==="medewerker360"?"act":""}`} onClick={()=>setTab("medewerker360")}>{tx("👤 Medewerker")}</button>
              <button className={`tp ${tab==="berichten"?"act":""}`} onClick={()=>setTab("berichten")}>{tx("💬 Berichten")} {ongelzenBerichten>0&&<Notif n={ongelzenBerichten}/>}</button>
              <button className={`tp ${tab==="handleiding"?"act":""}`} onClick={()=>setTab("handleiding")}>{tx("📖 Handleiding")}</button>
              <button className={`tp ${tab==="kleding"?"act":""}`} onClick={()=>setTab("kleding")}>{tx("👕 Kleding")}</button>
            </>)}
            {rol==="backoffice" && (<>
              <button className={`tp ${tab==="taken"?"act":""}`} onClick={()=>setTab("taken")}>{tx("📋 Taken")} {(openTaken.length+openMeldingen.length)>0&&<Notif n={openTaken.length+openMeldingen.length}/>}</button>
              {(isLiset||magGebruikersBeheren)&&<button className={`tp ${tab==="beheer"?"act":""}`} onClick={()=>setTab("beheer")} style={{fontWeight:800}}>{tx("⚙️ Beheer")}</button>}
              <button className={`tp ${tab==="woningen"?"act":""}`} onClick={()=>setTab("woningen")}>{tx("🏠 Woningen")}</button>
              <button className={`tp ${tab==="codes"?"act":""}`} onClick={()=>setTab("codes")}>{tx("🔑 Codes")}</button>
              <button className={`tp ${tab==="autos"?"act":""}`} onClick={()=>setTab("autos")}>{tx("🚗 Auto's")}</button>
              <button className={`tp ${tab==="fietsen"?"act":""}`} onClick={()=>setTab("fietsen")}>{tx("🚲 Fietsen")}</button>
              <button className={`tp ${tab==="huurbetalingen"?"act":""}`} onClick={()=>setTab("huurbetalingen")}>{tx("💶 Huur")}</button>
              <button className={`tp ${tab==="huurcontracten"?"act":""}`} onClick={()=>setTab("huurcontracten")}>{tx("📄 Huurcontracten")}</button>
              <button className={`tp ${tab==="snf"?"act":""}`} onClick={()=>setTab("snf")}>{tx("🧯 SNF")}</button>
              <button className={`tp ${tab==="borg"?"act":""}`} onClick={()=>setTab("borg")}>{tx("🛡️ Inhoudingen")}</button>
              <button className={`tp ${tab==="log"?"act":""}`} onClick={()=>setTab("log")}>{tx("📝 Log")}</button>
              <button className={`tp ${tab==="huismeesterplanning"?"act":""}`} onClick={()=>setTab("huismeesterplanning")}>{tx("📅 Planning")}</button>
              <button className={`tp ${tab==="medewerker360"?"act":""}`} onClick={()=>setTab("medewerker360")}>{tx("👤 Medewerker")}</button>
              <button className={`tp ${tab==="berichten"?"act":""}`} onClick={()=>setTab("berichten")}>{tx("💬 Berichten")} {ongelzenBerichten>0&&<Notif n={ongelzenBerichten}/>}</button>
              <button className={`tp ${tab==="kleding"?"act":""}`} onClick={()=>setTab("kleding")}>{tx("👕 Kleding")}</button>
            </>)}
          </div>
        </div>
      </div>

      {/* CONTENT — key={taal}: bij taalwissel alles opnieuw opbouwen zodat ook berekende teksten mee-vertalen */}
      <div key={taal} style={{maxWidth:1400,margin:"0 auto",padding:"20px 12px"}}>
        {rol==="backoffice"&&tab==="dashboard"&&<DashboardView houses={houses} meldingen={meldingen} taken={taken} gebruikers={gebruikers} activiteiten={activiteiten}/>}
        {tab==="taken"&&<TakenMeldingenView taken={taken} meldingen={meldingen} houses={houses} gebruiker={gebruiker} onAddTaak={addTaak} onUpdateTaak={updateTaak} onAddMelding={addMelding} onUpdateMelding={updateMeldingStatus} onUpdateWoning={updateWoning} showToast={showToast} taal={taal}/>}
        {(rol==="collega"||rol==="financieel")&&tab==="mijn_overzicht"&&<MijnOverzichtView meldingen={meldingen} taken={taken} houses={houses} gebruiker={gebruiker} onUpdateMelding={updateMeldingStatus} showToast={showToast} taal={taal}/>}
        {tab==="woningen"&&<WoningenDetail houses={houses} onUpdateWoning={rol==="backoffice"||rol==="huismeester"?updateWoning:null} magHuurWijzigen={rol==="backoffice"} gebruikerNaam={gebruiker?.naam} showToast={showToast}/>}
        {tab==="codes"&&<CodesModule gebruiker={gebruiker} sessieToken={sessieToken} houses={houses} magWijzigen={rol==="backoffice"||rol==="huismeester"} showToast={showToast}/>}
        {tab==="autos"&&<AutoModule gebruiker={gebruiker} showToast={showToast}/>}
        {tab==="fietsen"&&<FietsModule gebruiker={gebruiker} showToast={showToast} houses={houses} onMeldingIndienen={addMelding}/>}
        {rol==="huismeester"&&tab==="todo"&&<HuismeesterTodoView taken={taken} meldingen={meldingen} houses={houses} gebruiker={gebruiker} onAddTaak={addTaak} onUpdateTaak={updateTaak} onUpdateMelding={updateMeldingStatus} showToast={showToast} taal={taal}/>}
        {rol==="huismeester"&&tab==="dagplanning"&&<DagplanningView meldingen={meldingen} taken={taken} houses={houses} onUpdate={updateMeldingStatus} onUpdateTaak={updateTaak} naam={naam} dagplanningDB={dagplanningDB} checklistItems={checklistItems} checklists={checklists} autoMeldingen={autoMeldingenApp.filter(a=>a.wie_regelt!=="huismeester")}/>}
        {rol==="backoffice"&&tab==="log"&&<LogView meldingen={meldingen} houses={houses} activiteiten={activiteiten} taken={taken} onVernieuw={()=>herlaadAlles(true)}/>}
        {tab==="huurbetalingen"&&<HuurbetalingenModule gebruiker={gebruiker} showToast={showToast} readonly={rol!=="backoffice"&&rol!=="financieel"}/>}
        {tab==="berichten"&&<BerichtenModule gebruiker={gebruiker} houses={houses} taken={taken} meldingen={meldingen} autos={[]}/>}
        {rol==="backoffice"&&tab==="huurcontracten"&&<HuurcontractenModule gebruiker={gebruiker} houses={houses} showToast={showToast}/>}
        {(rol==="backoffice"||rol==="huismeester"||rol==="financieel"||snfControleur)&&tab==="snf"&&<SnfModule gebruiker={gebruiker} sessieToken={sessieToken} houses={houses} gebruikers={gebruikers} magControleren={snfControleur} showToast={showToast}/>}
        {tab==="borg"&&<BorgModule gebruiker={gebruiker} houses={houses} showToast={showToast} readonly={rol!=="backoffice"}/>}
        {tab==="handleiding"&&<HandleidingModule gebruiker={gebruiker}/>}
        {tab==="kleding"&&<KledingModule gebruiker={gebruiker} showToast={showToast}/>}
        {tab==="medewerker360"&&<Medewerker360View houses={houses} gebruiker={gebruiker} showToast={showToast} onAddTaak={addTaak}/>}
        {tab==="huismeesterplanning"&&<HuismeesterPlanningView dagplanningDB={dagplanningDB} houses={houses} taken={taken} meldingen={meldingen} checklists={checklists} checklistItems={checklistItems}/>}
        {rol==="backoffice"&&(isLiset||magGebruikersBeheren)&&tab==="beheer"&&<BeheerView alleenGebruikers={!isLiset} houses={houses} gearchiveerdeHouses={gearchiveerdeHouses} onAdd={addWoning} onUpdate={updateWoning} onArchiveer={archiveerWoning} onTerugzetten={terugzetWoning} showToast={showToast} gebruikers={gebruikers} onAddGebruiker={voegGebruikerToe} onUpdateGebruiker={updateGebruiker} onDeleteGebruiker={verwijderGebruiker} onIedereenUitloggen={iedereenUitloggen} checklistItems={checklistItems} dagplanningDB={dagplanningDB}/>}
      </div>
    </div>
  );
}


// ─── MEDEWERKER 360° OVERZICHT ───────────────────────────────────────────────

// ─── BORG INHOUDING INLINE COMPONENT ─────────────────────────────────────────
function BorgInhoudingInline({ plan, gekozen, onOpgeslagen, showToast }) {
  const [open, setOpen] = useState(false);
  const [actie, setActie] = useState("inhouden");
  const [bedrag, setBedrag] = useState("");
  const [omschr, setOmschr] = useState("");
  const [bezig, setBezig] = useState(false);

  async function verwerk() {
    if (!bedrag || isNaN(parseFloat(bedrag))) { showToast(tx("Vul een bedrag in"),"err"); return; }
    setBezig(true);
    const b = parseFloat(bedrag);
    const nieuw = actie==="inhouden"
      ? (plan.ingehouden||0) + b
      : Math.max(0, (plan.ingehouden||0) - b);
    const { error } = await supabase.from("borg_plannen").update({ ingehouden: nieuw }).eq("id", plan.id);
    if (error) { showToast("Fout: "+error.message,"err"); setBezig(false); return; }
    await supabase.from("activiteiten").insert([{
      type:"borg_update",
      omschrijving:`${actie==="inhouden"?"💸 Ingehouden":"💚 Teruggegeven"} €${b.toFixed(2)} van borg ${gekozen}${omschr?` — ${omschr}`:""}`,
      gedaan_door:"backoffice", extra:{medewerker:gekozen,plan_id:plan.id,actie,bedrag:b}
    }]);
    showToast(actie==="inhouden"?"💸 Ingehouden":"💚 Teruggegeven");
    setBedrag(""); setOmschr(""); setOpen(false); setBezig(false);
    onOpgeslagen();
  }

  if (!open) return (
    <div style={{display:"flex",gap:8,marginTop:10}}>
      <button onClick={()=>{setActie("inhouden");setOpen(true);}}
        style={{flex:1,padding:"6px 10px",borderRadius:7,border:"1px dashed #dc2626",background:"#fff1f2",
          color:"#b91c1c",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
        {tx("💸 Inhouden")}
      </button>
      <button onClick={()=>{setActie("teruggeven");setOpen(true);}}
        style={{flex:1,padding:"6px 10px",borderRadius:7,border:"1px dashed #16a34a",background:"#f0fdf4",
          color:"#15803d",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
        {tx("💚 Teruggeven")}
      </button>
    </div>
  );

  return (
    <div style={{marginTop:10,background:actie==="inhouden"?"#fff1f2":"#f0fdf4",borderRadius:8,padding:"12px",
      border:`1px solid ${actie==="inhouden"?"#fecdd3":"#bbf7d0"}`}}>
      <div style={{display:"flex",gap:8,marginBottom:10}}>
        {["inhouden","teruggeven"].map(a=>(
          <button key={a} onClick={()=>setActie(a)}
            style={{flex:1,padding:"7px",borderRadius:7,border:"2px solid",
              borderColor:actie===a?(a==="inhouden"?"#dc2626":"#16a34a"):"#e5e7eb",
              background:actie===a?(a==="inhouden"?"#dc2626":"#16a34a"):"white",
              color:actie===a?"white":C.text,fontSize:12,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
            {a==="inhouden"?tx("💸 Inhouden"):tx("💚 Teruggeven")}
          </button>
        ))}
      </div>
      <div style={{display:"flex",gap:8,marginBottom:8,flexWrap:"wrap"}}>
        <div style={{flex:"1 1 100px"}}>
          <label style={{fontSize:11,color:"#6b7280",display:"block",marginBottom:3}}>{tx("Bedrag (€)")}</label>
          <input type="number" value={bedrag} onChange={e=>setBedrag(e.target.value)}
            placeholder="0.00" min="0" step="0.01"
            style={{width:"100%",borderRadius:6,border:"1px solid #e5e7eb",padding:"6px 8px",fontSize:13,fontFamily:"inherit",boxSizing:"border-box"}}/>
        </div>
        <div style={{flex:"2 1 160px"}}>
          <label style={{fontSize:11,color:"#6b7280",display:"block",marginBottom:3}}>{tx("Reden (optioneel)")}</label>
          <input value={omschr} onChange={e=>setOmschr(e.target.value)}
            placeholder={tx("bijv. schade aan raam")}
            style={{width:"100%",borderRadius:6,border:"1px solid #e5e7eb",padding:"6px 8px",fontSize:13,fontFamily:"inherit",boxSizing:"border-box"}}/>
        </div>
      </div>
      <div style={{display:"flex",gap:8}}>
        <button onClick={verwerk} disabled={bezig}
          style={{flex:1,padding:"8px",borderRadius:6,border:"none",
            background:actie==="inhouden"?"#dc2626":"#16a34a",color:"white",
            fontWeight:700,fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>
          {bezig?tx("Bezig..."):`✓ ${actie==="inhouden"?"Inhouden":"Teruggeven"}`}
        </button>
        <button onClick={()=>setOpen(false)}
          style={{padding:"8px 12px",borderRadius:6,border:"1px solid #e5e7eb",background:"white",fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>
          {tx("Annuleer")}
        </button>
      </div>
    </div>
  );
}

function Medewerker360View({ houses, gebruiker, showToast, onAddTaak }) {
  const [zoek, setZoek] = useState("");
  const [gekozen, setGekozen] = useState(null);
  const [data, setData] = useState(null);
  const [laden, setLaden] = useState(false);
  const [notitie, setNotitie] = useState("");
  const [notities, setNotities] = useState([]);
  const [notitiesBestanden, setNotitiesBestanden] = useState([]);
  const [taakTitel, setTaakTitel] = useState("");
  const [taakOmschr, setTaakOmschr] = useState("");
  const [showTaakForm, setShowTaakForm] = useState(false);
  const [showHuurForm, setShowHuurForm] = useState(false);
  const [huurBedrag, setHuurBedrag] = useState("");
  const [huurDatum, setHuurDatum] = useState(new Date().toISOString().slice(0,10));
  const [huurSchuldId, setHuurSchuldId] = useState(null);
  const [showNieuweSchuld, setShowNieuweSchuld] = useState(false);
  const [nieuweSchuldBedrag, setNieuweSchuldBedrag] = useState("");
  const [nieuweSchuldTarief, setNieuweSchuldTarief] = useState("");
  const [nieuweSchuldDagen, setNieuweSchuldDagen] = useState("7");
  const [nieuweSchuldDatum, setNieuweSchuldDatum] = useState(new Date().toISOString().slice(0,10));
  const [nieuweSchuldOmschr, setNieuweSchuldOmschr] = useState("");
  const isReadonly = gebruiker?.rol === "huismeester" || gebruiker?.rol === "collega";

  const [openstaandeNamen, setOpenstaandeNamen] = useState([]);

  useEffect(() => {
    // Medewerkers die niet meer in een kamer staan, maar nog wel een openstaande
    // vertrekmelding, actief borgplan of actieve huurschuld hebben moeten vindbaar
    // blijven — anders raakt hun financiele/administratieve afhandeling zoek.
    async function laadOpenstaandeNamen() {
      const [vertrekRes, borgRes, schuldRes] = await Promise.all([
        supabase.from("meldingen").select("medewerker").eq("type","vertrek").neq("status","afgehandeld"),
        supabase.from("borg_plannen").select("naam_medewerker").eq("status","actief"),
        supabase.from("huurschulden").select("naam_medewerker").eq("actief", true),
      ]);
      const namen = new Set();
      (vertrekRes.data||[]).forEach(r => r.medewerker && namen.add(r.medewerker.trim()));
      (borgRes.data||[]).forEach(r => r.naam_medewerker && namen.add(r.naam_medewerker.trim()));
      (schuldRes.data||[]).forEach(r => r.naam_medewerker && namen.add(r.naam_medewerker.trim()));
      setOpenstaandeNamen([...namen]);
    }
    laadOpenstaandeNamen();
  }, []);

  const gehuisvestSet = useMemo(() => {
    const s = new Set();
    houses.forEach(h => (h.kamers||[]).forEach(k => { if (k.naam && k.naam.trim()) s.add(k.naam.trim()); }));
    return s;
  }, [houses]);

  const openstaandSet = useMemo(() => new Set(openstaandeNamen), [openstaandeNamen]);

  // Volledig archief (iedereen die ooit is voorgekomen) wordt pas geladen als de
  // toggle "toon ook archief" wordt aangezet — voorkomt onnodige laadtijd/queries
  // voor het dagelijkse gebruik, waarin alleen huidige + openstaande zaken tellen.
  const [toonArchief, setToonArchief] = useState(false);
  const [archiefNamen, setArchiefNamen] = useState(null);
  const [archiefLaden, setArchiefLaden] = useState(false);

  useEffect(() => {
    if (!toonArchief || archiefNamen !== null) return;
    async function laadArchief() {
      setArchiefLaden(true);
      const [meldRes, autoRes, borgRes, schuldRes, fietsRes, kledingRes] = await Promise.all([
        supabase.from("meldingen").select("medewerker"),
        supabase.from("auto_meldingen").select("naam_medewerker"),
        supabase.from("borg_plannen").select("naam_medewerker"),
        supabase.from("huurschulden").select("naam_medewerker"),
        supabase.from("fietsen").select("naam_medewerker"),
        supabase.from("kleding_transacties").select("medewerker"),
      ]);
      const namen = new Set();
      const voegToe = (rows, veld) => (rows||[]).forEach(r => r[veld] && namen.add(r[veld].trim()));
      voegToe(meldRes.data, "medewerker");
      voegToe(autoRes.data, "naam_medewerker");
      voegToe(borgRes.data, "naam_medewerker");
      voegToe(schuldRes.data, "naam_medewerker");
      voegToe(fietsRes.data, "naam_medewerker");
      voegToe(kledingRes.data, "medewerker");
      setArchiefNamen([...namen]);
      setArchiefLaden(false);
    }
    laadArchief();
  }, [toonArchief, archiefNamen]);

  const alleMedewerkers = useMemo(() => {
    const namen = new Set(gehuisvestSet);
    openstaandeNamen.forEach(n => namen.add(n));
    if (toonArchief && archiefNamen) archiefNamen.forEach(n => namen.add(n));
    return [...namen].sort((a,b) => a.localeCompare(b));
  }, [gehuisvestSet, openstaandeNamen, toonArchief, archiefNamen]);

  const gefilterd = zoek.trim()
    ? alleMedewerkers.filter(n => n.toLowerCase().includes(zoek.toLowerCase()))
    : alleMedewerkers;

  async function laad(naam) {
    setGekozen(naam); setLaden(true); setData(null);
    setShowTaakForm(false); setShowHuurForm(false);
    try {
      const [autoRes, fietsRes, borgRes, huurRes, autoMeldRes, notitieRes, autoHistRes, meldHistRes, kledingRes] = await Promise.all([
        supabase.from("autos").select("*").eq("naam_medewerker", naam),
        supabase.from("fietsen").select("*").eq("naam_medewerker", naam).order("created_at",{ascending:false}),
        supabase.from("borg_plannen").select("*").eq("naam_medewerker", naam).order("created_at",{ascending:false}),
        supabase.from("huurschulden").select("*, huurbetalingen(*)").eq("naam_medewerker", naam).order("created_at",{ascending:false}),
        supabase.from("auto_meldingen").select("*").eq("naam_medewerker", naam).order("created_at",{ascending:false}).limit(5),
        supabase.from("activiteiten").select("*").eq("type","medewerker_notitie").filter("omschrijving","like",`%[${naam}]%`).order("created_at",{ascending:false}).limit(20),
        supabase.from("auto_meldingen").select("*").eq("naam_medewerker", naam).in("actie",["uitgifte","inname"]).order("datum_tijd",{ascending:false}).limit(30),
        supabase.from("meldingen").select("*").eq("medewerker", naam).in("type",["aankomst","vertrek","verhuizing"]).order("datum",{ascending:false}),
        supabase.from("kleding_transacties").select("*").eq("medewerker", naam).order("created_at",{ascending:false}),
      ]);
      const kamers = [];
      houses.forEach(h => (h.kamers||[]).forEach(k => { if (k.naam === naam) kamers.push({huis:h, kamer:k}); }));
      const huurdata = huurRes.data||[];
      const actieveSchuld = huurdata.find(h=>h.actief);
      setHuurSchuldId(actieveSchuld?.id||null);
      // Laatste kamercontrole
      const { data: vertrekRaw } = await supabase.from("taken")
        .select("*").ilike("titel",`%${naam}%`)
        .not("extra_info","is",null)
        .order("afgehandeld_op",{ascending:false}).limit(1);
      const vertrekControle = vertrekRaw?.[0] || null;
      // Bouw auto-geschiedenis op: groepeer uitgifte+inname per kenteken
      const autoHist = autoHistRes?.data || [];
      const autoGeschiedenis = {};
      autoHist.forEach(m => {
        if (!autoGeschiedenis[m.kenteken]) autoGeschiedenis[m.kenteken] = { kenteken: m.kenteken, uitgifte: null, inname: null };
        if (m.actie === "uitgifte" && !autoGeschiedenis[m.kenteken].uitgifte) autoGeschiedenis[m.kenteken].uitgifte = m.datum_tijd || m.created_at;
        if (m.actie === "inname" && !autoGeschiedenis[m.kenteken].inname) autoGeschiedenis[m.kenteken].inname = m.datum_tijd || m.created_at;
      });
      const autoGeschList = Object.values(autoGeschiedenis).sort((a,b) => (b.uitgifte||"") > (a.uitgifte||"") ? 1 : -1);
      setData({ kamers, autos: autoRes.data||[], fietsen: fietsRes.data||[], borgPlannen: borgRes.data||[], huurschulden: huurdata, autoMeldingen: autoMeldRes.data||[], vertrekControle, autoGeschiedenis: autoGeschList, meldHistorie: meldHistRes?.data||[], kledingHistorie: kledingRes?.data||[] });
      setNotities(notitieRes.data||[]);
    } catch(e) { console.error(e); }
    setLaden(false);
  }

  async function maakNieuweSchuld() {
    if (!nieuweSchuldBedrag || isNaN(parseFloat(nieuweSchuldBedrag))) {
      showToast(tx("Vul een beginsaldo in"),"err"); return;
    }
    const { error } = await supabase.from("huurschulden").insert([{
      naam_medewerker: gekozen,
      beginsaldo: parseFloat(nieuweSchuldBedrag),
      tarief_bedrag: parseFloat(nieuweSchuldTarief)||null,
      // tarief_dagen = dagbedrag in € (onvolledige week); leeg = standaard €20/dag
      tarief_dagen: null,
      startdatum: nieuweSchuldDatum||null,
      omschrijving: nieuweSchuldOmschr||null,
      actief: true
    }]);
    if (error) { showToast("Fout: "+error.message,"err"); return; }
    showToast(tx("✓ Huurschuld aangemaakt"));
    setShowNieuweSchuld(false);
    setNieuweSchuldBedrag(""); setNieuweSchuldTarief(""); setNieuweSchuldOmschr("");
    setNieuweSchuldDatum(new Date().toISOString().slice(0,10));
    laad(gekozen);
  }

  async function slaNotitieOp() {
    if (!notitie.trim() && notitiesBestanden.length === 0) return;
    let bijlageUrls = [];
    if (notitiesBestanden.length > 0) {
      bijlageUrls = await uploadBijlages(notitiesBestanden, `medewerkers/${gekozen}`);
    }
    await supabase.from("activiteiten").insert([{ type:"medewerker_notitie", omschrijving:`[${gekozen}] ${notitie.trim()}`, gedaan_door: gebruiker?.naam||"?", extra:{medewerker:gekozen, bijlages: bijlageUrls} }]);
    setNotitie("");
    setNotitiesBestanden([]);
    const { data } = await supabase.from("activiteiten").select("*").eq("type","medewerker_notitie").filter("omschrijving","like",`%[${gekozen}]%`).order("created_at",{ascending:false}).limit(20);
    setNotities(data||[]);
    showToast(tx("✓ Notitie opgeslagen"));
  }

  async function maakTaak() {
    if (!taakTitel.trim()) return;
    await onAddTaak({ titel: taakTitel, omschrijving: taakOmschr||null, voor_rol:"huismeester", status:"open", prioriteit:"normaal", extra_info: gekozen });
    setTaakTitel(""); setTaakOmschr(""); setShowTaakForm(false);
    showToast(tx("✓ Taak aangemaakt voor huismeester"));
  }

  async function registreerHuurbetaling() {
    if (!huurBedrag || !huurSchuldId) return;
    const { error } = await supabase.from("huurbetalingen").insert([{ schuld_id: huurSchuldId, bedrag: parseFloat(huurBedrag), datum: huurDatum, opmerking:`Geregistreerd via medewerker overzicht`, geregistreerd_door: gebruiker?.naam||"?" }]);
    if (error) { showToast(tx("Fout bij opslaan betaling"),"err"); return; }
    setHuurBedrag(""); setShowHuurForm(false);
    showToast(tx("✓ Huurbetaling geregistreerd"));
    laad(gekozen);
  }

  const S = {
    card: (kleur) => ({background:"white",border:`1px solid ${C.border}`,borderLeft:`4px solid ${kleur}`,borderRadius:10,padding:"14px 16px",marginBottom:12}),
    titel: (kleur) => ({fontSize:11,fontWeight:700,color:kleur,letterSpacing:".7px",textTransform:"uppercase",marginBottom:10}),
    rij: {display:"flex",gap:8,padding:"5px 0",borderBottom:`1px solid ${C.border}`,fontSize:13,alignItems:"flex-start"},
    lbl: {fontSize:11,color:C.muted,minWidth:90,flexShrink:0,paddingTop:2},
    val: {fontWeight:600,color:C.text},
    badge: (bg,fg="white") => ({background:bg,color:fg,borderRadius:6,padding:"2px 8px",fontSize:11,fontWeight:600,display:"inline-block"}),
    actieBtn: (kleur) => ({background:kleur,color:"white",border:"none",borderRadius:7,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}),
  };

  return (
    <div style={{display:"flex",gap:20,alignItems:"flex-start"}}>
      {/* ── Linker kolom ── */}
      <div style={{width:230,flexShrink:0}}>
        <div className="card" style={{padding:14,position:"sticky",top:80}}>
          <div style={{fontWeight:800,fontSize:15,color:C.blauw,marginBottom:12}}>{tx("👤 Medewerker")}</div>
          <input className="fi" value={zoek} onChange={e=>setZoek(e.target.value)}
            placeholder={tx("Naam zoeken...")} style={{marginBottom:8,fontSize:13,padding:"8px 12px"}}/>
          <label style={{display:"flex",alignItems:"center",gap:6,fontSize:11,color:C.muted,marginBottom:10,cursor:"pointer"}}>
            <input type="checkbox" checked={toonArchief} onChange={e=>setToonArchief(e.target.checked)}/>
            {tx("Toon ook volledig afgehandeld archief")}{archiefLaden?tx(" (laden...)"):""}
          </label>
          <div style={{maxHeight:480,overflowY:"auto"}}>
            {gefilterd.length === 0
              ? <div style={{fontSize:12,color:C.muted,fontStyle:"italic"}}>{tx("Geen resultaten")}</div>
              : gefilterd.map(naam => (
                <div key={naam} onClick={()=>laad(naam)}
                  style={{padding:"8px 10px",borderRadius:8,cursor:"pointer",fontSize:13,fontWeight:gekozen===naam?700:400,
                    background:gekozen===naam?C.blauw+"18":"transparent",color:gekozen===naam?C.blauw:C.text,
                    borderLeft:gekozen===naam?`3px solid ${C.blauw}`:"3px solid transparent",marginBottom:2,transition:"all .15s"}}>
                  {tx(naam)}
                  {!gehuisvestSet.has(naam) && (
                    openstaandSet.has(naam)
                      ? <span style={{marginLeft:6,fontSize:9,fontWeight:700,color:"#ef4444"}}>{tx("VERTROKKEN · OPENSTAAND")}</span>
                      : <span style={{marginLeft:6,fontSize:9,fontWeight:700,color:C.muted}}>{tx("VERTROKKEN · ARCHIEF")}</span>
                  )}
                </div>
              ))}
          </div>
          <div style={{fontSize:11,color:C.muted,marginTop:8}}>{tx(alleMedewerkers.length)} {tx("medewerkers")}</div>
        </div>
      </div>

      {/* ── Rechter kolom ── */}
      <div style={{flex:1,minWidth:0}}>
        {!gekozen && (
          <div style={{textAlign:"center",padding:"60px 20px",color:C.muted}}>
            <div style={{fontSize:48,marginBottom:12}}>👤</div>
            <div style={{fontWeight:700,fontSize:16,color:C.text,marginBottom:6}}>{tx("Selecteer een medewerker")}</div>
            <div style={{fontSize:13}}>{tx("Klik links op een naam voor het volledige overzicht")}</div>
          </div>
        )}
        {laden && <div style={{textAlign:"center",padding:40,color:C.muted}}><div style={{fontSize:28,marginBottom:8}}>⏳</div>{tx("Laden...")}</div>}

        {data && !laden && (
          <div>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:16,flexWrap:"wrap",gap:8}}>
              <h2 style={{fontWeight:800,fontSize:22,color:C.text}}>{tx(gekozen)}</h2>
              {!isReadonly && (
                <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
                  <button style={S.actieBtn(C.groen)} onClick={()=>{setShowTaakForm(!showTaakForm);setShowHuurForm(false);}}>{tx("+ Taak huismeester")}</button>
                  {huurSchuldId && <button style={S.actieBtn("#f59e0b")} onClick={()=>{setShowHuurForm(!showHuurForm);setShowTaakForm(false);}}>{tx("💶 Huur afstrepen")}</button>}
                </div>
              )}
            </div>

            {/* Taak form */}
            {showTaakForm && (
              <div style={{...S.card(C.groen),marginBottom:12}}>
                <div style={S.titel(C.groen)}>{tx("+ Nieuwe taak voor huismeester")}</div>
                <input className="fi" placeholder={tx("Taakomschrijving *")} value={taakTitel} onChange={e=>setTaakTitel(e.target.value)} style={{marginBottom:8,fontSize:13}}/>
                <textarea className="fi" placeholder={tx("Extra info (optioneel)")} value={taakOmschr} onChange={e=>setTaakOmschr(e.target.value)} rows={2} style={{marginBottom:10,fontSize:13,resize:"vertical"}}/>
                <div style={{display:"flex",gap:8}}>
                  <button style={S.actieBtn(C.groen)} onClick={maakTaak}>{tx("✓ Aanmaken")}</button>
                  <button style={{...S.actieBtn("#9ca3af")}} onClick={()=>setShowTaakForm(false)}>{tx("Annuleer")}</button>
                </div>
              </div>
            )}

            {/* Huur form */}
            {showHuurForm && (
              <div style={{...S.card("#f59e0b"),marginBottom:12}}>
                <div style={S.titel("#f59e0b")}>{tx("💶 Huurbetaling registreren")}</div>
                <div style={{display:"flex",gap:10,marginBottom:10,flexWrap:"wrap"}}>
                  <div style={{flex:1,minWidth:120}}>
                    <label className="fl">{tx("Bedrag (€)")}</label>
                    <input className="fi" type="number" placeholder="0.00" value={huurBedrag} onChange={e=>setHuurBedrag(e.target.value)} style={{fontSize:13}}/>
                  </div>
                  <div style={{flex:1,minWidth:140}}>
                    <label className="fl">{tx("Datum")}</label>
                    <WeekDatePicker className="fi" value={huurDatum} onChange={v=>setHuurDatum(v)} style={{fontSize:13}}/>
                  </div>
                </div>
                <div style={{display:"flex",gap:8}}>
                  <button style={S.actieBtn("#f59e0b")} onClick={registreerHuurbetaling}>{tx("✓ Opslaan")}</button>
                  <button style={S.actieBtn("#9ca3af")} onClick={()=>setShowHuurForm(false)}>{tx("Annuleer")}</button>
                </div>
              </div>
            )}

            {/* 🏠 Kamer */}
            <div style={S.card(C.blauw)}>
              <div style={S.titel(C.blauw)}>{tx("🏠 Kamer")}</div>
              {data.kamers.length === 0 ? <div style={{fontSize:13,color:C.muted,fontStyle:"italic"}}>{tx("Geen kamer gevonden")}</div>
                : data.kamers.map((item,i) => (
                <div key={i} style={{paddingBottom:6,marginBottom:6,borderBottom:`1px solid ${C.border}`}}>
                  <div style={{fontWeight:700,fontSize:13,marginBottom:4}}>{tx(item.huis.adres)}, {tx(item.huis.stad)} {tx("— Kamer")} {tx(item.kamer.k)}</div>
                  <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:6}}>
                    <span style={S.badge(item.kamer.status==="Lopend"?C.groen:"#f59e0b")}>{tx(item.kamer.status)}</span>
                    {item.kamer.bedrijf&&<span style={S.badge(C.blauw+"22",C.blauw)}>{tx(item.kamer.bedrijf)}</span>}
                    {item.kamer.huurtype&&<span style={S.badge("#f5f3ff","#7c3aed")}>{tx(item.kamer.huurtype)}</span>}
                    {item.kamer.vestiging&&<span style={{fontSize:11,color:C.muted,paddingTop:3}}>{tx("Vestiging:")} {tx(item.kamer.vestiging)}</span>}
                  </div>
                  {/* Aankomst datum uit kamer JSONB of meldingen */}
                  {(() => {
                    const aankomstDatum = item.kamer.aankomst_datum ||
                      data.meldHistorie?.find(m=>m.type==="aankomst")?.datum;
                    const vertrekDatum = item.kamer.vertrek_datum ||
                      data.meldHistorie?.find(m=>m.type==="vertrek")?.datum;
                    if (!aankomstDatum && !vertrekDatum) return null;
                    return (
                      <div style={{fontSize:12,marginTop:6,display:"flex",gap:16,flexWrap:"wrap"}}>
                        {aankomstDatum && <span style={{color:"#374151"}}>{tx("📅 In dienst:")} <strong style={{color:C.blauw}}>{fmtDateJaar(aankomstDatum)}</strong></span>}
                        {vertrekDatum && <span style={{color:"#374151"}}>{tx("🚪 Vertrek:")} <strong style={{color:"#ef4444"}}>{fmtDateJaar(vertrekDatum)}</strong></span>}
                      </div>
                    );
                  })()}
                </div>
              ))}
              {data.vertrekControle && (() => {
                try {
                  const ei = JSON.parse(data.vertrekControle.extra_info || "{}");
                  if (!ei.woning_schoon) return null;
                  const ok = ei.woning_schoon==="ja" && ei.sleutel_terug==="ja";
                  const kleur = ok?"#16a34a":ei.woning_schoon==="gedeeltelijk"?"#d97706":"#b91c1c";
                  return (
                    <div style={{background:ok?"#f0fdf4":ei.woning_schoon==="gedeeltelijk"?"#fffbeb":"#fff1f2",
                      borderRadius:8,padding:"10px 12px",marginTop:8,
                      border:`1px solid ${ok?"#bbf7d0":ei.woning_schoon==="gedeeltelijk"?"#fde68a":"#fecdd3"}`}}>
                      <div style={{fontWeight:700,fontSize:12,color:"#374151",marginBottom:6}}>
                        {tx("🏠 Laatste kamercontrole")}
                        {data.vertrekControle.afgehandeld_op&&<span style={{fontWeight:400,color:"#6b7280",marginLeft:6}}>{fmtDate(data.vertrekControle.afgehandeld_op)}</span>}
                        {data.vertrekControle.afgehandeld_door&&<span style={{fontWeight:400,color:"#6b7280",marginLeft:4}}>· {tx(data.vertrekControle.afgehandeld_door)}</span>}
                      </div>
                      <div style={{display:"flex",gap:16,fontSize:12,marginBottom:4}}>
                        <span>{tx("🧹 Schoon:")} <strong>{ei.woning_schoon==="ja"?tx("✅ Ja"):ei.woning_schoon==="nee"?tx("❌ Nee"):tx("⚠️ Gedeeltelijk")}</strong></span>
                        <span>{tx("🔑 Sleutel:")} <strong>{ei.sleutel_terug==="ja"?tx("✅ Ja"):tx("❌ Nee")}</strong></span>
                      </div>
                      {ei.opmerkingen&&<div style={{fontSize:11,color:"#6b7280",fontStyle:"italic",marginBottom:4}}>"{tx(ei.opmerkingen)}"</div>}
                      <div style={{fontWeight:700,fontSize:12,color:kleur}}>
                        {tx("💰 Borg advies:")} {ok?tx("Borg teruggeven"):ei.woning_schoon==="gedeeltelijk"?tx("Borg gedeeltelijk inhouden"):tx("Borg inhouden")}
                      </div>
                    </div>
                  );
                } catch(e){return null;}
              })()}
              {/* 📋 Kamer Historie */}
              {(()=>{
                const meld = [...(data.meldHistorie||[])].sort((a,b)=>a.datum.localeCompare(b.datum));
                const stays = [];
                meld.forEach(m => {
                  const huis = houses.find(h=>h.id===m.woning_id);
                  const vanHuis = m.van_woning_id ? houses.find(h=>h.id===m.van_woning_id) : null;
                  if (m.type==="aankomst") {
                    stays.push({ woning_id:m.woning_id, kamer:m.kamer, adres:huis?.adres||"?", stad:huis?.stad||"", aankomst:m.datum, vertrek:null, sleutel_terug:null, kamer_schoon:null });
                  } else if (m.type==="vertrek") {
                    const stay = [...stays].reverse().find(s=>s.woning_id===m.woning_id && String(s.kamer)===String(m.kamer) && !s.vertrek);
                    if (stay) { stay.vertrek=m.datum; stay.sleutel_terug=m.sleutel_terug; stay.kamer_schoon=m.kamer_schoon; }
                    else stays.push({ woning_id:m.woning_id, kamer:m.kamer, adres:huis?.adres||"?", stad:huis?.stad||"", aankomst:null, vertrek:m.datum, sleutel_terug:m.sleutel_terug, kamer_schoon:m.kamer_schoon });
                  } else if (m.type==="verhuizing") {
                    if (m.van_kamer!=null && m.van_woning_id) {
                      const stay = [...stays].reverse().find(s=>s.woning_id===m.van_woning_id && String(s.kamer)===String(m.van_kamer) && !s.vertrek);
                      if (stay) { stay.vertrek=m.datum; stay.sleutel_terug=m.sleutel_terug; stay.kamer_schoon=m.kamer_schoon; }
                      else stays.push({ woning_id:m.van_woning_id, kamer:m.van_kamer, adres:vanHuis?.adres||"?", stad:vanHuis?.stad||"", aankomst:null, vertrek:m.datum, sleutel_terug:m.sleutel_terug, kamer_schoon:m.kamer_schoon });
                    }
                    stays.push({ woning_id:m.woning_id, kamer:m.kamer, adres:huis?.adres||"?", stad:huis?.stad||"", aankomst:m.datum, vertrek:null, sleutel_terug:null, kamer_schoon:null });
                  }
                });
                const historie = stays.filter(s=>s.vertrek).sort((a,b)=>(b.vertrek||"").localeCompare(a.vertrek||""));
                if (!historie.length) return null;
                return (
                  <div style={{marginTop:12,paddingTop:12,borderTop:`1px solid ${C.border}`}}>
                    <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".5px",textTransform:"uppercase",marginBottom:8}}>{tx("📋 Kamer historie")}</div>
                    {historie.map((s,i)=>{
                      const heeftCheck = s.kamer_schoon!=null || s.sleutel_terug!=null;
                      const badgeBg = v => v==="ja"?"#dcfce7":v==="nee"?"#fee2e2":"#fef3c7";
                      const badgeFg = v => v==="ja"?"#16a34a":v==="nee"?"#b91c1c":"#b45309";
                      const schoonLabel = v => v==="ja"?"✅ Schoon":v==="nee"?"❌ Niet schoon":"⏳ Controle lopend";
                      const sleutelLabel = v => v==="ja"?"✅ Sleutel retour":v==="nee"?"❌ Sleutel niet retour":"⏳ Sleutel – controle";
                      return (
                        <div key={i} style={{fontSize:12,padding:"8px 10px",borderRadius:8,marginBottom:6,background:"#f9fafb",border:`1px solid ${C.border}`}}>
                          <div style={{fontWeight:700,color:C.text,marginBottom:4}}>{tx(s.adres)}{s.stad?`, ${s.stad}`:""} {tx("— Kamer")} {tx(s.kamer)}</div>
                          <div style={{display:"flex",gap:12,flexWrap:"wrap",marginBottom:heeftCheck?6:0}}>
                            {s.aankomst&&<span style={{color:"#374151"}}>📅 <strong style={{color:C.blauw}}>{fmtDateJaar(s.aankomst)}</strong></span>}
                            {s.vertrek&&<span style={{color:"#374151"}}>🚪 <strong style={{color:"#ef4444"}}>{fmtDateJaar(s.vertrek)}</strong></span>}
                          </div>
                          {heeftCheck&&(
                            <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
                              {s.kamer_schoon!=null&&<span style={{padding:"2px 8px",borderRadius:6,fontSize:11,fontWeight:600,background:badgeBg(s.kamer_schoon),color:badgeFg(s.kamer_schoon)}}>🧹 {schoonLabel(s.kamer_schoon)}</span>}
                              {s.sleutel_terug!=null&&<span style={{padding:"2px 8px",borderRadius:6,fontSize:11,fontWeight:600,background:badgeBg(s.sleutel_terug),color:badgeFg(s.sleutel_terug)}}>🔑 {sleutelLabel(s.sleutel_terug)}</span>}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>

            {/* 🚗 Auto */}
            <div style={S.card("#0891b2")}>
              <div style={S.titel("#0891b2")}>{tx("🚗 Auto")}</div>
              {data.autos.length === 0 && data.autoGeschiedenis.length === 0
                  ? <div style={{fontSize:13,color:C.muted,fontStyle:"italic"}}>{tx("Geen auto toegewezen")}</div>
                : data.autos.map(a => {
                  const hist = data.autoGeschiedenis.find(g=>g.kenteken===a.kenteken);
                  return (
                  <div key={a.id} style={{marginBottom:8,paddingBottom:8,borderBottom:`1px solid ${C.border}`}}>
                    <div style={{display:"flex",gap:10,alignItems:"center",marginBottom:6}}>
                      <span style={{fontWeight:700,fontSize:15}}>{tx(a.kenteken)}</span>
                      <span style={S.badge(a.status==="In gebruik"?"#0891b2":a.status==="Beschikbaar"?C.groen:"#9ca3af")}>{tx(a.status)}</span>
                    </div>
                    {a.merk_model&&<div style={S.rij}><span style={S.lbl}>{tx("Model")}</span><span style={S.val}>{tx(a.merk_model)}</span></div>}
                    {(hist?.uitgifte||a.datum_uitgifte)&&<div style={S.rij}><span style={S.lbl}>{tx("🗓 Uitgifte")}</span><span style={{...S.val,color:"#0891b2",fontWeight:600}}>{fmtDateJaar(hist?.uitgifte||a.datum_uitgifte)}</span></div>}
                    {hist?.inname&&<div style={S.rij}><span style={S.lbl}>{tx("🔑 Inname")}</span><span style={{...S.val,color:C.groen,fontWeight:600}}>{fmtDateJaar(hist.inname)}</span></div>}
                    {a.apk_datum&&<div style={S.rij}><span style={S.lbl}>{tx("APK")}</span><span style={{...S.val,color:new Date(a.apk_datum)<new Date()?"#dc2626":C.text}}>{fmtDate(a.apk_datum)}{new Date(a.apk_datum)<new Date()?tx(" ⚠️ VERLOPEN"):""}</span></div>}
                  </div>
                  );
                })}
              {/* Vorige auto's (alleen in geschiedenis, niet meer actief toegewezen) */}
              {data.autoGeschiedenis.filter(g => !data.autos.find(a=>a.kenteken===g.kenteken)).map(g => (
                <div key={g.kenteken} style={{marginBottom:6,paddingBottom:6,borderBottom:`1px solid ${C.border}`,opacity:.75}}>
                  <div style={{display:"flex",gap:8,alignItems:"center",marginBottom:4}}>
                    <span style={{fontWeight:600,fontSize:13,color:C.text}}>{tx(g.kenteken)}</span>
                    <span style={S.badge("#9ca3af")}>{tx("Vroeger")}</span>
                  </div>
                  {g.uitgifte&&<div style={S.rij}><span style={S.lbl}>{tx("🗓 Uitgifte")}</span><span style={{...S.val,color:"#0891b2"}}>{fmtDate(g.uitgifte)}</span></div>}
                  {g.inname&&<div style={S.rij}><span style={S.lbl}>{tx("🔑 Inname")}</span><span style={{...S.val,color:C.groen}}>{fmtDate(g.inname)}</span></div>}
                </div>
              ))}
              {data.autoMeldingen.filter(m=>m.actie==="storing"&&m.status==="open").map(m=>(
                <div key={m.id} style={{marginTop:8,background:"#fee2e2",borderRadius:6,padding:"8px 10px",fontSize:12}}>{tx("⚠️ Open storing:")} {tx(m.opmerkingen)}</div>
              ))}
            </div>

            {/* 🚲 Fiets */}
            <div style={S.card(C.groen)}>
              <div style={S.titel(C.groen)}>{tx("🚲 Fiets")}</div>
              {data.fietsen.length === 0 ? <div style={{fontSize:13,color:C.muted,fontStyle:"italic"}}>{tx("Geen fiets geregistreerd")}</div>
                : data.fietsen.map(f => (
                <div key={f.id} style={{marginBottom:8,paddingBottom:8,borderBottom:`1px solid ${C.border}`}}>
                  <div style={{display:"flex",gap:8,alignItems:"center",marginBottom:4}}>
                    <span style={{fontWeight:700}}>#{tx(f.fietsnummer)}</span>
                    {f.merk&&<span style={{fontSize:12,color:C.muted}}>— {tx(f.merk)}</span>}
                    <span style={S.badge(f.status==="In gebruik"?C.groen:f.status==="Beschikbaar"?"#9ca3af":"#f59e0b")}>{tx(f.status)}</span>
                  </div>
                  {f.datum_uitgifte&&<div style={S.rij}><span style={S.lbl}>{tx("🗓 Uitgifte")}</span><span style={{...S.val,color:C.groen,fontWeight:600}}>{fmtDate(f.datum_uitgifte)}</span></div>}
                  {f.datum_inname&&<div style={S.rij}><span style={S.lbl}>{tx("🔑 Inname")}</span><span style={{...S.val,color:C.text}}>{fmtDate(f.datum_inname)}</span></div>}
                </div>
              ))}
            </div>

            {/* 👕 Kleding */}
            <div style={S.card("#0891b2")}>
              <div style={S.titel("#0891b2")}>{tx("👕 Kleding ontvangen")}</div>
              {(!data.kledingHistorie || data.kledingHistorie.length === 0)
                ? <div style={{fontSize:13,color:C.muted,fontStyle:"italic"}}>{tx("Geen kleding geregistreerd")}</div>
                : (() => {
                  // Groepeer per type+maat - toon totaal ontvangen
                  // Bereken nettosaldo per artikel (uitgifte - inname)
                  const netto = {};
                  data.kledingHistorie.forEach(t => {
                    const key = `${t.type}||${t.maat}||${t.vestiging}`;
                    if (!netto[key]) netto[key] = { type:t.type, maat:t.maat, vest:t.vestiging, uitgifte:0, inname:0 };
                    if (t.actie==="uitgifte") netto[key].uitgifte += t.aantal;
                    if (t.actie==="inname")   netto[key].inname  += t.aantal;
                  });
                  const items = Object.values(netto).filter(i=>i.uitgifte>0||i.inname>0).sort((a,b)=>a.type.localeCompare(b.type));
                  const heeftNog = items.filter(i=>(i.uitgifte-i.inname)>0);
                  return (
                    <div>
                      {heeftNog.length>0&&<div style={{fontSize:11,fontWeight:700,color:"#0891b2",marginBottom:8}}>
                        {tx("In bezit:")} {heeftNog.map(i=>`${i.uitgifte-i.inname}x ${i.type} ${i.maat}`).join(", ")}
                      </div>}
                      <div className="m-scroll-x"><table style={{width:"100%",borderCollapse:"collapse",fontSize:12}}>
                        <thead><tr style={{borderBottom:`1px solid ${C.border}`}}>
                          <th style={{textAlign:"left",padding:"4px 0",color:C.muted,fontWeight:600}}>{tx("Type")}</th>
                          <th style={{textAlign:"left",padding:"4px 4px",color:C.muted,fontWeight:600}}>{tx("Maat")}</th>
                          <th style={{textAlign:"center",padding:"4px 4px",color:C.muted,fontWeight:600}}>{tx("Uit")}</th>
                          <th style={{textAlign:"center",padding:"4px 4px",color:C.muted,fontWeight:600}}>{tx("In")}</th>
                          <th style={{textAlign:"center",padding:"4px 4px",color:C.muted,fontWeight:600}}>{tx("Saldo")}</th>
                          <th style={{textAlign:"left",padding:"4px 4px",color:C.muted,fontWeight:600}}>{tx("Vest.")}</th>
                        </tr></thead>
                        <tbody>{items.map((item,i)=>{
                          const saldo = item.uitgifte - item.inname;
                          return (
                          <tr key={i} style={{borderBottom:`1px solid ${C.border}`,background:saldo>0?"white":"#f0fdf4"}}>
                            <td style={{padding:"5px 0",fontWeight:600}}>{tx(item.type)}</td>
                            <td style={{padding:"5px 4px",color:C.muted}}>{tx(item.maat)}</td>
                            <td style={{padding:"5px 4px",textAlign:"center",color:"#0891b2",fontWeight:700}}>{item.uitgifte>0?`${item.uitgifte}x`:"-"}</td>
                            <td style={{padding:"5px 4px",textAlign:"center",color:"#16a34a",fontWeight:700}}>{item.inname>0?`${item.inname}x`:"-"}</td>
                            <td style={{padding:"5px 4px",textAlign:"center",fontWeight:800,color:saldo>0?"#0891b2":C.groen}}>{tx(saldo)}x</td>
                            <td style={{padding:"5px 4px",fontSize:11,color:C.muted}}>{tx(item.vest)}</td>
                          </tr>
                          );
                        })}</tbody>
                      </table></div>
                      <div style={{fontSize:11,color:C.muted,marginTop:6}}>{tx("Laatste registratie:")} {fmtDate(data.kledingHistorie[0]?.created_at)}</div>
                    </div>
                  );
                })()
              }
            </div>

            {/* 📋 Borg */}
            <div style={S.card("#7c3aed")}>
              <div style={S.titel("#7c3aed")}>{tx("📋 Borg & inhouding")}</div>
              {data.borgPlannen.length === 0 ? <div style={{fontSize:13,color:C.muted,fontStyle:"italic"}}>{tx("Geen borgplan gevonden")}</div>
                : data.borgPlannen.slice(0,5).map(b => (
                <div key={b.id} style={{marginBottom:14,paddingBottom:14,borderBottom:`1px solid ${C.border}`}}>
                  <div style={{display:"flex",gap:8,alignItems:"center",marginBottom:8}}>
                    <span style={{fontWeight:700,fontSize:13}}>{tx("Kamer")} {tx(b.kamer)}</span>
                    <span style={S.badge(b.status==="actief"?"#7c3aed":b.status==="afgerond"?C.groen:"#9ca3af")}>{b.status||"?"}</span>
                  </div>
                  {b.startdatum&&<div style={S.rij}><span style={S.lbl}>{tx("📅 Startdatum")}</span><span style={{...S.val,fontWeight:600}}>{fmtDateJaar(b.startdatum)}</span></div>}
                  {b.einddatum&&<div style={S.rij}><span style={S.lbl}>{tx("🏁 Einddatum")}</span><span style={{...S.val}}>{fmtDateJaar(b.einddatum)}</span></div>}
                  <div style={S.rij}><span style={S.lbl}>{tx("Totaal borg")}</span><span style={S.val}>€{(b.totaal_borg||0).toFixed(2)}</span></div>
                  <div style={S.rij}><span style={S.lbl}>{tx("Ingehouden")}</span><span style={{...S.val,color:(b.ingehouden||0)>0?"#dc2626":C.groen,fontWeight:700}}>€{(b.ingehouden||0).toFixed(2)}</span></div>
                  <div style={S.rij}><span style={S.lbl}>{tx("Restant")}</span><span style={{...S.val,fontWeight:700,color:((b.totaal_borg||0)-(b.ingehouden||0))>0?C.text:C.groen}}>€{((b.totaal_borg||0)-(b.ingehouden||0)).toFixed(2)}</span></div>
                  {b.aankomst_datum&&<div style={S.rij}><span style={S.lbl}>{tx("Aankomst")}</span><span style={S.val}>{fmtDateJaar(b.aankomst_datum)}</span></div>}
                  {b.vertrek_datum&&<div style={S.rij}><span style={S.lbl}>{tx("Vertrek")}</span><span style={S.val}>{fmtDateJaar(b.vertrek_datum)}</span></div>}
                  {!isReadonly&&<BorgInhoudingInline plan={b} gekozen={gekozen} onOpgeslagen={()=>laad(gekozen)} showToast={showToast}/>}
                </div>
              ))}
            </div>

            {/* 💶 Huur */}
            <div style={S.card("#f59e0b")}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}>
                <div style={S.titel("#f59e0b")}>{tx("💶 Huurschuld")}</div>
                {!isReadonly&&<button onClick={()=>setShowNieuweSchuld(v=>!v)}
                  style={{padding:"5px 12px",borderRadius:7,border:"1px dashed #f59e0b",background:"#fffbeb",
                    color:"#b45309",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                  {showNieuweSchuld?tx("Annuleer"):tx("+ Nieuwe schuld")}
                </button>}
              </div>
              {!isReadonly&&showNieuweSchuld&&(
                <div style={{background:"#fffbeb",borderRadius:10,padding:"14px",marginBottom:14,border:"1px solid #fde68a"}}>
                  <div style={{fontWeight:700,fontSize:13,color:"#92400e",marginBottom:12}}>{tx("➕ Nieuwe huurschuld aanmaken")}</div>
                  <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBottom:8}}>
                    <div style={{flex:"1 1 120px"}}>
                      <label style={{fontSize:11,color:"#6b7280",display:"block",marginBottom:3}}>{tx("Beginsaldo (€) *")}</label>
                      <input type="number" value={nieuweSchuldBedrag} onChange={e=>setNieuweSchuldBedrag(e.target.value)}
                        placeholder={tx("bv. 500.00")} style={{width:"100%",borderRadius:6,border:"1px solid #e5e7eb",padding:"7px 9px",fontSize:13,fontFamily:"inherit",boxSizing:"border-box"}}/>
                    </div>
                    <div style={{flex:"1 1 120px"}}>
                      <label style={{fontSize:11,color:"#6b7280",display:"block",marginBottom:3}}>{tx("Weekbedrag (€) — leeg = €140")}</label>
                      <input type="number" value={nieuweSchuldTarief} onChange={e=>setNieuweSchuldTarief(e.target.value)}
                        placeholder={tx("140.00")} style={{width:"100%",borderRadius:6,border:"1px solid #e5e7eb",padding:"7px 9px",fontSize:13,fontFamily:"inherit",boxSizing:"border-box"}}/>
                    </div>
                  </div>
                  <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBottom:8}}>
                    <div style={{flex:"1 1 140px"}}>
                      <label style={{fontSize:11,color:"#6b7280",display:"block",marginBottom:3}}>{tx("Startdatum")}</label>
                      <WeekDatePicker value={nieuweSchuldDatum} onChange={v=>setNieuweSchuldDatum(v)}
                        style={{width:"100%",borderRadius:6,border:"1px solid #e5e7eb",padding:"7px 9px",fontSize:13,fontFamily:"inherit",boxSizing:"border-box"}}/>
                    </div>
                    <div style={{flex:"2 1 180px"}}>
                      <label style={{fontSize:11,color:"#6b7280",display:"block",marginBottom:3}}>{tx("Omschrijving op betaalverzoek (optioneel)")}</label>
                      <input value={nieuweSchuldOmschr} onChange={e=>setNieuweSchuldOmschr(e.target.value)}
                        placeholder={tx("bijv. Kamer 2.1, Misterstraat 160")} style={{width:"100%",borderRadius:6,border:"1px solid #e5e7eb",padding:"7px 9px",fontSize:13,fontFamily:"inherit",boxSizing:"border-box"}}/>
                    </div>
                  </div>
                  <button onClick={maakNieuweSchuld}
                    style={{padding:"8px 20px",borderRadius:7,border:"none",background:"#f59e0b",color:"white",fontWeight:700,fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                    {tx("✓ Aanmaken")}
                  </button>
                </div>
              )}
              {data.huurschulden.length === 0 ? <div style={{fontSize:13,color:C.muted,fontStyle:"italic"}}>{tx("Geen huurschuld gevonden")}</div>
                : data.huurschulden.slice(0,3).map(h => {
                  const betalingen = (h.huurbetalingen||[]).sort((a,b)=>b.datum>a.datum?1:-1);
                  const totaalBetaald = betalingen.reduce((s,b)=>s+parseFloat(b.bedrag||0),0);
                  const openstaand = (h.beginsaldo||0) - totaalBetaald;
                  return (
                  <div key={h.id} style={{marginBottom:12,paddingBottom:12,borderBottom:`1px solid ${C.border}`}}>
                    <div style={{display:"flex",gap:8,alignItems:"center",marginBottom:8}}>
                      <span style={S.badge(h.actief?"#f59e0b":"#9ca3af")}>{h.actief?tx("Actief"):tx("Afgesloten")}</span>
                      {h.startdatum&&<span style={{fontSize:12,color:C.muted}}>{tx("Vanaf")} {fmtDateJaar(h.startdatum)}</span>}
                    </div>
                    <div style={S.rij}><span style={S.lbl}>{tx("Beginsaldo")}</span><span style={S.val}>€{(h.beginsaldo||0).toFixed(2)}</span></div>
                    <div style={S.rij}><span style={S.lbl}>{tx("Betaald")}</span><span style={{...S.val,color:C.groen}}>€{totaalBetaald.toFixed(2)} ({tx(betalingen.length)}x)</span></div>
                    <div style={S.rij}><span style={S.lbl}>{tx("Openstaand")}</span><span style={{...S.val,fontWeight:700,color:openstaand>0?"#dc2626":C.groen}}>€{openstaand.toFixed(2)}</span></div>
                    <div style={S.rij}><span style={S.lbl}>{tx("Tarief")}</span><span style={S.val}>€{(h.tarief_bedrag||140).toFixed(2)} / week · €{(h.tarief_dagen||20).toFixed(2)} / dag</span></div>

                    {/* Betalingen lijst */}
                    {betalingen.length>0&&(
                      <div style={{marginTop:10}}>
                        <div style={{fontSize:11,fontWeight:700,color:"#374151",marginBottom:6,textTransform:"uppercase",letterSpacing:".5px"}}>{tx("Betalingen")}</div>
                        {betalingen.map(b=>(
                          <div key={b.id} style={{display:"flex",alignItems:"center",gap:8,padding:"5px 0",borderBottom:`1px solid ${C.border}`,fontSize:12}}>
                            <div style={{flex:1}}>
                              <span style={{fontWeight:600,color:C.groen}}>€{parseFloat(b.bedrag||0).toFixed(2)}</span>
                              <span style={{color:C.muted,marginLeft:8}}>{fmtDate(b.datum)}</span>
                              {b.omschrijving&&<span style={{color:C.muted,marginLeft:6,fontStyle:"italic"}}>— {tx(b.omschrijving)}</span>}
                            </div>
                            {!isReadonly&&(
                              <button onClick={async()=>{
                                if(!window.confirm(tx("Betaling verwijderen?"))) return;
                                await supabase.from("huurbetalingen").delete().eq("id",b.id);
                                showToast(tx("Betaling verwijderd"));
                                laad(gekozen);
                              }} style={{background:"#fee2e2",color:"#b91c1c",border:"none",borderRadius:5,padding:"2px 8px",fontSize:11,cursor:"pointer",fontFamily:"inherit"}}>✕</button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Betaling toevoegen */}
                    {!isReadonly&&h.actief&&<HuurBetalingInline schuldId={h.id} onOpgeslagen={()=>laad(gekozen)} showToast={showToast}/>}
                    {!isReadonly&&(
                      <button onClick={async()=>{
                        const nieuweStatus = !h.actief;
                        await supabase.from("huurschulden").update({actief:nieuweStatus}).eq("id",h.id);
                        showToast(nieuweStatus?"Schuld heropend":"Schuld afgesloten");
                        laad(gekozen);
                      }} style={{marginTop:8,padding:"5px 12px",borderRadius:6,border:"1px solid #e5e7eb",
                        background:"white",color:C.muted,fontSize:11,cursor:"pointer",fontFamily:"inherit"}}>
                        {h.actief?tx("🔒 Afsluiten"):tx("🔓 Heropenen")}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* 📝 Notities */}
            <div style={S.card(C.muted)}>
              <div style={S.titel(C.muted)}>{tx("📝 Notities")}</div>
              <div style={{display:"flex",gap:8,marginBottom:8}}>
                <input className="fi" placeholder={tx("Voeg een notitie toe...")} value={notitie} onChange={e=>setNotitie(e.target.value)}
                  onKeyDown={e=>e.key==="Enter"&&slaNotitieOp()} style={{flex:1,fontSize:13}}/>
                <button onClick={slaNotitieOp} style={{...S.actieBtn(C.blauw),whiteSpace:"nowrap"}}>{tx("+ Opslaan")}</button>
              </div>
              <BijlageUploader bestanden={notitiesBestanden} setBestanden={setNotitiesBestanden} label={tx("📎 Foto of bijlage toevoegen (optioneel)")}/>
              <div style={{marginTop:12}}>
              {notities.length === 0
                ? <div style={{fontSize:13,color:C.muted,fontStyle:"italic"}}>{tx("Nog geen notities")}</div>
                : notities.map(n => (
                  <div key={n.id} style={{padding:"8px 10px",background:C.bg,borderRadius:7,marginBottom:6,fontSize:13}}>
                    <div style={{color:C.text}}>{n.omschrijving.replace(`[${gekozen}] `,"")}</div>
                    {n.extra?.bijlages?.length > 0 && <BijlageWeergave bijlages={n.extra.bijlages}/>}
                    <div style={{fontSize:11,color:C.muted,marginTop:3}}>{tx(n.gedaan_door)} · {fmtDate(n.created_at)}</div>
                  </div>
                ))
              }
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}


function Notif({n}) { return <span style={{background:"#ef4444",color:"white",borderRadius:10,padding:"1px 6px",fontSize:11,marginLeft:4}}>{tx(n)}</span>; }

// ─── LOGIN ────────────────────────────────────────────────────────────────────
function LoginScreen({ gebruikers, onLogin, taal="nl", onTaalWissel }) {
  const [rolFilter, setRolFilter] = useState(null);
  const [geselecteerd, setGeselecteerd] = useState(null);
  const [pin, setPin] = useState("");
  const [fout, setFout] = useState("");

  const rollen = [
    { id:"collega",      icon:"👤", label:"Collega",      kleur:C.muted },
    { id:"huismeester",  icon:"🏠", label:"Huismeester",  kleur:C.groen },
    { id:"financieel",   icon:"💶", label:"Financieel",   kleur:"#f59e0b" },
    { id:"backoffice",   icon:"📊", label:"Backoffice",   kleur:C.blauw },
  ];

  const gefilterd = rolFilter ? gebruikers.filter(g=>g.rol===rolFilter) : [];
  const rolKleur  = { backoffice:C.blauw, huismeester:C.groen, collega:C.muted };

  const [bezig, setBezig] = useState(false);
  async function probeerLogin() {
    if (!geselecteerd || !pin || bezig) return;
    setBezig(true);
    const { data, error } = await supabase.rpc("app_login", { p_gebruiker_id: geselecteerd.id, p_pin: pin });
    setBezig(false);
    if (error) { setFout(tx("Geen verbinding, probeer opnieuw")); return; }
    if (data?.ok) { onLogin(data, pin); return; }
    setFout(data?.fout === "Verkeerde pincode" ? vertaal("fout_pin",taal)+tx(", probeer opnieuw") : tx(data?.fout || "Inloggen mislukt")); setPin("");
  }

  return (
    <div style={{minHeight:"100vh",background:`linear-gradient(135deg,${C.blauw} 0%,${C.blauwDark} 60%,${C.dark} 100%)`,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",fontFamily:"'Inter',sans-serif",padding:20}}>
      <style>{`@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700;800;900&display=swap'); *{box-sizing:border-box;margin:0;padding:0}`}</style>
      <div style={{marginBottom:28,textAlign:"center"}}>
        <div style={{display:"inline-flex",alignItems:"center",gap:16,background:"rgba(255,255,255,.1)",borderRadius:16,padding:"14px 28px",border:"1px solid rgba(255,255,255,.2)"}}>
          <span style={{fontWeight:900,fontSize:26,color:"white",letterSpacing:"-1px"}}>{tx("KTP")}</span>
          <span style={{fontWeight:900,fontSize:26,color:C.groen,letterSpacing:"-1px",marginLeft:6}}>{tx("INTERFLEX")}</span>
          <div style={{width:1,height:24,background:"rgba(255,255,255,.3)",marginLeft:8}}/>
          <div style={{fontSize:11,color:"rgba(255,255,255,.6)",letterSpacing:"2px",textTransform:"uppercase",fontWeight:600}}>{tx("Woningbeheer")}</div>
        </div>
      </div>

      <div style={{width:"100%",maxWidth:460,background:"white",borderRadius:20,boxShadow:"0 40px 80px rgba(0,0,0,.4)",overflow:"hidden"}}>
        <div style={{background:C.groen,padding:"16px 28px"}}>
          <div style={{fontSize:14,fontWeight:700,color:"white"}}>
            {!rolFilter ? tx("Selecteer je rol") : !geselecteerd ? txv("{0} — Wie ben jij?", rollen.find(r=>r.id===rolFilter)?.label) : txv("Inloggen als {0}", geselecteerd.naam)}
          </div>
        </div>
        <div style={{padding:"24px 28px 28px"}}>

          {/* Stap 1: Rol kiezen */}
          {!rolFilter && (
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              {rollen.map(r=>(
                <button key={r.id} onClick={()=>setRolFilter(r.id)}
                  style={{background:C.bg,border:`2px solid ${C.border}`,borderRadius:12,padding:"16px 20px",color:C.text,display:"flex",alignItems:"center",gap:14,textAlign:"left",transition:"all .15s",cursor:"pointer"}}>
                  <div style={{width:44,height:44,borderRadius:12,background:r.kleur+"18",display:"flex",alignItems:"center",justifyContent:"center",fontSize:22,flexShrink:0}}>{tx(r.icon)}</div>
                  <div>
                    <div style={{fontWeight:700,fontSize:16}}>{tx(r.label)}</div>
                    <div style={{fontSize:12,color:C.muted,marginTop:2}}>
                      {r.id==="collega"?tx("Melding doorgeven & woningen bekijken"):r.id==="huismeester"?tx("Taken & checklists afhandelen"):r.id==="financieel"?tx("Huurbetalingen & financieel overzicht"):tx("Planning, inbox & beheer")}
                    </div>
                  </div>
                  <div style={{marginLeft:"auto",color:C.border,fontSize:20}}>›</div>
                </button>
              ))}
            </div>
          )}

          {/* Stap 2: Naam kiezen */}
          {rolFilter && !geselecteerd && (
            <>
              <button onClick={()=>setRolFilter(null)} style={{background:"none",border:"none",color:C.muted,fontSize:13,marginBottom:16,display:"flex",alignItems:"center",gap:6,cursor:"pointer",fontFamily:"inherit"}}>{tx("← Terug")}</button>
              <div style={{display:"flex",flexDirection:"column",gap:6,maxHeight:320,overflowY:"auto"}}>
                {gefilterd.map(g=>(
                  <button key={g.naam} onClick={()=>{setGeselecteerd(g);setFout("");setPin("");}}
                    style={{background:C.bg,border:`1.5px solid ${C.border}`,borderRadius:10,padding:"12px 16px",color:C.text,display:"flex",alignItems:"center",gap:12,textAlign:"left",transition:"all .15s",cursor:"pointer"}}>
                    <div style={{width:36,height:36,borderRadius:10,background:rolKleur[g.rol]+"18",display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,flexShrink:0}}>
                      {g.rol==="backoffice"?"📊":g.rol==="huismeester"?"🏠":"👤"}
                    </div>
                    <span style={{fontWeight:700,fontSize:15}}>{tx(g.naam)}</span>
                    <div style={{marginLeft:"auto",color:C.border,fontSize:18}}>›</div>
                  </button>
                ))}
              </div>
            </>
          )}

          {/* Stap 3: Pincode */}
          {geselecteerd && (
            <>
              <button onClick={()=>{setGeselecteerd(null);setPin("");setFout("");}} style={{background:"none",border:"none",color:C.muted,fontSize:13,marginBottom:20,display:"flex",alignItems:"center",gap:6,cursor:"pointer",fontFamily:"inherit"}}>{tx("← Terug")}</button>
              <div style={{textAlign:"center",marginBottom:24}}>
                <div style={{width:60,height:60,borderRadius:16,background:rolKleur[geselecteerd.rol]+"18",display:"flex",alignItems:"center",justifyContent:"center",fontSize:30,margin:"0 auto 10px"}}>
                  {geselecteerd.rol==="backoffice"?"📊":geselecteerd.rol==="huismeester"?"🏠":"👤"}
                </div>
                <div style={{fontWeight:800,fontSize:20,color:C.text}}>{tx(geselecteerd.naam)}</div>
              </div>
              <label style={{display:"block",fontSize:11,fontWeight:700,color:C.muted,letterSpacing:"1px",textTransform:"uppercase",marginBottom:8}}>{tx("Pincode of wachtwoord")}</label>
              <input type="password" autoComplete="current-password" value={pin} onChange={e=>{setPin(e.target.value.replace(/\s/g,""));setFout("");}} onKeyDown={e=>e.key==="Enter"&&probeerLogin()} placeholder="••••••" maxLength={64}
                style={{width:"100%",background:C.bg,border:`2px solid ${fout?"#ef4444":C.border}`,borderRadius:10,color:C.text,padding:"16px",fontSize:26,outline:"none",letterSpacing:10,textAlign:"center",marginBottom:10,transition:"border .2s"}}/>
              {fout&&<div style={{color:"#ef4444",fontSize:13,marginBottom:12,textAlign:"center",fontWeight:500}}>⚠ {tx(fout)}</div>}
              <button onClick={probeerLogin} disabled={!pin||bezig}
                style={{width:"100%",background:pin?C.blauw:C.border,color:"white",border:"none",borderRadius:10,padding:14,fontSize:15,fontWeight:700,cursor:pin?"pointer":"not-allowed",fontFamily:"inherit",transition:"background .2s"}}>
                {bezig ? tx("⏳ Controleren...") : tx("Inloggen →")}
              </button>
            </>
          )}
        </div>
      </div>
      <div style={{marginTop:20,fontSize:12,color:"rgba(255,255,255,.4)"}}>{tx("KTP Interflex · Woningbeheer systeem")}</div>
    </div>
  );
}

// Toegestaan: 6-8 cijfers, óf minimaal 8 tekens met minstens één letter en één cijfer (zelfde regel als in de database)
function wachtwoordFout(w) {
  if (/^\d{6,8}$/.test(w)) return "";
  if (/^\d+$/.test(w)) return "Alleen cijfers? Dan 6 tot 8 cijfers";
  if (w.length < 8) return "Minimaal 8 tekens (of 6 cijfers)";
  if (w.length > 64) return "Maximaal 64 tekens";
  if (!/[A-Za-z]/.test(w) || !/\d/.test(w)) return "Gebruik minstens één letter én één cijfer";
  return "";
}

function PinWijzigenScreen({ token, naam, verplicht, oudePin, onKlaar, onAnnuleer, onLogout }) {
  const [huidig, setHuidig] = useState("");
  const [nieuw, setNieuw] = useState("");
  const [herhaal, setHerhaal] = useState("");
  const [fout, setFout] = useState("");
  const [bezig, setBezig] = useState(false);
  const moetHuidigVragen = !oudePin;
  const schoon = v => v.replace(/\s/g, "");

  async function opslaan() {
    setFout("");
    const oud = oudePin || huidig;
    if (!oud) { setFout(tx("Vul je huidige pincode in")); return; }
    const regelFout = wachtwoordFout(nieuw);
    if (regelFout) { setFout(regelFout); return; }
    if (nieuw !== herhaal) { setFout(tx("De twee nieuwe pincodes zijn niet gelijk")); return; }
    setBezig(true);
    const { data, error } = await supabase.rpc("app_pin_wijzigen", { p_token: token, p_oude_pin: oud, p_nieuwe_pin: nieuw });
    setBezig(false);
    if (error) { setFout(tx("Geen verbinding, probeer opnieuw")); return; }
    if (!data?.ok) { setFout(data?.fout || "Opslaan mislukt"); if (data?.fout?.startsWith("Sessie")) onLogout(); return; }
    onKlaar();
  }

  const veld = { width:"100%", background:C.bg, border:`2px solid ${C.border}`, borderRadius:10, color:C.text, padding:"14px", fontSize:22, outline:"none", letterSpacing:4, textAlign:"center", marginBottom:12 };
  const label = { display:"block", fontSize:11, fontWeight:700, color:C.muted, letterSpacing:"1px", textTransform:"uppercase", marginBottom:6 };
  return (
    <div style={{minHeight:"100vh",background:`linear-gradient(135deg,${C.blauw} 0%,${C.blauwDark} 60%,${C.dark} 100%)`,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",fontFamily:"'Inter',sans-serif",padding:20}}>
      <div style={{width:"100%",maxWidth:420,background:"white",borderRadius:20,boxShadow:"0 40px 80px rgba(0,0,0,.4)",overflow:"hidden"}}>
        <div style={{background:C.groen,padding:"16px 28px"}}>
          <div style={{fontSize:14,fontWeight:700,color:"white"}}>🔑 {verplicht ? tx("Kies een nieuwe pincode of wachtwoord") : tx("Pincode / wachtwoord wijzigen")} — {tx(naam)}</div>
        </div>
        <div style={{padding:"24px 28px 28px"}}>
          {verplicht && <div style={{fontSize:13,color:C.text,background:"#fef3c7",border:"1px solid #f59e0b",borderRadius:10,padding:"10px 14px",marginBottom:18,lineHeight:1.5}}>
            {tx("Voor de veiligheid kiest iedereen een nieuwe, persoonlijke pincode. Deel deze met niemand.")}
          </div>}
          <div style={{fontSize:12,color:C.muted,marginBottom:16,lineHeight:1.5}}>
            {tx("Kies")} <b>{tx("6 tot 8 cijfers")}</b> {tx("óf een wachtwoord van")} <b>{tx("minimaal 8 tekens met letters en cijfers")}</b>.<br/>
            {tx("Niet je oude pincode en geen reeksen zoals 123456 of 111111. Hoofdletters tellen mee.")}
          </div>
          {moetHuidigVragen && <>
            <label style={label}>{tx("Huidige pincode")}</label>
            <input type="password" autoComplete="current-password" value={huidig} maxLength={64} onChange={e=>{setHuidig(schoon(e.target.value));setFout("");}} style={veld}/>
          </>}
          <label style={label}>{tx("Nieuwe pincode")}</label>
          <input type="password" autoComplete="new-password" value={nieuw} maxLength={64} onChange={e=>{setNieuw(schoon(e.target.value));setFout("");}} style={veld}/>
          <label style={label}>{tx("Herhaal nieuwe pincode")}</label>
          <input type="password" autoComplete="new-password" value={herhaal} maxLength={64} onChange={e=>{setHerhaal(schoon(e.target.value));setFout("");}} onKeyDown={e=>e.key==="Enter"&&opslaan()} style={veld}/>
          {fout && <div style={{color:"#ef4444",fontSize:13,marginBottom:12,textAlign:"center",fontWeight:500}}>⚠ {tx(fout)}</div>}
          <button onClick={opslaan} disabled={bezig}
            style={{width:"100%",background:C.blauw,color:"white",border:"none",borderRadius:10,padding:14,fontSize:15,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
            {bezig ? tx("⏳ Opslaan...") : tx("✓ Pincode opslaan")}
          </button>
          <button onClick={verplicht ? onLogout : onAnnuleer}
            style={{width:"100%",background:"none",border:"none",color:C.muted,fontSize:13,marginTop:12,cursor:"pointer",fontFamily:"inherit"}}>
            {verplicht ? tx("↩ Uitloggen") : tx("Annuleren")}
          </button>
        </div>
      </div>
    </div>
  );
}

function LoadingScreen() {
  return <div style={{minHeight:"100vh",background:`linear-gradient(135deg,${C.blauw} 0%,${C.dark} 100%)`,display:"flex",alignItems:"center",justifyContent:"center",fontFamily:"Inter,sans-serif"}}><div style={{textAlign:"center",color:"white"}}><div style={{fontSize:36,marginBottom:16}}>⏳</div><div style={{fontWeight:700,fontSize:16,marginBottom:6}}>{tx("KTP Interflex")}</div><div style={{fontSize:13,opacity:.6}}>{tx("Verbinden met database...")}</div></div></div>;
}

function SH({titel,sub,actie}) {
  return <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",marginBottom:24}}><div><h2 style={{fontSize:20,fontWeight:800,color:C.blauw,marginBottom:3}}>{tx(titel)}</h2>{sub&&<p style={{fontSize:13,color:C.muted}}>{tx(sub)}</p>}</div>{tx(actie)}</div>;
}

function SK({label,val,color}) {
  return <div className="card" style={{borderTop:`3px solid ${color}`,padding:"14px 16px"}}><div style={{fontSize:26,fontWeight:800,color}}>{tx(val)}</div><div style={{fontSize:11,color:C.muted,marginTop:3}}>{tx(label)}</div></div>;
}

// ─── DAGPLANNING HUISMEESTER ──────────────────────────────────────────────────

// ─── HELPER: is dit een vertrek/kamer-controle taak? ─────────────────────────
// 08-12-2026: kamercontrole na vertrek/verhuizing mag ook door een collega (bijv. Mihaela in
// Winterswijk), zodat de huismeester er niet speciaal heen hoeft te rijden. Zelfde checklist,
// dezelfde kamer-/borgafhandeling; alleen de zichtbaarheid en de knoppen zijn verruimd.
function isKamerControleTaak(t) {
  return (t?.titel || "").startsWith("Kamer controleren na ");
}

function isVertrekTaak(titel) {
  const t = (titel || "").toLowerCase();
  if (isVertrekBevestigTaak(titel)) return false; // aankondigingstaak is géén kamercontrole
  return t.includes("vertrek") || t.includes("kamer controleren");
}

// ─── HELPER: taak bij een vertrek-aankondiging (melder bevestigt dat medewerker weg is) ───
// "Vertrek inplannen" = oude titel (vóór 20-10-2026), voor bestaande taken.
function isVertrekBevestigTaak(titel) {
  const t = (titel || "").toLowerCase();
  return t.startsWith("vertrek bevestigen") || t.startsWith("vertrek inplannen");
}

// ─── HELPER: welke controlepunten zijn NIET afgevinkt bij een kamercontrole? ──
// Alleen voor "Kamer controleren na vertrek/verhuizing". Sleutel 2 telt alleen
// mee als er volgens de taak 2 sleutels verwacht worden.
function controleOntbreekt(t) {
  const titel = t?.titel || "";
  const n = t.notitie || "";
  // 29-10-2026: ook bij "Verhuizing voltooid" — anders kon de taak dicht zonder dat de nieuwe kamer op Bezet kwam
  if (titel.includes("Verhuizing voltooid")) {
    const mis = [];
    if (!n.includes("[✓ sleutel1]") && !n.includes("[✓ geen_sleutel]")) mis.push("Sleutel uitgereikt (of geen slot)");
    if (!n.includes("[✓ kamer_klaar]")) mis.push("Medewerker woont nu in deze kamer");
    return mis;
  }
  if (!titel.includes("Kamer controleren")) return [];
  const tweeSleutels = /2 sleutels/.test(`${t.omschrijving||""} ${t.huismeester_opmerking||""}`);
  const punten = [["schoon","Kamer schoon"],["sleutel1","Sleutel 1 ingeleverd"]];
  if (tweeSleutels) punten.push(["sleutel2","Sleutel 2 ingeleverd"]);
  const geenSleutel = n.includes("[✓ geen_sleutel]");
  return punten
    .filter(([k]) => !(geenSleutel && (k === "sleutel1" || k === "sleutel2")))
    .filter(([k]) => !n.includes(`[✓ ${k}]`)).map(([,l]) => l);
}

// ─── VERTREK CONTROLE MODAL ───────────────────────────────────────────────────
// Minimale lengte van de verplichte toelichting als er iets niet in orde is.
const MIN_TOELICHTING = 10;

function VertrekControleModal({ taak, onBevestig, onAnnuleer }) {
  const [schoon, setSchoon] = useState("ja");
  const [sleutel, setSleutel] = useState("ja");
  const [opmerking, setOpmerking] = useState("");
  const [fotos, setFotos] = useState([]);
  const [bezig, setBezig] = useState(false);
  const allesOk = schoon === "ja" && sleutel === "ja";
  // Niet alles in orde → toelichting + minimaal 1 foto verplicht (bewijs voor borginhouding)
  const toelichtingOk = opmerking.trim().length >= MIN_TOELICHTING;
  // Foto alleen verplicht bij een probleem met de kamer zelf; een ontbrekende sleutel kun je niet fotograferen.
  const fotoNodig = schoon !== "ja";
  const fotoOk = !fotoNodig || fotos.length >= 1;
  const magOpslaan = allesOk || (toelichtingOk && fotoOk);
  const borgAdvies = allesOk ? "Borg teruggeven" : "Backoffice beoordeelt borg op basis van jouw toelichting + foto's";
  const borgKleur = allesOk ? "#16a34a" : schoon === "gedeeltelijk" ? "#d97706" : "#b91c1c";
  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.55)",zIndex:9999,display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
      <div style={{background:"white",borderRadius:16,padding:24,maxWidth:400,width:"100%",boxShadow:"0 20px 60px rgba(0,0,0,.35)"}}>
        <div style={{fontWeight:800,fontSize:16,marginBottom:3}}>{tx("🏠 Kamercontrole invullen")}</div>
        <div style={{fontSize:12,color:"#6b7280",marginBottom:20}}>{tx(taak.titel)}</div>

        <div style={{marginBottom:16}}>
          <div style={{fontSize:13,fontWeight:700,marginBottom:8}}>{tx("🧹 Is de woning schoon?")}</div>
          <div style={{display:"flex",gap:8}}>
            {[["ja","✅ Ja"],["gedeeltelijk","⚠️ Gedeeltelijk"],["nee","❌ Nee"]].map(([v,l]) => (
              <button key={v} onClick={()=>setSchoon(v)}
                style={{flex:1,padding:"8px 4px",borderRadius:8,border:"2px solid",
                  borderColor:schoon===v?"#7c3aed":"#e5e7eb",
                  background:schoon===v?"#f5f3ff":"white",
                  color:schoon===v?"#7c3aed":"#374151",
                  fontWeight:schoon===v?700:400,
                  fontSize:11,cursor:"pointer",fontFamily:"inherit"}}>
                {tx(l)}
              </button>
            ))}
          </div>
        </div>

        <div style={{marginBottom:16}}>
          <div style={{fontSize:13,fontWeight:700,marginBottom:8}}>{tx("🔑 Sleutel terug?")}</div>
          <div style={{display:"flex",gap:8}}>
            {[["ja","✅ Ja"],["nee","❌ Nee"]].map(([v,l]) => (
              <button key={v} onClick={()=>setSleutel(v)}
                style={{flex:1,padding:"10px",borderRadius:8,border:"2px solid",
                  borderColor:sleutel===v?"#7c3aed":"#e5e7eb",
                  background:sleutel===v?"#f5f3ff":"white",
                  color:sleutel===v?"#7c3aed":"#374151",
                  fontWeight:sleutel===v?700:400,
                  fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                {tx(l)}
              </button>
            ))}
          </div>
        </div>

        <div style={{marginBottom:16}}>
          <div style={{fontSize:13,fontWeight:700,marginBottom:6}}>
            💬 {allesOk ? tx("Opmerkingen (optioneel)") : tx("Wat is er niet in orde? (verplicht)")}
          </div>
          <textarea value={opmerking} onChange={e=>setOpmerking(e.target.value)}
            placeholder={allesOk ? tx("Bijv. alles netjes achtergelaten") : tx("Beschrijf concreet: welke ruimte, wat is vies/kapot, ontbrekende sleutel...")}
            style={{width:"100%",borderRadius:8,border:`1px solid ${!allesOk && !toelichtingOk ? "#fca5a5" : "#e5e7eb"}`,padding:"8px 10px",
              fontSize:12,fontFamily:"inherit",resize:"vertical",minHeight:60,boxSizing:"border-box"}}/>
          {!allesOk && !toelichtingOk && (
            <div style={{fontSize:11,color:"#b91c1c",marginTop:3}}>{tx("Minimaal")} {tx(MIN_TOELICHTING)} {tx("tekens — beschrijf wat er mis is.")}</div>
          )}
        </div>

        <div style={{marginBottom:16}}>
          <BijlageUploader bestanden={fotos} setBestanden={setFotos}
            label={fotoNodig ? tx("📸 Foto's (verplicht, minimaal 1)") : tx("📸 Foto's (optioneel)")}/>
          {!allesOk && !fotoOk && (
            <div style={{fontSize:11,color:"#b91c1c",marginTop:3}}>{tx("Maak minimaal 1 foto van wat er niet in orde is.")}</div>
          )}
        </div>

        <div style={{background:allesOk?"#f0fdf4":schoon==="gedeeltelijk"?"#fffbeb":"#fff1f2",
          borderRadius:10,padding:"10px 14px",marginBottom:20,
          border:`1px solid ${allesOk?"#bbf7d0":schoon==="gedeeltelijk"?"#fde68a":"#fecdd3"}`}}>
          <div style={{fontWeight:700,fontSize:13,color:borgKleur}}>{tx("💰 Borg advies:")} {tx(borgAdvies)}</div>
        </div>

        <div style={{display:"flex",gap:10}}>
          <button onClick={onAnnuleer}
            style={{flex:1,padding:"10px",borderRadius:8,border:"1px solid #e5e7eb",
              background:"white",cursor:"pointer",fontSize:13,fontFamily:"inherit"}}>
            {tx("Annuleren")}
          </button>
          <button disabled={!magOpslaan || bezig}
            onClick={async()=>{
              if (!magOpslaan || bezig) return;
              setBezig(true);
              let bijlages = [];
              if (fotos.length > 0) {
                bijlages = await uploadBijlages(fotos, "taken");
                if (fotoNodig && bijlages.length === 0) {
                  alert(tx("Foto uploaden mislukt. Probeer het opnieuw (controleer je internetverbinding)."));
                  setBezig(false);
                  return;
                }
              }
              await onBevestig({schoon, sleutel, opmerking: opmerking.trim(), bijlages});
              setBezig(false);
            }}
            style={{flex:2,padding:"10px",borderRadius:8,border:"none",
              background:magOpslaan && !bezig ? "#16a34a" : "#d1d5db",color:"white",cursor:magOpslaan && !bezig ? "pointer" : "not-allowed",
              fontSize:13,fontWeight:700,fontFamily:"inherit"}}>
            {bezig ? tx("⏳ Opslaan…") : tx("✓ Afvinken & opslaan")}
          </button>
        </div>
      </div>
    </div>
  );
}

function DagplanningView({ meldingen, taken: takenAlleRollen, houses, onUpdate, onUpdateTaak, naam, dagplanningDB = [], checklistItems = [], checklists = [], autoMeldingen = [] }) {
  // BUGFIX (2026-09-22): dit is de "mijn dag"-pagina van de huismeester, maar de taken-prop
  // kwam ongefilterd binnen (alle rollen door elkaar). Hierdoor bleven taken die eigenlijk
  // voor backoffice/collega bedoeld zijn (zoals "Vertrek inplannen", sinds vandaag voor_rol
  // backoffice) toch op zijn "Openstaande to-do's"-widget staan. Nu direct bij binnenkomst
  // filteren op voor_rol, net als relevanteTaken in TakenMeldingenView al deed.
  const taken = takenAlleRollen.filter(t => t.voor_rol === "huismeester" || t.voor_rol === "iedereen" || !t.voor_rol);
  const [vertrekModalTaak, setVertrekModalTaak] = useState(null);
  const bevestigVertrek = async ({schoon, sleutel, opmerking, bijlages=[]}) => {
    const ei = JSON.stringify({woning_schoon:schoon, sleutel_terug:sleutel, opmerkingen:opmerking, gecontroleerd_op:new Date().toISOString()});
    await onUpdateTaak(vertrekModalTaak.id, {status:"gedaan", afgehandeld_door:naam, afgehandeld_op:new Date().toISOString(), extra_info:ei,
      ...(opmerking ? {notitie:opmerking} : {}), ...(bijlages.length>0 ? {bijlages:JSON.stringify(bijlages)} : {})});
    setVertrekModalTaak(null);
  };
  const dag = dagVanDeWeek();
  const planningMap = dagplanningDB.length > 0
    ? Object.fromEntries(dagplanningDB.map(d => [d.dag, { label: d.label, kleur: d.kleur, icon: d.icon, focus: d.focus, taken: d.taken, woning_ids: d.woning_ids||[] }]))
    : DAGPLANNING;
  const vandaag = planningMap[dag];
  const dagNamen = dagplanningDB.length > 0 ? dagplanningDB.map(d => d.dag) : ["ma","di","wo","do","vr"];
  const [gekozenDag, setGekozenDag] = useState(dag in planningMap ? dag : "ma");
  const getoondeDag = planningMap[gekozenDag] || { label: gekozenDag, kleur: C.muted, icon: "🔧", focus: "", woning_ids: [], taken: [] };

  // Week navigatie
  const [weekOffset, setWeekOffset] = useState(0);

  function getMaandagVanWeek(offset) {
    const nu = new Date();
    const m = new Date(nu);
    m.setDate(nu.getDate() - ((nu.getDay() + 6) % 7) + offset * 7);
    m.setHours(0,0,0,0);
    return m;
  }
  function getWeekInfo(offset) {
    const ma = getMaandagVanWeek(offset);
    const zo = new Date(ma); zo.setDate(ma.getDate() + 6);
    const d = new Date(ma); d.setDate(d.getDate() + 3);
    const week1 = new Date(d.getFullYear(), 0, 4);
    const weekNr = 1 + Math.round(((d - week1) / 86400000 - 3 + (week1.getDay() + 6) % 7) / 7);
    const mnd = ["jan","feb","mrt","apr","mei","jun","jul","aug","sep","okt","nov","dec"];
    const s = dt => `${dt.getDate()} ${mnd[dt.getMonth()]}`;
    return { weekNr, jaar: d.getFullYear(), key: `${weekNr}-${d.getFullYear()}`, label: txv("Week {0} · {1} – {2} {3}", weekNr, s(ma), s(zo), d.getFullYear()), start: ma.toISOString().slice(0,10), eind: zo.toISOString().slice(0,10) };
  }
  function dagDatumVoorOffset(dagNaam, offset) {
    const ma = getMaandagVanWeek(offset);
    const dagIdxMap = {"ma":0,"di":1,"wo":2,"do":3,"vr":4,"za":5,"zo":6};
    const idx = dagIdxMap[dagNaam] ?? 0;
    const d = new Date(ma); d.setDate(ma.getDate() + idx);
    return d.toISOString().slice(0,10);
  }

  const weekInfo = getWeekInfo(weekOffset);
  const isHuidigeWeek = weekOffset === 0;
  const isVerledenWeek = weekOffset < 0;

  const weekTaken = taken.filter(t => {
    if (t.ingepland_op) return t.ingepland_op >= weekInfo.start && t.ingepland_op <= weekInfo.eind;
    return isHuidigeWeek && t.status === "open";
  });
  const openTaken = weekTaken.filter(t => t.status === "open");
  // reservering (nog geen bevestigde aankomst), aankomst en vertrek_aankondiging horen hier
  // niet tussen de meldingen waar de huismeester zelf iets mee moet: reservering kan alleen
  // backoffice inplannen/afhandelen, aankomst heeft al zijn eigen taak "Aankomst begeleiden",
  // en vertrek_aankondiging leidt nu tot een taak voor backoffice (niet meer voor hem) — hij
  // krijgt pas een taak bij het daadwerkelijke vertrek ("Kamer controleren na vertrek"). De
  // melding zelf is voor de huismeester dus in geen van deze 3 gevallen van toepassing.
  const openMeldingen = meldingen.filter(m=>m.status==="open" && m.type!=="reservering" && m.type!=="aankomst" && m.type!=="vertrek_aankondiging");
  // Open taken altijd bovenaan (gesorteerd op ingeplande datum), afgeronde taken
  // eronder — anders bleef een net afgevinkte taak door de created_at-volgorde
  // soms nog bovenaan de lijst staan.
  const weekTakenGesorteerd = [...weekTaken].sort((a,b) => {
    if (a.status !== b.status) return a.status === "open" ? -1 : 1;
    return new Date(a.ingepland_op||a.created_at||0) - new Date(b.ingepland_op||b.created_at||0);
  });

  const [toonNieuwKlusje, setToonNieuwKlusje] = useState(false);
  const [nieuwKlusje, setNieuwKlusje] = useState({titel:"",omschrijving:"",woning_id:"",kamer:"",prioriteit:"middel",ingepland_op:""});
  const [savingKlusje, setSavingKlusje] = useState(false);
  const dagDatumVoorKlusje = dagDatumVoorOffset(gekozenDag, weekOffset);

  async function voegKlusjeIn() {
    if (!nieuwKlusje.titel.trim()) return;
    setSavingKlusje(true);
    await supabase.from("taken").insert([{
      titel: nieuwKlusje.titel.trim(),
      omschrijving: nieuwKlusje.omschrijving || null,
      woning_id: nieuwKlusje.woning_id ? Number(nieuwKlusje.woning_id) : null,
      kamer: nieuwKlusje.kamer || null,
      prioriteit: nieuwKlusje.prioriteit,
      voor_rol: "huismeester",
      status: "open",
      ingepland_op: nieuwKlusje.ingepland_op || dagDatumVoorKlusje,
      aangemaakt_door: naam,
    }]);
    setSavingKlusje(false);
    setToonNieuwKlusje(false);
    setNieuwKlusje({titel:"",omschrijving:"",woning_id:"",kamer:"",prioriteit:"middel",ingepland_op:""});
  }

  const geselecteerdeHuisKlusje = houses.find(h=>h.id===Number(nieuwKlusje.woning_id));

  return (
    <div>
      {vertrekModalTaak && <VertrekControleModal taak={vertrekModalTaak} onBevestig={bevestigVertrek} onAnnuleer={()=>setVertrekModalTaak(null)}/>}
      <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",marginBottom:4}}>
        <div>
          <h2 style={{fontSize:20,fontWeight:800,color:C.blauw,marginBottom:3}}>{tx("📅 Mijn werkdag")}</h2>
          <p style={{fontSize:13,color:C.muted}}>{vandaag ? vandaag.focus : tx("Geniet van je vrije dag!")}</p>
        </div>
        <button onClick={()=>setToonNieuwKlusje(!toonNieuwKlusje)}
          style={{background:C.groen,color:"white",border:"none",borderRadius:8,padding:"9px 16px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit",flexShrink:0}}>
          {tx("+ Klusje inplannen")}
        </button>
      </div>

      {/* Week navigatie */}
      <div style={{display:"flex",alignItems:"center",gap:10,margin:"12px 0 16px",background:"white",borderRadius:10,padding:"10px 14px",border:`1px solid ${C.border}`,justifyContent:"space-between"}}>
        <button onClick={()=>setWeekOffset(w=>w-1)}
          style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,padding:"7px 14px",fontSize:13,fontWeight:600,cursor:"pointer",color:C.blauw,fontFamily:"inherit"}}>
          {tx("← Vorige week")}
        </button>
        <div style={{textAlign:"center"}}>
          <div style={{fontWeight:700,fontSize:14,color:isHuidigeWeek?C.groen:isVerledenWeek?"#b45309":C.blauw}}>{tx(weekInfo.label)}</div>
          <div style={{fontSize:11,color:C.muted,marginTop:2}}>
            {isHuidigeWeek ? tx("✓ Huidige week") : isVerledenWeek ? tx("Verleden week") : tx("Toekomstige week")}
          </div>
        </div>
        <button onClick={()=>setWeekOffset(w=>w+1)}
          style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,padding:"7px 14px",fontSize:13,fontWeight:600,cursor:"pointer",color:C.blauw,fontFamily:"inherit"}}>
          {tx("Volgende week →")}
        </button>
      </div>

      {/* Nieuw klusje form */}
      {toonNieuwKlusje && (
        <div className="card" style={{marginBottom:20,borderTop:`3px solid ${C.groen}`}}>
          <div style={{fontWeight:700,fontSize:13,color:C.groen,marginBottom:14}}>{tx("🔧 Klusje inplannen")}</div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12,marginBottom:12}}>
            <div style={{gridColumn:"1/-1"}}>
              <label className="fl">{tx("Omschrijving *")}</label>
              <input className="fi" value={nieuwKlusje.titel} onChange={e=>setNieuwKlusje(p=>({...p,titel:e.target.value}))}
                placeholder={tx("bijv. Lamp vervangen badkamer")} autoFocus/>
            </div>
            <div>
              <label className="fl">{tx("Woning")}</label>
              <select className="fs" value={nieuwKlusje.woning_id} onChange={e=>setNieuwKlusje(p=>({...p,woning_id:e.target.value,kamer:""}))}>
                <option value="">{tx("Geen specifieke woning")}</option>
                {houses.map(h=><option key={h.id} value={h.id}>{tx(h.adres)}, {tx(h.stad)}</option>)}
              </select>
            </div>
            <div>
              <label className="fl">{tx("Kamer")}</label>
              <select className="fs" value={nieuwKlusje.kamer} onChange={e=>setNieuwKlusje(p=>({...p,kamer:e.target.value}))} disabled={!nieuwKlusje.woning_id}>
                <option value="">{tx("Selecteer kamer")}</option>
                {(geselecteerdeHuisKlusje?.kamers||[]).map(k=><option key={k.k} value={k.k}>{tx("Kamer")} {tx(k.k)}{k.naam?` — ${k.naam}`:""}</option>)}
              </select>
            </div>
            <div>
              <label className="fl">{tx("Inplannen op dag")}</label>
              <WeekDatePicker className="fi" value={nieuwKlusje.ingepland_op || dagDatumVoorKlusje}
                onChange={v=>setNieuwKlusje(p=>({...p,ingepland_op:v}))}/>
            </div>
            <div>
              <label className="fl">{tx("Prioriteit")}</label>
              <select className="fs" value={nieuwKlusje.prioriteit} onChange={e=>setNieuwKlusje(p=>({...p,prioriteit:e.target.value}))}>
                <option value="hoog">{tx("Hoog")}</option>
                <option value="middel">{tx("Middel")}</option>
                <option value="laag">{tx("Laag")}</option>
              </select>
            </div>
            <div>
              <label className="fl">{tx("Toelichting")}</label>
              <input className="fi" value={nieuwKlusje.omschrijving} onChange={e=>setNieuwKlusje(p=>({...p,omschrijving:e.target.value}))} placeholder={tx("Optioneel...")}/>
            </div>
          </div>
          <div style={{display:"flex",gap:10}}>
            <button className="btn-g" style={{padding:"9px 20px"}} onClick={voegKlusjeIn} disabled={savingKlusje||!nieuwKlusje.titel.trim()}>
              {savingKlusje?tx("Opslaan..."):tx("Inplannen")}
            </button>
            <button className="btn-out" onClick={()=>setToonNieuwKlusje(false)}>{tx("Annuleren")}</button>
          </div>
        </div>
      )}

      {/* Dagknoppen */}
      <div style={{display:"flex",gap:8,marginBottom:24,flexWrap:"wrap"}}>
        {dagNamen.map(d=>{
          const info = planningMap[d];
          const isVandaag = d===dag && isHuidigeWeek;
          const dagISO = dagDatumVoorOffset(d, weekOffset);
          const dagTaken = weekTaken.filter(t => t.ingepland_op === dagISO);
          const heeftOpen = dagTaken.some(t => t.status === "open");
          const heeftGedaan = dagTaken.length > 0 && dagTaken.every(t => t.status === "gedaan");
          return (
            <button key={d} onClick={()=>setGekozenDag(d)}
              style={{flex:1,minWidth:100,background:gekozenDag===d?info.kleur:"white",color:gekozenDag===d?"white":C.text,border:`2px solid ${gekozenDag===d?info.kleur:C.border}`,borderRadius:12,padding:"12px 10px",cursor:"pointer",fontFamily:"inherit",transition:"all .2s"}}>
              <div style={{fontSize:18,marginBottom:4}}>{tx(info.icon)}</div>
              <div style={{fontWeight:700,fontSize:13}}>{tx(info.label)}</div>
              {isVandaag&&<div style={{fontSize:10,marginTop:3,opacity:.8,fontWeight:600}}>{tx("VANDAAG")}</div>}
              {heeftOpen&&<div style={{fontSize:10,marginTop:3,color:gekozenDag===d?"rgba(255,255,255,.8)":"#ef4444",fontWeight:700}}>{tx("openstaand")}</div>}
              {heeftGedaan&&!heeftOpen&&<div style={{fontSize:10,marginTop:3,color:gekozenDag===d?"rgba(255,255,255,.8)":"#16a34a",fontWeight:700}}>{tx("klaar")}</div>}
            </button>
          );
        })}
      </div>

      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:20}}>
        {/* Dagtaken + woningen */}
        <div className="card" style={{borderTop:`4px solid ${getoondeDag.kleur}`}}>
          <div style={{fontWeight:800,fontSize:15,color:getoondeDag.kleur,marginBottom:4}}>{tx(getoondeDag.icon)} {tx(getoondeDag.label)}</div>
          <div style={{fontSize:13,color:C.muted,marginBottom:12}}>{tx(getoondeDag.focus)}</div>

          {/* Woningen vandaag */}
          {(getoondeDag.woning_ids||[]).length > 0 && (
            <div style={{marginBottom:16}}>
              <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".6px",textTransform:"uppercase",marginBottom:8}}>{tx("Woningen vandaag")}</div>
              {(getoondeDag.woning_ids||[]).map(id=>{
                const h = houses.find(h=>h.id===id);
                if (!h) return null;
                const hMeldingen = openMeldingen.filter(m=>m.woning_id===h.id && m.type!=="aankomst" && m.type!=="vertrek" && m.type!=="reservering");
                const hTaken = weekTaken.filter(t=>t.woning_id===h.id);
                return (
                  <WoningKaartDag
                    key={id}
                    huis={h}
                    kleur={getoondeDag.kleur}
                    hTaken={hTaken}
                    hMeldingen={hMeldingen}
                    checklistItems={checklistItems}
                    checklists={checklists}
                    naam={naam}
                    onUpdateTaak={onUpdateTaak}
                    onUpdateMelding={onUpdate}
                    gekozenDag={gekozenDag}
                    weekJaar={weekInfo.key}
                    weekOffset={weekOffset}
                  />
                );
              })}
            </div>
          )}

          {/* Ingeplande taken voor gekozen dag */}
          {(() => {
            const dagISO = dagDatumVoorOffset(gekozenDag, weekOffset);
            const ingeplandDag = weekTaken.filter(t => t.ingepland_op === dagISO);
            const openIngepland = ingeplandDag.filter(t => t.status === "open");
            const gedaanIngepland = ingeplandDag.filter(t => t.status === "gedaan");
            // Alleen bevestigde aankomsten (type "aankomst") — een reservering is nog geen
            // zekere aankomst en gaf hier eerder ruis tussen de dingen die de huismeester
            // daadwerkelijk moet doen (sleutels uitreiken etc.).
            // Sinds 29-09-2026 geen aankomsten meer bij de huismeester — die doen de collega's.
            const aankomstenVandaag = [];
            if (ingeplandDag.length === 0 && aankomstenVandaag.length === 0) return null;
            return (
              <div style={{marginBottom:16}}>
                {aankomstenVandaag.length > 0 && (
                  <div style={{marginBottom:10}}>
                    <div style={{fontSize:11,fontWeight:700,color:C.groen,letterSpacing:".6px",textTransform:"uppercase",marginBottom:8}}>{tx("Aankomsten op deze dag (")}{tx(aankomstenVandaag.length)})</div>
                    {aankomstenVandaag.map(m => {
                      const h = houses.find(h=>h.id===m.woning_id);
                      return (
                        <div key={m.id} style={{background:"#f0fdf4",borderRadius:10,padding:"10px 14px",marginBottom:8,border:"1px solid #bbf7d0"}}>
                          <div style={{display:"flex",alignItems:"center",gap:8}}>
                            <span style={{fontSize:16}}>{m.type==="reservering"?"📅":"🏠"}</span>
                            <div>
                              <div style={{fontWeight:700,fontSize:13,color:C.groen}}>{tx(m.medewerker)}</div>
                              <div style={{fontSize:12,color:C.muted}}>{h?`${h.adres}, ${h.stad}`:""}{m.kamer?` · K${m.kamer}`:""}</div>
                              {m.opmerkingen && <div style={{fontSize:12,color:C.muted,fontStyle:"italic"}}>"{tx(m.opmerkingen)}"</div>}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {openIngepland.length > 0 && (
                  <div style={{marginBottom:8}}>
                    <div style={{fontSize:11,fontWeight:700,color:"#7c3aed",letterSpacing:".6px",textTransform:"uppercase",marginBottom:8}}>{tx("Ingepland — open (")}{tx(openIngepland.length)})</div>
                    {openIngepland.map(t => {
                      const h = houses.find(h=>h.id===t.woning_id);
                      return (
                        <div key={t.id} style={{background:"#f5f3ff",borderRadius:10,padding:"10px 14px",marginBottom:8,border:"1px solid #ddd6fe",display:"flex",alignItems:"flex-start",gap:10}}>
                          <div style={{flex:1}}>
                            <div style={{fontWeight:700,fontSize:13,color:"#7c3aed"}}>{tx(t.titel)}</div>
                            {h && <div style={{fontSize:12,color:C.muted}}>📍 {tx(h.adres)}, {tx(h.stad)}{t.kamer?` · K${t.kamer}`:""}</div>}
                            {t.huismeester_opmerking && <div style={{fontSize:12,color:C.muted,fontStyle:"italic"}}>"{tx(t.huismeester_opmerking)}"</div>}
                          </div>
                          <button onClick={()=>isVertrekTaak(t.titel)?setVertrekModalTaak(t):onUpdateTaak(t.id,{status:"gedaan",afgehandeld_door:naam,afgehandeld_op:new Date().toISOString()})}
                            style={{background:isVertrekTaak(t.titel)?"#7c3aed":C.groen,color:"white",border:"none",borderRadius:6,padding:"5px 12px",fontSize:11,fontWeight:600,cursor:"pointer",fontFamily:"inherit",flexShrink:0}}>
                            {isVertrekTaak(t.titel)?tx("🏠 Controleren"):tx("Gedaan")}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
                {gedaanIngepland.length > 0 && (
                  <div>
                    <div style={{fontSize:11,fontWeight:700,color:C.groen,letterSpacing:".6px",textTransform:"uppercase",marginBottom:8}}>{tx("Afgerond (")}{tx(gedaanIngepland.length)})</div>
                    {gedaanIngepland.map(t => {
                      const h = houses.find(h=>h.id===t.woning_id);
                      return (
                        <div key={t.id} style={{background:"#f0fdf4",borderRadius:10,padding:"10px 14px",marginBottom:8,border:"1px solid #bbf7d0",display:"flex",alignItems:"flex-start",gap:10}}>
                          <div style={{flex:1}}>
                            <div style={{fontWeight:700,fontSize:13,color:C.groen,textDecoration:"line-through"}}>{tx(t.titel)}</div>
                            {h && <div style={{fontSize:12,color:C.muted}}>📍 {tx(h.adres)}{t.kamer?` · K${t.kamer}`:""}</div>}
                            {t.afgehandeld_door && <div style={{fontSize:11,color:C.groen,marginTop:2}}>✓ {tx(t.afgehandeld_door)}{t.afgehandeld_op?` · ${fmtDate(t.afgehandeld_op)}`:""}</div>}
                            {t.extra_info&&(()=>{try{const ei=JSON.parse(t.extra_info);if(ei.woning_schoon)return(<div style={{fontSize:11,color:"#6b7280",marginTop:2}}>🧹 {ei.woning_schoon==="ja"?tx("Schoon ✅"):ei.woning_schoon==="nee"?tx("Niet schoon ❌"):tx("Gedeeltelijk ⚠️")} · 🔑 {ei.sleutel_terug==="ja"?tx("Sleutel ✅"):tx("Sleutel ❌")}{ei.opmerkingen?` · "${ei.opmerkingen}"`:""}</div>);}catch(e){}return null;})()}
                          </div>
                          <button onClick={()=>onUpdateTaak(t.id,{status:"open",afgehandeld_door:null,afgehandeld_op:null})}
                            title={tx("Terugzetten naar open")}
                            style={{background:"#fee2e2",color:"#b91c1c",border:"1px solid #fca5a5",borderRadius:6,padding:"5px 10px",fontSize:11,fontWeight:600,cursor:"pointer",fontFamily:"inherit",flexShrink:0}}>
                            ↩
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })()}

          {/* Vaste taken */}
          <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".6px",textTransform:"uppercase",marginBottom:8}}>{tx("Vaste taken")}</div>
          {(getoondeDag.taken||[]).map((t,i)=>(
            <div key={i} style={{display:"flex",gap:10,padding:"8px 0",borderBottom:i<(getoondeDag.taken||[]).length-1?`1px solid ${C.border}`:"none",alignItems:"flex-start"}}>
              <div style={{width:22,height:22,borderRadius:6,background:getoondeDag.kleur+"18",display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:700,color:getoondeDag.kleur,flexShrink:0,marginTop:1}}>{i+1}</div>
              <span style={{fontSize:13,color:C.text}}>{tx(t)}</span>
            </div>
          ))}
        </div>

        {/* Open meldingen & taken overzicht */}
        <div>
          <div className="card" style={{marginBottom:16,borderTop:`4px solid #ef4444`}}>
            <div style={{fontWeight:800,fontSize:15,color:"#ef4444",marginBottom:12}}>{tx("Open meldingen (")}{tx(openMeldingen.length)})</div>
            {openMeldingen.length===0
              ? <div style={{fontSize:13,color:C.muted,fontStyle:"italic"}}>{tx("Geen openstaande meldingen")}</div>
              : openMeldingen.slice(0,5).map(m=>{
                const huis=houses.find(h=>h.id===m.woning_id);
                const typeLabel = m.type==="aankomst"?"Aankomst":m.type==="vertrek"?"Vertrek":m.type==="vertrek_aankondiging"?"Vertrek aankondiging":m.type==="reservering"?"Reservering":m.type==="verhuizing"?"Verhuizing":"Melding";
                const typeKleur = m.type==="aankomst"?C.groen:m.type==="vertrek"?"#7c3aed":m.type==="reservering"?C.blauw:"#f59e0b";
                return (
                  <div key={m.id} style={{padding:"10px 0",borderBottom:`1px solid ${C.border}`,display:"flex",gap:10,alignItems:"flex-start"}}>
                    <span style={{fontSize:18}}>{m.type==="aankomst"?"🚗":m.type==="vertrek"?"🧳":"📅"}</span>
                    <div style={{flex:1}}>
                      <div style={{fontWeight:600,fontSize:13,color:C.text}}>{tx(m.medewerker)}</div>
                      <div style={{fontSize:11,color:"white",background:typeKleur,borderRadius:6,padding:"1px 7px",display:"inline-block",marginTop:2,marginBottom:3}}>{tx(typeLabel)}</div>
                      <div style={{fontSize:12,color:C.muted}}>{huis?.adres||""}{m.kamer?` · K${m.kamer}`:""}</div>
                      {m.datum && <div style={{fontSize:12,fontWeight:700,color:typeKleur,marginTop:2}}>📅 {tx(typeLabel)}: {fmtDate(m.datum)}</div>}
                    </div>
                    <button className="btn-g" style={{padding:"5px 12px",fontSize:11}} onClick={()=>onUpdate(m.id,"afgehandeld","")}>✓</button>
                  </div>
                );
              })}
            {openMeldingen.length>5&&<div style={{fontSize:12,color:C.muted,marginTop:8,fontStyle:"italic"}}>+{openMeldingen.length-5} {tx("meer")}</div>}
          </div>

          {/* Auto meldingen: storingen + reserveringen */}
          {autoMeldingen.length > 0 && (
            <div className="card" style={{marginBottom:16,borderTop:"4px solid #7c3aed"}}>
              <div style={{fontWeight:800,fontSize:15,color:"#7c3aed",marginBottom:12}}>{tx("🚗 Auto meldingen (")}{tx(autoMeldingen.length)})</div>
              {autoMeldingen.map(a => (
                <div key={a.id} style={{padding:"10px 0",borderBottom:`1px solid ${C.border}`,display:"flex",gap:10,alignItems:"flex-start"}}>
                  <span style={{fontSize:18}}>{a.actie==="storing"?"🔧":"📅"}</span>
                  <div style={{flex:1}}>
                    <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap",marginBottom:3}}>
                      <span style={{fontWeight:700,fontSize:13,color:C.text}}>{a.kenteken||"?"}</span>
                      <span style={{fontSize:11,color:"white",background:a.actie==="storing"?"#dc2626":"#7c3aed",borderRadius:6,padding:"1px 7px",fontWeight:600}}>
                        {a.actie==="storing"?tx("STORING"):tx("RESERVERING")}
                      </span>
                    </div>
                    {a.naam_medewerker&&a.naam_medewerker!=="-"&&<div style={{fontSize:12,color:C.muted}}>👤 {tx(a.naam_medewerker)}</div>}
                    {a.opmerkingen&&<div style={{fontSize:12,color:C.text,marginTop:2,fontStyle:"italic"}}>"{tx(a.opmerkingen)}"</div>}
                    {a.datum_tijd&&<div style={{fontSize:12,fontWeight:700,color:"#7c3aed",marginTop:2}}>📅 {fmtDate(a.datum_tijd)}</div>}
                    <div style={{fontSize:11,color:C.muted,marginTop:2}}>{tx("Door:")} {a.ingediend_door||"?"}</div>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="card" style={{borderTop:`4px solid ${C.groen}`}}>
            <div style={{fontWeight:800,fontSize:15,color:C.groen,marginBottom:4}}>
              {isHuidigeWeek ? tx("Openstaande to-do's") : txv("To-do's {0}", weekInfo.label)} ({tx(openTaken.length)})
            </div>
            {weekTaken.length - openTaken.length > 0 && (
              <div style={{fontSize:11,color:C.muted,marginBottom:8}}>+ {weekTaken.length - openTaken.length} {tx("deze week al afgerond")}</div>
            )}
            {weekTaken.length===0
              ? <div style={{fontSize:13,color:C.muted,fontStyle:"italic"}}>{isVerledenWeek ? tx("Geen taken voor deze week") : tx("Geen open taken")}</div>
              : weekTakenGesorteerd.slice(0,8).map(t=>{
                const huis=houses.find(h=>h.id===t.woning_id);
                const isDone = t.status === "gedaan";
                return (
                  <div key={t.id} style={{padding:"10px 0",borderBottom:`1px solid ${C.border}`,display:"flex",gap:10,alignItems:"flex-start",opacity:isDone?.75:1}}>
                    <span style={{fontSize:16,marginTop:2}}>{isDone?"✅":t.prioriteit==="hoog"?"🔴":t.prioriteit==="middel"?"🟡":"🟢"}</span>
                    <div style={{flex:1}}>
                      <div style={{fontWeight:600,fontSize:13,color:isDone?C.groen:C.text,textDecoration:isDone?"line-through":"none"}}>{tx(t.titel)}</div>
                      <div style={{fontSize:12,color:C.muted}}>{huis?.adres||tx("Algemeen")}{t.kamer?` · K${t.kamer}`:""}</div>
                      {t.ingepland_op && <div style={{fontSize:12,fontWeight:700,color:"#7c3aed",marginTop:2}}>📅 {fmtDate(t.ingepland_op)}</div>}
                      {isDone && t.afgehandeld_door && <div style={{fontSize:11,color:C.groen,marginTop:1}}>✓ {tx(t.afgehandeld_door)}</div>}
                    </div>
                    {!isDone ? (
                      <button className="btn-b" style={{padding:"5px 12px",fontSize:11,background:isVertrekTaak(t.titel)?"#7c3aed":undefined}} onClick={()=>isVertrekTaak(t.titel)?setVertrekModalTaak(t):onUpdateTaak(t.id,{status:"gedaan",afgehandeld_door:naam,afgehandeld_op:new Date().toISOString(),notitie:null})}>{isVertrekTaak(t.titel)?"🏠":"✓"}</button>
                    ) : (
                      <button onClick={()=>onUpdateTaak(t.id,{status:"open",afgehandeld_door:null,afgehandeld_op:null})}
                        title={tx("Terugzetten naar open")}
                        style={{background:"#fee2e2",color:"#b91c1c",border:"1px solid #fca5a5",borderRadius:6,padding:"5px 10px",fontSize:11,fontWeight:600,cursor:"pointer",fontFamily:"inherit",flexShrink:0}}>
                        ↩
                      </button>
                    )}
                  </div>
                );
              })}
            {weekTaken.length>8&&<div style={{fontSize:12,color:C.muted,marginTop:8,fontStyle:"italic"}}>+{weekTaken.length-8} {tx("meer")}</div>}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── HUISMEESTER TO-DO (2026-09-29) ─────────────────────────────────────────
// Eén lijst met ALLES wat de huismeester nog moet doen, geordend op urgentie.
// Aanleiding: op "Mijn dag" stond de to-do-lijst rechtsonder, afgekapt op 8 items,
// en toonde alleen status "open" — taken met status "geaccepteerd" (ingepland) of
// "bezig" waren daar onzichtbaar, en een ingeplande taak uit een vorige week viel
// er stil af. "Bezig" was bovendien ook in Taken & Meldingen onzichtbaar (filter
// open = open|geaccepteerd). Hier dus: open + geaccepteerd + bezig, zonder limiet.
// De kaarten zelf zijn de bestaande TakenView/MeldingKaartCombined — alle
// afvinklogica (kamer vrijmaken, borg, berichten) blijft daardoor op één plek.
function huismeesterTodoItems(taken, meldingen) {
  const t = taken.filter(t =>
    (t.voor_rol === "huismeester" || t.voor_rol === "iedereen" || !t.voor_rol) &&
    (t.status === "open" || t.status === "geaccepteerd" || t.status === "bezig"));
  const m = meldingen.filter(m =>
    (m.voor_rol === "huismeester" || m.voor_rol === "iedereen" || !m.voor_rol) &&
    (m.status === "open" || m.status === "geaccepteerd") &&
    m.type !== "reservering" && m.type !== "aankomst" && m.type !== "vertrek_aankondiging" &&
    // 04-11-2026: vertrek/verhuizing met een eigen controletaak (taken.melding_id) niet óók als
    // melding tonen. Zijn werk is die taak (staat zelf in de lijst zolang hij open is); de
    // melding afsluiten is daarna een administratieve stap voor backoffice. Voorheen bleef zo'n
    // melding (bv. #557, controletaak al gedaan) eindeloos op zijn to-do zonder afvinkknop.
    !((m.type === "vertrek" || m.type === "verhuizing") && taken.some(x => x.melding_id === m.id)));
  return [...t.map(x => ({ soort: "taak", item: x })), ...m.map(x => ({ soort: "melding", item: x }))];
}

function HuismeesterTodoView({ taken, meldingen, houses, gebruiker, onAddTaak, onUpdateTaak, onUpdateMelding, showToast, taal="nl" }) {
  const lokaalISO = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
  const nu = new Date();
  const vandaag = lokaalISO(nu);
  const zondag = new Date(nu); zondag.setDate(nu.getDate() + (7 - ((nu.getDay() + 6) % 7) - 1));
  const eindWeek = lokaalISO(zondag);

  // Plandatum: taak = ingepland_op of geaccepteerd_op (datum die bij "Oppakken" is gekozen),
  // melding = ingepland_op. Géén m.datum: bij "overig" is dat de meldingsdatum, geen deadline.
  const planDatum = ({ soort, item }) => {
    const d = soort === "taak" ? (item.ingepland_op || item.geaccepteerd_op) : item.ingepland_op;
    return d ? String(d).slice(0, 10) : null;
  };
  const prioRang = p => p === "hoog" ? 0 : p === "laag" ? 2 : 1;

  const groepen = [
    { key: "telaat",  titel: "🔴 Te laat",               kleur: "#dc2626", uitleg: "Plandatum is verstreken — eerst doen of opnieuw inplannen" },
    // 04-11-2026: items zonder datum horen bij "Vandaag & nog oppakken" i.p.v. een apart blok
    // "Nog inplannen" — Cristi zag ze anders niet in zijn standaardlijst en dacht dat hij
    // eerst moest inplannen. Inplannen is optioneel; afvinken kan direct.
    { key: "vandaag", titel: "📍 Vandaag & nog oppakken", kleur: C.groen,  uitleg: "" },
    { key: "week",    titel: "📅 Rest van deze week",    kleur: C.blauw,   uitleg: "" },
    { key: "later",   titel: "🗓️ Later",                 kleur: C.muted,   uitleg: "" },
  ];
  const groepVan = x => {
    const d = planDatum(x);
    if (!d) return "vandaag";
    if (d < vandaag) return "telaat";
    if (d === vandaag) return "vandaag";
    if (d <= eindWeek) return "week";
    return "later";
  };
  const sorteer = (a, b) => {
    const pa = prioRang(a.item.prioriteit), pb = prioRang(b.item.prioriteit);
    if (pa !== pb) return pa - pb;
    const da = planDatum(a) || "", db = planDatum(b) || "";
    if (da !== db) return da.localeCompare(db);
    return new Date(a.item.created_at || 0) - new Date(b.item.created_at || 0);
  };

  const alles = huismeesterTodoItems(taken, meldingen);
  const perGroep = Object.fromEntries(groepen.map(g => [g.key, alles.filter(x => groepVan(x) === g.key).sort(sorteer)]));
  // Klikbare tegels: één groep tegelijk in beeld. Standaard de eerste groep met items
  // (dus normaal "Te laat"), zodat hij altijd bovenaan de urgentie begint.
  const eersteMetItems = (groepen.find(g => perGroep[g.key].length > 0) || groepen[0]).key;
  const [gekozen, setGekozen] = useState(null);
  const [soortFilter, setSoortFilter] = useState("alle");
  const actief = gekozen || eersteMetItems;
  const actieveGroep = groepen.find(g => g.key === actief);
  const actieveItems = perGroep[actief];
  const zonderDatum = actief === "vandaag" ? actieveItems.filter(x => !planDatum(x)).length : 0;
  const aantalMeldingen = actieveItems.filter(x => x.soort === "melding").length;
  const aantalTaken = actieveItems.filter(x => x.soort === "taak").length;
  const zichtbaar = actieveItems.filter(x => soortFilter === "alle" || x.soort === soortFilter);
  const zichtbareMeldingen = zichtbaar.filter(x => x.soort === "melding").map(x => x.item);
  const zichtbareTaken = zichtbaar.filter(x => x.soort === "taak").map(x => x.item);
  const volgendeGroep = groepen.find(g => g.key !== actief && perGroep[g.key].length > 0);
  const kies = key => { setGekozen(key); setSoortFilter("alle"); };

  return (
    <div style={{maxWidth:900,margin:"0 auto"}}>
      <SH titel={tx("✅ Mijn to-do")} sub={txv("{0} openstaand · klik op een blok om die lijst te zien", alles.length)}/>

      {/* Klikbare tegels */}
      <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBottom:20}}>
        {groepen.map(g => {
          const n = perGroep[g.key].length;
          const isActief = g.key === actief;
          return (
            <button key={g.key} onClick={()=>kies(g.key)}
              style={{flex:"1 1 120px",textAlign:"left",cursor:"pointer",fontFamily:"inherit",
                background:isActief?g.kleur:"white",
                border:`2px solid ${isActief?g.kleur:C.border}`,borderTop:`4px solid ${g.kleur}`,
                borderRadius:10,padding:"10px 12px",
                boxShadow:isActief?"0 4px 12px rgba(0,0,0,.15)":"none",
                transform:isActief?"translateY(-2px)":"none",transition:"all .15s"}}>
              <div style={{fontSize:24,fontWeight:800,color:isActief?"white":n?g.kleur:C.muted}}>{tx(n)}</div>
              <div style={{fontSize:12,fontWeight:isActief?700:500,color:isActief?"white":C.muted}}>{tx(g.titel)}</div>
            </button>
          );
        })}
      </div>

      {alles.length === 0 ? (
        <div className="card" style={{textAlign:"center",padding:"50px 20px"}}>
          <div style={{fontSize:40,marginBottom:10}}>🎉</div>
          <div style={{color:C.muted}}>{tx("Alles is gedaan!")}</div>
        </div>
      ) : (
        <div>
          {/* Kop van de gekozen groep */}
          <div style={{display:"flex",alignItems:"baseline",gap:10,flexWrap:"wrap",borderBottom:`2px solid ${actieveGroep.kleur}`,paddingBottom:6,marginBottom:12}}>
            <span style={{fontSize:16,fontWeight:800,color:actieveGroep.kleur}}>{tx(actieveGroep.titel)} ({tx(actieveItems.length)})</span>
            {actieveGroep.uitleg && <span style={{fontSize:12,color:C.muted}}>{tx(actieveGroep.uitleg)}</span>}
            {zonderDatum > 0 && <span style={{fontSize:12,color:C.muted}}>{txv("{0} zonder datum — direct afvinken, inplannen hoeft niet", zonderDatum)}</span>}
          </div>

          {/* Meldingen / taken filter — alleen als de groep beide bevat */}
          {aantalMeldingen > 0 && aantalTaken > 0 && (
            <div style={{display:"flex",gap:6,marginBottom:14,flexWrap:"wrap"}}>
              {[["alle",txv("Alles ({0})", actieveItems.length)],["melding",txv("📝 Meldingen ({0})", aantalMeldingen)],["taak",txv("🔧 Taken ({0})", aantalTaken)]].map(([v,l])=>(
                <button key={v} onClick={()=>setSoortFilter(v)}
                  style={{background:soortFilter===v?C.blauw:"white",color:soortFilter===v?"white":C.muted,border:`1.5px solid ${soortFilter===v?C.blauw:C.border}`,borderRadius:20,padding:"6px 14px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx(l)}
                </button>
              ))}
            </div>
          )}

          {actieveItems.length === 0 ? (
            <div className="card" style={{textAlign:"center",padding:"36px 20px"}}>
              <div style={{fontSize:32,marginBottom:8}}>✅</div>
              <div style={{color:C.muted,marginBottom:volgendeGroep?14:0}}>{tx("Niets meer in deze lijst")}</div>
              {volgendeGroep && (
                <button onClick={()=>kies(volgendeGroep.key)}
                  style={{background:volgendeGroep.kleur,color:"white",border:"none",borderRadius:8,padding:"9px 18px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx("Door naar")} {tx(volgendeGroep.titel)} ({tx(perGroep[volgendeGroep.key].length)}) →
                </button>
              )}
            </div>
          ) : (<>
            {zichtbareMeldingen.length > 0 && soortFilter === "alle" && zichtbareTaken.length > 0 && (
              <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:8}}>{tx("📝 Meldingen (")}{tx(zichtbareMeldingen.length)})</div>
            )}
            {zichtbareMeldingen.map(m => (
              <MeldingKaartCombined key={"m"+m.id} melding={m} houses={houses} gebruiker={gebruiker}
                isBackoffice={false} isHuismeester={true}
                onUpdate={onUpdateMelding} showToast={showToast} taal={taal}/>
            ))}
            {zichtbareTaken.length > 0 && soortFilter === "alle" && zichtbareMeldingen.length > 0 && (
              <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",margin:"18px 0 8px"}}>{tx("🔧 Taken (")}{tx(zichtbareTaken.length)})</div>
            )}
            {zichtbareTaken.length > 0 && (
              <TakenView taken={zichtbareTaken} houses={houses} gebruiker={gebruiker} onAdd={onAddTaak}
                onUpdate={onUpdateTaak} showToast={showToast} inlineMode verbergKop/>
            )}
          </>)}
        </div>
      )}
    </div>
  );
}

// ─── WONING KAART DAG (uitklapbaar met inline checklist) ─────────────────────
function WoningKaartDag({ huis, kleur, hTaken, hMeldingen, checklistItems, checklists, naam, onUpdateTaak, onUpdateMelding, gekozenDag, weekJaar: weekJaarProp, weekOffset=0 }) {
  const [open, setOpen] = useState(false);
  const [vertrekModalTaak, setVertrekModalTaak] = useState(null);
  const bevestigVertrekWKD = async ({schoon, sleutel, opmerking, bijlages=[]}) => {
    const ei = JSON.stringify({woning_schoon:schoon, sleutel_terug:sleutel, opmerkingen:opmerking, gecontroleerd_op:new Date().toISOString()});
    await onUpdateTaak(vertrekModalTaak.id, {status:"gedaan", afgehandeld_door:naam, afgehandeld_op:new Date().toISOString(), extra_info:ei,
      ...(opmerking ? {notitie:opmerking} : {}), ...(bijlages.length>0 ? {bijlages:JSON.stringify(bijlages)} : {})});
    setVertrekModalTaak(null);
  };
  const [checklistTab, setChecklistTab] = useState("wekelijks");
  const [saving, setSaving] = useState(false);
  const [toonOpmerkingItem, setToonOpmerkingItem] = useState({});
  const [opmerkingItem, setOpmerkingItem] = useState({});

  // Week/jaar — gebruik prop als meegegeven, anders huidige week
  const weekJaar = weekJaarProp || (() => {
    const nu = new Date();
    const d = new Date(nu); d.setHours(0,0,0,0); d.setDate(d.getDate() + 3 - (d.getDay() + 6) % 7);
    const week1 = new Date(d.getFullYear(), 0, 4);
    const weekNr = 1 + Math.round(((d - week1) / 86400000 - 3 + (week1.getDay() + 6) % 7) / 7);
    return `${weekNr}-${d.getFullYear()}`;
  })();

  // Periode keys afleiden uit weekJaar (bijv "21-2026")
  const [wnStr, jaarStr] = weekJaar.split("-");
  const wnNum = parseInt(wnStr) || 1;
  const jaarNum = parseInt(jaarStr) || new Date().getFullYear();
  // 4-wekelijkse periode: week 1-4 = P1, 5-8 = P2, 9-12 = P3 ...
  const periode4W = `4W${Math.ceil(wnNum / 4)}-${jaarNum}`;
  // Kwartaal: week 1-13 = Q1, 14-26 = Q2, 27-39 = Q3, 40-52 = Q4
  const periodeQ  = `Q${Math.ceil(wnNum / 13)}-${jaarNum}`;

  // ─── Items per type ───────────────────────────────────────────────────────
  // SNF-verplichte items (checklist_items.snf_norm gevuld) altijd bovenaan
  const snfEerst = (a, b) => (a.snf_norm ? 0 : 1) - (b.snf_norm ? 0 : 1);
  const weekItems = checklistItems.filter(i => i.type === "wekelijks"   && i.actief).sort(snfEerst);
  const items4W   = checklistItems.filter(i => i.type === "4wekelijks"  && i.actief).sort(snfEerst);
  const itemsQ    = checklistItems.filter(i => i.type === "kwartaal"    && i.actief).sort(snfEerst);

  // ─── Bestaande checklists ─────────────────────────────────────────────────
  const chkWeek = checklists.find(c => c.woning_id === huis.id && c.week_jaar === weekJaar  && c.type === "wekelijks");
  const chk4W   = checklists.find(c => c.woning_id === huis.id && c.week_jaar === periode4W && c.type === "4wekelijks");
  const chkQ    = checklists.find(c => c.woning_id === huis.id && c.week_jaar === periodeQ  && c.type === "kwartaal");

  const afgWeek = chkWeek?.items || [];
  const afg4W   = chk4W?.items   || [];
  const afgQ    = chkQ?.items    || [];
  const opmWeek = chkWeek?.items_opmerkingen || {};
  // Kwartaal = SNF-logboek (norm 3A.1): afwijkingen per item { bevinding, oplossing, opgelost_door, ... }
  const afwQ    = chkQ?.items_opmerkingen || {};
  const openAfwQ = Object.values(afwQ).filter(a => a && typeof a === "object" && a.bevinding && !a.opgelost_op).length;
  const [afwForm, setAfwForm] = useState({});   // { [itemId]: { bevinding, oplossing, opgelost_door } }

  // ─── Klaar-flags ─────────────────────────────────────────────────────────
  const weekKlaar = weekItems.length > 0 && weekItems.every(i => afgWeek.includes(i.id));
  const w4Klaar   = items4W.length  > 0 && items4W.every(i  => afg4W.includes(i.id));
  const qKlaar    = itemsQ.length   > 0 && itemsQ.every(i   => afgQ.includes(i.id));

  // Badge counts voor header
  const openTakenCount  = hTaken.filter(t => t.status === "open").length;
  const openCheckWeek   = weekItems.filter(i => !afgWeek.includes(i.id)).length;
  const allesKlaar      = openTakenCount === 0 && hMeldingen.length === 0 && weekKlaar && w4Klaar && qKlaar && openAfwQ === 0;

  // ─── Toggle helpers ───────────────────────────────────────────────────────
  async function toggleItem(type, periodeKey, bestaand, afgevinkt, itemId) {
    setSaving(true);
    const nieuw = afgevinkt.includes(itemId) ? afgevinkt.filter(i => i !== itemId) : [...afgevinkt, itemId];
    const sleutel = `${huis.id}-${type}-${periodeKey}`;
    if (bestaand) {
      await supabase.from("checklists").update({ items: nieuw, bijgewerkt_door: naam, updated_at: new Date().toISOString() }).eq("id", bestaand.id);
    } else {
      await supabase.from("checklists").insert([{ sleutel, type, week_jaar: periodeKey, woning_id: huis.id, items: nieuw, items_opmerkingen: {}, aangemaakt_door: naam, bijgewerkt_door: naam }]);
    }
    setSaving(false);
  }

  async function slaOpmerkingOp(itemId, tekst) {
    setSaving(true);
    const nieuweOpm = { ...opmWeek, [itemId]: tekst };
    const sleutel = `${huis.id}-wekelijks-${weekJaar}`;
    if (chkWeek) {
      await supabase.from("checklists").update({ items_opmerkingen: nieuweOpm, bijgewerkt_door: naam, updated_at: new Date().toISOString() }).eq("id", chkWeek.id);
    } else {
      await supabase.from("checklists").insert([{ sleutel, type: "wekelijks", week_jaar: weekJaar, woning_id: huis.id, items: [], items_opmerkingen: nieuweOpm, aangemaakt_door: naam, bijgewerkt_door: naam }]);
    }
    setSaving(false);
    setToonOpmerkingItem(p => ({...p, [itemId]: false}));
  }

  // SNF-logboek: afwijking melden (item telt dan als gecontroleerd) of oplossing vastleggen
  async function slaAfwijkingOp(itemId, wijziging) {
    setSaving(true);
    const huidig = (afwQ[itemId] && typeof afwQ[itemId] === "object") ? afwQ[itemId] : {};
    const nieuweAfw = { ...afwQ };
    if (wijziging === null) delete nieuweAfw[itemId]; else nieuweAfw[itemId] = { ...huidig, ...wijziging };
    const nieuwItems = afgQ.includes(itemId) ? afgQ : [...afgQ, itemId];
    const nu = new Date().toISOString();
    if (chkQ) {
      await supabase.from("checklists").update({ items: nieuwItems, items_opmerkingen: nieuweAfw, bijgewerkt_door: naam, updated_at: nu }).eq("id", chkQ.id);
    } else {
      await supabase.from("checklists").insert([{ sleutel: `${huis.id}-kwartaal-${periodeQ}`, type: "kwartaal", week_jaar: periodeQ, woning_id: huis.id, items: nieuwItems, items_opmerkingen: nieuweAfw, aangemaakt_door: naam, bijgewerkt_door: naam }]);
    }
    setSaving(false);
    setAfwForm(p => ({ ...p, [itemId]: undefined }));
  }

  const typeConfig = {
    wekelijks:  { label: "Wekelijks",   icon: "📋", kleur: C.blauw,    items: weekItems, bestaand: chkWeek, afgevinkt: afgWeek, periodeKey: weekJaar,  klaarFlag: weekKlaar,  periodeLabel: txv("Week {0}", wnNum) },
    "4wekelijks":{ label: "4-wekelijks", icon: "📅", kleur: "#7c3aed", items: items4W,   bestaand: chk4W,   afgevinkt: afg4W,  periodeKey: periode4W, klaarFlag: w4Klaar,   periodeLabel: txv("Periode {0} (wk {1}–{2})", Math.ceil(wnNum/4), (Math.ceil(wnNum/4)-1)*4+1, Math.ceil(wnNum/4)*4) },
    kwartaal:   { label: "Kwartaal",    icon: "🏆", kleur: "#f59e0b",  items: itemsQ,   bestaand: chkQ,    afgevinkt: afgQ,   periodeKey: periodeQ,  klaarFlag: qKlaar && openAfwQ === 0, periodeLabel: `Q${Math.ceil(wnNum/13)} ${jaarNum}` },
  };
  const actieveConfig = typeConfig[checklistTab];
  const snfOpen = cfg => cfg.items.filter(i => i.snf_norm && !cfg.afgevinkt.includes(i.id)).length;

  return (
    <>
    {vertrekModalTaak && <VertrekControleModal taak={vertrekModalTaak} onBevestig={bevestigVertrekWKD} onAnnuleer={()=>setVertrekModalTaak(null)}/>}
    <div style={{
      background: allesKlaar ? "#f0fdf4" : "white",
      borderRadius: 10, marginBottom: 8,
      border: `1px solid ${allesKlaar ? "#bbf7d0" : C.border}`,
      borderLeft: `4px solid ${allesKlaar ? C.groen : kleur}`,
      overflow: "hidden",
    }}>
      {/* ─── Header (klikbaar) ─── */}
      <div onClick={() => setOpen(!open)} style={{padding:"12px 14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
        <div style={{flex:1}}>
          <div style={{fontWeight:700,fontSize:13,color:allesKlaar?C.groen:kleur}}>
            📍 {tx(huis.adres)}, {tx(huis.stad)}
          </div>
          <div style={{fontSize:11,color:C.muted,marginTop:3,display:"flex",gap:8,flexWrap:"wrap"}}>
            {openTakenCount > 0 && <span style={{color:"#f59e0b"}}>🔧 {tx(openTakenCount)} {tx("taak")}{openTakenCount>1?tx("en"):""}</span>}
            {hMeldingen.length > 0 && <span style={{color:"#ef4444"}}>⚠️ {tx(hMeldingen.length)} {tx("melding")}{hMeldingen.length>1?tx("en"):""}</span>}
            {weekKlaar  ? <span style={{color:C.groen}}>📋 ✓</span> : openCheckWeek > 0 ? <span style={{color:C.muted}}>📋 {weekItems.length - openCheckWeek}/{tx(weekItems.length)}</span> : null}
            {w4Klaar    ? <span style={{color:C.groen}}>📅 ✓</span> : items4W.length > 0 ? <span style={{color:"#7c3aed"}}>📅 {tx(afg4W.length)}/{tx(items4W.length)}</span> : null}
            {qKlaar     ? <span style={{color:C.groen}}>🏆 ✓</span> : itemsQ.length  > 0 ? <span style={{color:"#f59e0b"}}>🏆 {tx(afgQ.length)}/{tx(itemsQ.length)}</span>  : null}
          </div>
        </div>
        <div style={{display:"flex",alignItems:"center",gap:8}}>
          {allesKlaar && <span style={{fontSize:11,fontWeight:700,color:C.groen}}>{tx("✅ Klaar")}</span>}
          <span style={{color:C.muted,fontSize:14}}>{open?"▲":"▼"}</span>
        </div>
      </div>

      {/* ─── Uitklapbaar ─── */}
      {open && (
        <div style={{borderTop:`1px solid ${C.border}`,padding:"12px 14px"}}>

          {/* Taken */}
          {hTaken.length > 0 && (
            <div style={{marginBottom:14}}>
              <div style={{fontSize:11,fontWeight:700,color:"#f59e0b",letterSpacing:".6px",textTransform:"uppercase",marginBottom:8}}>{tx("🔧 Taken")}</div>
              {[...hTaken].sort((a,b)=>{
                if (a.status !== b.status) return a.status === "open" ? -1 : 1;
                return new Date(a.ingepland_op||a.created_at||0) - new Date(b.ingepland_op||b.created_at||0);
              }).map(t => (
                <div key={t.id} style={{display:"flex",gap:10,padding:"7px 0",borderBottom:`1px solid ${C.border}`,alignItems:"center"}}>
                  <div style={{flex:1}}>
                    <div style={{fontSize:13,fontWeight:600,color:t.status==="gedaan"?C.groen:C.text,textDecoration:t.status==="gedaan"?"line-through":"none"}}>{tx(t.titel)}</div>
                    {t.omschrijving&&<div style={{fontSize:11,color:C.muted,marginTop:1}}>{tx(t.omschrijving)}</div>}
                    {t.status==="gedaan"&&t.afgehandeld_door&&<div style={{fontSize:11,color:C.groen,marginTop:1}}>✓ {tx(t.afgehandeld_door)}</div>}
                    {t.status==="gedaan"&&t.extra_info&&(()=>{try{const ei=JSON.parse(t.extra_info);if(ei.woning_schoon)return(<div style={{fontSize:11,color:"#6b7280",marginTop:2}}>🧹 {ei.woning_schoon==="ja"?tx("Schoon ✅"):ei.woning_schoon==="nee"?tx("Niet schoon ❌"):tx("Gedeeltelijk ⚠️")} {tx("· 🔑 Sleutel:")} {ei.sleutel_terug==="ja"?"✅":"❌"}{ei.opmerkingen?` · "${ei.opmerkingen}"`:""}</div>);}catch(e){}return null;})()}
                  </div>
                  {t.status !== "gedaan" ? (
                    <button onClick={()=>isVertrekTaak(t.titel)?setVertrekModalTaak(t):onUpdateTaak(t.id,{status:"gedaan",afgehandeld_door:naam,afgehandeld_op:new Date().toISOString()})}
                      style={{background:isVertrekTaak(t.titel)?"#7c3aed":C.groen,color:"white",border:"none",borderRadius:6,padding:"5px 12px",fontSize:11,fontWeight:600,cursor:"pointer",fontFamily:"inherit",flexShrink:0}}>
                      {isVertrekTaak(t.titel)?tx("🏠 Controleren"):tx("✓ Gedaan")}
                    </button>
                  ) : (
                    <button onClick={()=>onUpdateTaak(t.id,{status:"open",afgehandeld_door:null,afgehandeld_op:null})}
                      title={tx("Terugzetten naar open")}
                      style={{background:"#fee2e2",color:"#b91c1c",border:"1px solid #fca5a5",borderRadius:6,padding:"5px 10px",fontSize:11,fontWeight:600,cursor:"pointer",fontFamily:"inherit",flexShrink:0}}>
                      {tx("↩ Terugzetten")}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* Meldingen */}
          {hMeldingen.length > 0 && (
            <div style={{marginBottom:14}}>
              <div style={{fontSize:11,fontWeight:700,color:"#ef4444",letterSpacing:".6px",textTransform:"uppercase",marginBottom:8}}>{tx("⚠️ Meldingen")}</div>
              {hMeldingen.map(m=>(
                <div key={m.id} style={{padding:"7px 0",borderBottom:`1px solid ${C.border}`,fontSize:12,display:"flex",alignItems:"flex-start",gap:10}}>
                  <div style={{flex:1}}>
                    <div style={{fontWeight:600,color:C.text}}>{tx(m.medewerker)} — {tx(m.type)}</div>
                    {m.opmerkingen&&<div style={{color:C.muted,marginTop:1}}>{tx(m.opmerkingen)}</div>}
                  </div>
                  {onUpdateMelding && (
                    <button onClick={()=>onUpdateMelding(m.id,"afgehandeld","")}
                      style={{background:C.groen,color:"white",border:"none",borderRadius:6,padding:"5px 10px",fontSize:11,fontWeight:600,cursor:"pointer",fontFamily:"inherit",flexShrink:0}}>
                      {tx("✓ Afhandelen")}
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* ─── Checklist tabs ─── */}
          <div>
            {/* Tab knoppen */}
            <div style={{display:"flex",gap:6,marginBottom:12}}>
              {Object.entries(typeConfig).map(([key, cfg]) => {
                const isActief = checklistTab === key;
                const done = cfg.klaarFlag;
                return (
                  <button key={key} onClick={()=>setChecklistTab(key)}
                    style={{flex:1,background:isActief?cfg.kleur:"white",color:isActief?"white":done?C.groen:C.text,border:`2px solid ${isActief?cfg.kleur:done?"#bbf7d0":C.border}`,borderRadius:8,padding:"7px 8px",fontSize:11,fontWeight:700,cursor:"pointer",fontFamily:"inherit",transition:"all .15s",position:"relative"}}>
                    {tx(cfg.icon)} {tx(cfg.label)}
                    {done && !isActief && <span style={{marginLeft:4,color:C.groen}}>✓</span>}
                    {!done && cfg.items.length > 0 && cfg.afgevinkt.length > 0 && !isActief && (
                      <span style={{marginLeft:4,fontSize:10,opacity:.7}}>{tx(cfg.afgevinkt.length)}/{tx(cfg.items.length)}</span>
                    )}
                    {snfOpen(cfg) > 0 && (
                      <div style={{fontSize:9.5,fontWeight:800,marginTop:2,color:isActief?"white":"#dc2626"}}>{txv("SNF: {0} open", snfOpen(cfg))}</div>
                    )}
                    {key === "kwartaal" && openAfwQ > 0 && (
                      <div style={{fontSize:9.5,fontWeight:800,marginTop:2,color:isActief?"white":"#dc2626"}}>{txv("⚠ {0} afwijking(en) open", openAfwQ)}</div>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Periode label */}
            <div style={{fontSize:11,color:C.muted,marginBottom:10,display:"flex",alignItems:"center",gap:6}}>
              <span>{tx(actieveConfig.periodeLabel)}</span>
              {saving && <span>⏳</span>}
              {actieveConfig.klaarFlag && <span style={{color:C.groen,fontWeight:700}}>{tx("✓ Alles afgerond voor deze periode")}</span>}
            </div>
            {checklistTab === "kwartaal" && !actieveConfig.klaarFlag && (
              <div style={{background:"#fef2f2",border:"1px solid #fecaca",borderRadius:8,padding:"8px 10px",fontSize:11.5,color:"#7f1d1d",marginBottom:10,lineHeight:1.45}}>
                {tx("🧯 Dit is het SNF-logboek: verplicht 1× per kwartaal. Klopt iets niet? Klik ⚠ en schrijf op wat je ziet. Is het opgelost? Vul in wat er gedaan is en door wie.")}
              </div>
            )}

            {/* Items */}
            {actieveConfig.klaarFlag ? (
              <div style={{background:"#f0fdf4",borderRadius:8,padding:"12px 14px",fontSize:13,color:C.groen,fontWeight:600,textAlign:"center"}}>
                {tx("✅ Alle")} {tx(actieveConfig.label).toLowerCase()} {tx("items zijn afgevinkt voor")} {tx(actieveConfig.periodeLabel)}.<br/>
                <span style={{fontSize:11,fontWeight:400,color:C.muted}}>{tx("Verschijnt weer bij de volgende periode.")}</span>
              </div>
            ) : actieveConfig.items.length === 0 ? (
              <div style={{background:C.bg,borderRadius:8,padding:"12px 14px",fontSize:13,color:C.muted,textAlign:"center"}}>
                {tx("Nog geen items voor")} <strong>{tx(actieveConfig.label)}</strong>.<br/>
                <span style={{fontSize:12}}>{tx("Voeg toe via")} <strong>{tx("⚙️ Beheer → Checklists")}</strong></span>
              </div>
            ) : (
              <div>
                {actieveConfig.items.map(item => {
                  const gedaan = actieveConfig.afgevinkt.includes(item.id);
                  const opmerking = checklistTab === "wekelijks" ? (opmWeek[item.id] || "") : "";
                  const toonOpm = toonOpmerkingItem[item.id];
                  return (
                    <div key={item.id} style={{borderBottom:`1px solid ${C.border}`}}>
                      <div style={{display:"flex",gap:10,padding:"9px 0",alignItems:"flex-start"}}>
                        <div onClick={() => toggleItem(checklistTab, actieveConfig.periodeKey, actieveConfig.bestaand, actieveConfig.afgevinkt, item.id)}
                          style={{width:22,height:22,borderRadius:5,border:`2px solid ${gedaan?actieveConfig.kleur:C.border}`,background:gedaan?actieveConfig.kleur:"white",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,marginTop:1,cursor:"pointer",transition:"all .15s"}}>
                          {gedaan&&<span style={{color:"white",fontSize:12,fontWeight:700}}>✓</span>}
                        </div>
                        <div style={{flex:1}}>
                          <span onClick={() => toggleItem(checklistTab, actieveConfig.periodeKey, actieveConfig.bestaand, actieveConfig.afgevinkt, item.id)}
                            style={{fontSize:13,color:gedaan?actieveConfig.kleur:C.text,textDecoration:gedaan?"line-through":"none",lineHeight:1.4,cursor:"pointer"}}>
                            {dbTekst(item)}
                          </span>
                          {item.snf_norm && <span title={tx("Verplicht volgens de SNF-norm")} style={{marginLeft:6,fontSize:9.5,fontWeight:800,padding:"1px 6px",borderRadius:20,background:"#fee2e2",color:"#b91c1c",border:"1px solid #fca5a5",whiteSpace:"nowrap"}}>SNF {item.snf_norm}</span>}
                          {opmerking && !toonOpm && <div style={{fontSize:11,color:C.blauw,marginTop:2,fontStyle:"italic"}}>💬 {tx(opmerking)}</div>}
                          {checklistTab === "kwartaal" && (() => {
                            const afw = (afwQ[item.id] && typeof afwQ[item.id] === "object") ? afwQ[item.id] : null;
                            const f = afwForm[item.id];
                            if (f) return (
                              <div style={{marginTop:6,display:"flex",flexDirection:"column",gap:5}}>
                                {!afw && <input value={f.bevinding||""} onChange={e=>setAfwForm(p=>({...p,[item.id]:{...f,bevinding:e.target.value}}))} autoFocus
                                  placeholder={tx("Wat is er niet in orde? (verplicht)")} style={{border:"1.5px solid #f59e0b",borderRadius:7,padding:"6px 9px",fontSize:12,fontFamily:"inherit"}}/>}
                                {afw && <>
                                  <input value={f.oplossing||""} onChange={e=>setAfwForm(p=>({...p,[item.id]:{...f,oplossing:e.target.value}}))} autoFocus
                                    placeholder={tx("Wat is er gedaan om het op te lossen? (verplicht)")} style={{border:`1.5px solid ${C.groen}`,borderRadius:7,padding:"6px 9px",fontSize:12,fontFamily:"inherit"}}/>
                                  <input value={f.opgelost_door||""} onChange={e=>setAfwForm(p=>({...p,[item.id]:{...f,opgelost_door:e.target.value}}))}
                                    placeholder={tx("Opgelost door (naam of bedrijf)")} style={{border:`1px solid ${C.border}`,borderRadius:7,padding:"6px 9px",fontSize:12,fontFamily:"inherit"}}/>
                                </>}
                                <div style={{display:"flex",gap:6}}>
                                  <button disabled={saving} onClick={()=>{
                                      if (!afw) { if (!(f.bevinding||"").trim()) return; slaAfwijkingOp(item.id, { bevinding: f.bevinding.trim(), gemeld_door: naam, gemeld_op: new Date().toISOString() }); }
                                      else { if (!(f.oplossing||"").trim() || !(f.opgelost_door||"").trim()) return; slaAfwijkingOp(item.id, { oplossing: f.oplossing.trim(), opgelost_door: f.opgelost_door.trim(), opgelost_op: new Date().toISOString(), vastgelegd_door: naam }); }
                                    }}
                                    style={{background:afw?C.groen:"#f59e0b",color:"white",border:"none",borderRadius:6,padding:"5px 12px",fontSize:11,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>{tx("✓ Opslaan")}</button>
                                  <button onClick={()=>setAfwForm(p=>({...p,[item.id]:undefined}))}
                                    style={{background:"white",border:`1px solid ${C.border}`,color:C.muted,borderRadius:6,padding:"5px 10px",fontSize:11,cursor:"pointer",fontFamily:"inherit"}}>{tx("Annuleren")}</button>
                                </div>
                              </div>
                            );
                            if (!afw) return null;
                            return (
                              <div style={{marginTop:4,fontSize:11.5,lineHeight:1.45}}>
                                <div style={{color:"#b45309"}}>⚠ {afw.bevinding} <span style={{color:C.muted}}>— {afw.gemeld_door}, {afw.gemeld_op ? new Date(afw.gemeld_op).toLocaleDateString("nl-NL") : ""}</span></div>
                                {afw.opgelost_op
                                  ? <div style={{color:C.groen}}>✓ {afw.oplossing} <span style={{color:C.muted}}>— {afw.opgelost_door}, {new Date(afw.opgelost_op).toLocaleDateString("nl-NL")}</span></div>
                                  : <button onClick={()=>setAfwForm(p=>({...p,[item.id]:{oplossing:"",opgelost_door:naam}}))}
                                      style={{marginTop:3,background:C.groen,color:"white",border:"none",borderRadius:6,padding:"4px 10px",fontSize:11,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>{tx("✓ Oplossing invullen")}</button>}
                              </div>
                            );
                          })()}
                        </div>
                        {checklistTab === "kwartaal" && !afwForm[item.id] && !(afwQ[item.id] && typeof afwQ[item.id] === "object") && (
                          <button onClick={()=>setAfwForm(p=>({...p,[item.id]:{bevinding:""}}))} title={tx("Afwijking melden")}
                            style={{background:"none",border:"none",color:"#f59e0b",fontSize:15,cursor:"pointer",padding:"2px 6px",flexShrink:0}}>⚠</button>
                        )}
                        {checklistTab === "wekelijks" && (
                          <button onClick={()=>{ setToonOpmerkingItem(p=>({...p,[item.id]:!p[item.id]})); setOpmerkingItem(p=>({...p,[item.id]:opmerking})); }}
                            style={{background:"none",border:"none",color:opmerking?C.blauw:C.muted,fontSize:14,cursor:"pointer",padding:"2px 6px",flexShrink:0}}>💬</button>
                        )}
                      </div>
                      {checklistTab === "wekelijks" && toonOpm && (
                        <div style={{paddingBottom:8,paddingLeft:32}}>
                          <input value={opmerkingItem[item.id]||""} onChange={e=>setOpmerkingItem(p=>({...p,[item.id]:e.target.value}))}
                            placeholder={`${tx("Opmerking bij")} "${dbTekst(item).slice(0,30)}..."`} autoFocus
                            style={{width:"100%",background:"white",border:`1.5px solid ${C.blauw}`,borderRadius:8,color:C.text,padding:"6px 10px",fontSize:12,outline:"none",fontFamily:"inherit",boxSizing:"border-box",marginBottom:6}}/>
                          <div style={{display:"flex",gap:6}}>
                            <button onClick={()=>slaOpmerkingOp(item.id, opmerkingItem[item.id]||"")}
                              style={{background:C.blauw,color:"white",border:"none",borderRadius:6,padding:"5px 12px",fontSize:11,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>{tx("✓ Opslaan")}</button>
                            {opmerking&&<button onClick={()=>slaOpmerkingOp(item.id,"")}
                              style={{background:"white",border:"1px solid #fecaca",color:"#ef4444",borderRadius:6,padding:"5px 10px",fontSize:11,cursor:"pointer",fontFamily:"inherit"}}>🗑</button>}
                            <button onClick={()=>setToonOpmerkingItem(p=>({...p,[item.id]:false}))}
                              style={{background:"white",border:`1px solid ${C.border}`,color:C.muted,borderRadius:6,padding:"5px 10px",fontSize:11,cursor:"pointer",fontFamily:"inherit"}}>{tx("Annuleren")}</button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
    </>
  );
}

// ─── GECOMBINEERDE TAKEN & MELDINGEN VIEW ────────────────────────────────────

// ─── KLEDING UITGIFTE IN TAKEN & MELDINGEN ────────────────────────────────────
function KledingUitgifteTabInTaken({ gebruiker, showToast }) {
  const [voorraad, setVoorraad] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    supabase.from("kleding_voorraad").select("*").order("type").order("maat")
      .then(({data}) => { setVoorraad(data||[]); setLoading(false); });
  }, []);

  async function registreerUitgifte(vestiging, type, maat, aantal, opmerking, medewerkerNaam, actie="uitgifte") {
    const item = voorraad.find(v=>v.vestiging===vestiging&&v.type===type&&v.maat===maat);
    if (!item) { showToast(tx("Artikel niet gevonden"),"err"); return false; }
    if (actie==="uitgifte" && item.aantal < aantal) {
      showToast(txv("Onvoldoende voorraad — nog {0} beschikbaar", item.aantal),"err"); return false;
    }
    const nieuwAantal = actie==="uitgifte" ? item.aantal - aantal : item.aantal + aantal;
    const { error } = await supabase.from("kleding_voorraad")
      .update({ aantal: nieuwAantal, updated_at: new Date().toISOString() }).eq("id", item.id);
    if (error) { showToast(tx("Fout bij opslaan"),"err"); return false; }
    await supabase.from("kleding_transacties").insert([{
      vestiging, type, maat, aantal, actie,
      medewerker: medewerkerNaam || gebruiker.naam,
      opmerking: opmerking ? `${opmerking} (door: ${gebruiker.naam})` : `Ingevoerd door: ${gebruiker.naam}`
    }]);
    setVoorraad(prev => prev.map(v => v.id===item.id ? {...v, aantal: nieuwAantal} : v));
    const msg = actie==="uitgifte"
      ? txv("✓ {0}x {1} {2} uitgegeven aan {3}", aantal, type, maat, medewerkerNaam||gebruiker.naam)
      : txv("✓ {0}x {1} {2} ingenomen van {3}", aantal, type, maat, medewerkerNaam||gebruiker.naam);
    showToast(msg);
    return true;
  }

  if (loading) return <div style={{padding:40,textAlign:"center",color:"#6b7a8d"}}>{tx("Voorraad laden...")}</div>;

  return <KledingUitgifteInline voorraad={voorraad} gebruiker={gebruiker} onSubmit={registreerUitgifte} showToast={showToast}/>;
}



// ─── FIETS TAB INLINE (in Taken & Meldingen) ──────────────────────────────────
function FietsTabInTaken({ gebruiker, showToast, onAddTaak }) {
  const [locatie, setLocatie] = useState("");
  const [naam, setNaam] = useState("");
  const [datum, setDatum] = useState(new Date().toISOString().slice(0,10));
  const [opmerking, setOpmerking] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit() {
    if (!locatie) { showToast(tx("Selecteer een locatie"),"err"); return; }
    const naamFout = naamProbleem(naam);
    if (naamFout) { showToast(naamFout,"err"); return; }
    const naamSchoon = normaliseerNaam(naam);
    if (!datum) { showToast(tx("Vul een datum in"),"err"); return; }
    setSaving(true);
    await onAddTaak({
      titel: `Fiets aanvragen — ${naamSchoon} (${locatie})`,
      omschrijving: `Fiets nodig voor ${naamSchoon} in ${locatie} vanaf ${datum}.${opmerking ? " Opmerking: " + opmerking : ""}`,
      prioriteit: "middel",
      voor_rol: "backoffice",
      status: "open",
      aangemaakt_door: gebruiker.naam,
    });
    showToast(txv("✓ Fietsaanvraag ingediend voor {0}", naamSchoon));
    setSaving(false);
    setLocatie(""); setNaam(""); setDatum(new Date().toISOString().slice(0,10)); setOpmerking("");
  }

  const inp = {width:"100%",border:`1.5px solid ${C.border}`,borderRadius:8,padding:"10px 14px",fontSize:14,fontFamily:"inherit",color:C.text,background:"white",outline:"none",boxSizing:"border-box"};

  return (
    <div style={{maxWidth:520}}>
      <div style={{background:"white",border:`1px solid ${C.border}`,borderRadius:14,padding:24}}>
        <h3 style={{fontSize:15,fontWeight:800,color:C.blauw,marginBottom:4}}>{tx("🚲 Fiets aanvragen")}</h3>
        <p style={{fontSize:13,color:C.muted,marginBottom:20}}>{tx("Vraag een fiets aan voor een medewerker.")}</p>

        {/* Locatie */}
        <div style={{marginBottom:14}}>
          <label style={{fontSize:11,fontWeight:600,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:8,display:"block"}}>{tx("Locatie *")}</label>
          <div style={{display:"flex",gap:8}}>
            {["Enschede","Ommen","Lichtenvoorde"].map(l=>(
              <button key={l} onClick={()=>setLocatie(l)}
                style={{flex:1,padding:"10px 6px",border:`2px solid ${locatie===l?C.blauw:C.border}`,borderRadius:8,
                  background:locatie===l?C.blauw+"12":"white",color:locatie===l?C.blauw:C.muted,
                  fontWeight:700,fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>
                {tx(l)}
              </button>
            ))}
          </div>
        </div>

        {/* Naam medewerker */}
        <div style={{marginBottom:14}}>
          <label style={{fontSize:11,fontWeight:600,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:6,display:"block"}}>{tx("Naam medewerker *")}</label>
          <MedewerkerKiezer value={naam} onChange={setNaam} placeholder={tx("Voor- en achternaam (typ om te zoeken)")}/>
        </div>

        {/* Datum */}
        <div style={{marginBottom:14}}>
          <label style={{fontSize:11,fontWeight:600,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:6,display:"block"}}>{tx("Datum nodig *")}</label>
          <WeekDatePicker value={datum} onChange={v=>setDatum(v)} style={inp}/>
        </div>

        {/* Opmerking */}
        <div style={{marginBottom:20}}>
          <label style={{fontSize:11,fontWeight:600,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:6,display:"block"}}>{tx("Opmerking (optioneel)")}</label>
          <input value={opmerking} onChange={e=>setOpmerking(e.target.value)} placeholder={tx("Bijv. voorkeur voor bepaald type fiets")} style={inp}/>
        </div>

        <button onClick={submit} disabled={saving||!locatie||!naam.trim()||!datum}
          style={{background:(locatie&&naam.trim()&&datum)?C.blauw:"#d1dbe8",color:"white",border:"none",
            borderRadius:8,padding:"12px",fontSize:14,fontWeight:700,
            cursor:(locatie&&naam.trim()&&datum)&&!saving?"pointer":"not-allowed",fontFamily:"inherit",width:"100%"}}>
          {saving?tx("⏳ Bezig..."):tx("🚲 Fietsaanvraag indienen")}
        </button>
      </div>
    </div>
  );
}

// ─── RESERVERING ANNULEREN ────────────────────────────────────────────────────
function ReserveringAnnuleren({ houses, meldingen, gebruiker, onUpdateWoning, onUpdateMelding, showToast, onTerug }) {
  const [bezig, setBezig] = useState(null);

  // Verzamel alle gereserveerde kamers — met koppeling naar de melding die de reservering veroorzaakte
  const reserveringen = [];
  houses.forEach(huis => {
    (huis.kamers||[]).forEach(kamer => {
      if (kamer.status === "Gereserveerd") {
        // Zoek bijbehorende open melding: kan een "reservering" zijn, óf de naar-kamer van een
        // lopende "verhuizing" (bij verhuizing krijgt de nieuwe kamer ook status "Gereserveerd").
        const melding = meldingen.find(m =>
          (m.status === "open" || m.status === "in_behandeling") &&
          m.woning_id === huis.id && m.kamer === kamer.k &&
          (m.type === "reservering" || m.type === "verhuizing")
        );
        // BUGFIX: verhuizingen NIET hier laten annuleren. Dit was de oorzaak van medewerkers die
        // volledig uit het systeem verdwenen: de kamer werd leeggemaakt, maar de verhuizing-melding
        // en de bijbehorende taken bleven onaangeroerd "open" staan — nergens meer zichtbaar.
        // Verhuizingen horen alleen via het tabblad Meldingen afgehandeld of geannuleerd te worden.
        if (melding?.type === "verhuizing") return;
        reserveringen.push({ huis, kamer, melding });
      }
    });
  });

  async function annuleer({ huis, kamer, melding }) {
    setBezig(huis.id + "-" + kamer.k);
    // 1. Zet kamerstatus terug naar Beschikbaar
    const nieuweKamers = huis.kamers.map(k =>
      k.k === kamer.k ? { ...k, status: "Beschikbaar", naam: "", bedrijf: "" } : k
    );
    // BUGFIX: geef de oude woning-snapshot mee, zodat deze wijziging — net als elke andere
    // kamer-bewerking — zichtbaar gelogd wordt in het activiteiten-overzicht. Voorheen gebeurde
    // dit hier niet, waardoor een annulering via dit scherm volledig onopgemerkt bleef.
    const ok = await onUpdateWoning(huis.id, { kamers: nieuweKamers }, huis);
    if (!ok) { setBezig(null); return; }

    // 2. Sluit bijbehorende melding af indien aanwezig
    if (melding) {
      await onUpdateMelding(melding.id, "geannuleerd", gebruiker.naam, "Reservering geannuleerd");
    }

    showToast(txv("✓ Reservering van {0} in K{1} geannuleerd", kamer.naam||"?", kamer.k));
    setBezig(null);
  }

  return (
    <div style={{maxWidth:680}}>
      <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:20}}>
        <button onClick={onTerug}
          style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,padding:"7px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit",color:C.muted}}>
          {tx("← Terug")}
        </button>
        <h3 style={{fontSize:16,fontWeight:800,color:C.blauw,margin:0}}>{tx("📅 Reservering annuleren")}</h3>
      </div>

      {reserveringen.length === 0 ? (
        <div style={{textAlign:"center",padding:60,color:C.muted}}>
          <div style={{fontSize:40,marginBottom:12}}>📅</div>
          <div style={{fontWeight:700,fontSize:15}}>{tx("Geen reserveringen gevonden")}</div>
          <div style={{fontSize:13,marginTop:6}}>{tx("Er zijn momenteel geen gereserveerde kamers.")}</div>
        </div>
      ) : (
        <div style={{display:"grid",gap:12}}>
          {reserveringen.map(({huis, kamer, melding}) => {
            const key = huis.id + "-" + kamer.k;
            const isBezig = bezig === key;
            return (
              <div key={key} style={{background:"white",border:"1.5px solid #fde68a",borderLeft:"4px solid #f59e0b",borderRadius:12,padding:20,display:"flex",alignItems:"center",gap:16,flexWrap:"wrap"}}>
                <div style={{flex:1,minWidth:200}}>
                  <div style={{fontWeight:800,fontSize:14,color:C.text,marginBottom:4}}>
                    {tx(huis.adres)}, {tx(huis.stad)} {tx("— Kamer")} {tx(kamer.k)}
                  </div>
                  <div style={{fontSize:13,color:C.muted}}>
                    👤 {kamer.naam || tx("Naam onbekend")}
                    {kamer.bedrijf && <span> · {tx(kamer.bedrijf)}</span>}
                  </div>
                  {melding?.datum && (
                    <div style={{fontSize:12,color:"#b45309",marginTop:4}}>
                      {tx("📅 Geplande aankomst:")} {new Date(melding.datum).toLocaleDateString("nl-NL")}
                    </div>
                  )}
                </div>
                <button
                  onClick={()=>annuleer({huis,kamer,melding})}
                  disabled={!!bezig}
                  style={{background:isBezig?"#fde68a":"#fef3c7",color:"#92400e",border:"2px solid #f59e0b",
                    borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,
                    cursor:bezig?"not-allowed":"pointer",fontFamily:"inherit",whiteSpace:"nowrap"}}>
                  {isBezig ? tx("⏳ Bezig...") : tx("✕ Annuleer reservering")}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}


// ─── AANKOMST ANNULEREN ───────────────────────────────────────────────────────
// Voor situaties waarin een aankomst ten onrechte is bevestigd/verwerkt (bijv.
// iemand is nooit daadwerkelijk komen wonen, of vertrekt weer voordat de aankomst-
// administratie was afgerond — zie Ciszek/Rogalsk, Am Busch 43-5, 06/07-08-2026).
// Annuleert in 1 actie: de aankomstmelding, een eventueel gekoppeld borgplan (+
// openstaande termijnen) en nog openstaande aankomst-taken. Kamerstatus wordt
// teruggezet naar Beschikbaar als de kamer nog op naam van deze medewerker staat.
function AankomstAnnuleren({ houses, meldingen, taken, gebruiker, showToast, onTerug }) {
  const [zoek, setZoek] = useState("");
  const [bezig, setBezig] = useState(null);
  const [redenModal, setRedenModal] = useState(null); // melding waarvoor annuleer-bevestiging open staat
  const [reden, setReden] = useState("");

  const kandidaten = meldingen
    .filter(m => m.type === "aankomst" && m.status !== "geannuleerd")
    .filter(m => !zoek.trim() || m.medewerker?.toLowerCase().includes(zoek.toLowerCase()))
    .sort((a,b) => new Date(b.created_at||0) - new Date(a.created_at||0))
    .slice(0, 100);

  function openBevestiging(melding) {
    setReden("");
    setRedenModal(melding);
  }

  async function bevestigAnnuleren() {
    const melding = redenModal;
    if (!melding) return;
    if (!reden.trim()) { alert(tx("Vul een korte reden in (bijv. 'nooit in de woning geweest').")); return; }
    setBezig(melding.id);
    setRedenModal(null);

    const huis = houses.find(h => h.id === melding.woning_id);
    const datumNu = new Date().toLocaleDateString("nl-NL");
    let borgGeannuleerd = null;
    let aantalTakenGesloten = 0;

    // 1. Gekoppeld actief borgplan zoeken en annuleren
    const { data: planData } = await supabase.from("borg_plannen")
      .select("*").eq("naam_medewerker", melding.medewerker).eq("status", "actief")
      .eq("woning_id", melding.woning_id).eq("kamer", melding.kamer)
      .order("created_at", { ascending: false }).limit(1);
    const plan = planData?.[0];
    if (plan) {
      await supabase.from("borg_plannen").update({
        status: "geannuleerd",
        opmerkingen: `${plan.opmerkingen ? plan.opmerkingen + " | " : ""}[Geannuleerd door ${gebruiker.naam} op ${datumNu}] ${reden.trim()}`,
      }).eq("id", plan.id);
      await supabase.from("borg_termijnen").update({ status: "geannuleerd" }).eq("plan_id", plan.id).eq("status", "open");
      await supabase.from("activiteiten").insert([{
        type: "borg_geannuleerd",
        omschrijving: `Borgplan geannuleerd: ${plan.naam_medewerker} — €${plan.totaal_borg} (${reden.trim()})`,
        gedaan_door: gebruiker.naam,
        extra: { borg_plan_id: plan.id, naam: plan.naam_medewerker, bedrag: plan.totaal_borg },
      }]);
      borgGeannuleerd = plan;
    }

    // 2. Openstaande, aan deze melding gekoppelde taken afsluiten
    const { data: openTaken } = await supabase.from("taken")
      .select("id").eq("melding_id", melding.id).neq("status", "gedaan");
    if (openTaken && openTaken.length > 0) {
      await supabase.from("taken").update({
        status: "gedaan",
        afgehandeld_door: "Automatisch (annulering reservering)",
        afgehandeld_op: new Date().toISOString(),
        notitie: `Automatisch afgesloten — annulering reservering: ${melding.medewerker} komt niet meer. Geannuleerd door ${gebruiker.naam}: ${reden.trim()}`,
      }).in("id", openTaken.map(t => t.id));
      aantalTakenGesloten = openTaken.length;
    }

    // 3. Kamerstatus terugzetten als kamer nog op naam van deze medewerker staat
    if (huis && melding.kamer) {
      const kamer = huis.kamers.find(k => k.k === melding.kamer);
      if (kamer && kamer.naam === melding.medewerker && (kamer.status === "Bezet" || kamer.status === "Gereserveerd")) {
        await patchKamer(huis.id, { [melding.kamer]: { status: "Beschikbaar", naam: "", bedrijf: "" } });
      }
    }

    // 4. Aankomstmelding zelf annuleren
    await supabase.from("meldingen").update({
      status: "geannuleerd",
      afgehandeld_door: gebruiker.naam,
      afgehandeld_op: new Date().toISOString(),
      notitie: `Aankomst geannuleerd: ${reden.trim()}`,
    }).eq("id", melding.id);

    const delen = [`melding`];
    if (borgGeannuleerd) delen.push(`borgplan €${borgGeannuleerd.totaal_borg}`);
    if (aantalTakenGesloten > 0) delen.push(`${aantalTakenGesloten} taak/taken`);
    showToast(txv("✓ Aankomst van {0} geannuleerd ({1})", melding.medewerker, delen.join(" · ")));
    setBezig(null);
  }

  return (
    <div style={{maxWidth:720}}>
      <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:20}}>
        <button onClick={onTerug}
          style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,padding:"7px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit",color:C.muted}}>
          {tx("← Terug")}
        </button>
        <h3 style={{fontSize:16,fontWeight:800,color:C.blauw,margin:0}}>{tx("✕ Aankomst annuleren")}</h3>
      </div>
      <div style={{fontSize:12,color:C.muted,marginBottom:16}}>
        {tx("Voor aankomsten die ten onrechte zijn ingediend of bevestigd — bijv. iemand die uiteindelijk niet is komen wonen. Annuleert de melding, een eventueel gekoppeld borgplan (incl. openstaande termijnen) en nog openstaande aankomst-taken in één keer.")}
      </div>
      <input value={zoek} onChange={e=>setZoek(e.target.value)} placeholder={tx("🔍 Zoek op naam")}
        style={{width:"100%",boxSizing:"border-box",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"9px 14px",fontSize:13,outline:"none",fontFamily:"inherit",marginBottom:16}}/>

      {kandidaten.length === 0 ? (
        <div style={{textAlign:"center",padding:60,color:C.muted}}>
          <div style={{fontSize:40,marginBottom:12}}>✕</div>
          <div style={{fontWeight:700,fontSize:15}}>{tx("Geen aankomsten gevonden")}</div>
        </div>
      ) : (
        <div style={{display:"grid",gap:12}}>
          {kandidaten.map(m => {
            const huis = houses.find(h => h.id === m.woning_id);
            const isBezig = bezig === m.id;
            const openTakenCount = taken.filter(t => t.melding_id === m.id && t.status !== "gedaan").length;
            return (
              <div key={m.id} style={{background:"white",border:"1.5px solid #fecaca",borderLeft:"4px solid #ef4444",borderRadius:12,padding:20,display:"flex",alignItems:"center",gap:16,flexWrap:"wrap"}}>
                <div style={{flex:1,minWidth:200}}>
                  <div style={{fontWeight:800,fontSize:14,color:C.text,marginBottom:4}}>
                    {tx(m.medewerker)}
                  </div>
                  <div style={{fontSize:13,color:C.muted}}>
                    {huis ? `${huis.adres}, ${huis.stad}` : "—"}{m.kamer ? txv(" — Kamer {0}", m.kamer) : ""}
                  </div>
                  <div style={{fontSize:12,color:"#b45309",marginTop:4}}>
                    {tx("📅 Aankomst:")} {m.datum ? new Date(m.datum).toLocaleDateString("nl-NL") : "—"}
                    {" · "}{tx("Status:")} {tx(m.status)}
                    {openTakenCount > 0 ? txv(" · {0} open taak/taken", openTakenCount) : ""}
                  </div>
                </div>
                <button
                  onClick={() => openBevestiging(m)}
                  disabled={!!bezig}
                  style={{background:isBezig?"#fecaca":"#fee2e2",color:"#991b1b",border:"2px solid #ef4444",
                    borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,
                    cursor:bezig?"not-allowed":"pointer",fontFamily:"inherit",whiteSpace:"nowrap"}}>
                  {isBezig ? tx("⏳ Bezig...") : tx("✕ Annuleer aankomst")}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {redenModal && (
        <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.4)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:1000,padding:20}}
          onClick={() => setRedenModal(null)}>
          <div style={{background:"white",borderRadius:12,padding:24,maxWidth:440,width:"100%"}} onClick={e=>e.stopPropagation()}>
            <h4 style={{margin:"0 0 8px",fontSize:15,fontWeight:800,color:C.text}}>
              {tx("Aankomst van")} {tx(redenModal.medewerker)} {tx("annuleren?")}
            </h4>
            <div style={{fontSize:13,color:C.muted,marginBottom:14}}>
              {tx("Dit sluit de melding, een eventueel gekoppeld actief borgplan én nog openstaande aankomst-taken af. Dit kan niet ongedaan worden gemaakt via de app — geef daarom een korte reden op voor de audit trail.")}
            </div>
            <textarea value={reden} onChange={e=>setReden(e.target.value)} rows={3} autoFocus
              placeholder={tx("Bijv. 'nooit in de woning geweest, aankomst ten onrechte bevestigd'")}
              style={{width:"100%",boxSizing:"border-box",border:`1.5px solid ${C.border}`,borderRadius:8,padding:10,fontSize:13,fontFamily:"inherit",resize:"vertical",marginBottom:14}}/>
            <div style={{display:"flex",gap:10,justifyContent:"flex-end"}}>
              <button onClick={()=>setRedenModal(null)}
                style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,padding:"9px 16px",fontSize:13,cursor:"pointer",fontFamily:"inherit",color:C.muted}}>
                {tx("Annuleer")}
              </button>
              <button onClick={bevestigAnnuleren} disabled={!reden.trim()}
                style={{background:reden.trim()?"#ef4444":"#fecaca",color:"white",border:"none",borderRadius:8,padding:"9px 16px",fontSize:13,fontWeight:700,cursor:reden.trim()?"pointer":"not-allowed",fontFamily:"inherit"}}>
                {tx("✕ Ja, annuleren")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function VertrekOverzicht({ houses, meldingen, taken, onTerug }) {
  const [zoek, setZoek] = useState("");

  const aankondigingen = meldingen
    .filter(m => m.type === "vertrek_aankondiging")
    .filter(m => !zoek.trim() || m.medewerker?.toLowerCase().includes(zoek.toLowerCase()))
    .sort((a,b) => {
      // Nog niet verwerkte vertrekken bovenaan, daarna op (verwachte) datum
      if ((a.status==="open") !== (b.status==="open")) return a.status==="open" ? -1 : 1;
      return (a.datum||"").localeCompare(b.datum||"");
    })
    .slice(0, 150);

  return (
    <div style={{maxWidth:760}}>
      <div style={{display:"flex",alignItems:"center",gap:12,marginBottom:20}}>
        <button onClick={onTerug}
          style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,padding:"7px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit",color:C.muted}}>
          {tx("← Terug")}
        </button>
        <h3 style={{fontSize:16,fontWeight:800,color:C.blauw,margin:0}}>{tx("📢 Vertrekoverzicht")}</h3>
      </div>
      <div style={{fontSize:12,color:C.muted,marginBottom:16}}>
        {tx("Alle aangekondigde vertrekken — met of het daadwerkelijke vertrek (kamer gecontroleerd op sleutel/schoon en op Beschikbaar gezet) al is verwerkt, of nog moet gebeuren.")}
      </div>
      <input value={zoek} onChange={e=>setZoek(e.target.value)} placeholder={tx("🔍 Zoek op naam")}
        style={{width:"100%",boxSizing:"border-box",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"9px 14px",fontSize:13,outline:"none",fontFamily:"inherit",marginBottom:16}}/>

      {aankondigingen.length === 0 ? (
        <div style={{textAlign:"center",padding:60,color:C.muted}}>
          <div style={{fontSize:40,marginBottom:12}}>📢</div>
          <div style={{fontWeight:700,fontSize:15}}>{tx("Geen aangekondigde vertrekken gevonden")}</div>
        </div>
      ) : (
        <div style={{display:"grid",gap:10}}>
          {aankondigingen.map(m => {
            const huis = houses.find(h => h.id === m.woning_id);
            const isOpen = m.status === "open";
            const inplanTaak = taken.find(t => t.melding_id === m.id);
            return (
              <div key={m.id} style={{background:"white",border:`1.5px solid ${isOpen?"#fcd34d":"#bbf7d0"}`,borderLeft:`4px solid ${isOpen?"#f59e0b":C.groen}`,borderRadius:12,padding:16,display:"flex",justifyContent:"space-between",alignItems:"center",gap:14,flexWrap:"wrap"}}>
                <div style={{flex:1,minWidth:200}}>
                  <div style={{fontWeight:800,fontSize:14,color:C.text,marginBottom:4}}>{tx(m.medewerker)}</div>
                  <div style={{fontSize:13,color:C.muted}}>{huis ? `${huis.adres}, ${huis.stad}` : "—"}{m.kamer ? txv(" — Kamer {0}", m.kamer) : ""}</div>
                  <div style={{fontSize:12,color:C.muted,marginTop:4}}>{tx("📅 Verwacht vertrek:")} {m.datum ? new Date(m.datum).toLocaleDateString("nl-NL") : "—"} {tx("· Aangemeld door:")} {m.ingediend_door||"—"}</div>
                </div>
                <div style={{textAlign:"right"}}>
                  {isOpen ? (
                    <span className="badge" style={{background:"#fef3c7",color:"#b45309",fontWeight:700}}>
                      {tx("⏳ Nog niet verwerkt")}{inplanTaak && inplanTaak.status!=="gedaan" ? tx(" · inplan-taak nog open") : ""}
                    </span>
                  ) : (
                    <span className="badge" style={{background:"#f0fdf4",color:C.groen,fontWeight:700}}>
                      {tx("✅ Verwerkt")}{m.afgehandeld_op?txv(" op {0}", new Date(m.afgehandeld_op).toLocaleDateString("nl-NL")):""}{m.afgehandeld_door?txv(" door {0}", m.afgehandeld_door):""}
                    </span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function TakenMeldingenView({ taken, meldingen, houses, gebruiker, onAddTaak, onUpdateTaak, onAddMelding, onUpdateMelding, onUpdateWoning, showToast, taal="nl" }) {
  const rol = gebruiker?.rol;
  const isBackoffice = rol === "backoffice";
  const isHuismeester = rol === "huismeester";
  const isCollega = rol === "collega" || rol === "financieel";

  const [subTab, setSubTab] = useState("woningen");
  // Vertrek-aankondiging die vanuit de taak "Vertrek bevestigen" in het vertrekformulier wordt voorgevuld
  const [startAankondiging, setStartAankondiging] = useState(null);
  useEffect(()=>{ if (subTab !== "nieuw") setStartAankondiging(null); }, [subTab]);
  const vertrekMeldenVanTaak = (t) => {
    // Ook als de aankondiging al (ten onrechte) gesloten is: de taak staat dan nog open en het
    // vertrek is nooit gemeld. Koppelen is veilig — het sluiten van de aankondiging in
    // addMelding filtert op status "open", de bijbehorende taak wordt wel afgesloten.
    const a = meldingen.find(m => m.id === t.melding_id && m.type === "vertrek_aankondiging" && m.status !== "geannuleerd");
    if (!a) { showToast(tx("Aankondiging niet gevonden — meld het vertrek handmatig via Nieuwe melding"), "err"); return; }
    setStartAankondiging(a);
    setSubTab("nieuw");
  };
  const [filter, setFilter] = useState("open");
  const [zoek, setZoek] = useState("");
  const [sorteer, setSorteer] = useState("deadline"); // deadline | datum_nieuw | datum_oud | prioriteit | naam

  // Rol-gebaseerde filtering
  const mijnMeldingen = meldingen.filter(m => m.ingediend_door === gebruiker?.naam);

  const relevanteMeldingen = meldingen.filter(m => {
    if (isBackoffice) return m.voor_rol === "backoffice";
    // huismeester ziet alles, behalve reserveringen, aankomsten en vertrek-aankondigingen:
    // reserveringen kan alleen backoffice inplannen/afhandelen, een aankomst-melding is voor
    // hem niet van toepassing — hij werkt via de automatisch aangemaakte taak "Aankomst
    // begeleiden", niet via de melding zelf — en een vertrek-aankondiging leidt nu tot een
    // bevestig-taak voor de melder; hij krijgt zelf pas een taak bij het daadwerkelijke vertrek.
    // Alle drie waren hier pure ruis zonder eigen actie voor hem.
    if (isHuismeester) return m.type !== "reservering" && m.type !== "aankomst" && m.type !== "vertrek_aankondiging";
    if (isCollega) return m.ingediend_door === gebruiker?.naam;
    return false;
  }).filter(m => {
    // Huismeester: "open" toont alleen open/ingepland, "afgehandeld" toont verwerkte
    if (filter === "open") return m.status === "open" || m.status === "geaccepteerd";
    if (filter === "gedaan") return m.status !== "open" && m.status !== "geaccepteerd";
    return true;
  }).sort((a,b) => {
    const da = a.datum || a.created_at || "";
    const db = b.datum || b.created_at || "";
    return da.localeCompare(db);
  });

  const relevanteTaken = taken.filter(t => {
    if (isBackoffice) return t.voor_rol === "backoffice";
    if (isHuismeester) return t.voor_rol === "huismeester" || t.voor_rol === "iedereen" || !t.voor_rol;
    if (isCollega) return t.voor_rol === "iedereen" || t.voor_rol === "collega" || !t.voor_rol || (t.voor_rol === "huismeester" && isKamerControleTaak(t));
    return false;
  }).filter(t => filter === "open" ? (t.status === "open" || t.status === "geaccepteerd") : filter === "gedaan" ? t.status === "gedaan" : true);

  // BUGFIX: deze teller telde voor de huismeester-rol status "open" én "geaccepteerd"
  // (=ingepland) gewoon bij elkaar op onder "openstaand" — terwijl de badge bovenin de
  // tabbalk (zie regel ~1175-1177, openTaken/openMeldingen) alleen status "open" telt.
  // Resultaat: twee verschillende cijfers voor "hetzelfde" op één scherm (bijv. 179 in
  // de tab-badge vs 216 hier). Nu consistent gesplitst in twee eigen tellers.
  const magZienMelding = (m) => { if(isBackoffice) return m.voor_rol==="backoffice"; if(isHuismeester) return m.type!=="reservering" && m.type!=="aankomst" && m.type!=="vertrek_aankondiging"; if(isCollega) return m.ingediend_door===gebruiker?.naam; return false; };
  const magZienTaakVoorTelling = (t) => { if(isBackoffice) return t.voor_rol==="backoffice"; if(isHuismeester) return (t.voor_rol==="huismeester"||t.voor_rol==="iedereen"||!t.voor_rol); if(isCollega) return (t.voor_rol==="iedereen"||t.voor_rol==="collega"||!t.voor_rol||(t.voor_rol==="huismeester"&&isKamerControleTaak(t))); return false; };
  const openCountEcht = meldingen.filter(m => magZienMelding(m) && m.status==="open").length
    + taken.filter(t => magZienTaakVoorTelling(t) && t.status==="open").length;
  const openCountIngepland = meldingen.filter(m => magZienMelding(m) && m.status==="geaccepteerd").length
    + taken.filter(t => magZienTaakVoorTelling(t) && t.status==="geaccepteerd").length;

  // Zoek filter
  function zoekFilter(item, isMelding) {
    if (!zoek.trim()) return true;
    const q = zoek.toLowerCase();
    if (isMelding) {
      return (item.medewerker||"").toLowerCase().includes(q) ||
             (item.type||"").toLowerCase().includes(q) ||
             (item.opmerkingen||"").toLowerCase().includes(q) ||
             (houses.find(h=>h.id===item.woning_id)?.adres||"").toLowerCase().includes(q);
    } else {
      return (item.titel||"").toLowerCase().includes(q) ||
             (item.omschrijving||"").toLowerCase().includes(q) ||
             (item.aangemaakt_door||"").toLowerCase().includes(q) ||
             (houses.find(h=>h.id===item.woning_id)?.adres||"").toLowerCase().includes(q);
    }
  }

  // Sorteer functie
  function sorteerItems(items, isMelding) {
    return [...items].sort((a, b) => {
      if (sorteer === "deadline") {
        // Sorteer op de eigenlijke relevante datum (aankomst/reservering-datum voor
        // meldingen, ingeplande dag voor taken) i.p.v. op aanmaakmoment — zodat de
        // eerstvolgende deadline bovenaan staat. Items zonder datum vallen terug op
        // aanmaakdatum en komen als laatste.
        const da = isMelding ? (a.datum || a.created_at) : (a.ingepland_op || a.created_at);
        const db = isMelding ? (b.datum || b.created_at) : (b.ingepland_op || b.created_at);
        return new Date(da||"9999-12-31") - new Date(db||"9999-12-31");
      }
      if (sorteer === "datum_nieuw") return new Date(b.created_at||0) - new Date(a.created_at||0);
      if (sorteer === "datum_oud")  return new Date(a.created_at||0) - new Date(b.created_at||0);
      if (sorteer === "naam") return (isMelding ? a.medewerker : a.titel||"").localeCompare(isMelding ? b.medewerker : b.titel||"");
      if (sorteer === "prioriteit" && !isMelding) {
        const p = {hoog:0,middel:1,laag:2};
        return (p[a.prioriteit]??1) - (p[b.prioriteit]??1);
      }
      return 0;
    });
  }

  const gefilterdeMeldingen = sorteerItems(relevanteMeldingen.filter(m => zoekFilter(m, true)), true);
  const gefilterdetaken = sorteerItems(relevanteTaken.filter(t => zoekFilter(t, false)), false);

  // Meldingen met status "geaccepteerd" (=ingepland) apart tonen van meldingen die nog
  // geen actie hadden — voorheen stonden ze door elkaar (gesorteerd op meldingsdatum,
  // niet op inplandatum), waardoor een al ingepland item zomaar tussen echt-open items
  // opdook. Ingepland-groep sorteren op eerstvolgende inplandatum (wanneer pakt hij het
  // daadwerkelijk op), i.p.v. op de oorspronkelijke meldingsdatum.
  // BUGFIX 14-10-2026: met filter "Alle" kwamen afgehandelde/verwerkte meldingen onder het kopje
  // "Nog oppakken" te staan (alles behalve "geaccepteerd" telde mee). Nu alleen echt openstaand;
  // afgeronde meldingen krijgen een eigen grijze groep "Afgehandeld".
  const meldingenNogOppakken = gefilterdeMeldingen.filter(m => (m.status === "open" || m.status === "in_behandeling") && !(reserveringDagenOver(m) > 0 && (isBackoffice || isCollega)));
  // Verlopen reserveringen: los van voor_rol (reservering = "iedereen", viel daardoor bij backoffice
  // buiten beeld). Backoffice ziet ze allemaal, een collega alleen de eigen ingediende.
  const verlopenReserveringen = (isBackoffice || isCollega)
    ? meldingen.filter(m => reserveringDagenOver(m) > 0 && (isBackoffice || m.ingediend_door === gebruiker?.naam))
        .sort((a, b) => reserveringDagenOver(b) - reserveringDagenOver(a))
    : [];
  const meldingenAfgerond = gefilterdeMeldingen.filter(m => m.status !== "open" && m.status !== "in_behandeling" && m.status !== "geaccepteerd");
  const meldingenAlIngepland = gefilterdeMeldingen.filter(m => m.status === "geaccepteerd")
    .sort((a,b) => new Date(a.ingepland_op||a.datum||"9999-12-31") - new Date(b.ingepland_op||b.datum||"9999-12-31"));

  // Categoriseer taken per type
  function catTaak(t) {
    const txt = ((t.titel||"")+" "+(t.omschrijving||"")).toLowerCase();
    if (txt.includes("auto") || txt.includes("kenteken")) return "autos";
    if (txt.includes("fiets")) return "fietsen";
    if (txt.includes("kleding") || txt.includes("shirt") || txt.includes("broek") || txt.includes("trui") || txt.includes("schoen")) return "kleding";
    return "woningen"; // meldingen + kamer/woning taken → woningen
  }

  const takenWoningen  = gefilterdetaken.filter(t=>catTaak(t)==="woningen");
  const takenAutos     = gefilterdetaken.filter(t=>catTaak(t)==="autos");
  const takenFietsen   = gefilterdetaken.filter(t=>catTaak(t)==="fietsen");

  const nWoningen = gefilterdeMeldingen.length + takenWoningen.length;
  const nAutos    = takenAutos.length;
  const nFietsen  = takenFietsen.length;

  // "Door mij gemeld": taken die deze gebruiker zelf heeft aangemaakt voor de huismeester
  // (bv. een auto-storing). Die staan alleen in het scherm van de huismeester, dus de melder
  // zag nergens of de melding was aangekomen en wat ermee gebeurde. Alleen-lezen overzicht:
  // open + ingepland altijd, afgehandeld nog 14 dagen zichtbaar.
  const veertienDagenTerug = Date.now() - 14*24*60*60*1000;
  const doorMijGemeld = (isCollega || isBackoffice) ? taken.filter(t =>
    t.aangemaakt_door && t.aangemaakt_door === gebruiker?.naam &&
    t.voor_rol === "huismeester" &&
    (t.status !== "gedaan" || new Date(t.afgehandeld_op || t.created_at || 0).getTime() >= veertienDagenTerug)
  ).sort((a,b) => (a.status==="gedaan") - (b.status==="gedaan") || new Date(b.created_at||0) - new Date(a.created_at||0)) : [];

  const subTabs = [
    { id:"woningen",  label:`🏠 Woningen${nWoningen>0?` (${nWoningen})`:""}` },
    { id:"autos",     label:`🚗 Auto's${nAutos>0?` (${nAutos})`:""}` },
    { id:"fietsen",   label:`🚲 Fietsen${nFietsen>0?` (${nFietsen})`:""}` },
    { id:"kleding",   label:"👕 Kleding" },
  ];

  return (
    <div>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:20}}>
        <div>
          <h2 style={{fontSize:20,fontWeight:800,color:C.blauw,marginBottom:3}}>{tx("📋 Taken & Meldingen")}</h2>
          <p style={{fontSize:13,color:C.muted}}>{tx(openCountEcht)} {tx("nog op te pakken")}{openCountIngepland>0?txv(" · {0} al ingepland", openCountIngepland):""}</p>
        </div>
      </div>

      {/* Sub tabs */}
      <div className="subtabs" style={{display:"flex",gap:6,marginBottom:20,borderBottom:`2px solid ${C.border}`}}>
        {subTabs.map(t=>(
          <button key={t.id} onClick={()=>setSubTab(t.id)}
            style={{background:"none",border:"none",padding:"10px 18px",fontSize:13,fontWeight:700,color:subTab===t.id?C.blauw:C.muted,borderBottom:subTab===t.id?`3px solid ${C.blauw}`:"3px solid transparent",marginBottom:-2,cursor:"pointer",fontFamily:"inherit",whiteSpace:"nowrap"}}>
            {tx(t.label)}
          </button>
        ))}
      </div>

      {/* Filters + zoek + sorteer */}
      {/* Filter + zoek (gedeeld voor categorietabs) */}
      {["woningen","autos","fietsen"].includes(subTab) && (
        <div style={{marginBottom:16}}>
          <div style={{display:"flex",gap:6,marginBottom:10,flexWrap:"wrap",alignItems:"center"}}>
            {[["open",vertaal("open",taal)],["gedaan",vertaal("afgehandeld",taal)],["alle",vertaal("alle",taal)]].map(([v,l])=>(
              <button key={v} onClick={()=>setFilter(v)}
                style={{background:filter===v?C.blauw:"white",color:filter===v?"white":C.muted,border:`1.5px solid ${filter===v?C.blauw:C.border}`,borderRadius:20,padding:"6px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {tx(l)}
              </button>
            ))}
            <select value={sorteer} onChange={e=>setSorteer(e.target.value)}
              style={{marginLeft:"auto",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"7px 10px",fontSize:12,outline:"none",fontFamily:"inherit",cursor:"pointer"}}>
              <option value="deadline">{tx("📅 Op datum/deadline")}</option>
              <option value="prioriteit">{tx("🔥 Op prioriteit")}</option>
              <option value="naam">{tx("🔤 Op naam")}</option>
              <option value="datum_nieuw">{tx("🆕 Net toegevoegd eerst")}</option>
              <option value="datum_oud">{tx("⏳ Langst openstaand eerst")}</option>
            </select>
            <input value={zoek} onChange={e=>setZoek(e.target.value)}
              placeholder={`🔍 ${vertaal("zoek_placeholder",taal)}`}
              style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"7px 14px",fontSize:13,outline:"none",fontFamily:"inherit",minWidth:200}}/>
          </div>
        </div>
      )}

      {/* 📮 DOOR MIJ GEMELD — status van eigen meldingen bij de huismeester */}
      {["woningen","autos","fietsen"].includes(subTab) && (() => {
        const lijst = doorMijGemeld.filter(t => catTaak(t) === subTab);
        if (lijst.length === 0) return null;
        const fmt = d => d ? new Date(d).toLocaleDateString("nl-NL",{day:"2-digit",month:"2-digit"}) : "";
        const statusVan = t => {
          if (t.status === "gedaan") return { kleur:C.groen, bg:"#f0fdf4", tekst:`✅ ${tx("Afgehandeld")}${t.afgehandeld_op?` ${fmt(t.afgehandeld_op)}`:""}${t.afgehandeld_door?` ${tx("door")} ${t.afgehandeld_door}`:""}` };
          if (t.geblokkeerd) return { kleur:"#991b1b", bg:"#fef2f2", tekst:`🚫 ${tx("Geblokkeerd")}${t.blokkade_reden?`: ${t.blokkade_reden}`:""}` };
          if (t.status === "geaccepteerd" || t.ingepland_op || t.geaccepteerd_op) return { kleur:C.blauw, bg:C.blauw+"12", tekst:`📅 ${tx("Opgepakt")}${t.ingepland_op?` · ${tx("ingepland op")} ${fmt(t.ingepland_op)}`:""}${t.geaccepteerd_door?` · ${t.geaccepteerd_door}`:""}` };
          return { kleur:"#b45309", bg:"#fffbeb", tekst:`⏳ ${tx("Ontvangen, nog niet opgepakt")}` };
        };
        return (
          <div style={{marginBottom:18,border:`1.5px solid ${C.border}`,borderRadius:10,background:"white",padding:"12px 14px"}}>
            <div style={{fontSize:13,fontWeight:800,color:C.blauw,marginBottom:8}}>📮 {tx("Door mij gemeld bij de huismeester")} ({lijst.length})</div>
            {lijst.map(t => {
              const st = statusVan(t);
              return (
                <div key={t.id} style={{borderTop:`1px solid ${C.border}`,padding:"8px 0"}}>
                  <div style={{display:"flex",justifyContent:"space-between",gap:8,flexWrap:"wrap",alignItems:"center"}}>
                    <span style={{fontSize:13,fontWeight:600,color:C.text}}>{t.titel}</span>
                    <span style={{fontSize:11,fontWeight:700,color:st.kleur,background:st.bg,borderRadius:10,padding:"2px 8px"}}>{st.tekst}</span>
                  </div>
                  <div style={{fontSize:11,color:C.muted,marginTop:2}}>{tx("Gemeld op")} {fmt(t.created_at)}{t.prioriteit?` · ${tx("prioriteit")} ${t.prioriteit}`:""}</div>
                  {t.huismeester_opmerking && <div style={{fontSize:12,color:C.blauw,marginTop:4}}>💬 {t.huismeester_opmerking}</div>}
                </div>
              );
            })}
          </div>
        );
      })()}

      {/* 🏠 WONINGEN */}
      {subTab === "woningen" && (
        <div>
          {/* Actieknop voor collega */}
          {isCollega && (
            <div style={{marginBottom:16,display:"flex",gap:8,flexWrap:"wrap"}}>
              <button onClick={()=>setSubTab("nieuw")}
                style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("+ Nieuwe melding indienen")}
              </button>
              <button onClick={()=>setSubTab("annuleer")}
                style={{background:"white",color:"#b45309",border:"2px solid #f59e0b",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("📅 Reservering annuleren")}
              </button>
              <button onClick={()=>setSubTab("aankomst_annuleer")}
                style={{background:"white",color:"#991b1b",border:"2px solid #ef4444",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("✕ Aankomst annuleren")}
              </button>
              <button onClick={()=>setSubTab("vertrek_overzicht")}
                style={{background:"white",color:"#b45309",border:"2px solid #f59e0b",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("📢 Vertrekoverzicht")}
              </button>
            </div>
          )}
          {(isBackoffice||isHuismeester) && (
            <div style={{marginBottom:16,display:"flex",gap:8,flexWrap:"wrap"}}>
              <button onClick={()=>setSubTab("nieuw_taak")}
                style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("+ Taak toevoegen")}
              </button>
              {isBackoffice && (
                <button onClick={()=>setSubTab("nieuw")}
                  style={{background:"white",color:"#ef4444",border:"2px solid #ef4444",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx("🧳 Vertrek melden")}
                </button>
              )}
              <button onClick={()=>setSubTab("annuleer")}
                style={{background:"white",color:"#b45309",border:"2px solid #f59e0b",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("📅 Reservering annuleren")}
              </button>
              <button onClick={()=>setSubTab("aankomst_annuleer")}
                style={{background:"white",color:"#991b1b",border:"2px solid #ef4444",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("✕ Aankomst annuleren")}
              </button>
              <button onClick={()=>setSubTab("vertrek_overzicht")}
                style={{background:"white",color:"#b45309",border:"2px solid #f59e0b",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("📢 Vertrekoverzicht")}
              </button>
            </div>
          )}
          {verlopenReserveringen.length > 0 && (
            <div style={{marginBottom:24,padding:"12px 14px",borderRadius:10,background:"#fef2f2",border:"2px solid #ef4444"}}>
              <div style={{fontSize:12,fontWeight:800,color:"#b91c1c",letterSpacing:".6px",textTransform:"uppercase",marginBottom:4}}>
                {tx("⚠️ Aankomst niet geregistreerd (")}{tx(verlopenReserveringen.length)})
              </div>
              <div style={{fontSize:12,color:"#7f1d1d",marginBottom:10}}>
                {tx("Deze reserveringen staan")} {tx(RESERVERING_VERLOPEN_DAGEN)}{tx("+ dagen over de aankomstdatum. Zolang de aankomst niet gemeld is staat de kamer niet goed en wordt er geen borg ingehouden.")}
              </div>
              {verlopenReserveringen.map(m => (
                <MeldingKaartCombined key={"vr"+m.id} melding={m} houses={houses} gebruiker={gebruiker}
                  isBackoffice={isBackoffice} isHuismeester={isHuismeester}
                  onUpdate={onUpdateMelding} showToast={showToast} taal={taal}/>
              ))}
            </div>
          )}
          {meldingenNogOppakken.length > 0 && (
            <div style={{marginBottom:24}}>
              <div style={{fontSize:11,fontWeight:700,color:"#ef4444",letterSpacing:".8px",textTransform:"uppercase",marginBottom:10}}>
                {tx("🔴 Nog oppakken (")}{tx(meldingenNogOppakken.length)})
              </div>
              {meldingenNogOppakken.map(m => (
                <MeldingKaartCombined key={m.id} melding={m} houses={houses} gebruiker={gebruiker}
                  isBackoffice={isBackoffice} isHuismeester={isHuismeester}
                  onUpdate={onUpdateMelding} showToast={showToast} taal={taal}/>
              ))}
            </div>
          )}
          {meldingenAlIngepland.length > 0 && (
            <div style={{marginBottom:24}}>
              <div style={{fontSize:11,fontWeight:700,color:"#7c3aed",letterSpacing:".8px",textTransform:"uppercase",marginBottom:10}}>
                {tx("📅 Al ingepland (")}{tx(meldingenAlIngepland.length)})
              </div>
              {meldingenAlIngepland.map(m => (
                <MeldingKaartCombined key={m.id} melding={m} houses={houses} gebruiker={gebruiker}
                  isBackoffice={isBackoffice} isHuismeester={isHuismeester}
                  onUpdate={onUpdateMelding} showToast={showToast} taal={taal}/>
              ))}
            </div>
          )}
          {meldingenAfgerond.length > 0 && (
            <div style={{marginBottom:24}}>
              <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:10}}>
                {tx("✓ Afgehandeld (")}{tx(meldingenAfgerond.length)})
              </div>
              {meldingenAfgerond.map(m => (
                <MeldingKaartCombined key={m.id} melding={m} houses={houses} gebruiker={gebruiker}
                  isBackoffice={isBackoffice} isHuismeester={isHuismeester}
                  onUpdate={onUpdateMelding} showToast={showToast} taal={taal}/>
              ))}
            </div>
          )}
          {takenWoningen.length > 0 && (
            <div>
              <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:10}}>
                {tx("🔧 Taken (")}{tx(takenWoningen.length)})
              </div>
              <TakenView taken={takenWoningen} houses={houses} gebruiker={gebruiker} onAdd={onAddTaak} onUpdate={onUpdateTaak} showToast={showToast} inlineMode onVertrekMelden={vertrekMeldenVanTaak}/>
            </div>
          )}
          {gefilterdeMeldingen.length===0 && takenWoningen.length===0 && !isCollega && !(isBackoffice||isHuismeester) && (
            <div style={{textAlign:"center",padding:"40px",color:C.muted}}><div style={{fontSize:40,marginBottom:10}}>🎉</div><div>{tx("Niets openstaand!")}</div></div>
          )}
          {gefilterdeMeldingen.length===0 && takenWoningen.length===0 && (isCollega||(isBackoffice||isHuismeester)) && (
            <div style={{textAlign:"center",padding:"20px 0 40px",color:C.muted,fontSize:13}}>{tx("Geen openstaande items")}</div>
          )}
        </div>
      )}

      {/* 🚗 AUTO'S */}
      {subTab === "autos" && (
        <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(100%,340px),1fr))",gap:20,alignItems:"start"}}>
          <AutoFormulierLos gebruiker={gebruiker} showToast={showToast}/>
          <div>
            {takenAutos.length > 0 && (
              <>
                <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:10}}>{tx("Openstaande taken (")}{tx(takenAutos.length)})</div>
                <TakenView taken={takenAutos} houses={houses} gebruiker={gebruiker} onAdd={onAddTaak} onUpdate={onUpdateTaak} showToast={showToast} inlineMode/>
              </>
            )}
            {takenAutos.length===0&&<div style={{textAlign:"center",padding:"40px",color:C.muted}}><div style={{fontSize:36,marginBottom:8}}>🚗</div><div>{tx("Geen openstaande auto-taken")}</div></div>}
          </div>
        </div>
      )}

      {/* 🚲 FIETSEN */}
      {subTab === "fietsen" && (
        <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:20,alignItems:"start"}}>
          <FietsTabInTaken gebruiker={gebruiker} showToast={showToast} onAddTaak={onAddTaak}/>
          <div>
            {takenFietsen.length > 0 && (
              <>
                <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:10}}>{tx("Openstaande taken (")}{tx(takenFietsen.length)})</div>
                <TakenView taken={takenFietsen} houses={houses} gebruiker={gebruiker} onAdd={onAddTaak} onUpdate={onUpdateTaak} showToast={showToast} inlineMode/>
              </>
            )}
            {takenFietsen.length===0&&<div style={{textAlign:"center",padding:"40px",color:C.muted}}><div style={{fontSize:36,marginBottom:8}}>🚲</div><div>{tx("Geen openstaande fiets-taken")}</div></div>}
          </div>
        </div>
      )}

      {/* 👕 KLEDING */}
      {subTab === "kleding" && <KledingUitgifteTabInTaken gebruiker={gebruiker} showToast={showToast}/>}

      {/* Nieuwe melding (collega) */}
      {subTab === "nieuw" && isCollega && (
        <MeldingForm key={startAankondiging?.id||"leeg"} houses={houses} meldingen={meldingen} startAankondiging={startAankondiging} onSubmit={async(d)=>{ await onAddMelding(d); setSubTab("woningen"); }} showToast={showToast} taal={taal}/>
      )}
      {/* Backoffice mag (sinds 14-10-2026) alleen vertrek/vertrekaankondiging doorgeven, bv. als de
          vestigingscollega afwezig is. Zelfde formulier + zelfde flow (controletaak huismeester). */}
      {subTab === "nieuw" && isBackoffice && (
        <MeldingForm key={startAankondiging?.id||"leeg"} houses={houses} meldingen={meldingen} toegestaneTypes={["vertrek","vertrek_aankondiging"]} startAankondiging={startAankondiging}
          onSubmit={async(d)=>{ await onAddMelding(d); setSubTab("woningen"); }} showToast={showToast} taal={taal}/>
      )}

      {/* Nieuwe taak (backoffice/huismeester) */}
      {subTab === "nieuw_taak" && (isBackoffice || isHuismeester) && (
        <NieuwesTaakForm houses={houses} gebruiker={gebruiker} onAdd={async(d)=>{ await onAddTaak(d); setSubTab("woningen"); showToast(tx("✓ Taak toegevoegd")); }} showToast={showToast}/>
      )}

      {/* Reservering annuleren */}
      {subTab === "annuleer" && (
        <ReserveringAnnuleren
          houses={houses}
          meldingen={meldingen}
          gebruiker={gebruiker}
          onUpdateWoning={onUpdateWoning}
          onUpdateMelding={onUpdateMelding}
          showToast={showToast}
          onTerug={()=>setSubTab("woningen")}
        />
      )}

      {/* Aankomst annuleren */}
      {subTab === "aankomst_annuleer" && (
        <AankomstAnnuleren
          houses={houses}
          meldingen={meldingen}
          taken={taken}
          gebruiker={gebruiker}
          showToast={showToast}
          onTerug={()=>setSubTab("woningen")}
        />
      )}

      {/* Vertrekoverzicht */}
      {subTab === "vertrek_overzicht" && (
        <VertrekOverzicht
          houses={houses}
          meldingen={meldingen}
          taken={taken}
          onTerug={()=>setSubTab("woningen")}
        />
      )}
    </div>
  );
}

// ─── FOTO UPLOAD MELDING ─────────────────────────────────────────────────────
function FotoUploadMelding({ melding: m, gebruiker }) {
  const [bestanden, setBestanden] = useState([]);
  const [uploading, setUploading] = useState(false);

  async function upload() {
    if (!bestanden.length) return;
    setUploading(true);
    const urls = await uploadBijlages(bestanden, `meldingen/${m.id}`);
    const bestaand = m.bijlages || [];
    await supabase.from("meldingen").update({ bijlages: [...bestaand, ...urls] }).eq("id", m.id);
    setBestanden([]);
    setUploading(false);
  }

  return (
    <div style={{marginTop:6}}>
      <BijlageUploader bestanden={bestanden} setBestanden={setBestanden} label={tx("📷 Foto/document toevoegen")}/>
      {bestanden.length > 0 && (
        <button onClick={upload} disabled={uploading}
          style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"7px 16px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit",marginTop:8}}>
          {uploading ? tx("⏳ Uploaden...") : (bestanden.length>1 ? txv("⬆ {0} bestanden uploaden", bestanden.length) : txv("⬆ {0} bestand uploaden", bestanden.length))}
        </button>
      )}
      {(m.bijlages||[]).length > 0 && (
        <div style={{marginTop:6}}>
          <BijlageWeergave bijlages={m.bijlages}/>
        </div>
      )}
    </div>
  );
}

// ─── MELDING KAART COMBINED ───────────────────────────────────────────────────
function MeldingKaartCombined({ melding: m, houses, gebruiker, isBackoffice, isHuismeester, onUpdate, showToast, taal="nl" }) {
  const huis = houses.find(h=>h.id===m.woning_id);
  const [toonNotitie, setToonNotitie] = useState(false);
  const [notitie, setNotitie] = useState("");
  const [toonInplannen, setToonInplannen] = useState(false);
  const [inplandatum, setInplandatum] = useState("");
  const [inplanOpmerking, setInplanOpmerking] = useState("");
  const [toonOpmerkingCollega, setToonOpmerkingCollega] = useState(false);
  const [opmerkingCollega, setOpmerkingCollega] = useState("");
  const [toonBewerk, setToonBewerk] = useState(false);
  const [bewerkData, setBewerkData] = useState({});
  const [toonZelfAf, setToonZelfAf] = useState(false);
  const [zelfAfTekst, setZelfAfTekst] = useState("");
  const [zelfAfBezig, setZelfAfBezig] = useState(false);
  const [toonDatumWijzig, setToonDatumWijzig] = useState(false);
  const [nieuweAankomst, setNieuweAankomst] = useState("");
  const [datumReden, setDatumReden] = useState("");
  const [datumBezig, setDatumBezig] = useState(false);

  const typeKleur = {aankomst:C.groen,vertrek:"#ef4444",vertrek_aankondiging:"#f59e0b",reservering:C.blauw,overig:C.oranje,verhuizing:"#0891b2"};
  const typeIcon = {aankomst:"🏠",vertrek:"🧳",vertrek_aankondiging:"📢",reservering:"📅",overig:"📝",verhuizing:"🔄"};
  const kleur = typeKleur[m.type] || C.muted;
  const isOpen = m.status === "open";
  const isIngepland = m.status === "geaccepteerd" || m.ingepland_op;
  // 14-10-2026: collega's (bijv. Hans) mogen een lopende melding zelf afhandelen als ze het
  // werk zelf gedaan hebben (huismeester had geen tijd). Verplichte toelichting zodat later
  // terug te zien is wát er gedaan is en door wie. Loopt via dezelfde updateMeldingStatus als
  // backoffice, dus alle bestaande checks (open borgplan, open controletaak) en vervolgacties
  // (kamerstatus bij vertrek/aankomst/verhuizing, borgplan bij aankomst) blijven gelden.
  const isCollegaRol = gebruiker?.rol === "collega" || gebruiker?.rol === "financieel";
  const isLopend = m.status === "open" || m.status === "geaccepteerd" || m.status === "in_behandeling";
  const zwaarType = ["aankomst","vertrek","verhuizing","reservering"].includes(m.type);
  // 20-11-2026: open reservering — datum alleen via "📅 Aankomstdatum wijzigen"; type/naam/woning/kamer niet via
  // Bewerken (die past de kamer niet aan). Annuleren + nieuwe reservering maken.
  const datumViaKnop = m.type === "reservering" && isLopend && !isHuismeester;
  // 04-11-2026: huismeester kan een lopende melding (ook al ingepland) zelf als gedaan
  // afvinken, met verplichte toelichting — voorheen had hij alleen "Inplannen" en daarna geen
  // enkele knop meer. Niet voor aankomst/reservering/vertrek_aankondiging (andere route).
  // 04-11-2026: bij vertrek/verhuizing doet de huismeester zijn werk (kamer schoon, sleutels)
  // in de gekoppelde controletaak — niet op de melding. Cristi zocht de vinkjes op melding #557
  // en vulde daar een "opvolging" in. Daarom: gekoppelde controletaak ophalen en tonen, en
  // Opvolging/Gedaan op deze meldingtypes weghalen voor de huismeester.
  const isKamerMelding = m.type === "vertrek" || m.type === "verhuizing";
  const [controleTaken, setControleTaken] = useState(null);
  useEffect(() => {
    if (!isHuismeester || !isKamerMelding) return;
    let actief = true;
    supabase.from("taken").select("id,titel,status,afgehandeld_door,afgehandeld_op,extra_info")
      .eq("melding_id", m.id).ilike("titel", "Kamer controleren%")
      .then(({ data }) => { if (actief) setControleTaken(data || []); });
    return () => { actief = false; };
  }, [m.id, isHuismeester, isKamerMelding]);
  const heeftControleTaak = (controleTaken || []).length > 0;
  const huismeesterMagAf = isHuismeester && !["aankomst","reservering","vertrek_aankondiging"].includes(m.type) && !(isKamerMelding && heeftControleTaak);

  return (
    <div style={{background:"white",border:`1px solid ${C.border}`,borderLeft:`4px solid ${isOpen?kleur:C.muted}`,borderRadius:10,padding:"14px 18px",marginBottom:10,opacity:isOpen?1:.8}}>
      <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",flexWrap:"wrap",gap:8,marginBottom:8}}>
        <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
          <span style={{fontSize:18}}>{typeIcon[m.type]||"📝"}</span>
          <div>
            <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
              <span style={{fontWeight:700,fontSize:14,color:C.text}}>{tx(m.medewerker)}</span>
              <span style={{padding:"2px 8px",borderRadius:10,background:kleur+"18",color:kleur,fontSize:11,fontWeight:700}}>{tx(m.type)?.toUpperCase()}</span>
              {m.type==="vertrek_aankondiging" ? (
                // 21-12-2026 (Andrei Pirvan, melding #630): hier stond "🏠 Huismeester", waardoor de
                // melder dacht dat de huismeester aan zet was. De actie ("Vertrek bevestigen" →
                // "🧳 Is vertrokken") ligt bij de melder zelf; de huismeester krijgt pas daarna een taak.
                <span title={tx("De melder bevestigt het vertrek via de taak \"Vertrek bevestigen\". De huismeester krijgt pas daarna een controletaak.")}
                  style={{padding:"2px 8px",borderRadius:10,background:"#fff7ed",color:"#c2410c",fontSize:11,fontWeight:700}}>
                  {txv("🙋 Actie: {0}", m.ingediend_door||tx("melder"))}
                </span>
              ) : isBackoffice ? (
                <select value={m.voor_rol||"backoffice"}
                  onChange={async e => { await supabase.from("meldingen").update({voor_rol:e.target.value}).eq("id",m.id); }}
                  onClick={e=>e.stopPropagation()}
                  style={{fontSize:11,fontWeight:700,borderRadius:10,padding:"2px 8px",border:"none",cursor:"pointer",fontFamily:"inherit",
                    background:m.voor_rol==="huismeester"?"#f0fdf4":C.blauw+"15",
                    color:m.voor_rol==="huismeester"?C.groen:C.blauw}}>
                  <option value="huismeester">{tx("🏠 Huismeester")}</option>
                  <option value="backoffice">{tx("📊 Backoffice")}</option>
                  <option value="iedereen">{tx("👥 Iedereen")}</option>
                </select>
              ) : (
                <span>
                  {m.voor_rol==="huismeester"&&<span style={{padding:"2px 8px",borderRadius:10,background:"#f0fdf4",color:C.groen,fontSize:11,fontWeight:700}}>{tx("🏠 Huismeester")}</span>}
                  {m.voor_rol==="backoffice"&&<span style={{padding:"2px 8px",borderRadius:10,background:C.blauw+"15",color:C.blauw,fontSize:11,fontWeight:700}}>{tx("📊 Backoffice")}</span>}
                </span>
              )}
              {(m.status==="afgehandeld"||m.status==="verwerkt"||m.status==="gedaan") && <span style={{padding:"2px 8px",borderRadius:10,background:"#f0fdf4",color:"#16a34a",fontSize:11,fontWeight:700}}>{tx("✓ AFGEHANDELD")}</span>}{m.status==="geaccepteerd" && <span style={{padding:"2px 8px",borderRadius:10,background:"#eff6ff",color:"#2563eb",fontSize:11,fontWeight:700}}>{tx("📅 Ingepland")}</span>}
            </div>
            <div style={{fontSize:12,color:C.muted,marginTop:2}}>
              {huis?`📍 ${huis.adres}, ${huis.stad}`:""}{m.kamer?` · K${m.kamer}`:""}
            </div>
            {m.datum && (
              <div style={{fontSize:13,fontWeight:700,color:kleur,marginTop:3}}>
                📅 {m.type==="aankomst"?tx("Aankomst"):m.type==="vertrek"?tx("Vertrek"):m.type==="reservering"?tx("Aankomst (reservering)"):tx("Datum")}: {fmtDate(m.datum)}
              </div>
            )}
            {reserveringDagenOver(m) > 0 && (
              <div style={{marginTop:6,padding:"6px 10px",borderRadius:8,background:"#fef2f2",border:"1px solid #fca5a5",color:"#b91c1c",fontSize:12,fontWeight:700}}>
                ⚠️ {reserveringDagenOver(m)} {tx("dagen over de aankomstdatum en nog geen aankomst geregistreerd.")}
                <div style={{fontWeight:500,marginTop:2}}>{tx("Is hij/zij er? Meld dan de aankomst (Nieuwe melding → Aankomst). Niet gekomen? Annuleer de reservering.")}</div>
              </div>
            )}
            <div style={{fontSize:11,color:C.muted,marginTop:1}}>
              {tx("Ingediend:")} {m.created_at?fmtFull(m.created_at):"—"}
            </div>
            <div style={{fontSize:11,color:C.muted,marginTop:2}}>{tx("Door:")} {tx(m.ingediend_door)}</div>
          </div>
        </div>
      </div>
      {m.opmerkingen&&<div style={{fontSize:13,color:C.muted,fontStyle:"italic",marginBottom:8}}>"{tx(m.opmerkingen)}"</div>}
      {m.ingepland_op&&<div style={{fontSize:12,color:C.groen,fontWeight:600,marginBottom:6}}>{tx("📅 Ingepland op")} {fmtDate(m.ingepland_op)} {tx("door")} {tx(m.geaccepteerd_door)}</div>}
      {m.notitie&&<div style={{fontSize:13,color:C.blauw,background:C.blauw+"08",border:`1px solid ${C.blauw}20`,borderRadius:8,padding:"6px 10px",marginBottom:8}}>💬 {tx(m.notitie)}</div>}

      {isHuismeester && isKamerMelding && heeftControleTaak && controleTaken.map(ct => {
        let ei = {}; try { ei = ct.extra_info ? JSON.parse(ct.extra_info) : {}; } catch {}
        const klaar = ct.status === "gedaan";
        return (
          <div key={ct.id} style={{marginTop:8,padding:"10px 12px",borderRadius:8,fontSize:13,
            background:klaar?"#f0fdf4":"#fffbeb",border:`1px solid ${klaar?"#bbf7d0":"#fcd34d"}`,color:klaar?C.groen:"#92400e"}}>
            {klaar ? (<>
              <div style={{fontWeight:700}}>{tx("✅ Kamercontrole is al gedaan")}</div>
              <div style={{fontSize:12,marginTop:2}}>
                {tx("Kamer schoon")}: {ei.woning_schoon==="ja"?"✓":"✗"} · {tx("Sleutel terug")}: {ei.sleutel_terug==="ja"?"✓":"✗"} · {tx(ct.afgehandeld_door)}{ct.afgehandeld_op?` ${fmtDate(ct.afgehandeld_op)}`:""}
              </div>
              <div style={{fontSize:12,marginTop:2,color:C.muted}}>{tx("Je hoeft hier niets meer te doen.")}</div>
            </>) : (<>
              <div style={{fontWeight:700}}>{tx("🔑 Kamer schoon en sleutels afvinken doe je in de taak:")}</div>
              <div style={{fontSize:12,marginTop:2}}>"{tx(ct.titel)}" — {tx("staat in je to-do onder 📍 Vandaag & nog oppakken.")}</div>
            </>)}
          </div>
        );
      })}
      {(isOpen || (isHuismeester && m.status === "geaccepteerd")) && (isBackoffice || isHuismeester) && (
        <div style={{marginTop:8,display:"flex",gap:8,flexWrap:"wrap"}}>
          {/* Huismeester kan inplannen — NIET voor aankomst: die heeft al een vaste
              datum (m.datum) en een automatisch aangemaakte taak "Aankomst begeleiden"
              in Taken & Meldingen. Dit knopje hier was dus een dubbele, overbodige
              inplanstap voor precies het type waar hij het minst nodig heeft. Ook NIET voor
              vertrek_aankondiging: de melding zelf is al weggehaald bij de huismeester (zie
              relevanteMeldingen/magZienMelding/openMeldingen) en het inplannen is nu een taak
              voor backoffice — hij krijgt pas zelf een taak bij het daadwerkelijke vertrek. */}
          {isHuismeester && !toonNotitie && !toonZelfAf && m.type !== "aankomst" && m.type !== "vertrek_aankondiging" && !(isKamerMelding && heeftControleTaak) && (
            // 04-11-2026: huismeester wijzigt de melding niet meer, maar geeft er een OPVOLGING aan:
            // verplichte stand van zaken + optioneel een nieuwe datum. De oorspronkelijke melding
            // blijft intact; de opvolging komt er gedateerd onder (zelfde formaat als "Opmerking
            // toevoegen") en wordt gelogd. Geen onUpdate hier: die overschrijft notitie/afgehandeld_door.
            toonInplannen ? (
              <div style={{width:"100%",background:"#f0fdf4",border:"1px solid #bbf7d0",borderRadius:10,padding:14}}>
                <div style={{fontWeight:700,color:C.groen,fontSize:13,marginBottom:10}}>{tx("🔁 Opvolging")}</div>
                <div style={{marginBottom:10}}>
                  <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("STAND VAN ZAKEN *")}</label>
                  <textarea value={inplanOpmerking} onChange={e=>setInplanOpmerking(e.target.value)} rows={2} autoFocus
                    placeholder={tx("bijv. ontstopper gebruikt, morgen opnieuw kijken...")}
                    style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"8px 12px",fontSize:13,outline:"none",fontFamily:"inherit",boxSizing:"border-box",resize:"vertical"}}/>
                </div>
                <div style={{marginBottom:10,maxWidth:260}}>
                  <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("NIEUWE DATUM (optioneel)")}</label>
                  <WeekDatePicker value={inplandatum} onChange={v=>setInplandatum(v)}
                    style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"8px 12px",fontSize:13,outline:"none",fontFamily:"inherit",boxSizing:"border-box"}}/>
                </div>
                <div style={{display:"flex",gap:8}}>
                  <button onClick={async()=>{
                    const tekst = inplanOpmerking.trim();
                    if ((tekst.match(/[\p{L}\d]/gu)||[]).length < 5) { showToast(tx("Vul de stand van zaken in"),"err"); return; }
                    const nu = new Date();
                    const vandaagISO = `${nu.getFullYear()}-${String(nu.getMonth()+1).padStart(2,"0")}-${String(nu.getDate()).padStart(2,"0")}`;
                    if (inplandatum && inplandatum < vandaagISO) { showToast(tx("Kies een datum vanaf vandaag"),"err"); return; }
                    const vandaagNL = nu.toLocaleDateString("nl-NL");
                    const datumNL = inplandatum ? new Date(inplandatum).toLocaleDateString("nl-NL") : null;
                    const regel = `[${vandaagNL} - ${gebruiker.naam}] Opvolging: ${tekst}${datumNL?` → nieuwe datum ${datumNL}`:""}`;
                    const updates = { opmerkingen: m.opmerkingen ? m.opmerkingen + "\n" + regel : regel };
                    if (inplandatum) Object.assign(updates, { ingepland_op: inplandatum, status: "geaccepteerd", geaccepteerd_door: gebruiker.naam });
                    const { error } = await supabase.from("meldingen").update(updates).eq("id", m.id);
                    if (error) { showToast(tx("Fout bij updaten"),"err"); return; }
                    await supabase.from("activiteiten").insert([{ type:"melding_opvolging", gedaan_door:gebruiker.naam, extra:{melding_id:m.id},
                      omschrijving:`🔁 Opvolging melding: ${m.medewerker||"?"} — ${m.type} — ${huis?.adres||"?"}${m.kamer?` K${m.kamer}`:""}: ${tekst}${datumNL?` (nieuwe datum ${datumNL})`:""}` }]);
                    showToast(tx("✓ Opvolging opgeslagen"));
                    setToonInplannen(false); setInplanOpmerking(""); setInplandatum("");
                  }} style={{background:C.groen,color:"white",border:"none",borderRadius:8,padding:"8px 18px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                    {tx("✓ Opslaan")}
                  </button>
                  <button onClick={()=>setToonInplannen(false)} style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"8px 12px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>{tx("Annuleren")}</button>
                </div>
              </div>
            ) : (
              <button onClick={()=>setToonInplannen(true)} style={{background:"#f0fdf4",border:`1.5px solid ${C.groen}`,color:C.groen,borderRadius:8,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("🔁 Opvolging")}
              </button>
            )
          )}
          {/* Backoffice kan verwerken + notitie */}
          {isBackoffice && !toonInplannen && m.type !== "vertrek_aankondiging" && (
            toonNotitie ? (
              <div style={{width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:10,padding:14}}>
                <input value={notitie} onChange={e=>setNotitie(e.target.value)} placeholder={tx("Notitie bij verwerking...")} autoFocus
                  style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"9px 12px",fontSize:13,outline:"none",fontFamily:"inherit",boxSizing:"border-box",marginBottom:10}}/>
                <div style={{display:"flex",gap:8}}>
                  <button onClick={()=>{ onUpdate(m.id,"verwerkt",notitie); setToonNotitie(false); }}
                    style={{background:C.groen,color:"white",border:"none",borderRadius:8,padding:"8px 18px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>{tx("✓ Verwerkt")}</button>
                  <button onClick={()=>setToonNotitie(false)} style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"8px 12px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>{tx("Annuleren")}</button>
                </div>
              </div>
            ) : (
              <button onClick={()=>setToonNotitie(true)} style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("✓ Verwerkt in administratie")}
              </button>
            )
          )}
        </div>
      )}
      {/* Zelf afhandelen — collega */}
      {isCollegaRol && isLopend && m.type==="vertrek_aankondiging" && (
        <div style={{marginTop:8,fontSize:12,color:"#b45309",background:"#fef3c7",border:"1px solid #fde68a",borderRadius:8,padding:"8px 10px"}}>
          {tx("Is de medewerker vertrokken? Ga naar de taak \"Vertrek bevestigen\" en klik op \"🧳 Is vertrokken\". Dan krijgt de huismeester zijn controletaak en wordt de kamer vrijgegeven.")}
        </div>
      )}
      {(isCollegaRol || huismeesterMagAf) && isLopend && m.type!=="vertrek_aankondiging" && !toonInplannen && (
        <div style={{marginTop:8}}>
          {toonZelfAf ? (
            <div style={{background:"#f0fdf4",border:"1px solid #bbf7d0",borderRadius:10,padding:14}}>
              <div style={{fontWeight:700,color:C.groen,fontSize:13,marginBottom:8}}>{isHuismeester ? tx("✓ Gedaan") : tx("✓ Zelf afgehandeld")}</div>
              {zwaarType && (
                <div style={{fontSize:12,color:"#b45309",background:"#fef3c7",border:"1px solid #fde68a",borderRadius:8,padding:"8px 10px",marginBottom:10}}>
                  {tx("⚠️ Let op: bij een")} {m.type?.replace("_"," ")} {tx("past afhandelen ook de kamerstatus aan")}
                  {m.type==="aankomst"?tx(" en wordt het borgplan aangemaakt"):m.type==="vertrek"?tx(" (kamer naar Controle) en wordt het borgplan gecontroleerd"):""}{tx(". Doe dit alleen als het echt helemaal geregeld is.")}
                </div>
              )}
              <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("WAT HEB JE GEDAAN? *")}</label>
              <textarea value={zelfAfTekst} onChange={e=>setZelfAfTekst(e.target.value)} rows={2} autoFocus
                placeholder={tx("bijv. gordijnen zelf opgehangen, sleutel teruggekregen...")}
                style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"8px 12px",fontSize:13,outline:"none",fontFamily:"inherit",boxSizing:"border-box",resize:"vertical",marginBottom:10}}/>
              <div style={{display:"flex",gap:8}}>
                <button disabled={zelfAfBezig} onClick={async()=>{
                  if((zelfAfTekst.match(/[\p{L}\d]/gu)||[]).length<5){ showToast(tx("Vul in wat je gedaan hebt"),"err"); return; }
                  setZelfAfBezig(true);
                  await onUpdate(m.id,"afgehandeld",`${isHuismeester?"Afgehandeld door huismeester":"Zelf afgehandeld door"} ${gebruiker?.naam}: ${zelfAfTekst.trim()}`);
                  setZelfAfBezig(false); setToonZelfAf(false); setZelfAfTekst("");
                }} style={{background:C.groen,color:"white",border:"none",borderRadius:8,padding:"8px 18px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit",opacity:zelfAfBezig?.6:1}}>
                  {zelfAfBezig?tx("⏳ Bezig..."):tx("✓ Afhandelen")}
                </button>
                <button onClick={()=>{setToonZelfAf(false);setZelfAfTekst("");}} style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"8px 12px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>{tx("Annuleren")}</button>
              </div>
            </div>
          ) : (
            <button onClick={()=>setToonZelfAf(true)} style={{background:"#f0fdf4",border:`1.5px solid ${C.groen}`,color:C.groen,borderRadius:8,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
              {isHuismeester ? tx("✓ Gedaan") : tx("✓ Zelf afgehandeld")}
            </button>
          )}
        </div>
      )}
      {/* 20-11-2026: aankomstdatum van een reservering verzetten. Voorheen was er geen aparte knop en
          werd "Zelf afgehandeld" met notitie "komt later aan" gebruikt — dat zette de kamer op Lopend
          (Kasper Eduard Christian, Am Busch 43-5 K1). Past melding én kamer aan en logt de wijziging. */}
      {m.type==="reservering" && isLopend && !isHuismeester && (
        <div style={{marginTop:8}}>
          {toonDatumWijzig ? (
            <div style={{background:"#eff6ff",border:`1px solid ${C.blauw}`,borderRadius:10,padding:14}}>
              <div style={{fontWeight:700,color:C.blauw,fontSize:13,marginBottom:4}}>{tx("📅 Aankomstdatum wijzigen")}</div>
              <div style={{fontSize:12,color:C.muted,marginBottom:10}}>{tx("Huidige verwachte aankomst:")} <strong>{m.datum||"—"}</strong>. {tx("De reservering blijft open en de kamer blijft op Gereserveerd.")}</div>
              <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("NIEUWE AANKOMSTDATUM *")}</label>
              <WeekDatePicker value={nieuweAankomst} onChange={v=>setNieuweAankomst(v)}
                style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text,boxSizing:"border-box",marginBottom:10}}/>
              <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4,marginTop:10}}>{tx("REDEN *")}</label>
              <input value={datumReden} onChange={e=>setDatumReden(e.target.value)}
                placeholder={tx("bijv. komt later aan, moeder ziek")}
                style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"8px 12px",fontSize:13,outline:"none",fontFamily:"inherit",boxSizing:"border-box",marginBottom:10}}/>
              <div style={{display:"flex",gap:8}}>
                <button disabled={datumBezig} onClick={async()=>{
                  if(!nieuweAankomst){ showToast(tx("Kies een nieuwe aankomstdatum"),"err"); return; }
                  if(nieuweAankomst===m.datum){ showToast(tx("Dit is dezelfde datum als nu"),"err"); return; }
                  if((datumReden.match(/[\p{L}\d]/gu)||[]).length<3){ showToast(tx("Vul een reden in"),"err"); return; }
                  setDatumBezig(true);
                  try {
                    const nu = new Date();
                    const wijzigingEntry = {
                      door: gebruiker?.naam,
                      op: `${nu.toLocaleDateString("nl-NL")} ${nu.toLocaleTimeString("nl-NL",{hour:"2-digit",minute:"2-digit"})}`,
                      reden: `Aankomstdatum ${m.datum||"—"} → ${nieuweAankomst}: ${datumReden.trim()}`,
                      oud: {type:m.type,datum:m.datum,medewerker:m.medewerker,kamer:m.kamer,woning_id:m.woning_id,opmerkingen:m.opmerkingen,sleutel_aantal:m.sleutel_aantal},
                    };
                    const { error } = await supabase.from("meldingen").update({
                      datum: nieuweAankomst,
                      wijzigingen: [...(m.wijzigingen||[]), wijzigingEntry],
                    }).eq("id", m.id);
                    if (error) { showToast(tx("Fout bij opslaan"),"err"); return; }
                    // Kamer alleen aanpassen als die nog voor deze medewerker gereserveerd staat (verse read).
                    let kamerMsg = "";
                    if (m.woning_id && m.kamer) {
                      const { data: w } = await supabase.from("woningen").select("kamers").eq("id", m.woning_id).maybeSingle();
                      const k = (w?.kamers||[]).find(x=>x.k===m.kamer);
                      if (k && k.status==="Gereserveerd" && k.naam===m.medewerker) {
                        await patchKamer(m.woning_id, { [m.kamer]: { aankomstDatum: nieuweAankomst } });
                      } else {
                        kamerMsg = k ? ` (kamer ${m.kamer} staat op "${k.status}"${k.naam?` / ${k.naam}`:""} — niet aangepast)` : "";
                      }
                    }
                    await supabase.from("activiteiten").insert([{
                      type: "melding_status", gedaan_door: gebruiker?.naam,
                      omschrijving: `📅 Aankomstdatum gewijzigd: ${m.medewerker} — reservering — ${huis?.adres||"?"} K${m.kamer||"?"}: ${m.datum||"—"} → ${nieuweAankomst} (${datumReden.trim()})${kamerMsg}`,
                      extra: { melding_id: m.id },
                    }]);
                    if (kamerMsg) showToast(tx("⚠ Datum op melding aangepast, maar de kamer niet:")+kamerMsg, "err");
                    else showToast(tx("✓ Aankomstdatum gewijzigd"));
                    setToonDatumWijzig(false); setNieuweAankomst(""); setDatumReden("");
                  } finally { setDatumBezig(false); }
                }} style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"8px 18px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit",opacity:datumBezig?.6:1}}>
                  {datumBezig?tx("⏳ Bezig..."):tx("✓ Opslaan")}
                </button>
                <button onClick={()=>{setToonDatumWijzig(false);setNieuweAankomst("");setDatumReden("");}} style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"8px 12px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>{tx("Annuleren")}</button>
              </div>
            </div>
          ) : (
            <button onClick={()=>setToonDatumWijzig(true)} style={{background:"#eff6ff",border:`1.5px solid ${C.blauw}`,color:C.blauw,borderRadius:8,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
              {tx("📅 Aankomstdatum wijzigen")}
            </button>
          )}
        </div>
      )}
      {/* Bewerken knop */}
      <div style={{marginTop:6}}>
        {toonBewerk ? (
          <div style={{background:C.bg,border:`1.5px solid ${C.blauw}`,borderRadius:12,padding:14,marginBottom:8}}>
            <div style={{fontWeight:700,fontSize:13,color:C.blauw,marginBottom:12}}>{tx("✏️ Melding bewerken")}</div>
            {datumViaKnop && (
              <div style={{fontSize:12,color:"#b45309",background:"#fef3c7",border:"1px solid #fde68a",borderRadius:8,padding:"8px 10px",marginBottom:10}}>
                {tx("Bij een open reservering kun je hier alleen opmerkingen en sleutels aanpassen. Andere datum? Gebruik \"📅 Aankomstdatum wijzigen\". Andere kamer, woning, naam of type? Annuleer de reservering en maak een nieuwe aan.")}
              </div>
            )}
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:10}}>
              <div>
                <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("Type")}</label>
                <select disabled={datumViaKnop} value={bewerkData.type||m.type} onChange={e=>setBewerkData(p=>({...p,type:e.target.value}))}
                  style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text}}>
                  {["aankomst","vertrek_aankondiging","vertrek","reservering","verhuizing","overig"].map(t=><option key={t} value={t}>{tx(t)}</option>)}
                </select>
              </div>
              <div>
                <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("Datum")}</label>
                {/* 20-11-2026: bij een lopende reservering niet hier de datum wijzigen — dit veld past de
                    kamer niet aan. Alleen via "📅 Aankomstdatum wijzigen" (melding + kamer + log). */}
                {datumViaKnop ? (
                  <div style={{fontSize:12,color:C.muted,padding:"8px 10px",borderRadius:8,border:`1.5px dashed ${C.border}`,background:"white"}}>
                    <strong style={{color:C.text}}>{m.datum||"—"}</strong><br/>{tx("Wijzigen via \"📅 Aankomstdatum wijzigen\"")}
                  </div>
                ) : (
                <WeekDatePicker value={bewerkData.datum||m.datum||""} onChange={v=>setBewerkData(p=>({...p,datum:v}))}
                  style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text,boxSizing:"border-box"}}/>
                )}
              </div>
              <div>
                <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("Naam medewerker")}</label>
                <input disabled={datumViaKnop} value={bewerkData.medewerker??m.medewerker} onChange={e=>setBewerkData(p=>({...p,medewerker:e.target.value}))}
                  style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text,boxSizing:"border-box"}}/>
              </div>
              <div>
                <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("Kamer")}</label>
                <input disabled={datumViaKnop} value={bewerkData.kamer??m.kamer} onChange={e=>setBewerkData(p=>({...p,kamer:e.target.value}))}
                  style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text,boxSizing:"border-box"}}/>
              </div>
              <div>
                <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("Woning")}</label>
                <select disabled={datumViaKnop} value={bewerkData.woning_id||m.woning_id||""} onChange={e=>setBewerkData(p=>({...p,woning_id:Number(e.target.value)}))}
                  style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text}}>
                  <option value="">{tx("— Geen woning —")}</option>
                  {houses.map(h=><option key={h.id} value={h.id}>{tx(h.adres)}, {tx(h.stad)}</option>)}
                </select>
              </div>
              <div>
                <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("Sleutels")}</label>
                <select value={bewerkData.sleutel_aantal??m.sleutel_aantal??1} onChange={e=>setBewerkData(p=>({...p,sleutel_aantal:Number(e.target.value)}))}
                  style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text}}>
                  <option value={0}>0</option><option value={1}>1</option><option value={2}>2</option>
                </select>
              </div>
            </div>
            <div style={{marginBottom:10}}>
              <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("Opmerkingen")}</label>
              <textarea value={bewerkData.opmerkingen??m.opmerkingen??""} onChange={e=>setBewerkData(p=>({...p,opmerkingen:e.target.value}))}
                rows={2} style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text,resize:"vertical",boxSizing:"border-box"}}/>
            </div>
            <div style={{marginBottom:10}}>
              <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("Reden wijziging *")}</label>
              <input value={bewerkData._reden||""} onChange={e=>setBewerkData(p=>({...p,_reden:e.target.value}))}
                placeholder={tx("bijv. verkeerde kamer ingevuld, datum gecorrigeerd...")} autoFocus
                style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text,boxSizing:"border-box"}}/>
            </div>
            <div style={{display:"flex",gap:8}}>
              <button onClick={async()=>{
                if(!bewerkData._reden?.trim()){alert(tx("Vul een reden in voor de wijziging"));return;}
                const nu = new Date();
                const datum = nu.toLocaleDateString("nl-NL");
                const tijd = nu.toLocaleTimeString("nl-NL",{hour:"2-digit",minute:"2-digit"});
                // Bouw wijziging log
                const oudeWijzigingen = m.wijzigingen || [];
                const wijzigingEntry = {
                  door: gebruiker.naam,
                  op: `${datum} ${tijd}`,
                  reden: bewerkData._reden.trim(),
                  oud: {type:m.type,datum:m.datum,medewerker:m.medewerker,kamer:m.kamer,woning_id:m.woning_id,opmerkingen:m.opmerkingen,sleutel_aantal:m.sleutel_aantal},
                };
                const {_reden, ...updates} = bewerkData;
                // Vangnet: bij een open reservering lopen datum/type/medewerker/woning/kamer niet via Bewerken,
                // want dan verandert de kamer niet mee (kamer blijft "Gereserveerd" op oude plek/naam).
                if (datumViaKnop) ["datum","type","medewerker","woning_id","kamer"].forEach(v=>delete updates[v]);
                await supabase.from("meldingen").update({
                  ...updates,
                  wijzigingen: [...oudeWijzigingen, wijzigingEntry],
                }).eq("id",m.id);
                setToonBewerk(false);
                setBewerkData({});
              }}
                style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"8px 18px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("✓ Opslaan")}
              </button>
              <button onClick={()=>{setToonBewerk(false);setBewerkData({});}}
                style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"8px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("Annuleren")}
              </button>
            </div>
            {/* Wijzigingshistorie */}
            {(m.wijzigingen||[]).length > 0 && (
              <div style={{marginTop:14,borderTop:`1px solid ${C.border}`,paddingTop:10}}>
                <div style={{fontSize:11,fontWeight:700,color:C.muted,marginBottom:6}}>{tx("📋 WIJZIGINGSHISTORIE")}</div>
                {[...(m.wijzigingen||[])].reverse().map((w,i)=>(
                  <div key={i} style={{fontSize:11,color:C.muted,padding:"4px 0",borderBottom:`1px solid ${C.border}`}}>
                    <span style={{fontWeight:600,color:C.text}}>{tx(w.door)}</span> · {tx(w.op)} · {tx(w.reden)}
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div style={{display:"flex",gap:12,alignItems:"center"}}>
            {/* 04-11-2026: huismeester wijzigt meldingen niet, hij geeft een opvolging */}
            {!isHuismeester && <button onClick={()=>{setToonBewerk(true);setBewerkData({});}}
              style={{background:"none",border:"none",color:C.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit",padding:"4px 0",textDecoration:"underline"}}>
              {tx("✏️ Bewerken")}
            </button>}
            {(m.wijzigingen||[]).length > 0 && (
              <span style={{fontSize:11,color:C.muted}}>({tx(m.wijzigingen.length)}{tx("x gewijzigd)")}</span>
            )}
          </div>
        )}
      </div>

      {/* Foto toevoegen */}
      <FotoUploadMelding melding={m} gebruiker={gebruiker}/>

      {/* Opmerking toevoegen — voor iedereen, ook na afhandeling. Huismeester bij een lopende
          melding: niet nodig, daar is "🔁 Opvolging" (zelfde opmerking + optioneel nieuwe datum). */}
      {!(isHuismeester && isLopend && m.type!=="aankomst" && m.type!=="vertrek_aankondiging") && <div style={{marginTop:8}}>
        {toonOpmerkingCollega ? (
          <div style={{background:C.bg,border:`1px solid ${C.border}`,borderRadius:10,padding:12}}>
            <input value={opmerkingCollega} onChange={e=>setOpmerkingCollega(e.target.value)}
              placeholder={tx("Voeg een opmerking of aanvulling toe...")} autoFocus
              style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"8px 12px",fontSize:13,outline:"none",fontFamily:"inherit",boxSizing:"border-box",marginBottom:8}}/>
            <div style={{display:"flex",gap:8}}>
              <button onClick={async()=>{
                if(!opmerkingCollega.trim()) return;
                const datum = new Date().toLocaleDateString("nl-NL");
                const oud = m.opmerkingen || "";
                const nieuw2 = oud ? oud + `\n[${datum} - ${gebruiker.naam}] ${opmerkingCollega.trim()}` : `[${datum} - ${gebruiker.naam}] ${opmerkingCollega.trim()}`;
                await supabase.from("meldingen").update({opmerkingen: nieuw2}).eq("id", m.id);
                showToast(tx("✓ Opmerking toegevoegd"));
                setOpmerkingCollega("");
                setToonOpmerkingCollega(false);
              }} style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"7px 16px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("✓ Opslaan")}
              </button>
              <button onClick={()=>setToonOpmerkingCollega(false)}
                style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"7px 12px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("Annuleren")}
              </button>
            </div>
          </div>
        ) : (
          <button onClick={()=>setToonOpmerkingCollega(true)}
            style={{background:"none",border:"none",color:C.muted,fontSize:12,cursor:"pointer",fontFamily:"inherit",padding:"4px 0",textDecoration:"underline"}}>
            {tx("💬 Opmerking toevoegen")}
          </button>
        )}
      </div>}
    </div>
  );
}

function NieuwesTaakForm({ houses, gebruiker, onAdd, showToast }) {
  const [nieuw, setNieuw] = useState({titel:"",omschrijving:"",woning_id:"",kamer:"",prioriteit:"middel",voor_rol:"huismeester"});
  const [saving, setSaving] = useState(false);
  const selectedHouse = houses.find(h=>h.id===Number(nieuw.woning_id));

  async function submit() {
    if (!nieuw.titel.trim()) { showToast(tx("Vul een titel in"),"err"); return; }
    setSaving(true);
    await onAdd({titel:nieuw.titel.trim(),omschrijving:nieuw.omschrijving||null,woning_id:nieuw.woning_id?Number(nieuw.woning_id):null,kamer:nieuw.kamer||null,prioriteit:nieuw.prioriteit,voor_rol:nieuw.voor_rol||"huismeester"});
    setSaving(false);
    setNieuw({titel:"",omschrijving:"",woning_id:"",kamer:"",prioriteit:"middel",voor_rol:"huismeester"});
  }

  return (
    <div className="card" style={{maxWidth:700,borderTop:`3px solid ${C.blauw}`}}>
      <h3 style={{fontSize:15,fontWeight:800,color:C.blauw,marginBottom:16}}>{tx("+ Nieuwe taak toevoegen")}</h3>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:14,marginBottom:14}}>
        <div style={{gridColumn:"1/-1"}}>
          <label className="fl">{tx("Titel *")}</label>
          <input className="fi" value={nieuw.titel} onChange={e=>setNieuw(p=>({...p,titel:e.target.value}))} placeholder={tx("bijv. Wasmachine repareren")} autoFocus/>
        </div>
        <div>
          <label className="fl">{tx("Woning")}</label>
          <select className="fs" value={nieuw.woning_id} onChange={e=>setNieuw(p=>({...p,woning_id:e.target.value,kamer:""}))}>
            <option value="">{tx("Geen woning")}</option>
            {houses.map(h=><option key={h.id} value={h.id}>{tx(h.adres)}, {tx(h.stad)}</option>)}
          </select>
        </div>
        <div>
          <label className="fl">{tx("Kamer")}</label>
          <select className="fs" value={nieuw.kamer} onChange={e=>setNieuw(p=>({...p,kamer:e.target.value}))} disabled={!nieuw.woning_id}>
            <option value="">{tx("Selecteer kamer")}</option>
            {(selectedHouse?.kamers||[]).map(k=><option key={k.k} value={k.k}>{tx("Kamer")} {tx(k.k)}{k.naam?` — ${k.naam}`:""}</option>)}
          </select>
        </div>
        <div>
          <label className="fl">{tx("Prioriteit")}</label>
          <select className="fs" value={nieuw.prioriteit} onChange={e=>setNieuw(p=>({...p,prioriteit:e.target.value}))}>
            <option value="hoog">{tx("🔴 Hoog")}</option>
            <option value="middel">{tx("🟡 Middel")}</option>
            <option value="laag">{tx("🟢 Laag")}</option>
          </select>
        </div>
        <div>
          <label className="fl">{tx("Voor wie?")}</label>
          <div style={{display:"flex",gap:8}}>
            {[["huismeester","🏠 Huismeester"],["backoffice","📊 Backoffice"],["iedereen","👥 Iedereen"]].map(([v,l])=>(
              <div key={v} onClick={()=>setNieuw(p=>({...p,voor_rol:v}))}
                style={{flex:1,border:`2px solid ${nieuw.voor_rol===v?C.blauw:C.border}`,borderRadius:8,padding:"8px 4px",textAlign:"center",cursor:"pointer",background:nieuw.voor_rol===v?C.blauw+"10":"white",fontSize:11,fontWeight:600,color:nieuw.voor_rol===v?C.blauw:C.muted}}>
                {tx(l)}
              </div>
            ))}
          </div>
        </div>
        <div style={{gridColumn:"1/-1"}}>
          <label className="fl">{tx("Toelichting")}</label>
          <input className="fi" value={nieuw.omschrijving} onChange={e=>setNieuw(p=>({...p,omschrijving:e.target.value}))} placeholder={tx("Optioneel...")}/>
        </div>
      </div>
      <button className="btn-g" style={{padding:"10px 24px"}} onClick={submit} disabled={saving}>
        {saving?tx("⏳ Opslaan..."):tx("✓ Taak toevoegen")}
      </button>
    </div>
  );
}

// ─── TAKEN / TO-DO ────────────────────────────────────────────────────────────
function TakenView({ taken, houses, gebruiker, onAdd, onUpdate, showToast, inlineMode, verbergKop, onVertrekMelden }) {
  const [toonNieuwe, setToonNieuwe] = useState(false);
  const [filter, setFilter] = useState("open");
  const [nieuw, setNieuw] = useState({titel:"",omschrijving:"",woning_id:"",kamer:"",prioriteit:"middel",voor_rol:"iedereen"});
  const [saving, setSaving] = useState(false);
  const [notitieMap, setNotitieMap] = useState({});
  const [bevestigMap, setBevestigMap] = useState({});
  const [fotoMap, setFotoMap] = useState({});
  const [opmerkingMap, setOpmerkingMap] = useState({});
  const [planningMap2, setPlanningMap2] = useState({});
  const [toonOpmerkingMap, setToonOpmerkingMap] = useState({});

  const isHuismeester = gebruiker?.rol === "huismeester";
  const isBackoffice = gebruiker?.rol === "backoffice";
  const isCollega = gebruiker?.rol === "collega" || gebruiker?.rol === "financieel";
  const rolNaam = gebruiker?.rol;
  const [accepteerMap, setAccepteerMap] = useState({});
  const [toonAccepteerMap, setToonAccepteerMap] = useState({});
  const [toonNaOpmerkingMap, setToonNaOpmerkingMap] = useState({});
  const [naOpmerkingMap, setNaOpmerkingMap] = useState({});
  const [toonBlokkadeMap, setToonBlokkadeMap] = useState({});
  const [blokkadeMap, setBlokkadeMap] = useState({});

  // Filter taken op basis van rol
  // BUGFIX: bij inlineMode (genest binnen Taken & Meldingen) heeft de ouder-component
  // de taken al op status gefilterd (Open/Afgehandeld/Alle). Voorheen filterde deze
  // component ER BOVENOP nogmaals met zijn eigen "filter"-state, die altijd op "open"
  // start en nooit meesynct met de ouder — koos je bovenin "Afgehandeld", dan bleef
  // deze lijst hier binnenshuis nog op "open" filteren en toonde dus stilzwijgend
  // "Geen taken in deze categorie" terwijl er wel degelijk afgehandelde taken waren.
  // Inline vertrouwen we daarom puur op de al-gefilterde `taken`-prop.
  const gefilterd = taken
    .filter(t => {
      if (t.voor_rol === "huismeester" && rolNaam !== "huismeester" && rolNaam !== "backoffice" && !(rolNaam === "collega" && isKamerControleTaak(t))) return false;
      if (t.voor_rol === "backoffice" && rolNaam !== "backoffice") return false;
      if (inlineMode) return true;
      if (filter === "open") return t.status === "open" || t.status === "geaccepteerd" || t.status === "bezig";
      if (filter === "geaccepteerd") return t.status === "geaccepteerd";
      if (filter === "gedaan") return t.status === "gedaan";
      return true;
    });

  // Groepeer (alleen inline, en alleen als de lijst daadwerkelijk beide bevat):
  // eerst wat nog opgepakt moet worden, dan wat al ingepland staat — gesorteerd op
  // eerstvolgende inplandatum. Zo verdwijnt niets uit beeld, maar staat het niet
  // langer door elkaar op basis van toevallige aanmaakdatum.
  const takenNogOppakken = gefilterd.filter(t => t.status !== "geaccepteerd");
  const takenAlIngepland = gefilterd.filter(t => t.status === "geaccepteerd")
    .sort((a,b) => new Date(a.ingepland_op||a.geaccepteerd_op||"9999-12-31") - new Date(b.ingepland_op||b.geaccepteerd_op||"9999-12-31"));
  const toonTakenGroepen = inlineMode && !verbergKop && takenNogOppakken.length > 0 && takenAlIngepland.length > 0;
  const takenGesorteerd = toonTakenGroepen ? [...takenNogOppakken, ...takenAlIngepland] : gefilterd;

  async function accepteerTaak(taak, datum, opmerking) {
    // 04-11-2026: ook gebruikt voor "Verplaatsen" (taak al ingepland). ingepland_op meezetten,
    // anders wint een oude ingepland_op het van de nieuwe datum (to-do sorteert op
    // ingepland_op || geaccepteerd_op) en lijkt verplaatsen niets te doen.
    const verplaatst = taak.status === "geaccepteerd";
    await onUpdate(taak.id, {
      status: "geaccepteerd",
      ...(datum ? { ingepland_op: datum } : {}),
      geaccepteerd_op: datum,
      geaccepteerd_door: gebruiker.naam,
      geaccepteerd_opmerking: opmerking || null,
    });
    // Bericht naar aanmaker
    if (taak.aangemaakt_door && taak.aangemaakt_door !== gebruiker.naam) {
      const huis = houses.find(h=>h.id===taak.woning_id);
      await supabase.from("berichten").insert([{
        tekst: `Ik heb jouw taak ${verplaatst ? "verplaatst naar" : "opgepakt en ingepland op"} ${datum ? new Date(datum).toLocaleDateString("nl-NL") : "een nader te bepalen datum"}.${opmerking ? " " + opmerking : ""}`,
        van: gebruiker.naam,
        aan: taak.aangemaakt_door,
        onderwerp: `✅ Taak ingepland: ${taak.titel}`,
        koppeling_type: "taak",
        koppeling_id: taak.id,
        koppeling_label: taak.titel,
        gelezen_door: [gebruiker.naam],
      }]);
      stuurMail({
        type: "📅 Taak ingepland door huismeester",
        type_icon: "📅",
        medewerker: taak.aangemaakt_door,
        woning: huis ? `${huis.adres}, ${huis.stad}` : "—",
        kamer: taak.kamer ? `Kamer ${taak.kamer}` : "—",
        datum: datum || new Date().toISOString().slice(0,10),
        ingediend_door: gebruiker.naam,
        opmerkingen: `Taak "${taak.titel}" is ingepland op ${datum ? new Date(datum).toLocaleDateString("nl-NL") : "nader te bepalen"}.${opmerking ? " Opmerking: " + opmerking : ""}`,
      });
    }
    showToast(tx("✓ Taak geaccepteerd & collega geïnformeerd"));
    setToonAccepteerMap(p=>({...p,[taak.id]:false}));
    setAccepteerMap(p=>({...p,[taak.id]:{datum:"",opmerking:""}}));
  }
  const selectedHouse = houses.find(h=>h.id===Number(nieuw.woning_id));

  async function voegToe() {
    if (!nieuw.titel.trim()) { showToast(tx("Vul een titel in"),"err"); return; }
    setSaving(true);
    await onAdd({titel:nieuw.titel.trim(),omschrijving:nieuw.omschrijving||null,woning_id:nieuw.woning_id?Number(nieuw.woning_id):null,kamer:nieuw.kamer||null,prioriteit:nieuw.prioriteit,voor_rol:nieuw.voor_rol||"iedereen"});
    setSaving(false);
    setNieuw({titel:"",omschrijving:"",woning_id:"",kamer:"",prioriteit:"middel",voor_rol:"iedereen"});
    setToonNieuwe(false);
  }

  const prioKleur={hoog:"#ef4444",middel:"#f59e0b",laag:C.groen};
  const prioIcon={hoog:"🔴",middel:"🟡",laag:"🟢"};

  return (
    <div>
      {!verbergKop && <SH titel={tx("📌 To-do lijst")} sub={tx("Meld problemen of klusjes per woning/kamer")}
        actie={<button className="btn-b" style={{padding:"9px 18px",fontSize:13}} onClick={()=>setToonNieuwe(!toonNieuwe)}>{tx("+ Taak toevoegen")}</button>} />}

      {toonNieuwe && (
        <div className="card" style={{marginBottom:20,borderTop:`3px solid ${C.groen}`}}>
          <div style={{fontWeight:700,fontSize:14,color:C.groen,marginBottom:16}}>{tx("Nieuwe taak / melding")}</div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:14,marginBottom:14}}>
            <div style={{gridColumn:"1/-1"}}>
              <label className="fl">{tx("Omschrijving probleem / taak *")}</label>
              <input className="fi" value={nieuw.titel} onChange={e=>setNieuw(p=>({...p,titel:e.target.value}))} placeholder={tx("bijv. Lamp kapot in keuken, Kraan lekt, Rookmelder piept...")} />
            </div>
            <div>
              <label className="fl">{tx("Woning")}</label>
              <select className="fs" value={nieuw.woning_id} onChange={e=>setNieuw(p=>({...p,woning_id:e.target.value,kamer:""}))}>
                <option value="">{tx("Algemeen / niet specifiek")}</option>
                {houses.map(h=><option key={h.id} value={h.id}>{tx(h.adres)}, {tx(h.stad)}</option>)}
              </select>
            </div>
            <div>
              <label className="fl">{tx("Kamer")}</label>
              <select className="fs" value={nieuw.kamer} onChange={e=>setNieuw(p=>({...p,kamer:e.target.value}))} disabled={!nieuw.woning_id}>
                <option value="">{tx("Geen specifieke kamer")}</option>
                {selectedHouse?.kamers.map(k=><option key={k.k} value={k.k}>{tx("Kamer")} {tx(k.k)}{k.naam?` – ${k.naam}`:""}</option>)}
              </select>
            </div>
            <div>
              <label className="fl">{tx("Prioriteit")}</label>
              <select className="fs" value={nieuw.prioriteit} onChange={e=>setNieuw(p=>({...p,prioriteit:e.target.value}))}>
                <option value="hoog">{tx("🔴 Hoog – spoedeisend")}</option>
                <option value="middel">{tx("🟡 Middel – deze week")}</option>
                <option value="laag">{tx("🟢 Laag – wanneer mogelijk")}</option>
              </select>
            </div>
            <div>
              <label className="fl">{tx("Voor wie?")}</label>
              <div style={{display:"flex",gap:8}}>
                {[["iedereen","👥 Iedereen"],["huismeester","🏠 Huismeester"],["backoffice","📊 Backoffice"]].map(([v,l])=>(
                  <div key={v} onClick={()=>setNieuw(p=>({...p,voor_rol:v}))}
                    style={{flex:1,border:`2px solid ${nieuw.voor_rol===v?C.blauw:C.border}`,borderRadius:8,padding:"8px",textAlign:"center",cursor:"pointer",background:nieuw.voor_rol===v?C.blauw+"10":"white",fontSize:12,fontWeight:600,color:nieuw.voor_rol===v?C.blauw:C.muted}}>
                    {tx(l)}
                  </div>
                ))}
              </div>
            </div>
            <div>
              <label className="fl">{tx("Extra toelichting")}</label>
              <input className="fi" value={nieuw.omschrijving} onChange={e=>setNieuw(p=>({...p,omschrijving:e.target.value}))} placeholder={tx("Optioneel...")} />
            </div>
          </div>
          <div style={{display:"flex",gap:10}}>
            <button className="btn-g" style={{flex:1,padding:"10px"}} onClick={voegToe} disabled={saving}>{saving?tx("⏳ Opslaan..."):tx("✓ Taak toevoegen")}</button>
            <button className="btn-out" onClick={()=>setToonNieuwe(false)}>{tx("Annuleren")}</button>
          </div>
        </div>
      )}

      {/* Inline (genest in Taken & Meldingen): de ouder heeft al een Open/Afgehandeld/Alle-
          filter, dus deze eigen knoppenrij is hier weggelaten i.p.v. een 2e, niet-gesynchte filter. */}
      {!inlineMode && (
        <div style={{display:"flex",gap:6,marginBottom:20}}>
          {[["open","Open & Ingepland"],["geaccepteerd","📅 Ingepland"],["gedaan","Gedaan"],["alle","Alle"]].map(([v,l])=>(
            <button key={v} onClick={()=>setFilter(v)}
              style={{background:filter===v?C.blauw:"white",color:filter===v?"white":C.muted,border:`1.5px solid ${filter===v?C.blauw:C.border}`,borderRadius:20,padding:"6px 16px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
              {tx(l)} {v==="open"&&<span style={{background:"#ef444430",color:"#ef4444",borderRadius:10,padding:"1px 6px",fontSize:11,marginLeft:4}}>{tx(taken.filter(t=>t.status==="open").length)}</span>}
            </button>
          ))}
        </div>
      )}

      {gefilterd.length===0 ? (
        <div className="card" style={{textAlign:"center",padding:"50px 20px"}}>
          <div style={{fontSize:40,marginBottom:10}}>📭</div>
          <div style={{color:C.muted}}>{tx("Geen taken in deze categorie")}</div>
        </div>
      ) : takenGesorteerd.map((t,idx)=>{
        const huis=houses.find(h=>h.id===t.woning_id);
        const gedaan=t.status==="gedaan";
        return (
          <Fragment key={t.id}>
          {toonTakenGroepen && idx===0 && (
            <div style={{fontSize:11,fontWeight:700,color:"#ef4444",letterSpacing:".6px",textTransform:"uppercase",marginBottom:8}}>{tx("🔴 Nog oppakken (")}{tx(takenNogOppakken.length)})</div>
          )}
          {toonTakenGroepen && idx===takenNogOppakken.length && (
            <div style={{fontSize:11,fontWeight:700,color:"#7c3aed",letterSpacing:".6px",textTransform:"uppercase",marginTop:18,marginBottom:8}}>{tx("📅 Al ingepland (")}{tx(takenAlIngepland.length)})</div>
          )}
          <div className={`taak-card ${t.prioriteit==="hoog"?"urgent":""} ${gedaan?"gedaan":""}`}>
            <div style={{display:"flex",alignItems:"flex-start",gap:12}}>
              <span style={{fontSize:20,marginTop:2}}>{prioIcon[t.prioriteit]||"🟢"}</span>
              <div style={{flex:1}}>
                <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap",marginBottom:4}}>
                  <span style={{fontWeight:700,fontSize:15,color:gedaan?C.muted:C.text,textDecoration:gedaan?"line-through":"none"}}>{tx(t.titel)}</span>
                  <span className="badge" style={{background:prioKleur[t.prioriteit]+"18",color:prioKleur[t.prioriteit]}}>{tx(t.prioriteit)?.toUpperCase()}</span>
                  {gedaan&&<span className="badge" style={{background:"#f0fdf4",color:C.groen}}>{tx("GEDAAN")}</span>}
                  {t.status==="geaccepteerd"&&<span className="badge" style={{background:"#f0fdf4",color:C.groen}}>{tx("📅 INGEPLAND")}</span>}
                  {t.status==="bezig"&&<span className="badge" style={{background:"#fffbeb",color:"#b45309"}}>{tx("🔄 BEZIG")}</span>}
                  {t.geblokkeerd&&<span className="badge" style={{background:"#fef2f2",color:"#ef4444"}}>{tx("🚫 GEBLOKKEERD")}</span>}
                  {/* Voor_rol badge — klikbaar voor backoffice om te wijzigen */}
                  {isBackoffice ? (
                    <select value={t.voor_rol||"iedereen"}
                      onChange={e=>onUpdate(t.id,{voor_rol:e.target.value})}
                      onClick={e=>e.stopPropagation()}
                      style={{fontSize:11,fontWeight:700,borderRadius:10,padding:"2px 8px",border:"none",cursor:"pointer",fontFamily:"inherit",
                        background:t.voor_rol==="huismeester"?"#f0fdf4":t.voor_rol==="backoffice"?C.blauw+"15":"#f0f4f8",
                        color:t.voor_rol==="huismeester"?C.groen:t.voor_rol==="backoffice"?C.blauw:C.muted}}>
                      <option value="huismeester">{tx("🏠 Huismeester")}</option>
                      <option value="backoffice">{tx("📊 Backoffice")}</option>
                      <option value="iedereen">{tx("👥 Iedereen")}</option>
                    </select>
                  ) : (
                    <span>
                      {t.voor_rol==="huismeester"&&<span className="badge" style={{background:"#f0fdf4",color:C.groen}}>{tx("🏠 Huismeester")}</span>}
                      {t.voor_rol==="backoffice"&&<span className="badge" style={{background:C.blauw+"15",color:C.blauw}}>{tx("📊 Backoffice")}</span>}
                      {/* Collega-taken (bijv. "Aankomst bevestigen") zijn niet hard aan één
                          persoon gekoppeld — elke collega kan 'm nog afvinken als vangnet —
                          maar de melder is de bedoelde eigenaar. Dit maakt dat zichtbaar. */}
                      {t.voor_rol==="collega"&&(t.aangemaakt_door===gebruiker?.naam
                        ? <span className="badge" style={{background:"#fef9c3",color:"#a16207"}}>{tx("🙋 Bevestig dit zelf")}</span>
                        : <span className="badge" style={{background:"#f0f4f8",color:C.muted}}>{tx("👥 Van")} {t.aangemaakt_door||tx("collega")}</span>)}
                    </span>
                  )}
                </div>
                <div style={{fontSize:12,color:C.muted}}>
                  {huis?`📍 ${huis.adres}, ${huis.stad}`:tx("📋 Algemeen")}{t.kamer?txv(" · Kamer {0}", t.kamer):""}
                  {" · "}{tx("Toegevoegd door")} {tx(t.aangemaakt_door)}{t.created_at?` · ${fmtFull(t.created_at)}`:""}
                </div>
                {t.ingepland_op && t.status!=="geaccepteerd" && (
                  <div style={{fontSize:12,fontWeight:700,color:"#7c3aed",marginTop:3}}>
                    {tx("📅 Gepland voor:")} {fmtDate(t.ingepland_op)}
                  </div>
                )}
                {t.geblokkeerd && t.blokkade_reden && (
                  <div style={{fontSize:12,color:"#ef4444",marginTop:4,background:"#fef2f2",border:"1px solid #fecaca",borderRadius:8,padding:"6px 10px"}}>
                    🚫 {tx(t.blokkade_reden)}
                  </div>
                )}
                {t.omschrijving&&<div style={{fontSize:13,color:C.muted,marginTop:4,fontStyle:"italic"}}>"{tx(t.omschrijving)}"</div>}
                {t.status==="geaccepteerd" && (
                  <div style={{marginTop:6,background:"#f0fdf4",border:"1px solid #bbf7d0",borderRadius:8,padding:"8px 12px"}}>
                    <div style={{fontSize:12,fontWeight:700,color:C.groen}}>{tx("📅 Opgepakt door")} {tx(t.geaccepteerd_door)}</div>
                    {t.geaccepteerd_op && <div style={{fontSize:12,color:C.groen,marginTop:2}}>{tx("Ingepland op")} {fmtDate(t.geaccepteerd_op)}</div>}
                    {t.geaccepteerd_opmerking && <div style={{fontSize:12,color:C.muted,fontStyle:"italic",marginTop:2}}>"{tx(t.geaccepteerd_opmerking)}"</div>}
                  </div>
                )}
                {/* Controle checkboxes voor verhuizing taken */}
                {((t.titel?.includes("Kamer controleren") && (isHuismeester || isBackoffice || (isCollega && (t.voor_rol === "collega" || isKamerControleTaak(t))))) || (t.titel?.includes("Verhuizing voltooid") && (isHuismeester || isCollega || isBackoffice))) && !gedaan && (
                  <div style={{marginTop:10,background:"#fffbeb",border:"1px solid #fcd34d",borderRadius:10,padding:"12px 14px"}}>
                    <div style={{fontSize:12,fontWeight:700,color:"#b45309",marginBottom:10}}>{tx("✅ Controlepunten afvinken")}</div>
                    {/* 29-10-2026 (vraag Hans): duidelijk maken dat dit over de NIEUWE kamer gaat en hoe je afrondt */}
                    {t.titel?.includes("Verhuizing voltooid") && (
                      <div style={{fontSize:12,color:"#92400e",marginBottom:8,lineHeight:1.5}}>
                        {txv("Dit gaat over de NIEUWE kamer: {0} K{1}. De oude kamer controleert de huismeester in een aparte taak.", huis?.adres||"?", t.kamer||"?")}<br/>
                        {tx("Geen slot op de deur? Kies \"Geen sleutel\". Vink alles af en klik daarna op ✓ Gedaan.")}
                      </div>
                    )}
                    {(t.titel?.includes("Verhuizing voltooid") ? [
                      {key:"sleutel1", label:"🔑 Sleutel 1 uitgereikt"},
                      {key:"sleutel2", label:"🔑 Sleutel 2 uitgereikt (indien 2 sleutels)"},
                      {key:"geen_sleutel", label:"🚪 Geen sleutel (deur zonder slot)"},
                      {key:"kamer_klaar", label:"🏠 Medewerker woont nu in deze (nieuwe) kamer"},
                    ] : [
                      {key:"schoon", label:"🧹 Kamer schoon"},
                      {key:"sleutel1", label:"🔑 Sleutel 1 ingeleverd"},
                      {key:"sleutel2", label:"🔑 Sleutel 2 ingeleverd (indien van toepassing)"},
                      {key:"geen_sleutel", label:"🚪 Geen sleutel (deur zonder slot)"},
                    ]).map(({key, label}) => {
                      const checked = (t.notitie||"").includes(`[✓ ${key}]`);
                      return (
                        <div key={key} onClick={async()=>{
                          const oud = t.notitie||"";
                          const alleKeys = t.titel?.includes("Verhuizing voltooid") ? ["sleutel1","kamer_klaar"] : ["schoon","sleutel1"];
                          const isAf = (n, k) => n.includes("[✓ "+k+"]") || (k === "sleutel1" && n.includes("[✓ geen_sleutel]"));
                          // 24-11-2026 (melding huismeester, Stelian Simion): een per ongeluk gezet vinkje
                          // ("Kamer schoon" terwijl de kamer vies was) kon niet meer weg. Uitvinken mag nu
                          // zolang de taak niet op gedaan staat.
                          if(checked) {
                            const nieuwNotitie = oud.replace("[✓ "+key+"]","").replace(/\s{2,}/g," ").trim();
                            const wasCompleet = alleKeys.every(k => isAf(oud, k));
                            const nogCompleet = alleKeys.every(k => isAf(nieuwNotitie, k));
                            if (wasCompleet && !nogCompleet) {
                              if (!window.confirm(tx("Vinkje weghalen? De controle was al afgerond en backoffice is al geïnformeerd. Backoffice krijgt nu een bericht dat de controle is ingetrokken."))) return;
                            }
                            await onUpdate(t.id, {notitie: nieuwNotitie || null});
                            if (wasCompleet && !nogCompleet) {
                              const isVerhuizingVoltooid = t.titel?.includes("Verhuizing voltooid");
                              const isVertrek = t.titel?.includes("na vertrek");
                              // Oude kamer terug op "Controle" — alleen als er nog niemand anders in zit
                              let kamerTerug = false;
                              if (!isVerhuizingVoltooid && t.woning_id && t.kamer) {
                                const { data: vers } = await supabase.from("woningen").select("kamers").eq("id", t.woning_id).single();
                                const k = (vers?.kamers||[]).find(x => String(x.k) === String(t.kamer));
                                if (k && !k.naam && k.status === "Beschikbaar") {
                                  kamerTerug = await patchKamer(t.woning_id, { [t.kamer]: { status: "Controle" } });
                                }
                              }
                              const tekst = isVerhuizingVoltooid
                                ? `Controle ingetrokken door ${gebruiker?.naam||"collega"}: "${label}" is weer uitgevinkt bij "${t.titel}". Kamer ${t.kamer||""} is NIET automatisch aangepast — controleer de kamerstatus.`
                                : `Controle ingetrokken door ${gebruiker?.naam||"huismeester"}: "${label}" is weer uitgevinkt. Kamer ${t.kamer||""} is ${kamerTerug ? "terug op Controle gezet" : "NIET aangepast (zit al iemand in of status gewijzigd) — controleer handmatig"}.${isVertrek ? " Borg NIET terugbetalen tot de controle opnieuw is afgerond — check of er al een terugbetaalpost in de Borgmodule staat." : ""}`;
                              await supabase.from("berichten").insert([{
                                tekst,
                                van: gebruiker?.naam||"Huismeester",
                                aan: null,
                                onderwerp: `↩ Controle ingetrokken — ${t.titel}`,
                                koppeling_type: "taak",
                                koppeling_id: t.id,
                                koppeling_label: t.titel,
                                gelezen_door: [gebruiker?.naam||"Huismeester"],
                              }]);
                              showToast(tx("↩ Vinkje weggehaald — backoffice is geïnformeerd"));
                            }
                            return;
                          }
                          const nieuwNotitie = oud ? oud+" [✓ "+key+"]" : "[✓ "+key+"]";
                          // Voorkomen van per-ongeluk-afronden: vóórdat de kamer automatisch wordt
                          // vrijgegeven/bezet gezet, eerst expliciet bevestigen.
                          if (alleKeys.every(k => isAf(nieuwNotitie, k)) && !alleKeys.every(k => isAf(oud, k))) {
                            const vraag = t.titel?.includes("Verhuizing voltooid")
                              ? tx("Klopt het? Sleutel uitgereikt én medewerker woont nu in deze kamer. De kamer wordt direct op bezet gezet.")
                              : tx("Klopt het? Kamer is echt SCHOON én sleutel(s) zijn ingeleverd. De kamer wordt direct vrijgegeven voor een nieuwe bewoner.");
                            if (!window.confirm(vraag)) return;
                          }
                          await onUpdate(t.id, {notitie: nieuwNotitie});
                          // Check of nu alles afgevinkt is
                          // BUGFIX — alle checkbox-keys van deze checklist moeten hier staan (sleutel2 ontbrak),
                          // en er moet een guard zijn tegen herhaald vuren: zonder wasAlAfgevinkt-check vuurde dit
                          // blok (bericht + mail + borg-terugbetaling) een 2e keer zodra een extra checkbox werd
                          // aangevinkt nadat de set al compleet was — zie dubbel bericht bij Wojciech Karbowski.
                          // BUGFIX (13-10-2026, Dirtu): sleutel2 is "indien van toepassing" en mag de afronding
                          // niet blokkeren. Bij 1 sleutel werd de kamer anders nooit vrijgegeven, terwijl de taak
                          // wél op gedaan kwam (via de gewone gedaan-knop) en de melding automatisch dichtging.
                          // "Geen sleutel (deur zonder slot)" telt als vervanger van sleutel 1 (28-10-2026, Pelkowski):
                          // zonder deze optie vinkten collega's sleutel 1 af terwijl er geen sleutel was.
                          const wasAlAfgevinkt = alleKeys.every(k => isAf(t.notitie||"", k));
                          const alleAfgevinkt = alleKeys.every(k => isAf(nieuwNotitie, k));
                          if (alleAfgevinkt && !wasAlAfgevinkt) {
                            const isVertrek = t.titel?.includes("na vertrek");
                            const isVerhuizingControle = t.titel?.includes("Kamer controleren na verhuizing");
                            const isVerhuizingVoltooid = t.titel?.includes("Verhuizing voltooid");
                            const medewerkerNaam = t.titel
                              ?.replace("Kamer controleren na verhuizing — ","")
                              .replace("Kamer controleren na vertrek — ","")
                              .replace("Verhuizing voltooid — sleutel uitreiken ","") || "";
                            
                            // BUGFIX (Fase 1, 2026-08-07): alle 3 kamer-writes hieronder gaan via
                            // patchKamer() — die leest vlak voor het schrijven altijd vers uit de
                            // database i.p.v. te vertrouwen op de mogelijk verouderde lokale
                            // `houses`-state. Zelfde dubbele-write-race als bij de verhuizing-flow
                            // (commit 009d81b) kon hier ook optreden als twee taken van hetzelfde
                            // pand kort na elkaar werden afgevinkt.

                            // Bij vertrek: kamer op Beschikbaar zetten
                            if (isVertrek && t.woning_id && t.kamer) {
                              const kamerResultaat = await veiligKamerVrijmaken(t.woning_id, t.kamer, t.titel, medewerkerNaam);
                              if (!kamerResultaat.ok && kamerResultaat.huidigeNaam) {
                                showToast(txv("⚠ Kamer {0} niet leeggemaakt — {1} zit er al in. Backoffice is gewaarschuwd, controleer handmatig.", t.kamer, kamerResultaat.huidigeNaam), "err");
                              }
                            }
                            // Bij verhuizing (oude kamer): zodra huismeester "schoon" + "sleutel
                            // ingeleverd" afvinkt, kamer direct op Beschikbaar zetten. Voorheen gebeurde dit
                            // pas als iemand de onderliggende melding ook nog apart op "Verwerkt" zette —
                            // een stap die makkelijk vergeten werd, waardoor de kamer op "Controle" bleef hangen.
                            if (isVerhuizingControle && t.woning_id && t.kamer) {
                              const kamerResultaat = await veiligKamerVrijmaken(t.woning_id, t.kamer, t.titel);
                              if (!kamerResultaat.ok && kamerResultaat.huidigeNaam) {
                                showToast(txv("⚠ Kamer {0} niet leeggemaakt — {1} zit er al in. Backoffice is gewaarschuwd, controleer handmatig.", t.kamer, kamerResultaat.huidigeNaam), "err");
                              }
                            }
                            // Bij verhuizing (nieuwe kamer): zodra huismeester sleutel(s) uitgereikt +
                            // "kamer klaar" afvinkt, kamer direct op Bezet zetten (met naam erin, voor de
                            // zekerheid opnieuw gezet). Dit was de kern van de eerdere melding van Liset:
                            // deze stap gebeurde voorheen ALLEEN als iemand de melding zelf óók nog los op
                            // "Verwerkt in administratie" zette. Gebeurde dat niet (of werd de kamer per
                            // ongeluk via "Reservering annuleren" leeggemaakt), dan kwam de medewerker
                            // nooit in de nieuwe kamer terecht en verdween hij/zij volledig uit het overzicht.
                            // Naam alleen meegeven als bekend — anders blijft de naam staan die net vers
                            // uit de database is gelezen (nooit een lokale, mogelijk verouderde k.naam).
                            // BUGFIX (13-10-2026, Dirtu): een verhuizing-taak die pas wordt afgevinkt NA een
                            // vertrekmelding van dezelfde medewerker mag de kamer niet opnieuw op bezet zetten.
                            if (isVerhuizingVoltooid && t.woning_id && t.kamer) {
                              const latereVertrek = medewerkerNaam ? await heeftVertrekNa(medewerkerNaam, t.created_at) : false;
                              if (latereVertrek) {
                                showToast(txv("ℹ️ {0} is inmiddels vertrokken — kamer {1} niet op bezet gezet.", medewerkerNaam, t.kamer));
                              } else {
                                // 19-11-2026: "Lopend" i.p.v. oude status "Bezet" (telt niet als bewoond) + aankomstDatum leeg,
                                // anders bleef de kamer als niet-bewoond/Gereserveerd hangen (Calin Ababei).
                                await patchKamer(t.woning_id, { [t.kamer]: { status: "Lopend", aankomstDatum: "", ...(medewerkerNaam ? { naam: medewerkerNaam } : {}) } });
                              }
                            }

                            // 1. Bericht naar backoffice
                            const berichtTekst = isVerhuizingVoltooid
                              ? `Verhuizing voltooid voor ${medewerkerNaam}: ${nieuwNotitie.includes("[✓ geen_sleutel]") ? "geen sleutel (deur zonder slot)" : "sleutel(s) uitgereikt ✓"}, woont in nieuwe kamer ✓. Borg loopt door — NIET terugbetalen. Check of extra borg of km-vergoeding aanpassing nodig is.`
                              : isVertrek
                                ? `Kamer ${t.kamer||""} is gecontroleerd en klaar: kamer schoon ✓, sleutel(s) ingeleverd ✓. Borg kan worden terugbetaald.`
                                // 24-11-2026: bij verhuizing loopt de borg door — niet "terugbetalen" melden.
                                : `Oude kamer ${t.kamer||""} is gecontroleerd en vrijgegeven: kamer schoon ✓, sleutel(s) ingeleverd ✓. Verhuizing — borg loopt door, NIET terugbetalen.`;
                            await supabase.from("berichten").insert([{
                              tekst: berichtTekst,
                              van: gebruiker?.naam||"Huismeester",
                              aan: null,
                              onderwerp: isVerhuizingVoltooid ? `✅ Verhuizing voltooid — ${medewerkerNaam}` : isVertrek ? `✅ Kamer klaar + borg terugbetalen — ${medewerkerNaam}` : `✅ Oude kamer vrijgegeven (verhuizing) — ${medewerkerNaam}`,
                              koppeling_type: "taak",
                              koppeling_id: t.id,
                              koppeling_label: t.titel,
                              gelezen_door: [gebruiker?.naam||"Huismeester"],
                            }]);

                            // 2. Borgplan zoeken voor deze medewerker en extra "terugbetalen" post toevoegen
                            // Alleen bij definitief vertrek — niet bij verhuizing (borg loopt dan door)
                            if (medewerkerNaam && isVertrek) {
                              const { data: borgPlan } = await supabase.from("borg_plannen")
                                .select("id, naam_medewerker, totaal_borg, ingehouden")
                                .eq("naam_medewerker", medewerkerNaam)
                                .eq("status", "actief")
                                .limit(1);
                              if (borgPlan && borgPlan.length > 0) {
                                const plan = borgPlan[0];
                                const terug = Number(plan.ingehouden);
                                if (terug > 0) {
                                  await supabase.from("borg_extra").insert([{
                                    plan_id: plan.id,
                                    naam_medewerker: medewerkerNaam,
                                    omschrijving: `Borg terugbetalen — kamer schoon + sleutels ingeleverd (K${t.kamer||""})`,
                                    bedrag: terug,
                                    type: "terugbetalen",
                                    status: "open",
                                  }]);
                                }
                              }
                            }

                            // 3. Mail sturen
                            stuurMail(isVerhuizingVoltooid ? {
                              type: "✅ Verhuizing voltooid",
                              type_icon: "✅",
                              medewerker: medewerkerNaam || "—",
                              woning: huis ? `${huis.adres}, ${huis.stad}` : "—",
                              kamer: `Kamer ${t.kamer||""}`,
                              datum: new Date().toISOString().slice(0,10),
                              ingediend_door: gebruiker?.naam||"Collega",
                              opmerkingen: `${nieuwNotitie.includes("[✓ geen_sleutel]") ? "Geen sleutel (deur zonder slot)" : "Sleutel(s) uitgereikt ✓"} · Woont in nieuwe kamer ✓ · Borg loopt door (niet terugbetalen)`,
                            } : !isVertrek ? {
                              type: "✅ Oude kamer vrijgegeven (verhuizing)",
                              type_icon: "✅",
                              medewerker: medewerkerNaam || "—",
                              woning: huis ? `${huis.adres}, ${huis.stad}` : "—",
                              kamer: `Kamer ${t.kamer||""}`,
                              datum: new Date().toISOString().slice(0,10),
                              ingediend_door: gebruiker?.naam||"Huismeester",
                              opmerkingen: "Kamer schoon ✓ · Sleutel(s) ingeleverd ✓ · Verhuizing: borg loopt door (NIET terugbetalen)",
                            } : {
                              type: "✅ Kamer klaar + borg terugbetalen",
                              type_icon: "✅",
                              medewerker: medewerkerNaam || "—",
                              woning: huis ? `${huis.adres}, ${huis.stad}` : "—",
                              kamer: `Kamer ${t.kamer||""}`,
                              datum: new Date().toISOString().slice(0,10),
                              ingediend_door: gebruiker?.naam||"Huismeester",
                              opmerkingen: "Kamer schoon ✓ · Sleutel(s) ingeleverd ✓ · Borg terugbetalen aan medewerker",
                            });
                          }
                        }} style={{display:"flex",alignItems:"center",gap:10,padding:"6px 0",borderBottom:"1px solid #fcd34d",cursor:"pointer"}}>
                          <div style={{width:20,height:20,borderRadius:4,border:`2px solid ${checked?"#4A9B3C":"#f59e0b"}`,background:checked?"#4A9B3C":"white",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                            {checked && <span style={{color:"white",fontSize:12,fontWeight:700}}>✓</span>}
                          </div>
                          <span style={{fontSize:13,color:checked?C.groen:C.text,fontWeight:checked?600:400,textDecoration:checked?"line-through":"none"}}>{tx(label)}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
                {t.ingepland_op&&<div style={{fontSize:12,color:"#7c3aed",fontWeight:600,marginTop:4}}>{tx("📅 Ingepland op")} {fmtDate(t.ingepland_op)}</div>}
                {t.huismeester_opmerking&&<div style={{fontSize:13,color:C.blauw,marginTop:4,background:C.blauw+"08",border:`1px solid ${C.blauw}20`,borderRadius:8,padding:"6px 10px"}}>💬 {tx(t.huismeester_opmerking)}</div>}
                {gedaan&&t.afgehandeld_door&&(
                  <div style={{marginTop:6}}>
                    <div style={{fontSize:12,color:C.groen}}>{tx("✓ Afgehandeld door")} {tx(t.afgehandeld_door)}{t.afgehandeld_op?` · ${fmtFull(t.afgehandeld_op)}`:""}</div>
                    {t.notitie&&<div style={{fontSize:13,color:C.muted,marginTop:3,fontStyle:"italic"}}>💬 "{tx(t.notitie)}"</div>}
                    {t.bijlages&&<BijlageWeergave bijlages={JSON.parse(t.bijlages||"[]")}/>}
                  </div>
                )}
                {gedaan&&(
                  <div style={{display:"flex",gap:8,marginTop:10,flexWrap:"wrap"}}>
                    {isHuismeester&&(
                      <button onClick={()=>onUpdate(t.id,{status:"open",afgehandeld_door:null,afgehandeld_op:null})}
                        style={{background:"white",border:`1.5px solid ${C.oranje}`,color:C.oranje,borderRadius:8,padding:"6px 12px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                        {tx("↩ Terugzetten naar open")}
                      </button>
                    )}
                    {toonNaOpmerkingMap[t.id] ? (
                      <div style={{width:"100%",background:C.bg,border:`1px solid ${C.border}`,borderRadius:10,padding:12,marginTop:4}}>
                        <input value={naOpmerkingMap[t.id]||""} onChange={e=>setNaOpmerkingMap(p=>({...p,[t.id]:e.target.value}))}
                          placeholder={tx("Voeg een opmerking toe...")} autoFocus
                          style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"8px 12px",fontSize:13,outline:"none",fontFamily:"inherit",boxSizing:"border-box",marginBottom:8}}/>
                        <div style={{display:"flex",gap:8}}>
                          <button onClick={()=>{
                            if(naOpmerkingMap[t.id]?.trim()) {
                              const bestaand = t.notitie || "";
                              const nieuw = bestaand ? bestaand + " | " + naOpmerkingMap[t.id].trim() : naOpmerkingMap[t.id].trim();
                              onUpdate(t.id,{notitie: nieuw});
                              setNaOpmerkingMap(p=>({...p,[t.id]:""}));
                              setToonNaOpmerkingMap(p=>({...p,[t.id]:false}));
                            }
                          }} style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"7px 16px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                            {tx("✓ Opslaan")}
                          </button>
                          <button onClick={()=>setToonNaOpmerkingMap(p=>({...p,[t.id]:false}))}
                            style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"7px 12px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                            {tx("Annuleren")}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button onClick={()=>setToonNaOpmerkingMap(p=>({...p,[t.id]:true}))}
                        style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"6px 12px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                        {tx("💬 Opmerking toevoegen")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
            {!gedaan&&(
              bevestigMap[t.id] ? (
                (()=>{
                // Vertrek-/verhuiscontrole met niet-afgevinkte punten → toelichting + foto verplicht
                const ontbreekt = controleOntbreekt(t);
                const notitieTxt = (notitieMap[t.id]||"").trim();
                const aantalFotos = (fotoMap[t.id]||[]).length;
                const bewijsNodig = ontbreekt.length > 0;
                const fotoNodig = ontbreekt.includes("Kamer schoon"); // ontbrekende sleutel = geen foto nodig
                const magBevestigen = !bewijsNodig || (notitieTxt.length >= MIN_TOELICHTING && (!fotoNodig || aantalFotos >= 1));
                return (
                <div style={{marginTop:12,padding:"12px",background:C.groen+"08",border:`1px solid ${C.groen}30`,borderRadius:10}}>
                  {bewijsNodig && (
                    <div style={{background:"#fef2f2",border:"1px solid #fecaca",borderRadius:8,padding:"8px 10px",marginBottom:10,fontSize:12,color:"#b91c1c"}}>
                      {tx("⚠️ Niet afgevinkt:")} <strong>{ontbreekt.join(", ")}</strong>. {fotoNodig ? tx("Beschrijf wat er niet in orde is en voeg minimaal 1 foto toe.") : tx("Beschrijf wat er niet in orde is (bijv. sleutel niet ingeleverd).")}
                    </div>
                  )}
                  <label className="fl">{bewijsNodig ? tx("Wat is er niet in orde? (verplicht)") : tx("Opmerking bij afhandeling (optioneel)")}</label>
                  <input className="fi" value={notitieMap[t.id]||""} onChange={e=>setNotitieMap(p=>({...p,[t.id]:e.target.value}))}
                    placeholder={bewijsNodig ? tx("bijv. badkamer vies, vlekken op matras, sleutel 2 niet ingeleverd...") : tx("bijv. Lamp vervangen, kraan gerepareerd...")} style={{marginBottom:bewijsNodig && notitieTxt.length < MIN_TOELICHTING ? 2 : 10}}
                    autoFocus/>
                  {bewijsNodig && notitieTxt.length < MIN_TOELICHTING && (
                    <div style={{fontSize:11,color:"#b91c1c",marginBottom:10}}>{tx("Minimaal")} {tx(MIN_TOELICHTING)} {tx("tekens.")}</div>
                  )}
                  <div style={{marginBottom:12}}>
                    <BijlageUploader bestanden={fotoMap[t.id]||[]} setBestanden={v=>setFotoMap(p=>({...p,[t.id]:typeof v==="function"?v(p[t.id]||[]):v}))} label={fotoNodig ? tx("📸 Foto's (verplicht, minimaal 1)") : tx("📸 Foto's toevoegen (optioneel)")}/>
                  </div>
                  <div style={{display:"flex",gap:8}}>
                    <button className="btn-g" style={{flex:1,padding:"9px",opacity:magBevestigen?1:.5,cursor:magBevestigen?"pointer":"not-allowed"}}
                      disabled={!magBevestigen}
                      onClick={async()=>{
                        if (!magBevestigen) return;
                        const fotos = fotoMap[t.id]||[];
                        let fotoUrls = [];
                        if(fotos.length>0) fotoUrls = await uploadBijlages(fotos, "taken");
                        if (fotoNodig && fotoUrls.length === 0) { alert(tx("Foto uploaden mislukt. Probeer het opnieuw.")); return; }
                        onUpdate(t.id,{status:"gedaan",afgehandeld_door:gebruiker.naam,afgehandeld_op:new Date().toISOString(),notitie:notitieMap[t.id]||null,bijlages:fotoUrls.length>0?JSON.stringify(fotoUrls):null});
                        setFotoMap(p=>({...p,[t.id]:[]}));
                      }}>
                      {t.aangemaakt_door==="Systeem (statuscontrole)" && t.titel?.startsWith("Controleer aankomst") ? tx("✓ Is aangekomen — zet kamer op Lopend") : tx("✓ Bevestig als gedaan")}
                    </button>
                    <button className="btn-out" style={{padding:"9px 14px"}} onClick={()=>setBevestigMap(p=>({...p,[t.id]:false}))}>{tx("Annuleren")}</button>
                  </div>
                </div>
                );
                })()
              ) : toonAccepteerMap[t.id] ? (
                <div style={{marginTop:12,padding:"14px",background:"#f0fdf4",border:"1px solid #bbf7d0",borderRadius:10}}>
                  <div style={{fontWeight:700,fontSize:13,color:C.groen,marginBottom:12}}>{tx("📅 Taak accepteren & inplannen")}</div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:10}}>
                    <div>
                      <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("INPLANNEN OP DATUM")}</label>
                      <WeekDatePicker className="fi"
                        value={accepteerMap[t.id]?.datum||""}
                        onChange={v=>setAccepteerMap(p=>({...p,[t.id]:{...p[t.id],datum:v}}))}
                        autoFocus/>
                    </div>
                    <div>
                      <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("OPMERKING NAAR COLLEGA")}</label>
                      <input className="fi"
                        value={accepteerMap[t.id]?.opmerking||""}
                        onChange={e=>setAccepteerMap(p=>({...p,[t.id]:{...p[t.id],opmerking:e.target.value}}))}
                        placeholder={tx("bijv. pak dit dinsdag op na woning Almelo")}/>
                    </div>
                  </div>
                  <div style={{display:"flex",gap:8}}>
                    <button className="btn-g" style={{flex:1,padding:"9px"}}
                      onClick={()=>accepteerTaak(t, accepteerMap[t.id]?.datum||null, accepteerMap[t.id]?.opmerking||"")}>
                      {tx("✓ Accepteren & inplannen")}
                    </button>
                    <button className="btn-out" style={{padding:"9px 14px"}}
                      onClick={()=>setToonAccepteerMap(p=>({...p,[t.id]:false}))}>
                      {tx("Annuleren")}
                    </button>
                  </div>
                </div>
              ) : toonOpmerkingMap[t.id] ? (
                <div style={{marginTop:12,padding:"12px",background:C.blauw+"08",border:`1px solid ${C.blauw}20`,borderRadius:10}}>
                  <div style={{fontWeight:700,fontSize:13,color:C.blauw,marginBottom:10}}>{tx("📝 Opmerking & planning")}</div>
                  <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10,marginBottom:10}}>
                    <div>
                      <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("OPMERKING")}</label>
                      <input className="fi" value={opmerkingMap[t.id]||""} onChange={e=>setOpmerkingMap(p=>({...p,[t.id]:e.target.value}))}
                        placeholder={tx("bijv. onderdelen besteld, duurt 3 dagen...")} autoFocus/>
                    </div>
                    <div>
                      <label style={{fontSize:11,fontWeight:600,color:C.muted,display:"block",marginBottom:4}}>{tx("INPLANNEN OP")}</label>
                      <WeekDatePicker className="fi" value={planningMap2[t.id]||""} onChange={v=>setPlanningMap2(p=>({...p,[t.id]:v}))}/>
                    </div>
                  </div>
                  <div style={{display:"flex",gap:8}}>
                    <button className="btn-b" style={{flex:1,padding:"9px"}}
                      onClick={async()=>{
                        const updates = {};
                        if(opmerkingMap[t.id]) updates.huismeester_opmerking = opmerkingMap[t.id];
                        if(planningMap2[t.id]) updates.ingepland_op = planningMap2[t.id];
                        if(Object.keys(updates).length > 0) {
                          await onUpdate(t.id, updates);
                          stuurMail({
                            type: "💬 Opmerking op taak",
                            type_icon: "💬",
                            medewerker: gebruiker.naam,
                            woning: houses.find(h=>h.id===t.woning_id)?.adres || "Algemeen",
                            kamer: t.kamer ? `Kamer ${t.kamer}` : "—",
                            datum: new Date().toISOString().slice(0,10),
                            ingediend_door: gebruiker.naam,
                            opmerkingen: `Taak: ${t.titel}${opmerkingMap[t.id]?`. Opmerking: ${opmerkingMap[t.id]}`:""}${planningMap2[t.id]?`. Ingepland op: ${planningMap2[t.id]}`:""}`,
                          });
                          setToonOpmerkingMap(p=>({...p,[t.id]:false}));
                          setOpmerkingMap(p=>({...p,[t.id]:""}));
                          setPlanningMap2(p=>({...p,[t.id]:""}));
                        }
                      }}>
                      {tx("✓ Opslaan")}
                    </button>
                    <button className="btn-out" style={{padding:"9px 14px"}} onClick={()=>setToonOpmerkingMap(p=>({...p,[t.id]:false}))}>{tx("Annuleren")}</button>
                  </div>
                </div>
              ) : toonBlokkadeMap[t.id] ? (
                <div style={{marginTop:12,padding:"12px 14px",background:"#fef2f2",border:"1px solid #fecaca",borderRadius:10}}>
                  <div style={{fontWeight:700,fontSize:13,color:"#ef4444",marginBottom:10}}>{tx("🚫 Waarom lukt het niet?")}</div>
                  <input value={blokkadeMap[t.id]||""} onChange={e=>setBlokkadeMap(p=>({...p,[t.id]:e.target.value}))}
                    placeholder={tx("bijv. onderdeel niet beschikbaar, toegang geweigerd...")} autoFocus
                    style={{width:"100%",background:"white",border:"1.5px solid #fecaca",borderRadius:8,color:C.text,padding:"8px 12px",fontSize:13,outline:"none",fontFamily:"inherit",boxSizing:"border-box",marginBottom:10}}/>
                  <div style={{display:"flex",gap:8}}>
                    <button onClick={async()=>{
                      if(!blokkadeMap[t.id]?.trim()) return;
                      await onUpdate(t.id,{
                        status:"open",
                        geblokkeerd:true,
                        blokkade_reden:blokkadeMap[t.id].trim(),
                        huismeester_opmerking: blokkadeMap[t.id].trim(),
                      });
                      stuurMail({
                        type:"🚫 Taak geblokkeerd",type_icon:"🚫",
                        medewerker:gebruiker?.naam,
                        woning:huis?`${huis.adres}, ${huis.stad}`:"—",
                        kamer:t.kamer?`Kamer ${t.kamer}`:"—",
                        datum:new Date().toISOString().slice(0,10),
                        ingediend_door:gebruiker?.naam,
                        opmerkingen:`Taak "${t.titel}" is geblokkeerd: ${blokkadeMap[t.id].trim()}`,
                      });
                      setToonBlokkadeMap(p=>({...p,[t.id]:false}));
                      setBlokkadeMap(p=>({...p,[t.id]:""}));
                    }} style={{background:"#ef4444",color:"white",border:"none",borderRadius:8,padding:"8px 18px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                      {tx("🚫 Opslaan & backoffice informeren")}
                    </button>
                    <button onClick={()=>setToonBlokkadeMap(p=>({...p,[t.id]:false}))}
                      style={{background:"white",border:"1.5px solid #fecaca",color:"#ef4444",borderRadius:8,padding:"8px 12px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                      {tx("Annuleren")}
                    </button>
                  </div>
                </div>
              ) : (
                <div style={{marginTop:8,display:"flex",justifyContent:"flex-end",gap:8,flexWrap:"wrap"}}>
                  {/* Bezig/kan niet alleen voor eigen rol */}
                  {(t.voor_rol==="huismeester" ? (isHuismeester || (rolNaam==="collega" && isKamerControleTaak(t))) : t.voor_rol==="backoffice" ? isBackoffice : true) && t.status !== "bezig" ? (
                    <button onClick={()=>onUpdate(t.id,{status:"bezig"})}
                      style={{background:"#fffbeb",border:"1.5px solid #f59e0b",color:"#b45309",borderRadius:8,padding:"8px 14px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                      {tx("🔄 Mee bezig")}
                    </button>
                  ) : (
                    <span style={{background:"#fffbeb",border:"1.5px solid #f59e0b",color:"#b45309",borderRadius:8,padding:"8px 14px",fontSize:13,fontWeight:600}}>
                      {tx("🔄 Mee bezig")}
                    </span>
                  )}
                  {(t.voor_rol==="huismeester" ? (isHuismeester || (rolNaam==="collega" && isKamerControleTaak(t))) : t.voor_rol==="backoffice" ? isBackoffice : true) && <button onClick={()=>setToonBlokkadeMap(p=>({...p,[t.id]:true}))}
                    style={{background:"#fef2f2",border:"1.5px solid #fecaca",color:"#ef4444",borderRadius:8,padding:"8px 14px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                    {tx("🚫 Kan niet")}
                  </button>}
                  {isHuismeester && (
                    <button style={{background:"#f0fdf4",border:`1.5px solid ${C.groen}`,color:C.groen,borderRadius:8,padding:"8px 14px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}
                      onClick={()=>setToonAccepteerMap(p=>({...p,[t.id]:true}))}>
                      {t.status === "geaccepteerd" ? tx("📅 Verplaatsen") : tx("📅 Inplannen")}
                    </button>
                  )}
                  {isHuismeester && (
                    <button style={{background:"white",border:`1.5px solid ${C.blauw}`,color:C.blauw,borderRadius:8,padding:"8px 14px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}
                      onClick={()=>setToonOpmerkingMap(p=>({...p,[t.id]:true}))}>
                      {tx("💬 Opmerking")}
                    </button>
                  )}
                  {/* Vertrek-aankondiging: bevestigen = daadwerkelijk vertrek melden (formulier voorgevuld) */}
                  {isVertrekBevestigTaak(t.titel) && onVertrekMelden && !isHuismeester && (
                    <button style={{background:"#ef4444",color:"white",border:"none",borderRadius:8,padding:"8px 16px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}
                      onClick={()=>onVertrekMelden(t)}>
                      {tx("🧳 Is vertrokken")}
                    </button>
                  )}
                  {/* Backoffice mag altijd afvinken, anderen alleen hun eigen rol.
                      Vertrek-bevestigtaak: alleen backoffice (afsluiten als vertrek niet doorgaat). */}
                  {(isBackoffice || (!isVertrekBevestigTaak(t.titel) && (t.voor_rol === "huismeester" ? (isHuismeester || (rolNaam==="collega" && isKamerControleTaak(t))) : t.voor_rol === "backoffice" ? isBackoffice : true))) && (
                    <button className="btn-g" style={{padding:"8px 16px",fontSize:13}}
                      onClick={()=>setBevestigMap(p=>({...p,[t.id]:true}))}>
                      {tx("✓ Gedaan")}
                    </button>
                  )}
                </div>
              )
            )}
          </div>
          </Fragment>
        );
      })}
    </div>
  );
}

// ─── CHECKLISTS ───────────────────────────────────────────────────────────────
function ChecklistView({ houses, checklists, checklistItems, onSave, gebruiker }) {
  const weekNr = () => { const d=new Date(); const j=new Date(Date.UTC(d.getFullYear(),0,1)); return Math.ceil((((d-j)/86400000)+j.getDay()+1)/7); };
  const kwartaal = () => Math.ceil((new Date().getMonth()+1)/3);
  const jaar = new Date().getFullYear();

  const isBackoffice = gebruiker?.rol==="backoffice";
  const isHuismeester = gebruiker?.rol==="huismeester";

  const [actief, setActief] = useState("wekelijks");
  const [geselecteerdeWoning, setGeselecteerdeWoning] = useState(isHuismeester ? (houses[0]?.id?.toString()||"all") : "all");
  const [saving, setSaving] = useState(false);
  const [toonHistorie, setToonHistorie] = useState(false);

  const weekSleutel = `${jaar}-W${weekNr()}`;
  const maandSleutel = `${jaar}-4W${Math.ceil(weekNr()/4)}`;
  const kwartaalSleutel = `${jaar}-Q${kwartaal()}`;

  function huidigeSleutel() {
    if (actief==="wekelijks") return weekSleutel;
    if (actief==="4wekelijks") return maandSleutel;
    return kwartaalSleutel;
  }

  const lijst = checklistItems.filter(i => i.type === actief).map(i => i.tekst);
  const dbSleutel = `${actief}_${huidigeSleutel()}_${geselecteerdeWoning}`;
  const bestaand = checklists.find(c=>c.sleutel===dbSleutel);
  const [afgevinkt, setAfgevinkt] = useState(bestaand?.items||[]);

  useEffect(()=>{
    const b=checklists.find(c=>c.sleutel===dbSleutel);
    setAfgevinkt(b?.items||[]);
  },[actief,geselecteerdeWoning,dbSleutel,checklists]);

  function toggleItem(item) {
    setAfgevinkt(prev=>prev.includes(item)?prev.filter(i=>i!==item):[...prev,item]);
  }

  async function opslaan() {
    setSaving(true);
    await onSave(actief, huidigeSleutel(), afgevinkt, geselecteerdeWoning==="all"?null:Number(geselecteerdeWoning));
    setSaving(false);
  }

  const pct = lijst.length > 0 ? Math.round((afgevinkt.length/lijst.length)*100) : 0;

  const typeInfo = {
    wekelijks:   {label:"Wekelijks",   icon:"📋", kleur:C.blauw,   periode:`Week ${weekNr()}, ${jaar}`},
    "4wekelijks":{label:"4-wekelijks", icon:"📅", kleur:C.groen,   periode:`Periode ${Math.ceil(weekNr()/4)}, ${jaar}`},
    kwartaal:    {label:"Kwartaal",    icon:"🏆", kleur:"#7c3aed", periode:`Q${kwartaal()} ${jaar}`},
  };

  // Historie: alle opgeslagen checklists voor huidige woning + type, gesorteerd op datum
  const historieItems = checklists
    .filter(c => {
      const woningMatch = geselecteerdeWoning==="all" ? !c.woning_id : c.woning_id===Number(geselecteerdeWoning);
      return c.sleutel?.startsWith(actief) && woningMatch && c.sleutel !== dbSleutel;
    })
    .sort((a,b) => new Date(b.updated_at||b.created_at) - new Date(a.updated_at||a.created_at))
    .slice(0, 10);

  const geselecteerdeHuis = houses.find(h=>h.id===Number(geselecteerdeWoning));


  return (
    <div>
      <SH titel={tx("✅ Checklists")} sub={tx("SNF-gecertificeerde controles per woning")} />

      

      {/* Type selector */}
      <div style={{display:"flex",gap:10,marginBottom:20,flexWrap:"wrap"}}>
        {Object.entries(typeInfo).map(([k,v])=>(
          <button key={k} onClick={()=>setActief(k)}
            style={{flex:1,minWidth:140,background:actief===k?v.kleur:"white",color:actief===k?"white":C.text,border:`2px solid ${actief===k?v.kleur:C.border}`,borderRadius:12,padding:"12px 16px",cursor:"pointer",fontFamily:"inherit",transition:"all .2s",textAlign:"left"}}>
            <div style={{fontSize:20,marginBottom:4}}>{tx(v.icon)}</div>
            <div style={{fontWeight:700,fontSize:14}}>{tx(v.label)}</div>
            <div style={{fontSize:11,opacity:.8,marginTop:2}}>{tx(v.periode)}</div>
            <div style={{fontSize:11,opacity:.6,marginTop:1}}>{tx(checklistItems.filter(i=>i.type===k).length)} {tx("items")}</div>
          </button>
        ))}
      </div>

      {/* Woning selector — altijd zichtbaar voor huismeester en backoffice */}
      <div style={{marginBottom:20}}>
        <label className="fl">{tx("Woning selecteren")}</label>
        <select className="fs" style={{maxWidth:400}} value={geselecteerdeWoning} onChange={e=>setGeselecteerdeWoning(e.target.value)}>
          {isBackoffice && <option value="all">{tx("Alle woningen (overzicht)")}</option>}
          {houses.map(h=><option key={h.id} value={h.id}>{tx(h.adres)}, {tx(h.stad)}</option>)}
        </select>
      </div>

      {/* Checklist voor geselecteerde woning */}
      <div className="card" style={{borderTop:`4px solid ${typeInfo[actief]?.kleur||C.blauw}`,marginBottom:16}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:16}}>
          <div>
            <div style={{fontWeight:800,fontSize:16,color:typeInfo[actief]?.kleur||C.blauw}}>{typeInfo[actief]?.icon||"📋"} {typeInfo[actief]?.label||actief} — {typeInfo[actief]?.periode||""}</div>
            <div style={{fontSize:13,color:C.muted,marginTop:2}}>
              {geselecteerdeHuis ? `${geselecteerdeHuis.adres}, ${geselecteerdeHuis.stad}` : tx("Alle woningen")}
            </div>
          </div>
          <div style={{textAlign:"right"}}>
            <div style={{fontSize:28,fontWeight:800,color:pct===100?C.groen:typeInfo[actief]?.kleur||C.blauw}}>{tx(pct)}%</div>
            <div style={{fontSize:11,color:C.muted}}>{tx(afgevinkt.length)}/{tx(lijst.length)} {tx("gedaan")}</div>
          </div>
        </div>

        <div style={{background:C.bg,borderRadius:99,height:8,marginBottom:20,overflow:"hidden"}}>
          <div style={{height:"100%",background:pct===100?C.groen:typeInfo[actief]?.kleur||C.blauw,borderRadius:99,width:`${pct}%`,transition:"width .3s"}}/>
        </div>

        {lijst.length === 0 ? (
          <div style={{textAlign:"center",padding:"30px",color:C.muted,fontSize:13}}>
            {tx("Nog geen items voor dit type checklist.")}
            {isBackoffice && tx(" Voeg items toe via Beheer → Checklists.")}
          </div>
        ) : lijst.map((item,i)=>{
          const checked=afgevinkt.includes(item);
          return (
            <div key={i} className={`chk-item ${checked?"done":""}`}
              onClick={()=>toggleItem(item)}
              style={{cursor:"pointer"}}>
              <div style={{width:22,height:22,borderRadius:6,border:`2px solid ${checked?C.groen:C.border}`,background:checked?C.groen:"white",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,transition:"all .15s"}}>
                {checked&&<span style={{color:"white",fontSize:13,fontWeight:700}}>✓</span>}
              </div>
              <span style={{fontSize:13,color:checked?C.groenDark:C.text,textDecoration:checked?"line-through":"none",fontWeight:checked?500:400}}>{tx(item)}</span>
            </div>
          );
        })}

        {lijst.length>0&&(
          <div style={{marginTop:20,display:"flex",gap:10}}>
            <button className="btn-g" style={{flex:1,padding:12}} onClick={opslaan} disabled={saving}>
              {saving?tx("⏳ Opslaan..."):tx("💾 Voortgang opslaan")}
            </button>
            {afgevinkt.length>0&&<button className="btn-out" onClick={()=>setAfgevinkt([])}>{tx("Reset")}</button>}
          </div>
        )}

        {bestaand&&<div style={{marginTop:12,fontSize:12,color:C.muted}}>{tx("Laatst opgeslagen door")} {tx(bestaand.aangemaakt_door)} — {bestaand.updated_at?fmtFull(bestaand.updated_at):fmtFull(bestaand.created_at)}</div>}
      </div>

      {/* Historie */}
      {historieItems.length > 0 && (
        <div>
          <button onClick={()=>setToonHistorie(!toonHistorie)}
            style={{background:"none",border:"none",color:C.blauw,fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit",padding:"4px 0",marginBottom:10}}>
            {toonHistorie?"▲":"▼"} {tx("Vorige weken bekijken (")}{tx(historieItems.length)})
          </button>
          {toonHistorie && (
            <div style={{display:"grid",gap:10}}>
              {historieItems.map((c,i)=>{
                const itemsLijst = checklistItems.filter(it=>it.type===actief);
                const totaal = itemsLijst.length;
                const gedaan = (c.items||[]).length;
                const p = totaal>0?Math.round((gedaan/totaal)*100):0;
                const periode = c.sleutel?.split("_")?.[1]||"?";
                return (
                  <div key={i} className="card" style={{padding:"14px 18px",opacity:.85}}>
                    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
                      <div>
                        <div style={{fontWeight:700,fontSize:13,color:C.text}}>{tx(periode)}</div>
                        <div style={{fontSize:12,color:C.muted}}>{tx("Opgeslagen door")} {tx(c.aangemaakt_door)} — {fmtFull(c.updated_at||c.created_at)}</div>
                      </div>
                      <div style={{fontWeight:800,fontSize:18,color:p===100?C.groen:p>50?"#f59e0b":C.rood||"#ef4444"}}>{tx(p)}%</div>
                    </div>
                    <div style={{background:C.bg,borderRadius:99,height:6,overflow:"hidden"}}>
                      <div style={{height:"100%",background:p===100?C.groen:p>50?"#f59e0b":"#ef4444",borderRadius:99,width:`${p}%`}}/>
                    </div>
                    <div style={{marginTop:8,fontSize:12,color:C.muted}}>
                      {tx(gedaan)}/{tx(totaal)} {tx("afgevinkt")}
                      {(c.items||[]).length>0 && (
                        <span style={{marginLeft:10}}>— ✓ {(c.items||[]).join(", ").slice(0,80)}{(c.items||[]).join(", ").length>80?"...":""}</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ─── WEEKPLANNING CRISTIAN (voor collega's) ───────────────────────────────────────────────────────────────────────────────────────
function HuismeesterPlanningView({ dagplanningDB, houses, taken=[], meldingen=[], checklists=[], checklistItems=[] }) {
  const dag = dagVanDeWeek();
  const [weekOffset, setWeekOffset] = useState(0);
  const [viewMode, setViewMode] = useState('planning');
  const [checklistType, setChecklistType] = useState('wekelijks');
  const [filterMode, setFilterMode] = useState('alles');

  function getMaandagVanWeek(offset) {
    const nu = new Date();
    const m = new Date(nu);
    m.setDate(nu.getDate() - ((nu.getDay() + 6) % 7) + offset * 7);
    m.setHours(0,0,0,0);
    return m;
  }
  function getWeekInfo(offset) {
    const ma = getMaandagVanWeek(offset);
    const zo = new Date(ma); zo.setDate(ma.getDate() + 6);
    const d = new Date(ma); d.setDate(d.getDate() + 3);
    const week1 = new Date(d.getFullYear(), 0, 4);
    const weekNr = 1 + Math.round(((d - week1) / 86400000 - 3 + (week1.getDay() + 6) % 7) / 7);
    const mnd = ["jan","feb","mrt","apr","mei","jun","jul","aug","sep","okt","nov","dec"];
    const s = dt => `${dt.getDate()} ${mnd[dt.getMonth()]}`;
    return { weekNr, jaar: d.getFullYear(), key: `${weekNr}-${d.getFullYear()}`, label: txv("Week {0} · {1} – {2} {3}", weekNr, s(ma), s(zo), d.getFullYear()), start: ma.toISOString().slice(0,10), eind: zo.toISOString().slice(0,10) };
  }
  function dagDatumVoorOffset(dagNaam, offset) {
    const ma = getMaandagVanWeek(offset);
    const dagIdxMap = {"ma":0,"di":1,"wo":2,"do":3,"vr":4,"za":5,"zo":6};
    const idx = dagIdxMap[dagNaam] ?? 0;
    const d = new Date(ma); d.setDate(ma.getDate() + idx);
    return d.toISOString().slice(0,10);
  }

  const weekInfo = getWeekInfo(weekOffset);
  const isHuidigeWeek = weekOffset === 0;
  const isVerledenWeek = weekOffset < 0;

  const openMeldingen = meldingen.filter(m => m.status === "open");
  const weekTaken = taken.filter(t => {
    if (t.ingepland_op) return t.ingepland_op >= weekInfo.start && t.ingepland_op <= weekInfo.eind;
    return isHuidigeWeek && t.status === "open";
  });
  const openTaken = weekTaken.filter(t => t.status === "open");

  function exporteerCSV() {
    const rows = [["Week","Dag","Datum","Woning","Taak","Type","Status","Afgehandeld door","Afgehandeld op","Opmerking"]];
    dagplanningDB.forEach(d => {
      const dagDatum = dagDatumVoorOffset(d.dag, weekOffset);
      const woningen = (d.woning_ids||[]).map(id => houses.find(h=>h.id===id)).filter(Boolean);
      woningen.forEach(h => {
        const wTaken = weekTaken.filter(t => t.woning_id === h.id);
        if (wTaken.length > 0) {
          wTaken.forEach(t => {
            rows.push([weekInfo.key, d.label, t.ingepland_op||dagDatum, `${h.adres} ${h.stad}`, t.titel, "Taak", t.status==="gedaan"?"Gedaan":"Open", t.afgehandeld_door||"", t.afgehandeld_op?t.afgehandeld_op.slice(0,10):"", t.omschrijving||""]);
          });
        } else {
          rows.push([weekInfo.key, d.label, dagDatum, `${h.adres} ${h.stad}`, "(geen specifieke taken)", "Bezoek", "—", "", "", ""]);
        }
        openMeldingen.filter(m => m.woning_id === h.id && m.type !== "aankomst" && m.type !== "vertrek" && m.type !== "reservering").forEach(m => {
          rows.push([weekInfo.key, d.label, dagDatum, `${h.adres} ${h.stad}`, `${m.type}: ${m.medewerker}`, "Melding", m.status, "", "", m.opmerkingen||""]);
        });
      });
      weekTaken.filter(t => t.ingepland_op === dagDatum && !(d.woning_ids||[]).includes(t.woning_id)).forEach(t => {
        const h = houses.find(h=>h.id===t.woning_id);
        rows.push([weekInfo.key, d.label, dagDatum, h?`${h.adres} ${h.stad}`:"Algemeen", t.titel, "Extra taak", t.status==="gedaan"?"Gedaan":"Open", t.afgehandeld_door||"", t.afgehandeld_op?t.afgehandeld_op.slice(0,10):"", t.omschrijving||""]);
      });
    });

    // Wekelijkse checklist per woning
    const weekItems = checklistItems.filter(i => i.type === "wekelijks" && i.actief);
    const items4W = checklistItems.filter(i => i.type === "4wekelijks" && i.actief);
    const itemsQ = checklistItems.filter(i => i.type === "kwartaal" && i.actief);
    const [wnStr, jaarStr] = weekInfo.key.split("-");
    const wnNum = parseInt(wnStr)||1; const jaarNum = parseInt(jaarStr)||2026;
    const periode4W = `4W${Math.ceil(wnNum/4)}-${jaarNum}`;
    const periodeQ = `Q${Math.ceil(wnNum/13)}-${jaarNum}`;

    houses.forEach(h => {
      if (weekItems.length > 0) {
        const chk = checklists.find(c => c.woning_id === h.id && c.week_jaar === weekInfo.key && c.type === "wekelijks");
        const afg = chk?.items || [];
        weekItems.forEach(item => {
          rows.push([weekInfo.key, "Wekelijks", weekInfo.start, `${h.adres} ${h.stad}`, item.tekst, "Wekelijkse checklist", afg.includes(item.id)?"Gedaan":"Open", chk?.bijgewerkt_door||"", chk?.updated_at?chk.updated_at.slice(0,10):"", ""]);
        });
      }
      if (items4W.length > 0) {
        const chk = checklists.find(c => c.woning_id === h.id && c.week_jaar === periode4W && c.type === "4wekelijks");
        const afg = chk?.items || [];
        items4W.forEach(item => {
          rows.push([weekInfo.key, "4-wekelijks", weekInfo.start, `${h.adres} ${h.stad}`, item.tekst, "4-wekelijkse checklist", afg.includes(item.id)?"Gedaan":"Open", chk?.bijgewerkt_door||"", chk?.updated_at?chk.updated_at.slice(0,10):"", ""]);
        });
      }
      if (itemsQ.length > 0) {
        const chk = checklists.find(c => c.woning_id === h.id && c.week_jaar === periodeQ && c.type === "kwartaal");
        const afg = chk?.items || [];
        itemsQ.forEach(item => {
          rows.push([weekInfo.key, "Kwartaal", weekInfo.start, `${h.adres} ${h.stad}`, item.tekst, "Kwartaalchecklist", afg.includes(item.id)?"Gedaan":"Open", chk?.bijgewerkt_door||"", chk?.updated_at?chk.updated_at.slice(0,10):"", ""]);
        });
      }
    });

    const csv = "sep=;\n" + rows.map(r => r.map(v => `"${String(v).replace(/"/g,'""')}"`).join(";")).join("\n");
    const blob = new Blob(["﻿"+csv], {type:"text/csv;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a"); a.href = url;
    a.download = `planning-cristian-${weekInfo.key}.csv`;
    a.click(); URL.revokeObjectURL(url);
  }

  return (
    <div>
      <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",marginBottom:16,flexWrap:"wrap",gap:10}}>
        <SH titel={tx("📅 Planning Cristian")} sub={tx("Overzicht welke woningen welke dag, inclusief status klusjes")} />
        <button onClick={exporteerCSV}
          style={{background:"white",border:`2px solid ${C.blauw}`,color:C.blauw,borderRadius:8,padding:"9px 16px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit",flexShrink:0}}>
          {tx("📥 Export CSV")}
        </button>
      </div>

      {/* View toggle */}
      <div style={{display:"flex",marginBottom:16,background:"white",borderRadius:10,border:`1px solid ${C.border}`,overflow:"hidden"}}>
        <button onClick={()=>setViewMode('planning')}
          style={{flex:1,padding:"10px 0",border:"none",borderRight:`1px solid ${C.border}`,background:viewMode==='planning'?C.blauw:"white",color:viewMode==='planning'?"white":C.text,fontWeight:700,fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
          {tx("📅 Planning")}
        </button>
        <button onClick={()=>setViewMode('checklists')}
          style={{flex:1,padding:"10px 0",border:"none",background:viewMode==='checklists'?C.blauw:"white",color:viewMode==='checklists'?"white":C.text,fontWeight:700,fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
          {tx("✅ Checklists")}
        </button>
      </div>

      {/* Week navigatie */}
      <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:20,background:"white",borderRadius:10,padding:"10px 14px",border:`1px solid ${C.border}`,justifyContent:"space-between"}}>
        <button onClick={()=>setWeekOffset(w=>w-1)}
          style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,padding:"7px 14px",fontSize:13,fontWeight:600,cursor:"pointer",color:C.blauw,fontFamily:"inherit"}}>
          {tx("← Vorige week")}
        </button>
        <div style={{textAlign:"center"}}>
          <div style={{fontWeight:700,fontSize:14,color:isHuidigeWeek?C.groen:isVerledenWeek?"#b45309":C.blauw}}>{tx(weekInfo.label)}</div>
          <div style={{fontSize:11,color:C.muted,marginTop:2}}>
            {isHuidigeWeek?tx("Huidige week"):isVerledenWeek?tx("Verleden week"):tx("Toekomstige week")}
            {" · "}{tx(openTaken.length)} {tx("open ·")} {tx(weekTaken.filter(t=>t.status==="gedaan").length)} {tx("gedaan")}
          </div>
        </div>
        <button onClick={()=>setWeekOffset(w=>w+1)}
          style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,padding:"7px 14px",fontSize:13,fontWeight:600,cursor:"pointer",color:C.blauw,fontFamily:"inherit"}}>
          {tx("Volgende week →")}
        </button>
      </div>

      {viewMode==='planning'&&<div style={{display:"grid",gap:12}}>
        {dagplanningDB.map(d => {
          const isVandaag = d.dag === dag && isHuidigeWeek;
          const dagDatum = dagDatumVoorOffset(d.dag, weekOffset);
          const woningen = (d.woning_ids||[]).map(id => houses.find(h=>h.id===id)).filter(Boolean);
          const dagItems = woningen.map(h => ({
            huis: h,
            taken: weekTaken.filter(t => t.woning_id === h.id),
            meldingen: openMeldingen.filter(m => m.woning_id === h.id && m.type !== "aankomst" && m.type !== "vertrek" && m.type !== "reservering"),
          }));
          const extraIngepland = weekTaken.filter(t => t.ingepland_op === dagDatum && !(d.woning_ids||[]).includes(t.woning_id));
          const aankomstenOpDag = meldingen.filter(m => (m.type === "aankomst" || m.type === "reservering") && m.datum === dagDatum);
          const openItems = dagItems.reduce((s,w) => s + w.taken.filter(t=>t.status==="open").length + w.meldingen.length, 0) + extraIngepland.filter(t=>t.status==="open").length + aankomstenOpDag.length;
          const gedaanItems = dagItems.reduce((s,w) => s + w.taken.filter(t=>t.status==="gedaan").length, 0) + extraIngepland.filter(t=>t.status==="gedaan").length;

          return (
            <div key={d.id} style={{background:"white",border:`1px solid ${C.border}`,borderLeft:`4px solid ${d.kleur}`,borderRadius:12,padding:"16px 20px",boxShadow:isVandaag?"0 0 0 2px "+d.kleur:"none"}}>
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:woningen.length>0?12:0}}>
                <div style={{display:"flex",alignItems:"center",gap:12}}>
                  <span style={{fontSize:22}}>{tx(d.icon)}</span>
                  <div>
                    <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
                      <span style={{fontWeight:800,fontSize:15,color:d.kleur}}>{tx(d.label)}</span>
                      <span style={{fontSize:11,color:C.muted}}>{tx(dagDatum)}</span>
                      {isVandaag && <span style={{background:d.kleur,color:"white",fontSize:10,fontWeight:700,padding:"2px 8px",borderRadius:10}}>{tx("VANDAAG")}</span>}
                    </div>
                    <div style={{fontSize:12,color:C.muted,marginTop:2}}>{tx(d.focus)}</div>
                  </div>
                </div>
                <div style={{display:"flex",gap:6,flexShrink:0}}>
                  {openItems > 0 && <span style={{background:"#fef3c7",color:"#b45309",fontSize:11,fontWeight:700,padding:"4px 10px",borderRadius:20,border:"1px solid #fcd34d"}}>{tx(openItems)} {tx("open")}</span>}
                  {gedaanItems > 0 && <span style={{background:"#f0fdf4",color:C.groen,fontSize:11,fontWeight:700,padding:"4px 10px",borderRadius:20,border:"1px solid #bbf7d0"}}>✓ {tx(gedaanItems)} {tx("gedaan")}</span>}
                  {openItems === 0 && gedaanItems === 0 && woningen.length > 0 && <span style={{background:"#f0fdf4",color:C.groen,fontSize:11,fontWeight:700,padding:"4px 10px",borderRadius:20,border:"1px solid #bbf7d0"}}>{tx("✓ Alles klaar")}</span>}
                </div>
              </div>

              {woningen.length > 0 ? (
                <div style={{display:"grid",gap:8}}>
                  {dagItems.map(({huis: h, taken: wTaken, meldingen: wMeldingen}) => {
                    const openW = wTaken.filter(t=>t.status==="open").length + wMeldingen.length;
                    const gedaanW = wTaken.filter(t=>t.status==="gedaan").length;
                    return (
                      <div key={h.id} style={{background:openW===0&&gedaanW>0?"#f0fdf4":C.bg,borderRadius:10,padding:"10px 14px",border:`1px solid ${openW===0&&gedaanW>0?"#bbf7d0":C.border}`}}>
                        <div style={{fontWeight:700,fontSize:13,color:openW===0&&gedaanW>0?C.groen:d.kleur,marginBottom:wTaken.length+wMeldingen.length>0?8:0}}>
                          📍 {tx(h.adres)}, {tx(h.stad)}
                          {openW===0&&gedaanW>0&&<span style={{marginLeft:8,fontSize:11,color:C.groen}}>{tx("✓ afgerond")}</span>}
                          {openW===0&&gedaanW===0&&<span style={{marginLeft:8,fontSize:11,color:C.muted}}>{tx("geen specifieke taken")}</span>}
                        </div>
                        {wTaken.map(t => (
                          <div key={t.id} style={{display:"flex",alignItems:"flex-start",gap:8,padding:"5px 0",borderTop:`1px solid ${C.border}`,fontSize:12}}>
                            <span style={{color:t.status==="gedaan"?C.groen:"#f59e0b",fontWeight:700,flexShrink:0}}>{t.status==="gedaan"?"✅":"🔧"}</span>
                            <div style={{flex:1}}>
                              <div style={{fontWeight:600,color:t.status==="gedaan"?C.groen:C.text,textDecoration:t.status==="gedaan"?"line-through":"none"}}>{tx(t.titel)}</div>
                              {t.omschrijving&&<div style={{color:C.muted,fontSize:11}}>{t.omschrijving.slice(0,80)}</div>}
                              {t.status==="gedaan"&&t.afgehandeld_door&&<div style={{color:C.groen,fontSize:11,marginTop:1}}>✓ {tx(t.afgehandeld_door)}{t.afgehandeld_op?` · ${fmtDate(t.afgehandeld_op)}`:""}</div>}
                            </div>
                          </div>
                        ))}
                        {wMeldingen.map(m => (
                          <div key={m.id} style={{display:"flex",alignItems:"flex-start",gap:8,padding:"5px 0",borderTop:`1px solid ${C.border}`,fontSize:12}}>
                            <span style={{color:"#ef4444",fontWeight:700,flexShrink:0}}>⚠️</span>
                            <div><div style={{fontWeight:600,color:C.text}}>{tx(m.type)} — {tx(m.medewerker)}</div>{m.opmerkingen&&<div style={{color:C.muted,fontSize:11}}>{m.opmerkingen.slice(0,80)}</div>}</div>
                          </div>
                        ))}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div style={{fontSize:12,color:C.muted,fontStyle:"italic"}}>{tx("Nog geen woningen ingepland")}</div>
              )}

              {aankomstenOpDag.length > 0 && (
                <div style={{marginTop:12}}>
                  <div style={{fontSize:11,fontWeight:700,color:C.groen,letterSpacing:".6px",textTransform:"uppercase",marginBottom:8}}>{tx("Aankomsten (")}{tx(aankomstenOpDag.length)})</div>
                  {aankomstenOpDag.map(m => {
                    const h = houses.find(h=>h.id===m.woning_id);
                    return (
                      <div key={m.id} style={{background:"#f0fdf4",borderRadius:10,padding:"10px 14px",marginBottom:8,border:"1px solid #bbf7d0"}}>
                        <div style={{display:"flex",alignItems:"center",gap:8}}>
                          <span>{m.type==="reservering"?"📅":"🏠"}</span>
                          <div>
                            <div style={{fontWeight:700,fontSize:13,color:C.groen}}>{tx(m.medewerker)}</div>
                            <div style={{fontSize:12,color:C.muted}}>{h?`${h.adres}`:""}{m.kamer?` · K${m.kamer}`:""}</div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {extraIngepland.length > 0 && (
                <div style={{marginTop:12}}>
                  <div style={{fontSize:11,fontWeight:700,color:"#7c3aed",letterSpacing:".6px",textTransform:"uppercase",marginBottom:8}}>{tx("Extra ingepland (")}{tx(extraIngepland.length)})</div>
                  {extraIngepland.map(t => {
                    const h = houses.find(h=>h.id===t.woning_id);
                    return (
                      <div key={t.id} style={{background:t.status==="gedaan"?"#f0fdf4":"#f5f3ff",borderRadius:10,padding:"10px 14px",marginBottom:8,border:`1px solid ${t.status==="gedaan"?"#bbf7d0":"#ddd6fe"}`}}>
                        <div style={{fontWeight:700,fontSize:13,color:t.status==="gedaan"?C.groen:"#7c3aed",textDecoration:t.status==="gedaan"?"line-through":"none"}}>{tx(t.titel)}</div>
                        {h&&<div style={{fontSize:12,color:C.muted}}>📍 {tx(h.adres)}{t.kamer?` · K${t.kamer}`:""}</div>}
                        {t.status==="gedaan"&&t.afgehandeld_door&&<div style={{fontSize:11,color:C.groen,marginTop:2}}>✓ {tx(t.afgehandeld_door)}{t.afgehandeld_op?` · ${fmtDate(t.afgehandeld_op)}`:""}</div>}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>}
      {viewMode==='checklists'&&(()=>{
        const tpl=checklistItems.filter(i=>i.type===checklistType&&i.actief);
        const allWIds=new Set([...dagplanningDB.flatMap(d=>d.woning_ids||[]),...checklists.filter(c=>c.week_jaar===weekInfo.key&&c.type===checklistType).map(c=>c.woning_id)]);
        const displayHouses=allWIds.size>0?houses.filter(h=>allWIds.has(h.id)):houses;
        function vindChk(wId){return checklists.find(c=>c.woning_id===wId&&c.week_jaar===weekInfo.key&&c.type===checklistType);}
        function getCat(t){const cats=['Algemeen','Keuken','Badkamer & toilet','Slaapkamers','Brandveiligheid','Buitenruimte'];for(const c of cats)if(t.startsWith(c+':'))return c;return 'Overig';}
        const catMap=new Map();const catOrder=[];
        tpl.forEach(item=>{const cat=getCat(item.tekst);if(!catMap.has(cat)){catMap.set(cat,[]);catOrder.push(cat);}catMap.get(cat).push(item);});
        let volledig=0,deels=0,leeg=0,totPct=0;
        displayHouses.forEach(h=>{const chk=vindChk(h.id);const ids=new Set((chk?.items||[]).filter(i=>typeof i==='number'));if(!chk||(!chk.bijgewerkt_door&&ids.size===0)){leeg++;}else if(tpl.length>0&&ids.size>=tpl.length){volledig++;totPct+=1;}else{deels++;totPct+=tpl.length>0?ids.size/tpl.length:0;}});
        const avgPct=displayHouses.length>0?Math.round(totPct/displayHouses.length*100):0;
        return(
          <div>
            <div style={{display:"flex",marginBottom:16,background:"white",borderRadius:10,border:`1px solid ${C.border}`,overflow:"hidden"}}>
              {[{k:'wekelijks',l:'Wekelijks'},{k:'4wekelijks',l:'4-Wekelijks'},{k:'kwartaal',l:'Kwartaal'}].map(({k,l})=>(
                <button key={k} onClick={()=>setChecklistType(k)}
                  style={{flex:1,padding:"10px 0",border:"none",borderRight:k!=='kwartaal'?`1px solid ${C.border}`:'none',background:checklistType===k?C.blauw:"white",color:checklistType===k?"white":C.text,fontWeight:700,fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx(l)}
                </button>
              ))}
            </div>
            {/* Filter toggle */}
            <div style={{display:"flex",gap:8,marginBottom:16,flexWrap:"wrap"}}>
              {[{k:'alles',l:'Alles'},{k:'niet_gedaan',l:'❌ Niet gedaan'},{k:'gedaan',l:'✅ Gedaan'}].map(({k,l})=>(
                <button key={k} onClick={()=>setFilterMode(k)}
                  style={{padding:"6px 16px",borderRadius:20,border:`1.5px solid ${filterMode===k?C.blauw:C.border}`,background:filterMode===k?C.blauw:"white",color:filterMode===k?"white":C.text,fontWeight:600,fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx(l)}
                </button>
              ))}
              {filterMode!=='alles'&&<span style={{alignSelf:"center",fontSize:12,color:C.muted,fontStyle:"italic"}}>
                {filterMode==='niet_gedaan'?tx("Alleen woningen met openstaande items"):tx("Alleen volledig afgevinkte woningen")}
              </span>}
            </div>
            <div style={{display:"flex",gap:20,flexWrap:"wrap",marginBottom:16,padding:"12px 16px",background:"white",borderRadius:10,border:`1px solid ${C.border}`,fontSize:13}}>
              <span>{tx("Woningen:")} <strong>{tx(displayHouses.length)}</strong></span>
              <span style={{color:C.groen}}>{tx("Volledig:")} <strong>{tx(volledig)}</strong></span>
              <span style={{color:"#c2410c"}}>{tx("Deels:")} <strong>{tx(deels)}</strong></span>
              <span style={{color:C.muted}}>{tx("Niet ingevuld:")} <strong>{tx(leeg)}</strong></span>
              <span style={{color:C.blauw}}>{tx("Gemiddeld:")} <strong>{tx(avgPct)}%</strong></span>
            </div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(300px,1fr))",gap:12}}>
              {[...displayHouses].sort((a,b)=>(a.adres||'').localeCompare(b.adres||'')).map(h=>{
                const chk=vindChk(h.id);
                const rawItems=(chk?.items||[]);
                const isLegacy=rawItems.some(i=>typeof i==='string');
                const checkedIds=new Set(rawItems.filter(i=>typeof i==='number'));
                const notFilled=!chk||(!chk.bijgewerkt_door&&checkedIds.size===0);
                const pct=tpl.length>0?Math.round(checkedIds.size/tpl.length*100):0;
                const rem=chk?.items_opmerkingen||{};
                // Filter: bepaal welke items getoond worden
                const visibleTplItems = filterMode==='alles' ? tpl
                  : filterMode==='gedaan' ? tpl.filter(i=>checkedIds.has(i.id))
                  : tpl.filter(i=>!checkedIds.has(i.id));
                // Kaart verbergen als er niets te tonen is (bij filter)
                if(filterMode==='niet_gedaan' && !notFilled && pct>=100) return null;
                if(filterMode==='gedaan' && notFilled) return null;
                let badgeBg,badgeClr,badgeTxt;
                if(notFilled){badgeBg="#f1f5f9";badgeClr="#94a3b8";badgeTxt="Niet ingevuld";}
                else if(pct>=100){badgeBg="#dcfce7";badgeClr="#15803d";badgeTxt="100% ✓";}
                else if(pct>=50){badgeBg="#ffedd5";badgeClr="#c2410c";badgeTxt=pct+"%";}
                else{badgeBg="#fee2e2";badgeClr="#dc2626";badgeTxt=pct+"%";}
                const barClr=pct>=90?"#16a34a":pct>=50?"#f97316":"#dc2626";
                return(
                  <div key={h.id} style={{background:"white",borderRadius:10,border:`1.5px solid ${filterMode==='niet_gedaan'&&pct<100&&!notFilled?"#fca5a5":filterMode==='gedaan'&&pct>=100?"#86efac":C.border}`,overflow:"hidden"}}>
                    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"11px 14px",gap:8}}>
                      <span style={{fontWeight:700,fontSize:13,color:C.text}}>🏠 {tx(h.adres)}{h.stad?`, ${h.stad}`:""}</span>
                      <span style={{fontSize:11,fontWeight:700,padding:"2px 8px",borderRadius:99,background:badgeBg,color:badgeClr,whiteSpace:"nowrap"}}>{tx(badgeTxt)}</span>
                    </div>
                    <div style={{height:3,background:"#f1f5f9"}}><div style={{height:3,width:pct+"%",background:barClr}}/></div>
                    <div style={{padding:"6px 0 8px"}}>
                      {notFilled&&filterMode!=='niet_gedaan'?(
                        <div style={{padding:"14px",textAlign:"center",color:"#94a3b8",fontSize:12,fontStyle:"italic"}}>{tx("Nog niet ingevuld door Cristian")}</div>
                      ):isLegacy?(
                        <div>
                          <div style={{fontSize:10,fontWeight:800,textTransform:"uppercase",letterSpacing:".6px",color:"#94a3b8",padding:"8px 14px 3px"}}>{tx("Items afgevinkt")}</div>
                          {rawItems.map((t,i)=><div key={i} style={{display:"flex",gap:7,padding:"4px 14px",fontSize:12,color:C.text}}><span>✅</span><span>{String(t)}</span></div>)}
                        </div>
                      ):catOrder.length>0?catOrder.map(cat=>{
                        const items=(catMap.get(cat)||[]).filter(i=>visibleTplItems.includes(i));
                        if(!items.length)return null;
                        return(<div key={cat}>
                          <div style={{fontSize:10,fontWeight:800,textTransform:"uppercase",letterSpacing:".6px",color:"#94a3b8",padding:"8px 14px 3px"}}>{tx(cat)}</div>
                          {items.map(item=>{
                            const ok=checkedIds.has(item.id);
                            const r=rem[String(item.id)];
                            const lbl=item.tekst.includes(':')?item.tekst.split(':').slice(1).join(':').trim():item.tekst;
                            return(<div key={item.id} style={{display:"flex",alignItems:"flex-start",gap:7,padding:"4px 14px"}}>
                              <span style={{fontSize:12,flexShrink:0,marginTop:1}}>{ok?"✅":"❌"}</span>
                              <div>
                                <div style={{fontSize:12,color:ok?C.text:filterMode==='niet_gedaan'?"#dc2626":"#c4c9d4",fontWeight:ok?400:filterMode==='niet_gedaan'?600:400,lineHeight:1.4}}>{tx(lbl)}</div>
                                {r&&<div style={{fontSize:11,color:"#d97706",fontStyle:"italic",marginTop:1}}>⚠️ {tx(r)}</div>}
                              </div>
                            </div>);
                          })}
                        </div>);
                      }):(
                        <div style={{padding:"14px",textAlign:"center",color:"#94a3b8",fontSize:12}}>{tx(checkedIds.size)} {tx("items afgevinkt")}</div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}
    </div>
  );
}


function MeldingForm({ houses, meldingen=[], onSubmit, showToast, taal="nl", toegestaneTypes=null, startAankondiging=null }) {
  const [type,setType]=useState(startAankondiging ? "vertrek" : (toegestaneTypes ? toegestaneTypes[0] : "aankomst"));
  const [medewerker,setMedewerker]=useState("");
  const [datum,setDatum]=useState(todayISO());
  const [huisId,setHuisId]=useState(houses[0]?.id||1);
  const [kamer,setKamer]=useState("");
  const [wieRegelt,setWieRegelt]=useState("");
  // 17-11-2026: overig gaat altijd eerst naar de huismeester; komt hij er niet uit, dan schakelt hij zelf de backoffice in.
  const [voorRol,setVoorRol]=useState("huismeester");
  const [sleutelTerug,setSleutelTerug]=useState(null);
  const [kamerSchoon,setKamerSchoon]=useState(null);
  const [sleutelAantal,setSleutelAantal]=useState(1);
  const [opmerkingen,setOpmerkingen]=useState("");
  // Koppeling met een openstaande "vertrek aankondiging" — zie picker verderop
  const [gekoppeldeAankondigingId,setGekoppeldeAankondigingId]=useState(null);
  // Verhuizing extra velden
  const [vanHuisId,setVanHuisId]=useState("");
  const [vanKamer,setVanKamer]=useState("");
  const [naarHuisId,setNaarHuisId]=useState("");
  const [naarKamer,setNaarKamer]=useState("");
  // Bijlages
  const [bijlages,setBijlages]=useState([]);
  const [submitted,setSubmitted]=useState(false);
  const [saving,setSaving]=useState(false);
  const selectedHouse=houses.find(h=>h.id===Number(huisId));
  const vanHuis=houses.find(h=>h.id===Number(vanHuisId));
  const naarHuis=houses.find(h=>h.id===Number(naarHuisId));
  // Open vertrek-aankondigingen om uit te kiezen bij "Daadwerkelijk vertrek" — voorkomt dat
  // een collega naam/woning/kamer opnieuw moet intikken terwijl die al bekend zijn.
  const openAankondigingen = meldingen
    .filter(x=>x.type==="vertrek_aankondiging" && x.status==="open")
    .sort((x,y)=>(x.datum||"").localeCompare(y.datum||""));

  useEffect(()=>{ if(type!=="vertrek") setGekoppeldeAankondigingId(null); },[type]);

  // Bij vertrek(-aankondiging) en verhuizing is de medewerker al bewoner: naam automatisch
  // overnemen uit de gekozen kamer (exact zoals in de app), zodat er niets getypt hoeft te worden.
  // Alleen invullen als het veld leeg is of nog de vorige automatische waarde bevat.
  const autoNaamRef = useRef("");
  useEffect(()=>{
    let bron = null;
    if ((type==="vertrek"||type==="vertrek_aankondiging") && !gekoppeldeAankondigingId)
      bron = selectedHouse?.kamers?.find(k=>String(k.k)===String(kamer));
    if (type==="verhuizing")
      bron = vanHuis?.kamers?.find(k=>String(k.k)===String(vanKamer));
    const naam = normaliseerNaam(bron?.naam);
    if (naam && (!medewerker.trim() || medewerker===autoNaamRef.current)) {
      autoNaamRef.current = naam;
      setMedewerker(naam);
    }
  },[type,huisId,kamer,vanHuisId,vanKamer]); // eslint-disable-line

  async function kiesAankondiging(a) {
    setGekoppeldeAankondigingId(a.id);
    setMedewerker(a.medewerker||"");
    setHuisId(a.woning_id||houses[0]?.id||1);
    setKamer(a.kamer||"");
    if (a.datum) setDatum(a.datum);
    // Probeer het werkelijk uitgereikte aantal sleutels uit een actief borgplan te halen,
    // zodat de controletaak het juiste aantal noemt i.p.v. altijd van 1 sleutel uit te gaan.
    const { data: plan } = await supabase.from("borg_plannen").select("sleutels")
      .eq("naam_medewerker", a.medewerker).eq("woning_id", a.woning_id).eq("status","actief")
      .order("id",{ascending:false}).limit(1).maybeSingle();
    setSleutelAantal(plan?.sleutels || 1);
  }

  // Geopend vanuit taak "Vertrek bevestigen": direct koppelen aan die aankondiging
  useEffect(()=>{ if (startAankondiging) kiesAankondiging(startAankondiging); },[]); // eslint-disable-line

  function terugNaarHandmatig() {
    setGekoppeldeAankondigingId(null);
    setMedewerker(""); setKamer(""); setSleutelAantal(1);
  }

  // Aantal sleutels automatisch op de standaard van de gekozen woning zetten (foutpreventie)
  useEffect(()=>{
    if(type==="aankomst"||type==="reservering") setSleutelAantal(selectedHouse?.standaard_sleutels??1);
  },[huisId,type]); // eslint-disable-line
  useEffect(()=>{
    if(type==="verhuizing"&&naarHuisId) setSleutelAantal(naarHuis?.standaard_sleutels??1);
  },[naarHuisId,type]); // eslint-disable-line

  async function handleSubmit() {
    const naamFout = naamProbleem(medewerker);
    if(naamFout){showToast(naamFout,"err");return;}
    if(type==="aankomst" && datum && datum > todayISO()){showToast(tx("Aankomstdatum ligt in de toekomst — meld dit als reservering"),"err");return;}
    if(type==="verhuizing"){
      if(!vanHuisId||!vanKamer){showToast(tx("Vul de huidige woning/kamer in"),"err");return;}
      if(!naarHuisId||!naarKamer){showToast(tx("Vul de nieuwe woning/kamer in"),"err");return;}
    } else {
      if(!kamer){showToast(tx("Selecteer een kamer"),"err");return;}
      if(type==="vertrek"&&(sleutelTerug===null||kamerSchoon===null)){showToast(tx("Vul sleutel & schoonmaak in"),"err");return;}
    }
    setSaving(true);
    // Automatische voor_rol per type
    const autoRol = {
      reservering: "huismeester",
      aankomst: "iedereen",      // Beide rollen zien het
      verhuizing: "iedereen",
      vertrek_aankondiging: "huismeester",
      vertrek: "huismeester",
      overig: voorRol,
    };
    const meldingData = {
      type, medewerker:normaliseerNaam(medewerker), datum,
      huisId: type==="verhuizing" ? Number(naarHuisId) : Number(huisId),
      kamer: type==="verhuizing" ? naarKamer : kamer,
      vanHuisId: type==="verhuizing" ? Number(vanHuisId) : null,
      vanKamer: type==="verhuizing" ? vanKamer : null,
      wieRegelt, sleutelTerug, kamerSchoon, sleutelAantal, voor_rol: autoRol[type]||voorRol,
      opmerkingen: type==="verhuizing"
        ? `Verhuizing van ${vanHuis?.adres} K${vanKamer} naar ${naarHuis?.adres} K${naarKamer}${opmerkingen?". "+opmerkingen:""}`
        : opmerkingen,
      sleutel_aantal: sleutelAantal || 1,
      bijlages,
      gekoppeldeVertrekAankondigingId: type==="vertrek" ? gekoppeldeAankondigingId : null,
    };
    await onSubmit(meldingData);
    vernieuwMedewerkerNamen();
    setSaving(false);
    autoNaamRef.current="";
    setMedewerker("");setOpmerkingen("");setKamer("");setSleutelTerug(null);setKamerSchoon(null);setWieRegelt("");setVoorRol("huismeester");
    setVanHuisId("");setVanKamer("");setNaarHuisId("");setNaarKamer("");setBijlages([]);
    setGekoppeldeAankondigingId(null);setSleutelAantal(1);
    setSubmitted(true);setTimeout(()=>setSubmitted(false),2500);
  }

  if(submitted) return (
    <div className="card" style={{textAlign:"center",padding:"80px 40px",maxWidth:600,margin:"0 auto",borderTop:`4px solid ${C.groen}`}}>
      <div style={{fontSize:64,marginBottom:16}}>✅</div>
      <div style={{fontSize:22,fontWeight:800,color:C.groen,marginBottom:8}}>{tx("Melding verzonden!")}</div>
      <div style={{fontSize:14,color:C.muted,marginBottom:24}}>{tx("De huismeester en backoffice zijn op de hoogte gebracht.")}</div>
      <button className="btn-b" onClick={()=>setSubmitted(false)}>{tx("Nieuwe melding")}</button>
    </div>
  );

  const types=[
    {id:"reservering",          icon:"📅", label:"RESERVERING",           color:C.blauw},
    {id:"aankomst",             icon:"🚗", label:"AANKOMST",              color:C.groen},
    {id:"verhuizing",           icon:"📦", label:"VERHUIZING",            color:"#7c3aed"},
    {id:"vertrek_aankondiging", icon:"📢", label:"VERTREK AANKONDIGING",  color:"#f59e0b"},
    {id:"vertrek",              icon:"🧳", label:"DAADWERKELIJK VERTREK", color:"#ef4444"},
    {id:"overig",               icon:"💬", label:"OVERIG",                color:C.muted},
  ].filter(t => !toegestaneTypes || toegestaneTypes.includes(t.id));

  // Duidelijk label per meldingtype, zodat een collega altijd weet welke datum hij invult
  // (bijv. bij "vertrek" expliciet de vertrekdatum — die datum komt direct op de kamerkaart
  // te staan zodra de kamer op status "Controle" gaat, zie STATUS_DATUM/controleOp in App.js).
  const datumLabels = {
    aankomst: "Aankomstdatum",
    reservering: "Verwachte aankomstdatum",
    verhuizing: "Datum verhuizing",
    vertrek_aankondiging: "Verwachte vertrekdatum",
    vertrek: "Vertrekdatum",
    overig: "Datum",
  };
  const datumLabel = datumLabels[type] || "Datum";
  // Aankomst met een datum in de toekomst = eigenlijk een reservering. Een aankomst zet de kamer
  // direct op Lopend en start borg + huismeestertaken (Daniel Cojan, Coevorderweg 135 K8.1,
  // 06-10-2026: aankomst ingevoerd voor 17-10 -> kamer 11 dagen te vroeg op Lopend).
  const aankomstInToekomst = type==="aankomst" && !!datum && datum > todayISO();

  function handleBijlage(e) {
    const files = Array.from(e.target.files||[]);
    setBijlages(prev=>[...prev,...files.map(f=>({naam:f.name,type:f.type,grootte:f.size,bestand:f}))]);
  }

  // Steden voor dropdown
  const steden=[...new Set(houses.map(h=>h.stad))].sort();

  return (
    <div style={{maxWidth:700,margin:"0 auto"}}>
      <SH titel={tx("Melding doorgeven")} sub={tx("Geef een aankomst, vertrek of reservering door.")} />
      <div className="card" style={{marginBottom:16,borderTop:`3px solid ${C.blauw}`}}>
        <label className="fl">{tx("Wat wil je melden?")}</label>
        <div style={{display:"flex",gap:10}}>
          {types.map(t=>(
            <div key={t.id} className={`rt ${type===t.id?"sel":""}`} onClick={()=>setType(t.id)}
              style={{borderColor:type===t.id?t.color:C.border,background:type===t.id?t.color+"12":"white"}}>
              <span style={{fontSize:26,display:"block",marginBottom:6}}>{tx(t.icon)}</span>
              <div style={{fontSize:10,fontWeight:700,color:type===t.id?t.color:C.muted,letterSpacing:".8px"}}>{tx(t.label)}</div>
            </div>
          ))}
        </div>
      </div>
      <div className="card" style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:16,marginBottom:16}} >
        <div style={{gridColumn:"1"}}><label className="fl">{tx("Naam medewerker")}</label>
          <MedewerkerKiezer value={medewerker} onChange={setMedewerker} houses={houses}
            nieuwToegestaan={type==="aankomst"||type==="reservering"||type==="overig"}
            placeholder={type==="aankomst"||type==="reservering"?tx("Voor- en achternaam (typ om te zoeken)"):tx("Kies de medewerker (of kies eerst de kamer)")}/></div>
        <div style={{gridColumn:"2"}}><label className="fl">{tx(datumLabel)}</label><WeekDatePicker className="fi" value={datum} onChange={v=>setDatum(v)}/></div>
        {aankomstInToekomst&&(
          <div style={{gridColumn:"1 / -1",fontSize:13,fontWeight:600,color:"#b91c1c",background:"#fee2e2",border:"1px solid #fca5a5",borderRadius:8,padding:"10px 12px",display:"flex",alignItems:"center",justifyContent:"space-between",gap:12,flexWrap:"wrap"}}>
            <span>{tx("⛔ Deze datum ligt in de toekomst. Iemand die nog niet is aangekomen meld je als")} <strong>{tx("reservering")}</strong>{tx(". De aankomst geef je pas door op de dag zelf.")}</span>
            <button type="button" className="btn-b" style={{padding:"6px 12px",fontSize:13}} onClick={()=>setType("reservering")}>{tx("📅 Omzetten naar reservering")}</button>
          </div>
        )}
        {type!=="verhuizing"&&<>
          <div>
            <label className="fl">{tx("Woning")}</label>
            <select className="fs" value={huisId} onChange={e=>{setHuisId(e.target.value);setKamer("");}}>
              {steden.map(stad=>(<optgroup key={stad} label={tx(stad)}>{houses.filter(h=>h.stad===stad).map(h=><option key={h.id} value={h.id}>{aankomstGeblokkeerd(h)?"⛔ ":woningGaatEruit(h)?"🔻 ":""}{tx(h.adres)}</option>)}</optgroup>))}
            </select>
            {(type==="aankomst"||type==="reservering")&&<AfstotenBalk huis={selectedHouse} style={{marginTop:6}}/>}
          </div>
          <div>
            <label className="fl">{tx("Kamernummer")}</label>
            <select className="fs" value={kamer} onChange={e=>setKamer(e.target.value)}>
              <option value="">{tx("Selecteer kamer")}</option>
              {selectedHouse?.kamers.map(k=><option key={k.k} value={k.k}>{tx("Kamer")} {tx(k.k)}{k.naam?` – ${k.naam}`:""} [{tx(k.status)}]</option>)}
            </select>
          </div>
        </>}
      </div>

      {/* VERHUIZING velden */}
      {type==="verhuizing"&&(
        <div className="card" style={{marginBottom:16,borderTop:`3px solid #7c3aed`}}>
          <div style={{fontWeight:700,fontSize:14,color:"#7c3aed",marginBottom:14}}>{tx("📦 Verhuizingsgegevens")}</div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:14,marginBottom:12}}>
            <div>
              <label className="fl">{tx("Van woning")}</label>
              <select className="fs" value={vanHuisId} onChange={e=>{setVanHuisId(e.target.value);setVanKamer("");}}>
                <option value="">{tx("Huidige woning")}</option>
                {steden.map(stad=>(<optgroup key={stad} label={tx(stad)}>{houses.filter(h=>h.stad===stad).map(h=><option key={h.id} value={h.id}>{aankomstGeblokkeerd(h)?"⛔ ":woningGaatEruit(h)?"🔻 ":""}{tx(h.adres)}</option>)}</optgroup>))}
              </select>
            </div>
            <div>
              <label className="fl">{tx("Van kamer")}</label>
              <select className="fs" value={vanKamer} onChange={e=>setVanKamer(e.target.value)} disabled={!vanHuisId}>
                <option value="">{tx("Kamer")}</option>
                {vanHuis?.kamers.map(k=><option key={k.k} value={k.k}>K{tx(k.k)}{k.naam?` – ${k.naam}`:""}</option>)}
              </select>
            </div>
            <div>
              <label className="fl">{tx("Naar woning")}</label>
              <select className="fs" value={naarHuisId} onChange={e=>{setNaarHuisId(e.target.value);setNaarKamer("");}}>
                <option value="">{tx("Nieuwe woning")}</option>
                {steden.map(stad=>(<optgroup key={stad} label={tx(stad)}>{houses.filter(h=>h.stad===stad).map(h=><option key={h.id} value={h.id}>{aankomstGeblokkeerd(h)?"⛔ ":woningGaatEruit(h)?"🔻 ":""}{tx(h.adres)}</option>)}</optgroup>))}
              </select>
              <AfstotenBalk huis={naarHuis} style={{marginTop:6}}/>
            </div>
            <div>
              <label className="fl">{tx("Naar kamer")}</label>
              <select className="fs" value={naarKamer} onChange={e=>setNaarKamer(e.target.value)} disabled={!naarHuisId}>
                <option value="">{tx("Kamer")}</option>
                {naarHuis?.kamers.map(k=><option key={k.k} value={k.k}>K{tx(k.k)}{k.naam?` – ${k.naam}`:""} [{tx(k.status)}]</option>)}
              </select>
            </div>
          </div>
          {vanHuisId&&vanKamer&&naarHuisId&&naarKamer&&(
            <div style={{background:"#f5f3ff",border:"1px solid #c4b5fd",borderRadius:8,padding:"10px 14px",fontSize:13,color:"#6d28d9",fontWeight:500}}>
              📦 {tx(vanHuis?.adres)} K{tx(vanKamer)} → {tx(naarHuis?.adres)} K{tx(naarKamer)}
            </div>
          )}
          {/* Controlelijst verhuizing */}
          <div style={{marginTop:14}}>
            <label className="fl">{tx("Controlelijst oude kamer")}</label>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginTop:6}}>
              {[
                {key:"sleutelTerug", label:"🔑 Sleutel(s) ingeleverd"},
                {key:"kamerSchoon",  label:"🧹 Kamer schoon achtergelaten"},
              ].map(({key,label})=>(
                <div key={key} onClick={()=>{
                  if(key==="sleutelTerug") setSleutelTerug(sleutelTerug==="ja"?null:"ja");
                  if(key==="kamerSchoon") setKamerSchoon(kamerSchoon==="ja"?null:"ja");
                }} style={{border:`2px solid ${(key==="sleutelTerug"?sleutelTerug:kamerSchoon)==="ja"?C.groen:C.border}`,borderRadius:8,padding:"10px 12px",cursor:"pointer",background:(key==="sleutelTerug"?sleutelTerug:kamerSchoon)==="ja"?"#f0fdf4":"white",display:"flex",alignItems:"center",gap:8}}>
                  <div style={{width:18,height:18,borderRadius:4,border:`2px solid ${(key==="sleutelTerug"?sleutelTerug:kamerSchoon)==="ja"?C.groen:C.border}`,background:(key==="sleutelTerug"?sleutelTerug:kamerSchoon)==="ja"?C.groen:"white",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                    {(key==="sleutelTerug"?sleutelTerug:kamerSchoon)==="ja"&&<span style={{color:"white",fontSize:10,fontWeight:700}}>✓</span>}
                  </div>
                  <span style={{fontSize:13,fontWeight:500,color:(key==="sleutelTerug"?sleutelTerug:kamerSchoon)==="ja"?C.groen:C.text}}>{tx(label)}</span>
                </div>
              ))}
            </div>
            <label className="fl" style={{marginTop:12}}>{tx("Aantal sleutels nieuwe kamer")}</label>
            <select className="fs" value={sleutelAantal} onChange={e=>setSleutelAantal(Number(e.target.value))}>
              {[1,2,3].map(n=><option key={n} value={n}>{tx(n)} {tx("sleutel")}{n>1?"s":""}</option>)}
            </select>
            {naarHuis?.standaard_sleutels>1 && sleutelAantal<naarHuis.standaard_sleutels && (
              <div style={{marginTop:6,fontSize:12,fontWeight:600,color:"#b45309",background:"#fef3c7",border:"1px solid #fcd34d",borderRadius:6,padding:"6px 10px"}}>
                {tx("⚠️ Standaard voor")} {tx(naarHuis.adres)}: {tx(naarHuis.standaard_sleutels)} {tx("sleutels. Weet je zeker dat het er")} {tx(sleutelAantal)} {sleutelAantal===1?tx("is"):tx("zijn")}?
              </div>
            )}
          </div>
        </div>
      )}
      {(type==="aankomst"||type==="reservering")&&(
        <div className="card" style={{marginBottom:16,display:"grid",gridTemplateColumns:"1fr 1fr",gap:18}}>
          <div><label className="fl">{tx("Wie regelt aankomst?")}</label><input className="fi" value={wieRegelt} onChange={e=>setWieRegelt(e.target.value)} placeholder={tx("bijv. NW CB, Hans, zelf...")}/></div>
          {/* Voor wie - alleen tonen bij overig/vertrek, niet bij reservering/aankomst (die zijn automatisch) */}
          {type!=="reservering" && type!=="aankomst" && type!=="verhuizing" && type!=="vertrek" && type!=="vertrek_aankondiging" && (
            <div>
              <label className="fl">{tx("Voor wie is deze melding?")}</label>
              <div style={{display:"flex",gap:8}}>
                {[["backoffice","📊 Backoffice"],["huismeester","🏠 Huismeester"],["iedereen","👥 Iedereen"]].map(([v,l])=>(
                  <div key={v} onClick={()=>setVoorRol(v)}
                    style={{flex:1,border:`2px solid ${voorRol===v?C.blauw:C.border}`,borderRadius:8,padding:"8px 4px",textAlign:"center",cursor:"pointer",background:voorRol===v?C.blauw+"10":"white",fontSize:11,fontWeight:600,color:voorRol===v?C.blauw:C.muted}}>
                    {tx(l)}
                  </div>
                ))}
              </div>
            </div>
          )}
          {type==="aankomst"&&<div><label className="fl">{tx("Aantal sleutels ontvangen")}</label><select className="fs" value={sleutelAantal} onChange={e=>setSleutelAantal(Number(e.target.value))}>{[0,1,2,3].map(n=><option key={n} value={n}>{tx(n)}</option>)}</select>
            {selectedHouse?.standaard_sleutels>1 && sleutelAantal<selectedHouse.standaard_sleutels && (
              <div style={{marginTop:6,fontSize:12,fontWeight:600,color:"#b45309",background:"#fef3c7",border:"1px solid #fcd34d",borderRadius:6,padding:"6px 10px"}}>
                {tx("⚠️ Standaard voor")} {tx(selectedHouse.adres)}: {tx(selectedHouse.standaard_sleutels)} {tx("sleutels. Weet je zeker dat het er")} {tx(sleutelAantal)} {sleutelAantal===1?tx("is"):tx("zijn")}?
              </div>
            )}
          </div>}
        </div>
      )}
      {(type==="vertrek")&&(
        <div className="card" style={{marginBottom:16}}>
          {openAankondigingen.length>0 && !gekoppeldeAankondigingId && (
            <div style={{marginBottom:18}}>
              <label className="fl">{tx("Wie is er vertrokken? (kies uit aangekondigde vertrekken)")}</label>
              <div style={{display:"grid",gap:8,marginTop:6}}>
                {openAankondigingen.map(a=>{
                  const huisA=houses.find(h=>h.id===a.woning_id);
                  return (
                    <div key={a.id} onClick={()=>kiesAankondiging(a)}
                      style={{border:`1.5px solid ${C.border}`,borderRadius:8,padding:"10px 14px",cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center",gap:10}}>
                      <div>
                        <div style={{fontWeight:700,fontSize:13,color:C.text}}>{tx(a.medewerker)}</div>
                        <div style={{fontSize:12,color:C.muted}}>{huisA?huisA.adres:"—"}{a.kamer?txv(" — Kamer {0}", a.kamer):""} {tx("· Verwacht:")} {a.datum?new Date(a.datum).toLocaleDateString("nl-NL"):"—"}</div>
                      </div>
                      <span style={{fontSize:12,fontWeight:700,color:C.blauw,whiteSpace:"nowrap"}}>{tx("Kies →")}</span>
                    </div>
                  );
                })}
              </div>
              <div style={{fontSize:12,color:C.muted,marginTop:8}}>{tx("Niet in dit lijstje? Vul dan hieronder handmatig naam, woning en kamer in.")}</div>
            </div>
          )}
          {gekoppeldeAankondigingId && (
            <div style={{background:"#eff6ff",border:`1px solid ${C.blauw}`,borderRadius:8,padding:"8px 12px",marginBottom:16,fontSize:12,color:C.blauw,display:"flex",justifyContent:"space-between",alignItems:"center",gap:10}}>
              <span>{tx("✓ Gekoppeld aan aangekondigd vertrek van")} {tx(medewerker)} {tx("— bij opslaan worden die melding en de bijbehorende taak automatisch afgesloten.")}</span>
              <button onClick={terugNaarHandmatig} style={{background:"none",border:"none",color:C.blauw,fontWeight:700,cursor:"pointer",fontFamily:"inherit",fontSize:12,whiteSpace:"nowrap"}}>{tx("Wijzig")}</button>
            </div>
          )}
          <label className="fl">{tx("Controlelijst bij vertrek")}</label>
          <div className="cr">
            <span style={{flex:1,fontSize:14,fontWeight:500}}>{tx("🔑 Sleutel(s) teruggegeven?")}</span>
            <div style={{display:"flex",gap:8}}>
              <button className={`cb ja ${sleutelTerug==="ja"?"s":""}`} onClick={()=>setSleutelTerug("ja")}>{tx("ja")}</button>
              <button onClick={()=>setSleutelTerug("controle")}
                style={{padding:"5px 14px",borderRadius:6,fontSize:12,fontWeight:600,border:"1.5px solid",cursor:"pointer",transition:"all .15s",borderColor:"#f59e0b",color:sleutelTerug==="controle"?"white":"#f59e0b",background:sleutelTerug==="controle"?"#f59e0b":"white"}}>
                {tx("controle")}
              </button>
              <button className={`cb nee ${sleutelTerug==="nee"?"s":""}`} onClick={()=>setSleutelTerug("nee")}>{tx("nee")}</button>
            </div>
          </div>
          <div className="cr">
            <span style={{flex:1,fontSize:14,fontWeight:500}}>{tx("🧹 Kamer schoon achtergelaten?")}</span>
            <div style={{display:"flex",gap:8}}>
              <button className={`cb ja ${kamerSchoon==="ja"?"s":""}`} onClick={()=>setKamerSchoon("ja")}>{tx("ja")}</button>
              <button onClick={()=>setKamerSchoon("controle")}
                style={{padding:"5px 14px",borderRadius:6,fontSize:12,fontWeight:600,border:"1.5px solid",cursor:"pointer",transition:"all .15s",borderColor:"#f59e0b",color:kamerSchoon==="controle"?"white":"#f59e0b",background:kamerSchoon==="controle"?"#f59e0b":"white"}}>
                {tx("controle")}
              </button>
              <button className={`cb nee ${kamerSchoon==="nee"?"s":""}`} onClick={()=>setKamerSchoon("nee")}>{tx("nee")}</button>
            </div>
          </div>
          {sleutelTerug==="nee"&&<div style={{marginTop:10,padding:"10px 14px",background:"#fef2f2",border:"1px solid #fecaca",borderRadius:8,fontSize:13,color:"#b91c1c",fontWeight:500}}>{tx("⚠️ Sleutel niet terug → backoffice wordt geïnformeerd om €100 in te houden van borg")}</div>}
          {sleutelTerug==="controle"&&<div style={{marginTop:10,padding:"10px 14px",background:"#fef3c7",border:"1px solid #fcd34d",borderRadius:8,fontSize:13,color:"#b45309",fontWeight:500}}>{tx("🔍 Sleutel in controle → backoffice en huismeester worden geïnformeerd")}</div>}
          {kamerSchoon==="controle"&&<div style={{marginTop:8,padding:"10px 14px",background:"#fef3c7",border:"1px solid #fcd34d",borderRadius:8,fontSize:13,color:"#b45309",fontWeight:500}}>{tx("🔍 Schoonmaak in controle → huismeester wordt gevraagd te inspecteren")}</div>}
        </div>
      )}
      <div className="card" style={{marginBottom:16}}><label className="fl">{tx("Opmerkingen")}</label><textarea className="fi" value={opmerkingen} onChange={e=>setOpmerkingen(e.target.value)} placeholder={tx("Eventuele bijzonderheden...")} rows={3} style={{resize:"vertical"}}/></div>

      {/* BIJLAGES */}
      <div className="card" style={{marginBottom:20}}>
        <label className="fl">{tx("📎 Bijlages toevoegen (optioneel)")}</label>
        <label style={{display:"block",cursor:"pointer"}}>
          <div className="upload-zone">
            <div style={{fontSize:28,marginBottom:6}}>📎</div>
            <div style={{fontSize:14,fontWeight:600,color:C.blauw,marginBottom:4}}>{tx("Klik om bestanden te kiezen")}</div>
            <div style={{fontSize:12,color:C.muted}}>{tx("Foto's, PDF's of documenten — bijv. schadefotos")}</div>
            <input type="file" multiple accept="image/*,.pdf,.doc,.docx" onChange={handleBijlage} style={{display:"none"}}/>
          </div>
        </label>
        {bijlages.length>0&&(
          <div style={{marginTop:10,display:"flex",flexWrap:"wrap",gap:6}}>
            {bijlages.map((b,i)=>(
              <div key={i} className="bijlage-chip">
                <span>{b.naam.length>20?b.naam.slice(0,20)+"...":b.naam}</span>
                <span style={{color:C.muted,fontSize:11}}>({Math.round(b.grootte/1024)}{tx("KB)")}</span>
                <button onClick={()=>setBijlages(prev=>prev.filter((_,j)=>j!==i))}
                  style={{background:"none",border:"none",color:"#ef4444",cursor:"pointer",fontFamily:"inherit",fontSize:14,lineHeight:1,padding:"0 2px"}}>×</button>
              </div>
            ))}
          </div>
        )}
      </div>
      <button className="btn-b" style={{width:"100%",padding:14,fontSize:15}} onClick={handleSubmit} disabled={saving}>{saving?tx("⏳ Opslaan..."):txv("✓ {0} doorgeven", type==="verhuizing"?"Verhuizing":type.charAt(0).toUpperCase()+type.slice(1))}</button>
    </div>
  );
}

function MijnOverzichtView({ meldingen, taken, houses, gebruiker, onUpdateMelding, showToast, taal="nl" }) {
  const [filter, setFilter] = useState("open"); // open | alle
  const [openId, setOpenId] = useState(null); // welke melding is opengeklapt
  const naam = gebruiker?.naam;

  const typeIcon  = {aankomst:"🚗",vertrek:"🧳",vertrek_aankondiging:"📢",reservering:"📅",verhuizing:"📦",overig:"💬"};
  const typeLabel = {aankomst:"Aankomst",vertrek:"Vertrek",vertrek_aankondiging:"Vertrek aank.",reservering:"Reservering",verhuizing:"Verhuizing",overig:"Overig"};

  const eigenMeldingen = meldingen
    .filter(m => m.ingediend_door === naam)
    .filter(m => filter==="alle" || m.status==="open" || m.status==="in_behandeling" || m.status==="geaccepteerd")
    .sort((a,b) => new Date(b.created_at||0) - new Date(a.created_at||0));

  // Taken met voor_rol "collega" (bijv. "Aankomst bevestigen") zijn niet hard aan één
  // persoon gekoppeld — dat veld bestaat niet in het datamodel, dus elke collega ziet en
  // kan nog steeds dezelfde lijst afvinken als vangnet. Maar de melder (aangemaakt_door)
  // is de bedoelde eigenaar: diegene had het contact met de medewerker en moet dus als
  // eerste de aankomst bevestigen. Daarom hieronder eigen taken bovenaan gesorteerd en
  // duidelijk gelabeld, i.p.v. één ongesorteerde gedeelde lijst.
  const collegaTaken = taken
    .filter(t => t.voor_rol === "collega")
    .filter(t => filter==="alle" || t.status!=="gedaan")
    .sort((a,b) => {
      const aVanMij = a.aangemaakt_door === naam ? 0 : 1;
      const bVanMij = b.aangemaakt_door === naam ? 0 : 1;
      if (aVanMij !== bVanMij) return aVanMij - bVanMij;
      return new Date(a.ingepland_op||a.created_at||0) - new Date(b.ingepland_op||b.created_at||0);
    });

  function statusVoorMelding(m) {
    if (m.status === "geannuleerd") return { label:"✕ Geannuleerd", kleur:"#6b7280", bg:"#f3f4f6" };
    if (m.status === "afgehandeld" || m.status === "verwerkt") return { label:"✅ Afgerond", kleur:C.groen, bg:"#f0fdf4" };
    const gekoppeld = taken.filter(t => t.melding_id === m.id);
    if (gekoppeld.length > 0) {
      if (gekoppeld.every(t => t.status === "gedaan")) return { label:"✅ Afgerond", kleur:C.groen, bg:"#f0fdf4" };
      return { label:"🔄 In behandeling", kleur:"#f59e0b", bg:"#fef3c7" };
    }
    return { label:"⏳ Nog niet opgepakt", kleur:"#ef4444", bg:"#fef2f2" };
  }

  const rijStyle = kleur => ({
    background:"white", border:`1px solid ${C.border}`, borderLeft:`3px solid ${kleur}`,
    borderRadius:8, padding:"7px 12px", display:"flex", alignItems:"center",
    gap:10, flexWrap:"wrap", fontSize:12.5,
  });
  const miniBadge = (bg,kleur,tekst) => (
    <span style={{background:bg,color:kleur,fontWeight:700,fontSize:10.5,borderRadius:5,padding:"2px 6px",whiteSpace:"nowrap"}}>{tx(tekst)}</span>
  );

  return (
    <div style={{maxWidth:900,margin:"0 auto"}}>
      <SH titel={tx("📊 Mijn overzicht")} sub={tx("Wat jij hebt ingediend en de stand van zaken daarvan, plus openstaande taken voor collega's.")}/>

      <div style={{display:"flex",gap:6,marginBottom:20}}>
        {[["open","Openstaand"],["alle","Alles"]].map(([v,l])=>(
          <button key={v} onClick={()=>setFilter(v)}
            style={{background:filter===v?C.blauw:"white",color:filter===v?"white":C.muted,border:`1.5px solid ${filter===v?C.blauw:C.border}`,borderRadius:20,padding:"6px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
            {tx(l)}
          </button>
        ))}
      </div>

      <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:8}}>
        {tx("📬 Mijn meldingen (")}{tx(eigenMeldingen.length)})
      </div>
      <div style={{fontSize:11.5,color:C.muted,marginBottom:8}}>{tx("Klik op een melding om hem zelf af te handelen, te bewerken of een opmerking toe te voegen.")}</div>
      {eigenMeldingen.length === 0 ? (
        <div style={{textAlign:"center",padding:"24px 0",color:C.muted,fontSize:13,marginBottom:24}}>{tx("Geen")} {filter==="open"?tx("openstaande "):""}{tx("meldingen")}</div>
      ) : (
        <div style={{display:"grid",gap:5,marginBottom:24}}>
          {eigenMeldingen.map(m => {
            const huis = houses.find(h => h.id === m.woning_id);
            const st = statusVoorMelding(m);
            const isOpengeklapt = openId === m.id;
            return (
              <div key={m.id}>
              <div style={{...rijStyle(st.kleur),cursor:"pointer"}} onClick={()=>setOpenId(isOpengeklapt?null:m.id)} title={tx("Klik om af te handelen of te bewerken")}>
                <span style={{fontSize:14}}>{typeIcon[m.type]||"💬"}</span>
                <span style={{fontWeight:700,color:C.text,minWidth:140}}>{tx(m.medewerker)}</span>
                {miniBadge(C.bg, C.muted, typeLabel[m.type]||m.type)}
                <span style={{color:C.muted,flex:1,minWidth:160}}>
                  {huis ? huis.adres : "—"}{m.kamer ? ` K${m.kamer}` : ""} · {m.datum ? new Date(m.datum).toLocaleDateString("nl-NL") : "—"}
                </span>
                {m.type==="vertrek" && (m.sleutel_terug || m.kamer_schoon) && (
                  <span style={{display:"flex",gap:4}}>
                    {miniBadge(m.sleutel_terug==="ja"?C.groen+"18":"#fef2f2", m.sleutel_terug==="ja"?C.groen:"#ef4444", `🔑 ${m.sleutel_terug||"?"}`)}
                    {miniBadge(m.kamer_schoon==="ja"?C.groen+"18":"#fef2f2", m.kamer_schoon==="ja"?C.groen:"#ef4444", `🧹 ${m.kamer_schoon||"?"}`)}
                  </span>
                )}
                <span style={{marginLeft:"auto",display:"flex",gap:6,alignItems:"center"}}>{miniBadge(st.bg, st.kleur, st.label)}<span style={{color:C.muted,fontSize:11}}>{isOpengeklapt?"▲":"▼"}</span></span>
              </div>
              {isOpengeklapt && onUpdateMelding && (
                <div style={{marginTop:4,marginLeft:12}}>
                  <MeldingKaartCombined melding={m} houses={houses} gebruiker={gebruiker}
                    isBackoffice={false} isHuismeester={false}
                    onUpdate={onUpdateMelding} showToast={showToast} taal={taal}/>
                </div>
              )}
              </div>
            );
          })}
        </div>
      )}

      <div style={{fontSize:11,fontWeight:700,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:4}}>
        {tx("🔑 Aankomsten & sleuteluitgifte (")}{tx(collegaTaken.length)})
      </div>
      <div style={{fontSize:11.5,color:C.muted,marginBottom:8}}>
        {tx("Jouw eigen meldingen staan bovenaan — jij had het contact met de medewerker, dus begeleid en bevestig die zelf. Onderstaande van collega's kun je als vangnet ook oppakken. Afvinken doe je in Taken & Meldingen.")}
      </div>
      {collegaTaken.length === 0 ? (
        <div style={{textAlign:"center",padding:"24px 0",color:C.muted,fontSize:13}}>{tx("Geen")} {filter==="open"?tx("openstaande "):""}{tx("taken")}</div>
      ) : (
        <div style={{display:"grid",gap:5}}>
          {collegaTaken.map(t => {
            const huis = houses.find(h => h.id === t.woning_id);
            const isOpen = t.status !== "gedaan";
            const vanMij = t.aangemaakt_door === naam;
            return (
              <div key={t.id} style={rijStyle(isOpen?(vanMij?"#a16207":"#f59e0b"):C.groen)}>
                <span style={{fontWeight:700,color:C.text,minWidth:180}}>{tx(t.titel)}</span>
                <span style={{color:C.muted,flex:1,minWidth:160}}>
                  {huis ? huis.adres : "—"}{t.kamer ? ` K${t.kamer}` : ""}{t.omschrijving ? ` · ${t.omschrijving}` : ""}
                </span>
                <span style={{display:"flex",gap:4,marginLeft:"auto"}}>
                  {miniBadge(vanMij?"#fef9c3":"#f0f4f8", vanMij?"#a16207":C.muted, vanMij?"🙋 Van jou":`👥 Van ${t.aangemaakt_door||"collega"}`)}
                  {miniBadge(isOpen?"#fef3c7":"#f0fdf4", isOpen?"#b45309":C.groen, isOpen?"⏳ Open":"✅ Gedaan")}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function MijnMeldingen({meldingen,houses}) {
  if(meldingen.length===0) return <div className="card" style={{textAlign:"center",padding:"60px 20px"}}><div style={{fontSize:40,marginBottom:12}}>📭</div><div style={{color:C.muted}}>{tx("Je hebt nog geen meldingen ingediend")}</div></div>;
  return <div><SH titel={tx("Mijn meldingen")}/>{meldingen.map(m=><MeldingItem key={m.id} m={m} houses={houses}/>)}</div>;
}

function MeldingItem({m,houses}) {
  const ti={aankomst:"🚗",vertrek:"🧳",reservering:"📅",verhuizing:"📦",overig:"💬"};
  const tc={aankomst:C.groen,vertrek:"#ef4444",reservering:C.blauw,verhuizing:"#7c3aed",overig:C.muted};
  const huis=houses.find(h=>h.id===m.woning_id);
  return(
    <div className="mc" style={{borderLeft:`3px solid ${m.sleutel_terug==="nee"||m.kamer_schoon==="nee"?"#ef4444":tc[m.type]||C.muted}`}}>
      <div style={{display:"flex",alignItems:"flex-start",gap:12}}>
        <div style={{fontSize:24}}>{ti[m.type]||"💬"}</div>
        <div style={{flex:1}}>
          <div style={{display:"flex",alignItems:"center",gap:10,flexWrap:"wrap",marginBottom:4}}>
            <span style={{fontWeight:700,fontSize:15,color:C.text}}>{tx(m.medewerker)}</span>
            <span className="badge" style={{background:(tc[m.type]||C.muted)+"18",color:tc[m.type]||C.muted}}>{(tx(m.type||"")).toUpperCase()}</span>
            <span className="badge" style={{background:m.status==="open"?C.blauw+"18":"#f0fdf4",color:m.status==="open"?C.blauw:C.groen,marginLeft:"auto"}}>{(tx(m.status||"")).toUpperCase()}</span>
          </div>
          <div style={{fontSize:13,color:C.muted}}>📍 {tx(huis?.adres)}, {tx(huis?.stad)} {tx("· Kamer")} {tx(m.kamer)} · {m.created_at?fmtFull(m.created_at):""}</div>
          {m.wie_regelt&&<div style={{fontSize:12,color:C.muted,marginTop:4}}>{tx("👤 Wie regelt:")} {tx(m.wie_regelt)}</div>}
          {m.type==="vertrek"&&<div style={{display:"flex",gap:8,marginTop:6}}><span className="badge" style={{background:m.sleutel_terug==="ja"?C.groen+"18":"#fef2f2",color:m.sleutel_terug==="ja"?C.groen:"#ef4444"}}>🔑 {tx(m.sleutel_terug)}</span><span className="badge" style={{background:m.kamer_schoon==="ja"?C.groen+"18":"#fef2f2",color:m.kamer_schoon==="ja"?C.groen:"#ef4444"}}>🧹 {tx(m.kamer_schoon)}</span></div>}
          {m.opmerkingen&&<div style={{fontSize:13,color:C.muted,marginTop:6,fontStyle:"italic"}}>"{tx(m.opmerkingen)}"</div>}
        </div>
      </div>
    </div>
  );
}

function HuismeesterTaken({meldingen,houses,onUpdate,naam}) {
  const [notitieMap,setNotitieMap]=useState({});
  const open=meldingen.filter(m=>m.status==="open");
  const afgehandeld=meldingen.filter(m=>m.status!=="open"&&m.afgehandeld_door===naam);

  function taken(m){
    const t=[];
    if(m.type==="aankomst") t.push({icon:"🛏",tekst:`Kamer ${m.kamer} gereedmaken voor ${m.medewerker}`});
    if(m.type==="vertrek"&&m.kamer_schoon==="nee") t.push({icon:"🧹",tekst:`Kamer ${m.kamer} schoonmaken`,urgent:true});
    if(m.type==="vertrek") t.push({icon:"🔍",tekst:`Kamer ${m.kamer} controleren na vertrek ${m.medewerker}`});
    if(m.type==="reservering") t.push({icon:"📅",tekst:`Kamer ${m.kamer} klaarzetten voor ${m.medewerker} (aankomst ${m.datum})`});
    if(m.wie_regelt) t.push({icon:"👤",tekst:`Wie regelt: ${m.wie_regelt}`});
    if(m.opmerkingen) t.push({icon:"📝",tekst:m.opmerkingen});
    return t;
  }

  return(
    <div>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:24}}>
        <div><h2 style={{fontSize:20,fontWeight:800,color:C.blauw}}>{tx("Openstaande meldingen")}</h2><p style={{fontSize:13,color:C.muted,marginTop:2}}>{tx("Meldingen die jouw actie vereisen")}</p></div>
        <div style={{display:"flex",gap:12}}>
          <div style={{textAlign:"center",background:"#fef2f2",border:"1px solid #fecaca",borderRadius:10,padding:"10px 20px"}}><div style={{fontSize:22,fontWeight:700,color:"#ef4444"}}>{tx(open.length)}</div><div style={{fontSize:11,color:C.muted}}>{tx("Open")}</div></div>
          <div style={{textAlign:"center",background:"#f0fdf4",border:`1px solid ${C.groen}40`,borderRadius:10,padding:"10px 20px"}}><div style={{fontSize:22,fontWeight:700,color:C.groen}}>{tx(afgehandeld.length)}</div><div style={{fontSize:11,color:C.muted}}>{tx("Afgehandeld")}</div></div>
        </div>
      </div>
      {open.length===0?<div className="card" style={{textAlign:"center",padding:"60px 20px"}}><div style={{fontSize:48,marginBottom:12}}>✅</div><div style={{fontWeight:700,color:C.groen}}>{tx("Alles afgehandeld!")}</div></div>
      :open.map(m=>{
        const huis=houses.find(h=>h.id===m.woning_id);
        const tl=taken(m);
        return(
          <div key={m.id} className="mc" style={{marginBottom:14,borderLeft:`4px solid ${C.groen}`}}>
            <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:12}}>
              <span style={{fontSize:22}}>{m.type==="aankomst"?"🚗":m.type==="vertrek"?"🧳":"📅"}</span>
              <div>
                <div style={{fontWeight:700,fontSize:15,color:C.text}}>{tx(m.medewerker)} — <span style={{color:C.blauw,textTransform:"uppercase",fontSize:12}}>{tx(m.type)}</span></div>
                <div style={{fontSize:12,color:C.muted}}>📍 {tx(huis?.adres)}, {tx(huis?.stad)} · K{tx(m.kamer)} {tx("· Door:")} {tx(m.ingediend_door)} · {m.created_at?fmtFull(m.created_at):""}</div>
              </div>
            </div>
            <div style={{background:C.bg,borderRadius:8,padding:14,marginBottom:12,border:`1px solid ${C.border}`}}>
              <div style={{fontSize:11,fontWeight:700,color:C.muted,marginBottom:10,letterSpacing:".8px"}}>{tx("TE DOEN:")}</div>
              {tl.map((t,i)=>(
                <div key={i} style={{display:"flex",gap:10,padding:"6px 0",borderBottom:i<tl.length-1?`1px solid ${C.border}`:"none",alignItems:"center"}}>
                  <span style={{fontSize:16}}>{tx(t.icon)}</span><span style={{fontSize:14,flex:1,color:C.text}}>{tx(t.tekst)}</span>
                  {t.urgent&&<span style={{fontSize:10,fontWeight:700,color:"#ef4444",background:"#fef2f2",padding:"2px 8px",borderRadius:4}}>{tx("URGENT")}</span>}
                </div>
              ))}
            </div>
            <input className="fi" value={notitieMap[m.id]||""} onChange={e=>setNotitieMap(p=>({...p,[m.id]:e.target.value}))} placeholder={tx("Optionele notitie...")} style={{fontSize:13,marginBottom:10}}/>
            <div style={{display:"flex",gap:10}}>
              <button className="btn-g" style={{flex:1,padding:"10px"}} onClick={()=>onUpdate(m.id,"afgehandeld",notitieMap[m.id]||"")}>{tx("✓ Afgehandeld")}</button>
              <button className="btn-out" onClick={()=>onUpdate(m.id,"in_behandeling",notitieMap[m.id]||"")}>{tx("In behandeling")}</button>
            </div>
          </div>
        );
      })}
      {afgehandeld.length>0&&<div style={{marginTop:32}}><h3 style={{fontSize:13,fontWeight:700,color:C.muted,marginBottom:12,textTransform:"uppercase",letterSpacing:".5px"}}>{tx("Eerder afgehandeld")}</h3>{afgehandeld.slice(0,5).map(m=><MeldingItem key={m.id} m={m} houses={houses}/>)}</div>}
    </div>
  );
}

function BackofficeInbox({meldingen,houses,onUpdate,naam,showToast}) {
  const [notitieMap,setNotitieMap]=useState({});
  const [filter,setFilter]=useState("open");
  const actie=meldingen.filter(m=>m.sleutel_terug==="nee"||m.kamer_schoon==="nee");
  const filtered=meldingen.filter(m=>filter==="open"?m.status==="open":filter==="actie"?(m.sleutel_terug==="nee"||m.kamer_schoon==="nee"):true);

  return(
    <div>
      <div style={{display:"flex",alignItems:"flex-start",gap:16,marginBottom:20}}>
        <div><h2 style={{fontSize:20,fontWeight:800,color:C.blauw}}>{tx("Backoffice Inbox")}</h2><p style={{fontSize:13,color:C.muted,marginTop:2}}>{tx("Meldingen met administratieve of salaris consequenties")}</p></div>
        {actie.length>0&&<div style={{marginLeft:"auto",background:"#fef2f2",border:"1px solid #fecaca",borderRadius:10,padding:"10px 18px",textAlign:"center"}}><div style={{fontSize:20,fontWeight:700,color:"#ef4444"}}>{tx(actie.length)}</div><div style={{fontSize:10,color:C.muted}}>{tx("Salarisactie")}</div></div>}
      </div>
      {actie.length>0&&(
        <div style={{background:"#fef2f2",border:"1px solid #fecaca",borderRadius:12,padding:"14px 18px",marginBottom:20}}>
          <div style={{fontWeight:700,color:"#b91c1c",marginBottom:8,fontSize:14}}>{tx("⚠️ Salarisverwerking vereist")}</div>
          {actie.map(m=>{const h=houses.find(h=>h.id===m.woning_id);return <div key={m.id} style={{fontSize:13,color:"#b91c1c",marginBottom:4,display:"flex",gap:10,flexWrap:"wrap"}}><span>• {tx(m.medewerker)} ({tx(h?.adres)}, K{tx(m.kamer)}):</span>{m.sleutel_terug==="nee"&&<span style={{background:"#fecaca",padding:"2px 8px",borderRadius:4,fontSize:11}}>{tx("🔑 €100 inhouden")}</span>}{m.kamer_schoon==="nee"&&<span style={{background:"#fef3c7",padding:"2px 8px",borderRadius:4,fontSize:11,color:"#b45309"}}>{tx("🧹 schoonmaakkosten")}</span>}</div>;})}
        </div>
      )}
      <div style={{display:"flex",gap:6,marginBottom:20}}>{[["open","Open"],["actie","Actie vereist"],["alle","Alle"]].map(([v,l])=><button key={v} onClick={()=>setFilter(v)} style={{background:filter===v?C.blauw:"white",color:filter===v?"white":C.muted,border:`1.5px solid ${filter===v?C.blauw:C.border}`,borderRadius:20,padding:"6px 16px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>{tx(l)}</button>)}</div>
      {filtered.map(m=>{
        const huis=houses.find(h=>h.id===m.woning_id);
        const na=m.sleutel_terug==="nee"||m.kamer_schoon==="nee";
        return(
          <div key={m.id} className="mc" style={{marginBottom:12,borderLeft:`4px solid ${na?"#ef4444":C.blauw}`}}>
            <div style={{display:"flex",alignItems:"flex-start",gap:12,marginBottom:10}}>
              <span style={{fontSize:22}}>{m.type==="aankomst"?"🚗":m.type==="vertrek"?"🧳":"📅"}</span>
              <div style={{flex:1}}>
                <div style={{display:"flex",gap:8,flexWrap:"wrap",alignItems:"center"}}>
                  <span style={{fontWeight:700,color:C.text}}>{tx(m.medewerker)}</span>
                  <span className="badge" style={{background:C.bg,color:C.muted,fontSize:10}}>{(tx(m.type||"")).toUpperCase()}</span>
                  {na&&<span className="badge" style={{background:"#fef2f2",color:"#ef4444",fontSize:10}}>{tx("⚠️ ACTIE SALARIS")}</span>}
                  <span className="badge" style={{background:m.status==="open"?C.blauw+"18":"#f0fdf4",color:m.status==="open"?C.blauw:C.groen,marginLeft:"auto",fontSize:10}}>{(tx(m.status||"")).toUpperCase()}</span>
                </div>
                <div style={{fontSize:12,color:C.muted,marginTop:4}}>📍 {tx(huis?.adres)}, {tx(huis?.stad)} · K{tx(m.kamer)} · {tx(m.datum)} {tx("· Door:")} {tx(m.ingediend_door)}</div>
                {m.wie_regelt&&<div style={{fontSize:12,color:C.muted,marginTop:2}}>{tx("👤 Wie regelt:")} {tx(m.wie_regelt)}</div>}
                {m.opmerkingen&&<div style={{fontSize:13,color:C.text,marginTop:6,fontStyle:"italic",background:"#fffbeb",border:"1px solid #fcd34d",borderRadius:8,padding:"8px 12px"}}>💬 "{tx(m.opmerkingen)}"</div>}
              </div>
            </div>
            <div style={{background:C.bg,borderRadius:8,padding:12,marginBottom:10,border:`1px solid ${C.border}`}}>
              <div style={{fontSize:11,fontWeight:700,color:C.muted,marginBottom:8,letterSpacing:".8px"}}>{tx("ADMINISTRATIEVE ACTIES:")}</div>
              {m.type==="aankomst"&&<div style={{fontSize:13,color:C.text}}>{tx("✅ Kamer")} {tx(m.kamer)} → <strong style={{color:C.groen}}>{tx("Lopend")}</strong> {tx("— huuraftrek actief per")} {tx(m.datum)}</div>}
              {m.type==="reservering"&&<div style={{fontSize:13,color:C.text}}>{tx("📅 Kamer")} {tx(m.kamer)} {tx("gereserveerd voor")} {tx(m.medewerker)} {tx("— aankomst")} {tx(m.datum)}</div>}
              {m.type==="vertrek"&&(<><div style={{fontSize:13,color:C.text,marginBottom:6}}>
                {m.sleutel_terug==="nee"?"🔑❌ ":m.sleutel_terug==="controle"?"🔑🔍 ":"🔑✅ "}
                {m.sleutel_terug==="nee"?<strong style={{color:"#ef4444"}}>{tx("NIET terug → €100 inhouden van borg")}</strong>:m.sleutel_terug==="controle"?<strong style={{color:"#f59e0b"}}>{tx("In controle → nog natrekken")}</strong>:<span style={{color:C.groen}}>{tx("Sleutel teruggegeven")}</span>}
              </div><div style={{fontSize:13,color:C.text}}>
                {m.kamer_schoon==="nee"?"🧹❌ ":m.kamer_schoon==="controle"?"🧹🔍 ":"🧹✅ "}
                {m.kamer_schoon==="nee"?<strong style={{color:"#f59e0b"}}>{tx("NIET schoon → schoonmaakkosten verwerken")}</strong>:m.kamer_schoon==="controle"?<strong style={{color:"#f59e0b"}}>{tx("In controle → huismeester inspecteert")}</strong>:<span style={{color:C.groen}}>{tx("Kamer schoon achtergelaten")}</span>}
              </div></>)}
            </div>
            {m.status==="open"&&m.type!=="vertrek_aankondiging"&&(<><input className="fi" value={notitieMap[m.id]||""} onChange={e=>setNotitieMap(p=>({...p,[m.id]:e.target.value}))} placeholder={tx("Notitie bij verwerking...")} style={{fontSize:13,marginBottom:10}}/><button className="btn-b" style={{width:"100%"}} onClick={()=>onUpdate(m.id,"verwerkt",notitieMap[m.id]||"")}>{tx("✓ Verwerkt in administratie")}</button></>)}
            {m.status!=="open"&&m.afgehandeld_door&&<div style={{fontSize:12,color:C.muted,marginTop:8}}>{tx("Verwerkt door")} {tx(m.afgehandeld_door)}{m.notitie?` — "${m.notitie}"`:""}</div>}
          </div>
        );
      })}
    </div>
  );
}

function WoningenDetail({houses, onUpdateWoning, magHuurWijzigen=false, gebruikerNaam="", showToast=()=>{}}) {
  // Actieve huurovereenkomsten per bewoner (naam_sleutel) — bron voor "huur via salaris/marge".
  const [huurPerNaam,setHuurPerNaam]=useState({});
  const laadHuur=useCallback(async()=>{
    const { data, error } = await supabase.from("huurovereenkomsten").select("id, naam_sleutel, huur_inhouding, werkgever, status").eq("actief", true);
    if (!error) setHuurPerNaam(Object.fromEntries((data||[]).map(r=>[r.naam_sleutel, r])));
  },[]);
  useEffect(()=>{ laadHuur(); },[laadHuur]);
  const huurVan = naam => huurPerNaam[normaliseerNaamSleutel(naam)];
  async function zetHuur(naam, waarde) {
    const ho = huurVan(naam);
    if (!ho) { showToast(tx("Geen actieve huurovereenkomst — open eerst Huurcontracten"),"err"); return; }
    const nieuw = ho.huur_inhouding===waarde ? null : waarde;
    const { error } = await supabase.from("huurovereenkomsten").update({ huur_inhouding: nieuw, bijgewerkt_door: gebruikerNaam||null }).eq("id", ho.id);
    if (error) { showToast(tx("Fout bij opslaan"),"err"); return; }
    await supabase.from("activiteiten").insert([{ type:"huur_inhouding", gedaan_door:gebruikerNaam,
      omschrijving:`💶 Huur ${naam}: "${HUUR_INHOUDING[ho.huur_inhouding]?.label||"—"}" → "${HUUR_INHOUDING[nieuw]?.label||"—"}"`,
      extra:{ huurovereenkomst_id: ho.id, van: ho.huur_inhouding, naar: nieuw } }]);
    showToast(tx("✓ Opgeslagen")); await laadHuur();
  }
  async function zetWerkgever(naam, waarde) {
    const ho = huurVan(naam);
    if (!ho) { showToast(tx("Geen actieve huurovereenkomst — open eerst Huurcontracten"),"err"); return; }
    const nieuw = ho.werkgever===waarde ? null : waarde;
    // De werkgever staat in het contract zelf: na versturen/tekenen niet ongemerkt wijzigen.
    if (ho.werkgever && ho.status!=="te_maken" && !window.confirm(tx("De huurovereenkomst is al verstuurd of getekend met deze werkgever. Toch wijzigen? Controleer dan of er een nieuw contract nodig is."))) return;
    const { error } = await supabase.from("huurovereenkomsten").update({ werkgever: nieuw, bijgewerkt_door: gebruikerNaam||null }).eq("id", ho.id);
    if (error) { showToast(tx("Fout bij opslaan"),"err"); return; }
    await supabase.from("activiteiten").insert([{ type:"werkgever", gedaan_door:gebruikerNaam,
      omschrijving:`🏢 Werkgever ${naam}: "${ho.werkgever||"—"}" → "${nieuw||"—"}"`,
      extra:{ huurovereenkomst_id: ho.id, van: ho.werkgever, naar: nieuw } }]);
    showToast(tx("✓ Opgeslagen")); await laadHuur();
  }
  const [filterStad,setFilterStad]=useState("Alle");
  const [filterStatus,setFilterStatus]=useState("Alle");
  const [zoek,setZoek]=useState("");
  const [bewerkKamer,setBewerkKamer]=useState(null); // {huisId, kamerNr}
  const [bewerkWaarden,setBewerkWaarden]=useState({naam:"",bedrijf:"",status:""});
  const [saving,setSaving]=useState(false);

  const steden=["Alle",...Array.from(new Set(houses.map(h=>h.stad))).sort()];
  const total=houses.reduce((s,h)=>s+h.kamers.length,0);
  const bezet=houses.reduce((s,h)=>s+h.kamers.filter(k=>k.naam&&isBezetStatus(k.status)).length,0);
  const beschikbaar=houses.reduce((s,h)=>s+h.kamers.filter(k=>k.status==="Beschikbaar").length,0);
  const gereserveerd=houses.reduce((s,h)=>s+h.kamers.filter(k=>k.status==="Gereserveerd").length,0);
  const controle=houses.reduce((s,h)=>s+h.kamers.filter(k=>k.status==="Controle").length,0);
  const vakantie=houses.reduce((s,h)=>s+h.kamers.filter(k=>k.status==="Vakantie").length,0);
  const filtered=houses.filter(h=>{
    if(filterStad!=="Alle"&&h.stad!==filterStad) return false;
    if(filterStatus!=="Alle"&&!h.kamers.some(k=>k.status===filterStatus)) return false;
    if(zoek.trim()){const q=zoek.toLowerCase();return h.adres.toLowerCase().includes(q)||h.stad.toLowerCase().includes(q)||h.kamers.some(k=>k.naam.toLowerCase().includes(q)||(k.bedrijf||"").toLowerCase().includes(q));}
    return true;
  });

  function startBewerk(huis, k) {
    setBewerkKamer({huisId:huis.id, kamerNr:k.k});
    setBewerkWaarden({naam:k.naam||"", bedrijf:k.bedrijf||"", status:k.status||"Beschikbaar", opmerking:k.opmerking||"",
      vakantieVan:k.vakantieVan||"", vakantieTot:k.vakantieTot||"", ziekTot:k.ziekTot||"", moetWegVoor:k.moetWegVoor||"", controleOp:k.controleOp||"", aankomstDatum:k.aankomstDatum||""});
  }

  async function slaBewerk(huis) {
    setSaving(true);
    const waarden = sanitizeKamerDatums(bewerkWaarden);
    const nieuweKamers = huis.kamers.map(k =>
      k.k===bewerkKamer.kamerNr ? {...k,...waarden} : k
    );
    await onUpdateWoning(huis.id, {kamers:nieuweKamers}, huis);
    setSaving(false);
    setBewerkKamer(null);
  }

  return(
    <div>
      <SH titel={tx("Woningoverzicht")} sub={txv("Alle {0} woningen met bewoners en kamerstatus", houses.length)}/>
      <div className="m-g3" style={{display:"grid",gridTemplateColumns:"repeat(6,1fr)",gap:10,marginBottom:24}}>
        <SK label={tx("Bezet")} val={bezet} color={C.groen}/>
        <SK label={tx("Beschikbaar")} val={beschikbaar} color={C.blauw}/>
        <SK label={tx("Gereserveerd")} val={gereserveerd} color="#f59e0b"/>
        <SK label={tx("Vakantie")} val={vakantie} color="#14b8a6"/>
        <SK label={tx("Controle")} val={controle} color="#ef4444"/>
        <SK label={tx("Totaal kamers")} val={total} color={C.muted}/>
      </div>
      <div style={{display:"flex",gap:10,marginBottom:20,flexWrap:"wrap",alignItems:"center"}}>
        <input value={zoek} onChange={e=>setZoek(e.target.value)} placeholder={tx("🔍 Zoek op naam, adres, bedrijf...")}
          style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"8px 14px",fontSize:13,outline:"none",width:240}}/>
        <div style={{display:"flex",gap:4,flexWrap:"wrap"}}>{steden.map(s=><button key={s} onClick={()=>setFilterStad(s)} style={{background:filterStad===s?C.blauw:"white",color:filterStad===s?"white":C.muted,border:`1.5px solid ${filterStad===s?C.blauw:C.border}`,borderRadius:20,padding:"6px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>{tx(s)}</button>)}</div>
        <select value={filterStatus} onChange={e=>setFilterStatus(e.target.value)} style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"8px 12px",fontSize:12,outline:"none"}}>
          {["Alle",...STATUSSEN].map(s=><option key={s} value={s}>{tx(s)}</option>)}
        </select>
        <span style={{fontSize:12,color:C.muted}}>{tx(filtered.length)} {tx("woningen")}</span>
      </div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(340px,1fr))",gap:16}}>
        {filtered.map(h=>{
          const bezette=h.kamers.filter(k=>k.naam&&isBezetStatus(k.status)).length;
          const hasIssue=h.kamers.some(k=>k.status==="Controle"||k.status==="Moet aan het werk");
          const hasVrij=h.kamers.some(k=>k.status==="Beschikbaar");
          return(
            <div key={h.id} className="card" style={{borderTop:`3px solid ${woningGaatEruit(h)?"#dc2626":hasIssue?"#ef4444":hasVrij?C.blauw:C.groen}`,padding:"18px 18px 14px",...(woningGaatEruit(h)?{background:"#fef2f2"}:{})}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:12}}>
                <div><div style={{fontWeight:800,fontSize:15,color:C.text}}>{tx(h.adres)}</div><div style={{fontSize:12,color:C.muted,marginTop:2}}>{tx(h.stad)} · {tx(h.postcode)}</div><AfstotenBalk huis={h} style={{marginTop:6}}/></div>
                <div style={{textAlign:"right",flexShrink:0,marginLeft:10}}><div style={{fontSize:22,fontWeight:800,color:C.blauw,lineHeight:1}}>{tx(bezette)}<span style={{fontSize:13,color:C.muted}}>/{tx(h.kamers.length)}</span></div><div style={{fontSize:10,color:C.muted,marginTop:2}}>{tx("bezet")}</div></div>
              </div>
              <div style={{display:"flex",gap:4,flexWrap:"wrap",marginBottom:12}}>
                {[...h.kamers].sort((a,b)=>vergelijkKamerNr(a.k,b.k)).map(k=>{const c=STATUS_MAP[k.status]||{dot:C.muted};return <div key={k.k} title={`K${k.k}: ${k.naam||"leeg"} — ${k.status}`} style={{width:12,height:12,borderRadius:3,background:c.dot+"50",border:`1.5px solid ${c.dot}`}}/>;  })}
              </div>
              <div style={{borderTop:`1px solid ${C.border}`,paddingTop:10}}>
                {[...h.kamers].sort((a,b)=>vergelijkKamerNr(a.k,b.k)).map(k=>{
                  const c=STATUS_MAP[k.status]||{bg:C.bg,text:C.muted,dot:C.muted};
                  const rijBg=k.status==="Controle"?"#fef2f2":k.status==="Moet aan het werk"?"#fff7ed":k.status==="Moet weg"?"#fff1f2":k.status==="Vakantie"?"#14b8a608":k.status==="Ziek"?"#eab30808":k.status==="Beschikbaar"?C.blauw+"08":"transparent";
                  const isBezig=bewerkKamer?.huisId===h.id&&bewerkKamer?.kamerNr===k.k;

                  return(
                    <div key={k.k}>
                      {isBezig ? (
                        // ── Inline bewerk formulier ──
                        <div style={{background:C.blauw+"08",border:`1.5px solid ${C.blauw}`,borderRadius:8,padding:10,marginBottom:4}}>
                          <div style={{fontSize:11,fontWeight:700,color:C.blauw,marginBottom:8}}>{tx("✏️ Kamer")} {tx(k.k)} {tx("bewerken")}</div>
                          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6,marginBottom:6}}>
                            <div>
                              <label style={{fontSize:10,fontWeight:600,color:C.muted,display:"block",marginBottom:3,textTransform:"uppercase",letterSpacing:".5px"}}>{tx("Naam bewoner")}</label>
                              <input className="fi" value={bewerkWaarden.naam} onChange={e=>setBewerkWaarden(p=>({...p,naam:e.target.value}))} placeholder={tx("Naam...")} style={{fontSize:12,padding:"6px 10px"}}/>
                            </div>
                            <div>
                              <label style={{fontSize:10,fontWeight:600,color:C.muted,display:"block",marginBottom:3,textTransform:"uppercase",letterSpacing:".5px"}}>{tx("Bedrijf")}</label>
                              <input className="fi" value={bewerkWaarden.bedrijf} onChange={e=>setBewerkWaarden(p=>({...p,bedrijf:e.target.value}))} placeholder={tx("Bedrijf...")} style={{fontSize:12,padding:"6px 10px"}}/>
                            </div>
                          </div>
                          <div style={{marginBottom:8}}>
                            <label style={{fontSize:10,fontWeight:600,color:C.muted,display:"block",marginBottom:3,textTransform:"uppercase",letterSpacing:".5px"}}>{tx("Opmerking")}</label>
                            <input className="fi" value={bewerkWaarden.opmerking} onChange={e=>setBewerkWaarden(p=>({...p,opmerking:e.target.value}))} placeholder={tx("Bijv. terug 9-8, sleutel bij buren...")} style={{fontSize:12,padding:"6px 10px"}}/>
                          </div>
                          <div style={{marginBottom:8}}>
                            <label style={{fontSize:10,fontWeight:600,color:C.muted,display:"block",marginBottom:3,textTransform:"uppercase",letterSpacing:".5px"}}>{tx("Status")}</label>
                            <select className="fs" value={bewerkWaarden.status} onChange={e=>setBewerkWaarden(p=>({...p,status:e.target.value}))} style={{fontSize:12,padding:"6px 10px"}}>
                              {STATUSSEN.map(s=><option key={s} value={s}>{tx(s)}</option>)}
                            </select>
                          </div>
                          {STATUS_DATUM[bewerkWaarden.status]&&(
                            <StatusDatumVelden compact dc={STATUS_DATUM[bewerkWaarden.status]} waarden={bewerkWaarden} onChange={(key,v)=>setBewerkWaarden(p=>({...p,[key]:v}))}/>
                          )}
                          {magHuurWijzigen&&k.naam&&huurVan(k.naam)&&(
                            <div style={{marginBottom:8}}>
                              <label style={{fontSize:10,fontWeight:600,color:C.muted,display:"block",marginBottom:3,textTransform:"uppercase",letterSpacing:".5px"}}>{tx("Werkgever")}</label>
                              <div style={{display:"flex",gap:6}}>
                                {Object.entries(WERKGEVERS).map(([key,w])=>{const actief=huurVan(k.naam).werkgever===key;return(
                                  <button key={key} type="button" onClick={()=>zetWerkgever(k.naam,key)} title={actief?tx("Klik nogmaals om leeg te maken"):w.label}
                                    style={{flex:1,padding:"6px 8px",borderRadius:6,fontSize:12,fontWeight:700,cursor:"pointer",fontFamily:"inherit",
                                      background:actief?w.bg:"white",color:actief?w.kleur:C.muted,border:`1.5px solid ${actief?w.kleur:C.border}`}}>
                                    {key}{actief?" ✓":""}
                                  </button>);})}
                              </div>
                            </div>
                          )}
                          {magHuurWijzigen&&k.naam&&(()=>{const ho=huurVan(k.naam);return(
                            <div style={{marginBottom:8}}>
                              <label style={{fontSize:10,fontWeight:600,color:C.muted,display:"block",marginBottom:3,textTransform:"uppercase",letterSpacing:".5px"}}>{tx("Huur ingehouden via")}</label>
                              {ho ? (
                                <div style={{display:"flex",gap:6}}>
                                  {Object.entries(HUUR_INHOUDING).map(([key,hi])=>{const actief=ho.huur_inhouding===key;return(
                                    <button key={key} type="button" onClick={()=>zetHuur(k.naam,key)} title={actief?tx("Klik nogmaals om leeg te maken"):""}
                                      style={{flex:1,padding:"6px 8px",borderRadius:6,fontSize:12,fontWeight:700,cursor:"pointer",fontFamily:"inherit",
                                        background:actief?hi.bg:"white",color:actief?hi.kleur:C.muted,border:`1.5px solid ${actief?hi.kleur:C.border}`}}>
                                      {tx(hi.icon)} {tx(hi.label)}{actief?" ✓":""}
                                    </button>);})}
                                </div>
                              ) : <div style={{fontSize:11,color:"#b45309"}}>{tx("Geen actieve huurovereenkomst — open eerst Huurcontracten")}</div>}
                              <div style={{fontSize:10,color:C.muted,marginTop:3}}>{tx("Per persoon, wordt direct opgeslagen en gaat mee bij verhuizing.")}</div>
                            </div>);})()}
                          <div style={{display:"flex",gap:6}}>
                            <button className="btn-b" style={{flex:1,padding:"7px",fontSize:12}} onClick={()=>slaBewerk(h)} disabled={saving}>
                              {saving?"⏳":tx("✓ Opslaan")}
                            </button>
                            <button className="btn-out" style={{padding:"7px 12px",fontSize:12}} onClick={()=>setBewerkKamer(null)}>{tx("Annuleren")}</button>
                          </div>
                        </div>
                      ) : (
                        // ── Normale weergave met bewerk-knop ──
                        <div style={{marginBottom:2}}>
                          <div style={{display:"flex",alignItems:"center",gap:8,padding:"6px 8px",borderRadius:7,background:rijBg,cursor:"pointer"}}
                            onMouseEnter={e=>e.currentTarget.style.background=C.blauw+"08"}
                            onMouseLeave={e=>e.currentTarget.style.background=rijBg}>
                            <div style={{width:6,height:6,borderRadius:2,background:c.dot,flexShrink:0}}/>
                            <span style={{fontSize:11,fontWeight:700,color:C.muted,minWidth:28,fontFamily:"monospace"}}>K{tx(k.k)}</span>
                            <span title={k.naam||""} style={{flex:1,minWidth:k.naam?95:0,fontSize:13,color:k.naam?C.text:"#aab4c4",fontStyle:k.naam?"normal":"italic",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{k.naam||tx("leeg")}</span>
                            {k.bedrijf&&<span style={{fontSize:11,color:C.muted,whiteSpace:"nowrap",flexShrink:1,overflow:"hidden",textOverflow:"ellipsis",maxWidth:"35%"}}>{tx(k.bedrijf)}</span>}
                            {k.naam&&huurVan(k.naam)&&<WerkgeverBadge waarde={huurVan(k.naam).werkgever}/>}
                            {k.naam&&huurVan(k.naam)&&<HuurInhoudingBadge waarde={huurVan(k.naam).huur_inhouding} leegTonen/>}
                            <span style={{padding:"2px 8px",borderRadius:4,background:c.bg,color:c.text,fontSize:10,fontWeight:600,whiteSpace:"nowrap",flexShrink:0}}>{tx(k.status)}</span>
                            {onUpdateWoning&&(
                              <button onClick={()=>startBewerk(h,k)}
                                style={{background:"none",border:`1px solid ${C.border}`,borderRadius:5,padding:"2px 7px",fontSize:11,cursor:"pointer",color:C.muted,flexShrink:0,transition:"all .15s"}}
                                title={tx("Bewerken")}>✏️</button>
                            )}
                          </div>
                          {(()=>{const dc=STATUS_DATUM[k.status];const datum=dc?k[dc.veld]:null;const van=dc?.vanVeld?k[dc.vanVeld]:null;
                            if(!k.opmerking&&!datum&&!van) return null;
                            const verstreken=datum&&datum<=todayISO();
                            return(
                              <div style={{fontSize:11,color:"#0f766e",padding:"0 8px 2px 22px",fontStyle:"italic"}}>
                                {k.opmerking&&<span>📝 {tx(k.opmerking)}</span>}
                                {van&&<span style={{marginLeft:k.opmerking?8:0}}>{tx(dc.icon)} {tx(dc.vanLabel).toLowerCase()}: {tx(van)}</span>}
                                {datum&&(
                                  verstreken
                                    ? <span style={{color:"#c2410c",fontWeight:700,marginLeft:(k.opmerking||van)?8:0}}>⚠ {tx(dc.label).toLowerCase()} {tx(datum)} {tx("verstreken — controleer")}</span>
                                    : <span style={{marginLeft:(k.opmerking||van)?8:0}}>{van?"":tx(dc.icon)+" "}{tx(dc.label).toLowerCase()}: {tx(datum)}</span>
                                )}
                              </div>
                            );
                          })()}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              <div style={{marginTop:10,paddingTop:10,borderTop:`1px solid ${C.border}`,display:"flex",gap:6,flexWrap:"wrap"}}>
                {hasVrij&&<span style={{fontSize:10,fontWeight:600,color:C.blauw,background:C.blauw+"18",padding:"3px 8px",borderRadius:4}}>{tx(h.kamers.filter(k=>k.status==="Beschikbaar").length)} {tx("vrij")}</span>}
                {h.kamers.filter(k=>k.status==="Gereserveerd").length>0&&<span style={{fontSize:10,fontWeight:600,color:"#b45309",background:"#fef3c7",padding:"3px 8px",borderRadius:4}}>{tx(h.kamers.filter(k=>k.status==="Gereserveerd").length)} {tx("gereserveerd")}</span>}
                {h.kamers.filter(k=>k.status==="Controle").length>0&&<span style={{fontSize:10,fontWeight:600,color:"#ef4444",background:"#fef2f2",padding:"3px 8px",borderRadius:4}}>⚠ {tx(h.kamers.filter(k=>k.status==="Controle").length)} {tx("controle")}</span>}
                {h.kamers.filter(k=>k.status==="Moet aan het werk").length>0&&<span style={{fontSize:10,fontWeight:600,color:"#c2410c",background:"#fff7ed",padding:"3px 8px",borderRadius:4}}>⚠ {tx(h.kamers.filter(k=>k.status==="Moet aan het werk").length)} {tx("moet aan het werk")}</span>}
                {h.kamers.filter(k=>k.status==="Vakantie").length>0&&<span style={{fontSize:10,fontWeight:600,color:"#0f766e",background:"#14b8a618",padding:"3px 8px",borderRadius:4}}>🏖 {tx(h.kamers.filter(k=>k.status==="Vakantie").length)} {tx("op vakantie")}</span>}
                {h.kamers.filter(k=>k.status==="Ziek").length>0&&<span style={{fontSize:10,fontWeight:600,color:"#a16207",background:"#eab30818",padding:"3px 8px",borderRadius:4}}>🤒 {tx(h.kamers.filter(k=>k.status==="Ziek").length)} {tx("ziek")}</span>}
                {h.kamers.filter(k=>k.status==="Vertrokken").length>0&&<span style={{fontSize:10,fontWeight:600,color:"#52525b",background:"#f4f4f5",padding:"3px 8px",borderRadius:4}}>{tx(h.kamers.filter(k=>k.status==="Vertrokken").length)} {tx("vertrokken")}</span>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PlanningView({houses}) {
  const [filterStad,setFilterStad]=useState("Alle");
  const steden=["Alle",...Array.from(new Set(houses.map(h=>h.stad))).sort()];
  const filtered=filterStad==="Alle"?houses:houses.filter(h=>h.stad===filterStad);
  const total=houses.reduce((s,h)=>s+h.kamers.length,0);
  const bezet=houses.reduce((s,h)=>s+h.kamers.filter(k=>k.naam&&isBezetStatus(k.status)).length,0);
  const beschikbaar=houses.reduce((s,h)=>s+h.kamers.filter(k=>k.status==="Beschikbaar").length,0);
  const controle=houses.reduce((s,h)=>s+h.kamers.filter(k=>k.status==="Controle").length,0);
  return(
    <div>
      <SH titel={tx("Statusoverzicht")}/>
      <div className="m-g2" style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:12,marginBottom:24}}>
        <SK label={tx("Bezet")} val={bezet} color={C.groen}/>
        <SK label={tx("Beschikbaar")} val={beschikbaar} color={C.blauw}/>
        <SK label={tx("Te controleren")} val={controle} color="#ef4444"/>
        <SK label={tx("Totaal kamers")} val={total} color={C.muted}/>
      </div>
      <div style={{display:"flex",gap:6,marginBottom:20,flexWrap:"wrap"}}>{steden.map(s=><button key={s} onClick={()=>setFilterStad(s)} style={{background:filterStad===s?C.blauw:"white",color:filterStad===s?"white":C.muted,border:`1.5px solid ${filterStad===s?C.blauw:C.border}`,borderRadius:20,padding:"6px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>{tx(s)}</button>)}</div>
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(320px,1fr))",gap:14}}>
        {filtered.map(h=>{
          const bezette=h.kamers.filter(k=>k.naam&&isBezetStatus(k.status)).length;
          return(
            <div key={h.id} className="card" style={{borderTop:`3px solid ${C.blauw}`}}>
              <div style={{display:"flex",justifyContent:"space-between",marginBottom:14}}>
                <div><div style={{fontWeight:800,fontSize:15,color:C.text}}>{tx(h.adres)}</div><div style={{fontSize:12,color:C.muted,marginTop:2}}>{tx(h.stad)} · {tx(h.postcode)}</div></div>
                <div style={{textAlign:"right"}}><div style={{fontSize:22,fontWeight:800,color:C.blauw}}>{tx(bezette)}/{tx(h.kamers.length)}</div><div style={{fontSize:10,color:C.muted}}>{tx("bezet")}</div></div>
              </div>
              <div style={{display:"flex",gap:3,flexWrap:"wrap",marginBottom:12}}>{[...h.kamers].sort((a,b)=>vergelijkKamerNr(a.k,b.k)).map(k=>{const c=STATUS_MAP[k.status]||{dot:C.muted};return <div key={k.k} title={`K${k.k}: ${k.naam||"leeg"}`} style={{width:10,height:10,borderRadius:3,background:c.dot+"60",border:`1.5px solid ${c.dot}`}}/>;})}</div>
              <div style={{borderTop:`1px solid ${C.border}`,paddingTop:12}}>
                {[...h.kamers].sort((a,b)=>vergelijkKamerNr(a.k,b.k)).map(k=>{const c=STATUS_MAP[k.status]||{bg:C.bg,text:C.muted};return(
                  <div key={k.k} style={{display:"flex",alignItems:"center",gap:8,padding:"6px 8px",borderRadius:6,marginBottom:2}}>
                    <span style={{fontSize:10,fontWeight:700,color:C.muted,minWidth:26,fontFamily:"monospace"}}>K{tx(k.k)}</span>
                    <span style={{flex:1,fontSize:13,color:k.naam?C.text:"#aab4c4",fontStyle:k.naam?"normal":"italic"}}>{k.naam||tx("leeg")}</span>
                    {k.bedrijf&&<span style={{fontSize:11,color:C.muted}}>{tx(k.bedrijf)}</span>}
                    <span style={{padding:"2px 8px",borderRadius:4,background:c.bg,color:c.text,fontSize:10,fontWeight:600,whiteSpace:"nowrap"}}>{tx(k.status)}</span>
                  </div>
                );})}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── DASHBOARD VIEW ───────────────────────────────────────────────────────────
function DashboardView({ houses, meldingen, taken, gebruikers, activiteiten }) {
  const vandaag = todayISO();
  const nu = new Date();

  // Kamer statistieken
  const alleKamers = houses.flatMap(h => (h.kamers || []));
  const kamerstats = {
    totaal:      alleKamers.length,
    lopend:      alleKamers.filter(k => isBezetStatus(k.status)).length,
    beschikbaar: alleKamers.filter(k => k.status === "Beschikbaar").length,
    gereserveerd:alleKamers.filter(k => k.status === "Gereserveerd").length,
    controle:    alleKamers.filter(k => k.status === "Controle" || k.status === "Niet beschikbaar").length,
    aandacht:    alleKamers.filter(k => k.status === "Moet aan het werk").length,
  };
  const bezetting = kamerstats.totaal > 0 ? Math.round((kamerstats.lopend / kamerstats.totaal) * 100) : 0;

  // Melding statistieken
  const openMeld    = meldingen.filter(m => m.status === "open");
  const inBehandeling = meldingen.filter(m => m.status === "in_behandeling");
  const vandaagMeld = meldingen.filter(m => m.created_at?.slice(0,10) === vandaag);
  const aankomsten  = meldingen.filter(m => m.type === "aankomst" && m.datum >= vandaag && m.datum <= new Date(nu.getTime()+7*86400000).toISOString().slice(0,10));
  const vertrekken  = meldingen.filter(m => (m.type === "vertrek" || m.type === "vertrek_aankondiging") && m.datum >= vandaag && m.datum <= new Date(nu.getTime()+7*86400000).toISOString().slice(0,10));

  // Taak statistieken
  const openTakenAll = taken.filter(t => t.status === "open");
  const hoogTaken    = openTakenAll.filter(t => t.prioriteit === "hoog");

  // Per stad bezetting
  const steden = [...new Set(houses.map(h => h.stad))].sort();

  // Recente activiteit (laatste 5)
  const recentMeldingen = [...meldingen].sort((a,b) => new Date(b.created_at)-new Date(a.created_at)).slice(0,5);

  const card = (inhoud) => (
    <div style={{background:"white",borderRadius:12,padding:20,border:`1px solid ${C.border}`,boxShadow:"0 1px 4px rgba(0,0,0,.05)"}}>
      {tx(inhoud)}
    </div>
  );

  const statCard = (icon, label, waarde, kleur, sub) => (
    <div style={{background:"white",borderRadius:12,padding:"16px 20px",border:`1px solid ${C.border}`,borderLeft:`4px solid ${kleur}`,boxShadow:"0 1px 4px rgba(0,0,0,.05)"}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
        <div>
          <div style={{fontSize:11,fontWeight:600,color:C.muted,textTransform:"uppercase",letterSpacing:".8px",marginBottom:4}}>{tx(label)}</div>
          <div style={{fontSize:28,fontWeight:800,color:C.text}}>{tx(waarde)}</div>
          {sub && <div style={{fontSize:11,color:C.muted,marginTop:2}}>{tx(sub)}</div>}
        </div>
        <div style={{fontSize:28,opacity:.7}}>{tx(icon)}</div>
      </div>
    </div>
  );

  return (
    <div style={{maxWidth:1200,margin:"0 auto"}}>
      <SH titel={tx("📊 Dashboard")} sub={txv("Overzicht — {0}", new Date().toLocaleDateString("nl-NL",{weekday:"long",day:"numeric",month:"long"}))}/>

      {/* Stat cards */}
      <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(180px,1fr))",gap:14,marginBottom:24}}>
        {statCard("🏠", "Bezetting", `${bezetting}%`, C.blauw, `${kamerstats.lopend} van ${kamerstats.totaal} kamers`)}
        {statCard("✅", "Beschikbaar", kamerstats.beschikbaar, C.groen, "kamers vrij")}
        {statCard("📋", "Open meldingen", openMeld.length, "#f59e0b", `${inBehandeling.length} in behandeling`)}
        {statCard("⚡", "Urgente taken", hoogTaken.length, "#ef4444", `${openTakenAll.length} taken totaal`)}
        {statCard("🚪", "Aankomsten", aankomsten.length, "#8b5cf6", "komende 7 dagen")}
        {statCard("🧳", "Vertrekken", vertrekken.length, "#6b7280", "komende 7 dagen")}
      </div>

      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:16,marginBottom:16}}>
        {/* Kamerstatus per stad */}
        {card(<>
          <div style={{fontWeight:800,fontSize:15,color:C.text,marginBottom:16}}>{tx("🏙️ Bezetting per stad")}</div>
          <div style={{display:"grid",gap:10}}>
            {steden.map(stad => {
              const stadKamers = houses.filter(h=>h.stad===stad).flatMap(h=>h.kamers||[]);
              const lopend = stadKamers.filter(k=>isBezetStatus(k.status)).length;
              const totaal = stadKamers.length;
              const pct = totaal > 0 ? Math.round(lopend/totaal*100) : 0;
              const controle = stadKamers.filter(k=>k.status==="Controle"||k.status==="Niet beschikbaar"||k.status==="Moet aan het werk").length;
              return (
                <div key={stad}>
                  <div style={{display:"flex",justifyContent:"space-between",marginBottom:4}}>
                    <span style={{fontSize:13,fontWeight:600,color:C.text}}>{tx(stad)}</span>
                    <span style={{fontSize:12,color:C.muted}}>{tx(lopend)}/{tx(totaal)} {controle>0&&<span style={{color:"#ef4444",marginLeft:4}}>⚠️ {tx(controle)}</span>}</span>
                  </div>
                  <div style={{height:8,background:C.bg,borderRadius:4,overflow:"hidden"}}>
                    <div style={{height:"100%",width:`${pct}%`,background:pct>90?C.groen:pct>70?C.blauw:"#f59e0b",borderRadius:4,transition:"width .4s"}}/>
                  </div>
                </div>
              );
            })}
          </div>
        </>)}

        {/* Aankomsten & vertrekken deze week */}
        {card(<>
          <div style={{fontWeight:800,fontSize:15,color:C.text,marginBottom:16}}>{tx("📅 Deze week")}</div>
          {aankomsten.length === 0 && vertrekken.length === 0 && (
            <div style={{color:C.muted,fontSize:13,textAlign:"center",padding:"20px 0"}}>{tx("Geen aankomsten of vertrekken gepland")}</div>
          )}
          <div style={{display:"grid",gap:8}}>
            {[...aankomsten.map(m=>({...m,_soort:"aankomst"})),...vertrekken.map(m=>({...m,_soort:"vertrek"}))].sort((a,b)=>a.datum.localeCompare(b.datum)).slice(0,6).map(m=>(
              <div key={m.id} style={{display:"flex",alignItems:"center",gap:10,padding:"8px 12px",borderRadius:8,background:m._soort==="aankomst"?"#f0fdf4":"#fff7ed",border:`1px solid ${m._soort==="aankomst"?"#bbf7d0":"#fed7aa"}`}}>
                <span style={{fontSize:16}}>{m._soort==="aankomst"?"🚗":"🧳"}</span>
                <div style={{flex:1,minWidth:0}}>
                  <div style={{fontSize:13,fontWeight:600,color:C.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{tx(m.medewerker)}</div>
                  <div style={{fontSize:11,color:C.muted}}>{tx(m.datum)} {m.kamer?"· K"+m.kamer:""}</div>
                </div>
              </div>
            ))}
          </div>
        </>)}
      </div>

      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:16}}>
        {/* Urgente taken */}
        {card(<>
          <div style={{fontWeight:800,fontSize:15,color:C.text,marginBottom:16}}>{tx("⚡ Urgente taken")} <span style={{fontSize:12,fontWeight:400,color:C.muted}}>({tx(hoogTaken.length)})</span></div>
          {hoogTaken.length === 0 && <div style={{color:C.muted,fontSize:13,textAlign:"center",padding:"20px 0"}}>{tx("✅ Geen urgente taken")}</div>}
          <div style={{display:"grid",gap:8}}>
            {hoogTaken.slice(0,5).map(t=>(
              <div key={t.id} style={{padding:"8px 12px",borderRadius:8,background:"#fff1f2",border:"1px solid #fecdd3"}}>
                <div style={{fontSize:13,fontWeight:600,color:"#9f1239",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{tx(t.titel)}</div>
                <div style={{fontSize:11,color:C.muted,marginTop:2}}>{t.voor_rol||tx("iedereen")} · {t.created_at?.slice(0,10)}</div>
              </div>
            ))}
            {hoogTaken.length > 5 && <div style={{fontSize:12,color:C.muted,textAlign:"center"}}>+{hoogTaken.length-5} {tx("meer")}</div>}
          </div>
        </>)}

        {/* Recente meldingen */}
        {card(<>
          <div style={{fontWeight:800,fontSize:15,color:C.text,marginBottom:16}}>{tx("🔔 Recente meldingen")}</div>
          <div style={{display:"grid",gap:8}}>
            {recentMeldingen.map(m=>{
              const typeKleur = {aankomst:"#16a34a",vertrek:"#9333ea",reservering:"#2563eb",verhuizing:"#d97706",overig:"#6b7280"};
              const typeLabel = {aankomst:"Aankomst",vertrek:"Vertrek",reservering:"Reservering",verhuizing:"Verhuizing",vertrek_aankondiging:"Vertrek aankondiging",overig:"Overig"};
              const kleur = typeKleur[m.type]||"#6b7280";
              return (
                <div key={m.id} style={{display:"flex",alignItems:"center",gap:10,padding:"8px 12px",borderRadius:8,background:C.bg}}>
                  <div style={{width:8,height:8,borderRadius:"50%",background:kleur,flexShrink:0}}/>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:13,fontWeight:600,color:C.text,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{tx(m.medewerker)}</div>
                    <div style={{fontSize:11,color:C.muted}}>{typeLabel[m.type]||m.type} · {m.created_at?.slice(0,10)}</div>
                  </div>
                  <span style={{fontSize:10,fontWeight:700,padding:"2px 7px",borderRadius:10,background:m.status==="open"?"#fef3c7":m.status==="afgehandeld"?"#dcfce7":"#dbeafe",color:m.status==="open"?"#92400e":m.status==="afgehandeld"?"#166534":"#1e40af"}}>{tx(m.status)}</span>
                </div>
              );
            })}
          </div>
        </>)}
      </div>
    </div>
  );
}


function BeheerView({alleenGebruikers=false,houses,gearchiveerdeHouses=[],onAdd,onUpdate,onArchiveer,onTerugzetten,showToast,gebruikers,onAddGebruiker,onUpdateGebruiker,onDeleteGebruiker,onIedereenUitloggen,checklistItems,dagplanningDB}) {
  const [subTabKeuze,setSubTab]=useState("woningen");
  const subTab = alleenGebruikers ? "gebruikers" : subTabKeuze;
  const tabs = [["woningen","🏠 Woningen & kamers"],["gearchiveerd","🗃 Gearchiveerd"],["gebruikers","👥 Gebruikers & pincodes"],["checklists","✅ Checklists"],["dagplanning","📅 Dagplanning huismeester"]]
    .filter(([v])=>!alleenGebruikers||v==="gebruikers");
  return(
    <div>
      <SH titel={tx("⚙️ Beheer")} sub={alleenGebruikers?tx("Gebruikers & pincodes"):tx("Alleen beschikbaar voor Liset")}/>
      <div className="subtabs" style={{display:"flex",gap:6,marginBottom:24,borderBottom:`2px solid ${C.border}`,paddingBottom:0}}>
        {tabs.map(([v,l])=>(
          <button key={v} onClick={()=>setSubTab(v)}
            style={{background:"none",border:"none",padding:"10px 20px",fontSize:14,fontWeight:700,color:subTab===v?C.blauw:C.muted,borderBottom:subTab===v?`3px solid ${C.blauw}`:"3px solid transparent",marginBottom:-2,cursor:"pointer",fontFamily:"inherit"}}>
            {tx(l)}
          </button>
        ))}
      </div>
      {subTab==="woningen"&&<WoningBeheer houses={houses} onAdd={onAdd} onUpdate={onUpdate} onArchiveer={onArchiveer} showToast={showToast}/>}
      {subTab==="gearchiveerd"&&<GearchiveerdeBeheer houses={gearchiveerdeHouses} onTerugzetten={onTerugzetten} showToast={showToast}/>}
      {subTab==="gebruikers"&&<GebruikersBeheer hoofdbeheerder={!alleenGebruikers} gebruikers={gebruikers} onAdd={onAddGebruiker} onUpdate={onUpdateGebruiker} onDelete={onDeleteGebruiker} onIedereenUitloggen={onIedereenUitloggen} showToast={showToast}/>}
      {subTab==="checklists"&&<ChecklistItemsBeheer checklistItems={checklistItems} showToast={showToast}/>}
      {subTab==="dagplanning"&&<DagplanningBeheer dagplanningDB={dagplanningDB} showToast={showToast} houses={houses}/>}
    </div>
  );
}

// ─── DAGPLANNING BEHEER ───────────────────────────────────────────────────────
function DagplanningBeheer({ dagplanningDB, showToast, houses=[] }) {
  const [bewerkId, setBewerkId] = useState(null);
  const [saving, setSaving] = useState(false);

  async function slaOp(dag) {
    setSaving(true);
    const { error } = await supabase.from("dagplanning").update({
      focus: dag.focus,
      taken: dag.taken,
      woning_ids: dag.woning_ids || [],
      updated_at: new Date().toISOString(),
    }).eq("id", dag.id);
    setSaving(false);
    if (error) { showToast(tx("Fout bij opslaan"),"err"); return; }
    showToast(tx("✓ Dagplanning opgeslagen"));
    setBewerkId(null);
  }

  return (
    <div>
      <div style={{marginBottom:20}}>
        <h3 style={{fontSize:16,fontWeight:800,color:C.blauw}}>{tx("📅 Dagplanning huismeester")}</h3>
        <p style={{fontSize:13,color:C.muted,marginTop:4}}>{tx("Pas per dag de focus en taken aan. De huismeester ziet dit direct in zijn \"Mijn dag\" overzicht.")}</p>
      </div>
      <div style={{display:"grid",gap:16}}>
        {dagplanningDB.map(dag => (
          <DagKaart key={dag.id} dag={dag} isBewerken={bewerkId===dag.id}
            onBewerken={()=>setBewerkId(dag.id)}
            onAnnuleren={()=>setBewerkId(null)}
            onOpslaan={slaOp}
            saving={saving}
            houses={houses}/>
        ))}
      </div>
    </div>
  );
}

function DagKaart({ dag, isBewerken, onBewerken, onAnnuleren, onOpslaan, saving, houses=[] }) {
  const [focus, setFocus] = useState(dag.focus);
  const [taken, setTaken] = useState([...dag.taken]);
  const [woningIds, setWoningIds] = useState(dag.woning_ids||[]);

  useEffect(() => { setFocus(dag.focus); setTaken([...dag.taken]); setWoningIds(dag.woning_ids||[]); }, [dag]);

  function updateTaak(i, val) { setTaken(prev => prev.map((t,j) => j===i ? val : t)); }
  function verwijderTaak(i) { setTaken(prev => prev.filter((_,j) => j!==i)); }
  function voegToe() { setTaken(prev => [...prev, ""]); }
  function toggleWoning(id) { setWoningIds(prev => prev.includes(id) ? prev.filter(w=>w!==id) : [...prev, id]); }

  return (
    <div style={{background:"white",border:`1px solid ${C.border}`,borderLeft:`4px solid ${dag.kleur}`,borderRadius:12,padding:20}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:isBewerken?16:0}}>
        <div style={{display:"flex",alignItems:"center",gap:12}}>
          <span style={{fontSize:24}}>{tx(dag.icon)}</span>
          <div>
            <div style={{fontWeight:800,fontSize:15,color:dag.kleur}}>{tx(dag.label)}</div>
            {!isBewerken && <div style={{fontSize:13,color:C.muted,marginTop:2}}>{tx(dag.focus)}</div>}
          </div>
        </div>
        {!isBewerken && (
          <button onClick={onBewerken}
            style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,padding:"7px 16px",fontSize:13,cursor:"pointer",fontFamily:"inherit",color:C.muted}}>
            {tx("✏️ Aanpassen")}
          </button>
        )}
      </div>

      {!isBewerken && (
        <div style={{marginTop:12}}>
          {(dag.woning_ids||[]).length > 0 && (
            <div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:12}}>
              {(dag.woning_ids||[]).map(id=>{
                const h = houses.find(h=>h.id===id);
                return h ? (
                  <span key={id} style={{padding:"3px 10px",borderRadius:20,fontSize:11,fontWeight:600,background:dag.kleur+"18",color:dag.kleur}}>
                    📍 {tx(h.adres)}, {tx(h.stad)}
                  </span>
                ) : null;
              })}
            </div>
          )}
          {dag.taken.map((t,i) => (
            <div key={i} style={{display:"flex",gap:10,padding:"6px 0",borderBottom:i<dag.taken.length-1?`1px solid ${C.border}`:"none",fontSize:13,color:C.text}}>
              <span style={{color:dag.kleur,fontWeight:700}}>{i+1}.</span> {tx(t)}
            </div>
          ))}
        </div>
      )}

      {isBewerken && (
        <div>
          <div style={{marginBottom:14}}>
            <label style={{fontSize:11,fontWeight:600,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:6,display:"block"}}>{tx("Focus van de dag")}</label>
            <input value={focus} onChange={e=>setFocus(e.target.value)}
              style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"10px 14px",fontSize:14,outline:"none",fontFamily:"inherit",boxSizing:"border-box"}}/>
          </div>
          <div style={{marginBottom:14}}>
            <label style={{fontSize:11,fontWeight:600,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:8,display:"block"}}>{tx("Taken")}</label>
            {taken.map((t,i) => (
              <div key={i} style={{display:"flex",gap:8,marginBottom:8,alignItems:"center"}}>
                <span style={{color:dag.kleur,fontWeight:700,fontSize:13,minWidth:20}}>{i+1}.</span>
                <input value={t} onChange={e=>updateTaak(i,e.target.value)}
                  style={{flex:1,background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"8px 12px",fontSize:13,outline:"none",fontFamily:"inherit"}}/>
                <button onClick={()=>verwijderTaak(i)}
                  style={{background:"#fef2f2",border:"1px solid #fecaca",color:"#ef4444",borderRadius:6,padding:"6px 10px",cursor:"pointer",fontSize:12,fontFamily:"inherit"}}>🗑</button>
              </div>
            ))}
            <button onClick={voegToe}
              style={{background:C.bg,border:`1.5px dashed ${C.border}`,borderRadius:8,padding:"8px 16px",fontSize:13,cursor:"pointer",fontFamily:"inherit",color:C.muted,width:"100%",marginTop:4}}>
              {tx("+ Taak toevoegen")}
            </button>
          </div>
          <div style={{marginBottom:14}}>
            <label style={{fontSize:11,fontWeight:600,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:8,display:"block"}}>{tx("Woningen op deze dag")}</label>
            <div style={{display:"flex",flexWrap:"wrap",gap:8}}>
              {houses.map(h=>{
                const geselecteerd = woningIds.includes(h.id);
                return (
                  <div key={h.id} onClick={()=>toggleWoning(h.id)}
                    style={{padding:"6px 12px",borderRadius:20,fontSize:12,fontWeight:600,cursor:"pointer",border:`1.5px solid ${geselecteerd?dag.kleur:C.border}`,background:geselecteerd?dag.kleur+"18":"white",color:geselecteerd?dag.kleur:C.muted}}>
                    {geselecteerd?"✓ ":""}{tx(h.adres)}, {tx(h.stad)}
                  </div>
                );
              })}
            </div>
          </div>
          <div style={{display:"flex",gap:8}}>
            <button onClick={()=>onOpslaan({...dag, focus, taken, woning_ids: woningIds})} disabled={saving}
              style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"10px 24px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
              {saving?tx("⏳ Opslaan..."):tx("✓ Opslaan")}
            </button>
            <button onClick={onAnnuleren}
              style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"10px 16px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
              {tx("Annuleren")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}


// ─── GEARCHIVEERDE WONINGEN BEHEER ───────────────────────────────────────────
function GearchiveerdeBeheer({houses=[], onTerugzetten, showToast}) {
  const [saving, setSaving] = useState(false);

  async function terugzetten(id, adres) {
    if(!window.confirm(txv("\"{0}\" terugzetten naar actieve woningen?", adres))) return;
    setSaving(id);
    await onTerugzetten(id, adres);
    setSaving(false);
  }

  return (
    <div>
      {houses.length === 0 ? (
        <div className="card" style={{color:"#6b7280",fontStyle:"italic",fontSize:13}}>
          {tx("Geen gearchiveerde woningen.")}
        </div>
      ) : (
        <div style={{display:"flex",flexDirection:"column",gap:10}}>
          {houses.map(h => (
            <div key={h.id} className="card" style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
              <div>
                <div style={{fontWeight:700,fontSize:14}}>{tx(h.adres)}</div>
                <div style={{fontSize:12,color:"#6b7280"}}>{tx(h.stad)} · {tx(h.postcode)} · {tx(h.kamers.length)} {tx("kamers")}</div>
              </div>
              <button
                className="btn-b"
                style={{fontSize:12,padding:"6px 14px"}}
                disabled={saving===h.id}
                onClick={()=>terugzetten(h.id, h.adres)}
              >
                {saving===h.id ? "..." : tx("↩ Terugzetten")}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function WoningBeheer({houses,onAdd,onUpdate,onArchiveer,showToast}) {
  const [geselecteerd,setGeselecteerd]=useState(null);
  const [nieuweWoning,setNieuweWoning]=useState({stad:"",adres:"",postcode:""});
  const [toonNieuwe,setToonNieuwe]=useState(false);
  const [nieuweKamer,setNieuweKamer]=useState({k:"",naam:"",bedrijf:"",status:"Beschikbaar",opmerking:"",vakantieVan:"",vakantieTot:"",ziekTot:"",moetWegVoor:"",controleOp:"",aankomstDatum:""});
  const [bewerkKamer,setBewerkKamer]=useState(null);
  const [saving,setSaving]=useState(false);
  const huis=houses.find(h=>h.id===geselecteerd);

  // Groepeer per stad
  const steden=[...new Set(houses.map(h=>h.stad))].sort();

  async function woningToevoegen() {
    if(!nieuweWoning.stad||!nieuweWoning.adres){showToast(tx("Vul stad en adres in"),"err");return;}
    setSaving(true);const ok=await onAdd({...nieuweWoning,kamers:[]});setSaving(false);
    if(ok){setNieuweWoning({stad:"",adres:"",postcode:""});setToonNieuwe(false);}
  }
  async function kamerToevoegen() {
    if(!nieuweKamer.k){showToast(tx("Vul kamernummer in"),"err");return;}
    if(!huis) return;
    if(huis.kamers.some(k=>k.k===nieuweKamer.k)){showToast(tx("Kamernummer bestaat al"),"err");return;}
    setSaving(true);await onUpdate(huis.id,{kamers:sorteerKamers([...huis.kamers,sanitizeKamerDatums(nieuweKamer)])},huis);setSaving(false);
    setNieuweKamer({k:"",naam:"",bedrijf:"",status:"Beschikbaar",opmerking:"",vakantieVan:"",vakantieTot:"",ziekTot:"",moetWegVoor:"",controleOp:"",aankomstDatum:""});
  }
  async function kamerOpslaan(nr,u) { if(!huis) return; const waarden = sanitizeKamerDatums(u); setSaving(true); await onUpdate(huis.id,{kamers:huis.kamers.map(k=>k.k===nr?{...k,...waarden}:k)},huis); setSaving(false); setBewerkKamer(null); }
  async function kamerVerwijderen(nr) { if(!huis||!window.confirm(txv("Kamer {0} verwijderen?", nr))) return; setSaving(true); await onUpdate(huis.id,{kamers:huis.kamers.filter(k=>k.k!==nr)},huis); setSaving(false); }
  async function woningArchiveren(id) { if(!window.confirm(tx("Woning archiveren? De woning blijft beschikbaar in het Gearchiveerd-tabblad."))) return; const ok=await onArchiveer(id, huis?.adres); if(ok) setGeselecteerd(null); }

  return(
    <div className="m-g1" style={{display:"grid",gridTemplateColumns:"300px 1fr",gap:20}}>
      <div>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:14}}>
          <span style={{fontWeight:700,fontSize:14,color:C.blauw}}>{tx("Woningen (")}{tx(houses.length)})</span>
          <button className="btn-b" style={{padding:"7px 14px",fontSize:12}} onClick={()=>setToonNieuwe(true)}>{tx("+ Woning")}</button>
        </div>
        {toonNieuwe&&(
          <div className="card" style={{marginBottom:14,borderTop:`3px solid ${C.groen}`}}>
            <div style={{fontWeight:700,fontSize:13,marginBottom:12,color:C.blauw}}>{tx("Nieuwe woning")}</div>
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              <input className="fi" value={nieuweWoning.stad} onChange={e=>setNieuweWoning(p=>({...p,stad:e.target.value}))} placeholder={tx("Stad")} style={{fontSize:13}}/>
              <input className="fi" value={nieuweWoning.adres} onChange={e=>setNieuweWoning(p=>({...p,adres:e.target.value}))} placeholder={tx("Adres")} style={{fontSize:13}}/>
              <input className="fi" value={nieuweWoning.postcode} onChange={e=>setNieuweWoning(p=>({...p,postcode:e.target.value}))} placeholder={tx("Postcode")} style={{fontSize:13}}/>
              <div style={{display:"flex",gap:8}}>
                <button className="btn-b" style={{flex:1,padding:"8px",fontSize:13}} onClick={woningToevoegen} disabled={saving}>{saving?"⏳":tx("✓ Toevoegen")}</button>
                <button className="btn-out" style={{padding:"8px 12px",fontSize:13}} onClick={()=>setToonNieuwe(false)}>✗</button>
              </div>
            </div>
          </div>
        )}
        {/* Gegroepeerd per stad */}
        {steden.map(stad=>(
          <div key={stad} style={{marginBottom:12}}>
            <div style={{fontSize:10,fontWeight:700,color:C.muted,letterSpacing:"1px",textTransform:"uppercase",marginBottom:6,paddingLeft:4}}>{tx(stad)}</div>
            <div style={{display:"flex",flexDirection:"column",gap:4}}>
              {houses.filter(h=>h.stad===stad).map(h=>(
                <button key={h.id} onClick={()=>setGeselecteerd(h.id)}
                  style={{background:geselecteerd===h.id?C.blauw+"12":"white",border:`1.5px solid ${geselecteerd===h.id?C.blauw:C.border}`,borderRadius:10,padding:"10px 14px",color:C.text,textAlign:"left",transition:"all .15s",cursor:"pointer"}}>
                  <div style={{fontWeight:700,fontSize:13}}>{tx(h.adres)}</div>
                  <div style={{fontSize:11,color:C.muted,marginTop:2}}>{tx(h.kamers.length)} {tx("kamers")}</div>
                  <AfstotenBalk huis={h} style={{marginTop:6}}/>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div>
        {!huis?<div className="card" style={{textAlign:"center",padding:"60px 20px"}}><div style={{fontSize:40,marginBottom:10}}>👈</div><div style={{color:C.muted}}>{tx("Selecteer een woning")}</div></div>:(
          <div>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:20}}>
              <div><h3 style={{fontSize:18,fontWeight:800,color:C.blauw}}>{tx(huis.adres)}</h3><div style={{fontSize:13,color:C.muted,marginTop:2}}>{tx(huis.stad)} · {tx(huis.postcode)} · {tx(huis.kamers.length)} {tx("kamers")}</div></div>
              <button className="btn-r" onClick={()=>woningArchiveren(huis.id)}>{tx("🗃 Archiveren")}</button>
            </div>
            <div className="card" style={{marginBottom:16,borderTop:`3px solid ${woningGaatEruit(huis)?"#dc2626":C.border}`}}>
              <div style={{fontWeight:700,fontSize:13,marginBottom:6,color:C.blauw}}>{tx("Woning gaat eruit")}</div>
              <AfstotenBalk huis={huis} style={{marginBottom:10}}/>
              <div style={{display:"flex",gap:12,flexWrap:"wrap",alignItems:"center"}}>
                <label style={{fontSize:12,color:C.muted}}>{tx("Per datum (optioneel)")}
                  <input type="date" className="fi" disabled={saving} value={huis.afstoten_per||""} style={{marginLeft:8,width:160,fontSize:13}}
                    onChange={async e=>{setSaving(true);await onUpdate(huis.id,{afstoten_per:e.target.value||null},huis);setSaving(false);}}/>
                </label>
                <label style={{fontSize:13,fontWeight:600,display:"flex",alignItems:"center",gap:6,cursor:"pointer"}}>
                  <input type="checkbox" disabled={saving} checked={!!huis.geen_nieuwe_aankomsten}
                    onChange={async e=>{setSaving(true);await onUpdate(huis.id,{geen_nieuwe_aankomsten:e.target.checked},huis);setSaving(false);}}/>
                  {tx("⛔ Geen nieuwe aankomsten")}
                </label>
              </div>
              <div style={{fontSize:12,color:C.muted,marginTop:8}}>{tx("Geblokkeerd: geen nieuwe reserveringen, aankomsten of verhuizingen naar deze woning. Een aankomst op een al gereserveerde kamer kan nog wel.")}</div>
            </div>
            <div className="card" style={{marginBottom:16}}>
              <div style={{fontWeight:700,fontSize:13,marginBottom:14,color:C.blauw}}>{tx("Kamers")}</div>
              {huis.kamers.length===0&&<div style={{fontSize:13,color:C.muted,fontStyle:"italic"}}>{tx("Nog geen kamers")}</div>}
              {huis.kamers.map(k=>(
                <div key={k.k}>{bewerkKamer===k.k?
                  <KamerBewerken kamer={k} onSave={u=>kamerOpslaan(k.k,u)} onCancel={()=>setBewerkKamer(null)} saving={saving}/>:
                  <div className="br">
                    <div style={{width:6,height:6,borderRadius:2,background:STATUS_MAP[k.status]?.dot||C.muted,flexShrink:0}}/>
                    <span style={{fontSize:11,fontWeight:700,color:C.muted,minWidth:30,fontFamily:"monospace"}}>K{tx(k.k)}</span>
                    <span style={{flex:1,fontSize:13,color:k.naam?C.text:"#aab4c4",fontStyle:k.naam?"normal":"italic"}}>{k.naam||tx("leeg")}</span>
                    {k.bedrijf&&<span style={{fontSize:11,color:C.muted}}>{tx(k.bedrijf)}</span>}
                    {k.opmerking&&<span title={tx(k.opmerking)} style={{fontSize:12,cursor:"help"}}>📝</span>}
                    {STATUS_DATUM[k.status]&&(k[STATUS_DATUM[k.status].veld]||k[STATUS_DATUM[k.status].vanVeld])&&(()=>{const dc=STATUS_DATUM[k.status];const datum=k[dc.veld];return(
                      <span title={dc.vanVeld?statusPeriodeTekst(dc,k):`${dc.label}: ${datum}`} style={{fontSize:10,fontWeight:600,color:datum&&datum<=todayISO()?"#c2410c":dc.kleur}}>{tx(dc.icon)} {statusPeriodeTekst(dc,k)}</span>
                    );})()}
                    <span style={{padding:"2px 8px",borderRadius:4,background:STATUS_MAP[k.status]?.bg||C.bg,color:STATUS_MAP[k.status]?.text||C.muted,fontSize:10,fontWeight:600}}>{tx(k.status)}</span>
                    <button className="btn-out" style={{padding:"4px 10px",fontSize:11}} onClick={()=>setBewerkKamer(k.k)}>✏️</button>
                    <button className="btn-r" style={{padding:"4px 10px",fontSize:11}} onClick={()=>kamerVerwijderen(k.k)}>🗑</button>
                  </div>
                }</div>
              ))}
            </div>
            <div className="card" style={{borderTop:`3px solid ${C.groen}`}}>
              <div style={{fontWeight:700,fontSize:13,marginBottom:14,color:C.groen}}>{tx("+ Nieuwe kamer toevoegen")}</div>
              <div className="m-g1" style={{display:"grid",gridTemplateColumns:"80px 1fr 1fr",gap:10,marginBottom:10}}>
                <div><label className="fl">{tx("Kamer nr")}</label><input className="fi" value={nieuweKamer.k} onChange={e=>setNieuweKamer(p=>({...p,k:e.target.value}))} placeholder="1" style={{fontSize:13}}/></div>
                <div><label className="fl">{tx("Naam bewoner")}</label><input className="fi" value={nieuweKamer.naam} onChange={e=>setNieuweKamer(p=>({...p,naam:e.target.value}))} placeholder={tx("Optioneel")} style={{fontSize:13}}/></div>
                <div><label className="fl">{tx("Bedrijf")}</label><input className="fi" value={nieuweKamer.bedrijf} onChange={e=>setNieuweKamer(p=>({...p,bedrijf:e.target.value}))} placeholder={tx("Optioneel")} style={{fontSize:13}}/></div>
              </div>
              <div style={{marginBottom:12}}><label className="fl">{tx("Opmerking")}</label><input className="fi" value={nieuweKamer.opmerking} onChange={e=>setNieuweKamer(p=>({...p,opmerking:e.target.value}))} placeholder={tx("Optioneel")} style={{fontSize:13}}/></div>
              <div style={{marginBottom:12}}><label className="fl">{tx("Status")}</label><select className="fs" value={nieuweKamer.status} onChange={e=>setNieuweKamer(p=>({...p,status:e.target.value}))} style={{fontSize:13}}>{STATUSSEN.map(s=><option key={s} value={s}>{tx(s)}</option>)}</select></div>
              {STATUS_DATUM[nieuweKamer.status]&&(
                <div style={{marginBottom:4}}><StatusDatumVelden dc={STATUS_DATUM[nieuweKamer.status]} waarden={nieuweKamer} onChange={(key,v)=>setNieuweKamer(p=>({...p,[key]:v}))}/></div>
              )}
              <button className="btn-g" style={{width:"100%",padding:10,fontSize:13}} onClick={kamerToevoegen} disabled={saving}>{saving?tx("⏳ Opslaan..."):tx("✓ Kamer toevoegen")}</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function KamerBewerken({kamer,onSave,onCancel,saving}) {
  const [naam,setNaam]=useState(kamer.naam||"");
  const [bedrijf,setBedrijf]=useState(kamer.bedrijf||"");
  const [status,setStatus]=useState(kamer.status||"Beschikbaar");
  const [opmerking,setOpmerking]=useState(kamer.opmerking||"");
  const [datums,setDatums]=useState({vakantieVan:kamer.vakantieVan||"", vakantieTot:kamer.vakantieTot||"", ziekTot:kamer.ziekTot||"", moetWegVoor:kamer.moetWegVoor||"", controleOp:kamer.controleOp||"", aankomstDatum:kamer.aankomstDatum||""});
  const dc = STATUS_DATUM[status];
  return(
    <div style={{background:C.blauw+"08",borderRadius:8,padding:12,marginBottom:6,border:`1.5px solid ${C.blauw}`}}>
      <div style={{fontSize:12,fontWeight:700,color:C.blauw,marginBottom:10}}>{tx("Kamer")} {tx(kamer.k)} {tx("bewerken")}</div>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:8}}>
        <input className="fi" value={naam} onChange={e=>setNaam(e.target.value)} placeholder={tx("Naam bewoner")} style={{fontSize:12}}/>
        <input className="fi" value={bedrijf} onChange={e=>setBedrijf(e.target.value)} placeholder={tx("Bedrijf")} style={{fontSize:12}}/>
      </div>
      <input className="fi" value={opmerking} onChange={e=>setOpmerking(e.target.value)} placeholder={tx("Opmerking (optioneel)")} style={{fontSize:12,marginBottom:8}}/>
      <select className="fs" value={status} onChange={e=>setStatus(e.target.value)} style={{fontSize:12,marginBottom:8}}>{STATUSSEN.map(s=><option key={s} value={s}>{tx(s)}</option>)}</select>
      {dc&&<StatusDatumVelden dc={dc} waarden={datums} onChange={(key,v)=>setDatums(p=>({...p,[key]:v}))}/>}
      <div style={{display:"flex",gap:8}}>
        <button className="btn-b" style={{flex:1,padding:"7px",fontSize:12}} onClick={()=>onSave(sanitizeKamerDatums({naam,bedrijf,status,opmerking,...datums}))} disabled={saving}>{saving?"⏳":tx("✓ Opslaan")}</button>
        <button className="btn-out" style={{padding:"7px 12px",fontSize:12}} onClick={onCancel}>{tx("Annuleren")}</button>
      </div>
    </div>
  );
}

function GebruikersBeheer({hoofdbeheerder=true,gebruikers,onAdd,onUpdate,onDelete,onIedereenUitloggen,showToast}) {
  const [nieuw,setNieuw]=useState({naam:"",pin:"",rol:"collega"});
  const [bewerk,setBewerk]=useState(null);
  const [saving,setSaving]=useState(false);

  async function voegToe() {
    if(!nieuw.naam.trim()){showToast(tx("Vul een naam in"),"err");return;}
    if(wachtwoordFout(nieuw.pin)){showToast("Tijdelijke pincode: "+wachtwoordFout(nieuw.pin),"err");return;}
    if(gebruikers.some(g=>g.naam.toLowerCase()===nieuw.naam.toLowerCase())){showToast(tx("Naam bestaat al"),"err");return;}
    setSaving(true);
    const ok = await onAdd({naam:nieuw.naam.trim(),pin:nieuw.pin,rol:nieuw.rol});
    setSaving(false);
    if (ok) setNieuw({naam:"",pin:"",rol:"collega"});
  }

  async function verwijder(g) {
    if(g.naam==="Liset"){showToast(tx("Liset kan niet verwijderd worden"),"err");return;}
    if(!window.confirm(txv("{0} verwijderen?\n\n{1} wordt direct op alle apparaten uitgelogd en kan niet meer inloggen.", g.naam, g.naam))) return;
    await onDelete(g.id);
  }

  async function slaBewerk(g, updates) {
    if (updates.pin && wachtwoordFout(updates.pin)) { showToast("Tijdelijke pincode: "+wachtwoordFout(updates.pin),"err"); return; }
    setSaving(true);
    const ok = await onUpdate(g.id, updates);
    setSaving(false);
    if (ok) setBewerk(null);
  }

  async function allesUitloggen() {
    if(!window.confirm(tx("Iedereen uitloggen (behalve jijzelf) en iedereen verplichten bij de volgende login een nieuwe pincode te kiezen?"))) return;
    setSaving(true);
    await onIedereenUitloggen(true);
    setSaving(false);
  }

  const rk={backoffice:C.blauw,huismeester:C.groen,collega:C.muted,financieel:"#f59e0b"};
  const ri={backoffice:"📊",huismeester:"🏠",collega:"👤",financieel:"💶"};

  return(
    <div style={{maxWidth:700}}>
      <div className="card" style={{marginBottom:20,borderTop:`3px solid ${C.groen}`}}>
        <div style={{fontWeight:700,fontSize:14,color:C.groen,marginBottom:16}}>{tx("+ Nieuwe gebruiker toevoegen")}</div>
        <div className="m-g1" style={{display:"grid",gridTemplateColumns:"1fr 120px 160px",gap:12,marginBottom:12}}>
          <div><label className="fl">{tx("Naam")}</label><input className="fi" value={nieuw.naam} onChange={e=>setNieuw(p=>({...p,naam:e.target.value}))} placeholder={tx("Voornaam")}/></div>
          <div><label className="fl">{tx("Tijdelijke pincode")}</label><input className="fi" value={nieuw.pin} onChange={e=>setNieuw(p=>({...p,pin:e.target.value.replace(/\s/g,"")}))} placeholder={tx("6 cijfers")} maxLength={64} autoComplete="off"/></div>
          <div><label className="fl">{tx("Rol")}</label><select className="fs" value={nieuw.rol} onChange={e=>setNieuw(p=>({...p,rol:e.target.value}))}><option value="collega">{tx("👤 Collega")}</option><option value="huismeester">{tx("🏠 Huismeester")}</option><option value="financieel">{tx("💶 Financieel")}</option><option value="backoffice">{tx("📊 Backoffice")}</option></select></div>
        </div>
        <div style={{fontSize:12,color:C.muted,marginBottom:12}}>{tx("De nieuwe gebruiker moet deze tijdelijke pincode bij de eerste login vervangen door een eigen pincode.")}</div>
        <button className="btn-g" style={{padding:"10px 24px"}} onClick={voegToe} disabled={saving}>{saving?tx("⏳ Opslaan..."):tx("✓ Toevoegen")}</button>
      </div>
      {hoofdbeheerder&&<div className="card" style={{marginBottom:20,borderTop:"3px solid #ef4444"}}>
        <div style={{fontWeight:700,fontSize:14,color:"#ef4444",marginBottom:8}}>{tx("🔒 Beveiliging")}</div>
        <div style={{fontSize:13,color:C.text,marginBottom:12,lineHeight:1.5}}>
          {tx("Iemand uit dienst? Verwijder die persoon hieronder: de sessie wordt direct beëindigd op alle apparaten.")}<br/>
          {tx("Vermoed je dat pincodes bekend zijn geworden? Log dan iedereen uit en laat iedereen een nieuwe pincode kiezen.")}
        </div>
        <button className="btn-r" style={{padding:"8px 18px",fontSize:13}} onClick={allesUitloggen} disabled={saving}>{tx("Iedereen uitloggen + nieuwe pincode verplicht")}</button>
      </div>}
      <div className="card">
        <div style={{fontWeight:700,fontSize:14,color:C.blauw,marginBottom:16}}>{tx("Alle gebruikers (")}{tx(gebruikers.length)})</div>
        {gebruikers.map(g=>(
          <div key={g.id}>
            {bewerk===g.id ? <GebruikerBewerken g={g} onSave={u=>slaBewerk(g,u)} onCancel={()=>setBewerk(null)} saving={saving}/>:(
              <div className="br" style={{marginBottom:8}}>
                <div style={{width:32,height:32,borderRadius:8,background:rk[g.rol]+"18",display:"flex",alignItems:"center",justifyContent:"center",fontSize:16,flexShrink:0}}>{tx(ri[g.rol])}</div>
                <div style={{flex:1}}><div style={{fontWeight:700,fontSize:14,color:C.text}}>{tx(g.naam)}</div><div style={{fontSize:11,color:rk[g.rol],fontWeight:600,textTransform:"capitalize"}}>{tx(g.rol)}</div></div>
                <div style={{fontSize:13,color:C.muted,fontFamily:"monospace",background:C.bg,padding:"4px 10px",borderRadius:6}}>••••</div>
                <button className="btn-out" style={{padding:"5px 12px",fontSize:12}} onClick={()=>setBewerk(g.id)}>{tx("✏️ Bewerken")}</button>
                {g.naam!=="Liset"&&<button className="btn-r" style={{padding:"5px 12px",fontSize:12}} onClick={()=>verwijder(g)}>🗑</button>}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function GebruikerBewerken({g,onSave,onCancel}) {
  const [naam,setNaam]=useState(g.naam);const [pin,setPin]=useState("");const [rol,setRol]=useState(g.rol);
  return(
    <div style={{background:C.blauw+"08",border:`1.5px solid ${C.blauw}`,borderRadius:10,padding:14,marginBottom:8}}>
      <div style={{fontSize:12,fontWeight:700,color:C.blauw,marginBottom:12}}>{tx(g.naam)} {tx("bewerken")}</div>
      <div className="m-g1" style={{display:"grid",gridTemplateColumns:"1fr 120px 160px",gap:10,marginBottom:10}}>
        <div><label className="fl">{tx("Naam")}</label><input className="fi" value={naam} onChange={e=>setNaam(e.target.value)} style={{fontSize:13}}/></div>
        <div><label className="fl">{tx("Nieuwe tijdelijke pin")}</label><input className="fi" value={pin} onChange={e=>setPin(e.target.value.replace(/\s/g,""))} placeholder={tx("leeg = ongewijzigd")} autoComplete="off" maxLength={64} style={{fontSize:13}}/></div>
        <div><label className="fl">{tx("Rol")}</label><select className="fs" value={rol} onChange={e=>setRol(e.target.value)} style={{fontSize:13}}><option value="collega">{tx("👤 Collega")}</option><option value="huismeester">{tx("🏠 Huismeester")}</option><option value="financieel">{tx("💶 Financieel")}</option><option value="backoffice">{tx("📊 Backoffice")}</option></select></div>
      </div>
      <div style={{display:"flex",gap:8}}>
        <button className="btn-b" style={{padding:"8px 20px",fontSize:13}} onClick={()=>onSave({naam,pin,rol})}>{tx("✓ Opslaan")}</button>
        <button className="btn-out" style={{padding:"8px 16px",fontSize:13}} onClick={onCancel}>{tx("Annuleren")}</button>
      </div>
    </div>
  );
}

// ─── CHECKLIST ITEMS BEHEER ───────────────────────────────────────────────────
function ChecklistItemsBeheer({ checklistItems, showToast }) {
  const [actief, setActief] = useState("wekelijks");
  const [nieuwTekst, setNieuwTekst] = useState("");
  const [bewerkId, setBewerkId] = useState(null);
  const [bewerkTekst, setBewerkTekst] = useState("");
  const [bewerkVert, setBewerkVert] = useState({ en:"", ro:"", pl:"" });
  const [saving, setSaving] = useState(false);

  const types = [
    { id:"wekelijks",   label:"📋 Wekelijks",   kleur:C.blauw },
    { id:"4wekelijks",  label:"📅 4-wekelijks",  kleur:C.groen },
    { id:"kwartaal",    label:"🏆 Kwartaal",     kleur:"#7c3aed" },
  ];

  const huidigeLijst = checklistItems.filter(i => i.type === actief);
  const actiefInfo = types.find(t => t.id === actief);

  async function voegToe() {
    if (!nieuwTekst.trim()) { showToast(tx("Vul een omschrijving in"), "err"); return; }
    setSaving(true);
    const maxVolgorde = huidigeLijst.length > 0 ? Math.max(...huidigeLijst.map(i => i.volgorde)) : 0;
    const { error } = await supabase.from("checklist_items").insert([{
      type: actief, tekst: nieuwTekst.trim(), volgorde: maxVolgorde + 1, actief: true
    }]);
    setSaving(false);
    if (error) { showToast(tx("Fout bij toevoegen"), "err"); return; }
    setNieuwTekst("");
    showToast(tx("✓ Item toegevoegd"));
  }

  async function slaBewerk(id) {
    if (!bewerkTekst.trim()) return;
    setSaving(true);
    const { error } = await supabase.from("checklist_items").update({
      tekst: bewerkTekst.trim(),
      tekst_en: (bewerkVert.en||"").trim() || null,
      tekst_ro: (bewerkVert.ro||"").trim() || null,
      tekst_pl: (bewerkVert.pl||"").trim() || null,
    }).eq("id", id);
    setSaving(false);
    if (error) { showToast(tx("Fout bij opslaan"), "err"); return; }
    setBewerkId(null);
    showToast(tx("✓ Opgeslagen"));
  }

  async function verwijder(id, tekst) {
    if (!window.confirm(txv("\"{0}...\" verwijderen?", tekst.substring(0,50)))) return;
    const { error } = await supabase.from("checklist_items").update({ actief: false }).eq("id", id);
    if (error) { showToast(tx("Fout bij verwijderen"), "err"); return; }
    showToast(tx("✓ Item verwijderd"));
  }

  async function verschuif(item, richting) {
    const lijst = [...huidigeLijst].sort((a,b) => a.volgorde - b.volgorde);
    const idx = lijst.findIndex(i => i.id === item.id);
    const swap = richting === "up" ? lijst[idx-1] : lijst[idx+1];
    if (!swap) return;
    await supabase.from("checklist_items").update({ volgorde: swap.volgorde }).eq("id", item.id);
    await supabase.from("checklist_items").update({ volgorde: item.volgorde }).eq("id", swap.id);
  }

  return (
    <div style={{ maxWidth: 800 }}>
      <div style={{ display:"flex", gap:8, marginBottom:20 }}>
        {types.map(t => (
          <button key={t.id} onClick={() => setActief(t.id)}
            style={{ flex:1, background:actief===t.id?t.kleur:"white", color:actief===t.id?"white":C.text, border:`2px solid ${actief===t.id?t.kleur:C.border}`, borderRadius:10, padding:"10px 16px", cursor:"pointer", fontFamily:"inherit", fontWeight:700, fontSize:13, transition:"all .2s" }}>
            {tx(t.label)}
            <div style={{ fontSize:11, opacity:.8, marginTop:2, fontWeight:400 }}>{tx(checklistItems.filter(i=>i.type===t.id).length)} {tx("items")}</div>
          </button>
        ))}
      </div>

      {/* Nieuw item toevoegen */}
      <div className="card" style={{ marginBottom:16, borderTop:`3px solid ${actiefInfo.kleur}` }}>
        <div style={{ fontWeight:700, fontSize:13, color:actiefInfo.kleur, marginBottom:12 }}>{tx("+ Item toevoegen aan")} {tx(actiefInfo.label)}</div>
        <div style={{ display:"flex", gap:10 }}>
          <input className="fi" value={nieuwTekst} onChange={e=>setNieuwTekst(e.target.value)}
            onKeyDown={e=>e.key==="Enter"&&voegToe()}
            placeholder={tx("Omschrijving van de controletaak...")}
            style={{ flex:1 }} />
          <button className="btn-b" style={{ padding:"10px 20px", flexShrink:0 }} onClick={voegToe} disabled={saving}>
            {saving?"⏳":tx("+ Toevoegen")}
          </button>
        </div>
      </div>

      {/* Huidige items */}
      <div className="card">
        <div style={{ fontWeight:700, fontSize:13, color:C.blauw, marginBottom:16 }}>
          {tx(actiefInfo.label)} — {tx(huidigeLijst.length)} {tx("items")}
        </div>
        {huidigeLijst.length === 0 && (
          <div style={{ textAlign:"center", padding:"30px", color:C.muted, fontSize:13 }}>
            {tx("Nog geen items. Voeg er hierboven een toe!")}
          </div>
        )}
        {[...huidigeLijst].sort((a,b)=>a.volgorde-b.volgorde).map((item, idx, arr) => (
          <div key={item.id} style={{ marginBottom:6 }}>
            {bewerkId === item.id ? (
              <div style={{ display:"flex", gap:8, padding:"8px", background:C.blauw+"08", borderRadius:8, border:`1.5px solid ${C.blauw}` }}>
                <div style={{ flex:1, display:"flex", flexDirection:"column", gap:4 }}>
                  <input className="fi" value={bewerkTekst} onChange={e=>setBewerkTekst(e.target.value)}
                    onKeyDown={e=>e.key==="Enter"&&slaBewerk(item.id)}
                    placeholder="🇳🇱 Nederlands" style={{ fontSize:13 }} autoFocus />
                  {[["en","🇬🇧 English"],["ro","🇷🇴 Română"],["pl","🇵🇱 Polski"]].map(([c,l])=>(
                    <input key={c} className="fi" value={bewerkVert[c]||""} onChange={e=>setBewerkVert(p=>({...p,[c]:e.target.value}))}
                      onKeyDown={e=>e.key==="Enter"&&slaBewerk(item.id)}
                      placeholder={tx(l)} style={{ fontSize:12 }} />
                  ))}
                  <div style={{ fontSize:11, color:C.muted }}>{tx("Pas je de Nederlandse tekst aan? Werk dan ook de vertalingen bij — Cristian ziet de vertaling.")}</div>
                </div>
                <button className="btn-b" style={{ padding:"8px 14px", fontSize:12, flexShrink:0 }} onClick={()=>slaBewerk(item.id)} disabled={saving}>✓</button>
                <button className="btn-out" style={{ padding:"8px 12px", fontSize:12, flexShrink:0 }} onClick={()=>setBewerkId(null)}>✗</button>
              </div>
            ) : (
              <div className="br" style={{ gap:6 }}>
                <span style={{ fontSize:11, fontWeight:700, color:C.muted, minWidth:24, fontFamily:"monospace" }}>{idx+1}</span>
                <span style={{ flex:1, fontSize:13, color:C.text }}>{tx(item.tekst)}
                  {(!item.tekst_en||!item.tekst_ro||!item.tekst_pl) && <span title={tx("Vertaling ontbreekt — klik ✏️ om aan te vullen")} style={{ marginLeft:6, fontSize:10, fontWeight:700, color:"#c2410c", background:"#ffedd5", borderRadius:6, padding:"1px 6px" }}>{tx("⚠ vertaling ontbreekt")}</span>}
                </span>
                <div style={{ display:"flex", gap:4, flexShrink:0 }}>
                  <button onClick={()=>verschuif(item,"up")} disabled={idx===0}
                    style={{ background:"none", border:`1px solid ${C.border}`, borderRadius:6, padding:"4px 8px", cursor:idx===0?"not-allowed":"pointer", color:idx===0?C.border:C.muted, fontSize:12 }}>↑</button>
                  <button onClick={()=>verschuif(item,"down")} disabled={idx===arr.length-1}
                    style={{ background:"none", border:`1px solid ${C.border}`, borderRadius:6, padding:"4px 8px", cursor:idx===arr.length-1?"not-allowed":"pointer", color:idx===arr.length-1?C.border:C.muted, fontSize:12 }}>↓</button>
                  <button className="btn-out" style={{ padding:"4px 10px", fontSize:11 }}
                    onClick={()=>{ setBewerkId(item.id); setBewerkTekst(item.tekst); setBewerkVert({ en:item.tekst_en||"", ro:item.tekst_ro||"", pl:item.tekst_pl||"" }); }}>✏️</button>
                  <button className="btn-r" style={{ padding:"4px 10px", fontSize:11 }}
                    onClick={()=>verwijder(item.id, item.tekst)}>🗑</button>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── LOG VIEW ─────────────────────────────────────────────────────────────────
function LogView({meldingen,houses,activiteiten,taken=[],onVernieuw}) {
  const [bijgewerkt, setBijgewerkt] = useState(new Date());
  const [vernieuwTeller, setVernieuwTeller] = useState(0);
  // Bij openen van Log altijd verse meldingen/woningen ophalen (2026-10-12: Log miste 5 nieuwe
  // meldingen omdat het tabblad oude gegevens vasthield).
  const vernieuwRef = useRef(onVernieuw);
  useEffect(() => { vernieuwRef.current && vernieuwRef.current(); }, []);
  const [zoek, setZoek] = useState("");
  const [typeFilter, setTypeFilter] = useState("alle");
  const [uitgeklapt, setUitgeklapt] = useState(new Set());
  const [autoMeldingen, setAutoMeldingen] = useState([]);
  const [fietsLog, setFietsLog] = useState([]);
  const [borgPlannen, setBorgPlannen] = useState([]);
  const [huurschulden, setHuurschulden] = useState([]);
  const [huurbetalingen, setHuurbetalingen] = useState([]);
  const [extraLoading, setExtraLoading] = useState(true);
  // Log haalt zelf ALLE activiteiten op (2026-10-08): de app-brede lijst is beperkt tot de
  // laatste 200, waardoor oudere log-regels onvindbaar waren terwijl er "alles geladen" stond.
  const [alleActiviteiten, setAlleActiviteiten] = useState(null);

  useEffect(() => {
    async function loadExtra() {
      const acts = [];
      for (let van = 0; ; van += 1000) {
        const { data, error } = await supabase.from("activiteiten").select("*")
          .order("created_at",{ascending:false}).range(van, van + 999);
        if (error) { console.error("activiteiten (log):", error); break; }
        acts.push(...(data||[]));
        if (!data || data.length < 1000) break;
      }
      setAlleActiviteiten(acts);
      const [auto, fiets, borg, schulden, betalingen] = await Promise.all([
        supabase.from("auto_meldingen").select("*").order("created_at",{ascending:false}).limit(500),
        supabase.from("fiets_log").select("*").order("created_at",{ascending:false}).limit(500),
        supabase.from("borg_plannen").select("*").order("created_at",{ascending:false}).limit(500),
        supabase.from("huurschulden").select("*").order("created_at",{ascending:false}).limit(500),
        supabase.from("huurbetalingen").select("*").order("created_at",{ascending:false}).limit(500),
      ]);
      setAutoMeldingen(auto.data||[]);
      setFietsLog(fiets.data||[]);
      setBorgPlannen(borg.data||[]);
      setHuurschulden(schulden.data||[]);
      setHuurbetalingen(betalingen.data||[]);
      setExtraLoading(false);
      setBijgewerkt(new Date());
    }
    loadExtra();
  }, [vernieuwTeller]);

  function vernieuw() {
    setExtraLoading(true);
    onVernieuw && onVernieuw();
    setVernieuwTeller(n=>n+1);
  }

  const typeKleur = {
    aankomst:C.groen, vertrek:"#ef4444", reservering:C.blauw, verhuizing:"#7c3aed", overig:C.muted,
    melding_status:C.groen, taak_gedaan:C.blauw, taak_aangemaakt:C.blauw, checklist:"#7c3aed", kamer_wijziging:"#f59e0b", gebruiker:C.muted,
    uitgifte:"#0891b2", inname:"#0e7490", storing:"#dc2626", schade:"#b91c1c",
    fiets_uitgifte:"#059669", fiets_inname:"#047857",
    borg_plan:"#7c3aed", huurschuld:"#d97706", huurbetaling:"#16a34a",
  };

  const soortIcoon = { melding:"📋", activiteit:"⚡", auto:"🚗", fiets:"🚲", borg:"🔐", huur:"💰" };

  const alles = [
    ...meldingen.map(m=>{
      // Signaal (2026-08-25): melding kan "afgehandeld"/"verwerkt" tonen terwijl een
      // gekoppelde controletaak (huismeester/collega) nog open staat — zie updateMeldingStatus.
      const controleOpen = (m.status==="afgehandeld"||m.status==="verwerkt")
        && taken.some(t=>t.melding_id===m.id && t.status!=="gedaan" && (t.voor_rol==="huismeester"||t.voor_rol==="collega"));
      return {
        id:`m-${m.id}`, soort:"melding", datum:m.created_at,
        type:m.type, naam:m.medewerker, door:m.ingediend_door,
        adres:houses.find(h=>h.id===m.woning_id)?.adres||"",
        kamer:m.kamer, status:m.status, notitie:m.notitie||"",
        // Toon de ingevulde meldingsdatum in het Log-overzicht voor ALLE typen (niet alleen
        // aankomst/reservering) — vertrek_aankondiging, vertrek en verhuizing hadden dezelfde
        // datum al gewoon in m.datum staan (zie MeldingForm datumLabels), maar die werd hier
        // nooit getoond. Labels hieronder komen overeen met MeldingForm zodat het overal
        // hetzelfde heet.
        extra:(()=>{
          const datumPrefix = {
            aankomst:"Verwachte aankomst",
            reservering:"Verwachte aankomst",
            verhuizing:"Datum verhuizing",
            vertrek_aankondiging:"Verwachte vertrek",
            vertrek:"Vertrekdatum",
            overig:"Datum",
          }[m.type];
          return (datumPrefix && m.datum)
            ? `${datumPrefix}: ${fmtDateJaar(m.datum)}${m.opmerkingen?` · ${m.opmerkingen}`:""}`
            : (m.opmerkingen||"");
        })(),
        controleOpen,
      };
    }),
    ...(()=>{
      // Volledige lijst + nieuwste realtime-regels uit de app-brede (200) lijst, ontdubbeld op id
      if (!alleActiviteiten) return activiteiten;
      const ids = new Set(alleActiviteiten.map(a=>a.id));
      return [...activiteiten.filter(a=>!ids.has(a.id)), ...alleActiviteiten];
    })().map(a=>({
      id:`a-${a.id}`, soort:"activiteit", datum:a.created_at,
      type:a.type, naam:a.omschrijving, door:a.gedaan_door,
      adres:"", kamer:"", status:"", notitie:"", extra:"",
    })),
    ...autoMeldingen.map(a=>({
      id:`au-${a.id}`, soort:"auto", datum:a.created_at,
      type:a.actie||"auto", naam:a.naam_medewerker||"-", door:a.ingediend_door||"",
      adres:"", kamer:"", status:a.status||"",
      notitie:a.kenteken||"",
      extra:[a.opmerkingen, a.locatie, a.kilometerstand?`${a.kilometerstand} km`:""].filter(Boolean).join(" · "),
    })),
    ...fietsLog.map(f=>({
      id:`fi-${f.id}`, soort:"fiets", datum:f.created_at,
      type:`fiets_${f.actie||"log"}`, naam:f.naam_medewerker||"-", door:f.ingediend_door||"",
      adres:"", kamer:"", status:"",
      notitie:`Fiets ${f.fietsnummer||""}`, extra:f.opmerkingen||"",
    })),
    ...borgPlannen.map(b=>({
      id:`bp-${b.id}`, soort:"borg", datum:b.created_at,
      type:"borg_plan", naam:b.naam_medewerker||"-", door:b.aangemaakt_door||b.ingediend_door||"",
      adres:houses.find(h=>h.id===b.woning_id)?.adres||"",
      kamer:b.kamer||"", status:b.status||"",
      notitie:`Borg €${b.totaal_borg||0}`, extra:b.opmerkingen||"",
    })),
    ...huurschulden.map(s=>({
      id:`hs-${s.id}`, soort:"huur", datum:s.created_at,
      type:"huurschuld", naam:s.naam_medewerker||"-", door:s.aangemaakt_door||"",
      adres:"", kamer:"", status:s.actief?"actief":"afgesloten",
      notitie:`Schuld €${s.beginsaldo||0}`, extra:s.opmerkingen||"",
    })),
    ...huurbetalingen.map(b=>{
      const schuld=huurschulden.find(s=>s.id===b.schuld_id);
      return {
        id:`hb-${b.id}`, soort:"huur", datum:b.created_at,
        type:"huurbetaling", naam:schuld?.naam_medewerker||"-", door:b.geregistreerd_door||"",
        adres:"", kamer:"", status:"",
        notitie:`Betaling €${b.bedrag||0}`, extra:b.opmerking||"",
      };
    }),
  ].sort((a,b)=>new Date(b.datum||0)-new Date(a.datum||0));

  function exportCSV() {
    let csv="sep=;\nDatum;Tijd;Categorie;Type;Naam/Medewerker;Extra info;Adres;Kamer;Ingediend door;Status\n";
    alles.forEach(item=>{
      const dt=item.datum?new Date(item.datum):new Date();
      csv+=`"${fmtDate(dt)}";"${fmtTime(dt)}";"${item.soort}";"${item.type}";"${item.naam}";"${(item.extra||item.notitie||"").replace(/"/g,"'")}";"${item.adres}";"${item.kamer}";"${item.door}";"${item.status}"\n`;
    });
    const blob=new Blob(["﻿"+csv],{type:"text/csv;charset=utf-8;"});
    const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download=`KTP_volledig_log_${todayISO()}.csv`;a.click();URL.revokeObjectURL(url);
  }

  const q=zoek.toLowerCase().trim();
  const totalen={
    meldingen:alles.filter(i=>i.soort==="melding").length,
    activiteiten:alles.filter(i=>i.soort==="activiteit").length,
    autos:alles.filter(i=>i.soort==="auto").length,
    fietsen:alles.filter(i=>i.soort==="fiets").length,
    borg_huur:alles.filter(i=>i.soort==="borg"||i.soort==="huur").length,
  };
  const gefilterd=alles.filter(item=>{
    if (typeFilter==="meldingen"&&item.soort!=="melding") return false;
    if (typeFilter==="activiteiten"&&item.soort!=="activiteit") return false;
    if (typeFilter==="autos"&&item.soort!=="auto") return false;
    if (typeFilter==="fietsen"&&item.soort!=="fiets") return false;
    if (typeFilter==="borg_huur"&&item.soort!=="borg"&&item.soort!=="huur") return false;
    if (!q) return true;
    return [item.naam,item.type,item.adres,item.door,item.notitie,item.extra,item.kamer,item.status]
      .some(v=>(v||"").toLowerCase().includes(q));
  });

  return (
    <div>
      <SH titel={tx("📝 Log")} sub={txv("{0} totaal · {1}", alles.length, extraLoading?"laden...":`alles geladen · bijgewerkt om ${fmtTime(bijgewerkt)}`)}
        actie={<div style={{display:"flex",gap:6}}>
          <button className="btn-out" onClick={vernieuw} disabled={extraLoading}>{tx("↻ Vernieuwen")}</button>
          <button className="btn-out" onClick={exportCSV}>{tx("⬇ Exporteer CSV")}</button>
        </div>}/>
      <div style={{display:"flex",gap:10,marginBottom:12,flexWrap:"wrap"}}>
        <input value={zoek} onChange={e=>setZoek(e.target.value)}
          placeholder={tx("🔍 Zoek op naam, kenteken, adres, ingediend door...")}
          style={{flex:1,minWidth:220,background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"9px 14px",fontSize:13,outline:"none",fontFamily:"inherit"}}/>
        <div style={{display:"flex",gap:4,flexWrap:"wrap"}}>
          {[["alle","Alles",alles.length],["meldingen","📋 Woningen",totalen.meldingen],["activiteiten","⚡ Activiteiten",totalen.activiteiten],["autos","🚗 Auto's",totalen.autos],["fietsen","🚲 Fietsen",totalen.fietsen],["borg_huur","💰 Borg/Huur",totalen.borg_huur]].map(([v,l,n])=>(
            <button key={v} onClick={()=>setTypeFilter(v)}
              style={{background:typeFilter===v?C.blauw:"white",color:typeFilter===v?"white":C.muted,border:`1.5px solid ${typeFilter===v?C.blauw:C.border}`,borderRadius:20,padding:"7px 12px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit",whiteSpace:"nowrap"}}>
              {tx(l)} <span style={{opacity:.7,fontSize:10}}>({tx(n)})</span>
            </button>
          ))}
        </div>
      </div>
      {q&&<div style={{fontSize:13,color:C.muted,marginBottom:10}}>{tx(gefilterd.length)} {tx("resultaten voor \"")}<strong>{tx(zoek)}</strong>"</div>}
      {gefilterd.length===0?(
        <div className="card" style={{textAlign:"center",padding:"50px"}}>
          <div style={{fontSize:40,marginBottom:10}}>🔍</div>
          <div style={{color:C.muted}}>{tx("Geen resultaten")}{q?txv(" voor \"{0}\"", zoek):""}</div>
        </div>
      ):(
        <div className="card" style={{padding:0,overflow:"hidden"}}>
          <div className="m-row" style={{display:"grid",gridTemplateColumns:"85px 50px 110px 30px 1fr 1fr 90px",padding:"10px 16px",fontSize:10,fontWeight:700,color:C.muted,letterSpacing:".6px",textTransform:"uppercase",borderBottom:`1px solid ${C.border}`,background:C.bg}}>
            <span>{tx("Datum")}</span><span>{tx("Tijd")}</span><span>{tx("Type")}</span><span></span><span>{tx("Naam / Omschrijving")}</span><span>{tx("Extra info")}</span><span>{tx("Door")}</span>
          </div>
          {gefilterd.map((item,i)=>{
            const dt=item.datum?new Date(item.datum):new Date();
            const kleur=typeKleur[item.type]||C.muted;
            return(
              <div key={item.id} className="m-row" style={{display:"grid",gridTemplateColumns:"85px 50px 110px 30px 1fr 1fr 90px",padding:"10px 16px",fontSize:12,borderBottom:i<gefilterd.length-1?`1px solid ${C.border}`:"none",alignItems:"center",background:i%2===0?"white":C.bg+"60"}}>
                <span style={{color:C.muted}}>{fmtDate(dt)}</span>
                <span style={{color:C.muted}}>{fmtTime(dt)}</span>
                <span style={{padding:"2px 6px",borderRadius:4,background:kleur+"18",color:kleur,fontSize:9,fontWeight:700,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{tx(item.type)}</span>
                <span style={{fontSize:14,textAlign:"center"}}>{soortIcoon[item.soort]||"•"}</span>
                <div>
                  <div style={{fontWeight:600,color:C.text,marginBottom:1}}>{tx(item.naam)}</div>
                  {item.notitie&&<div style={{fontSize:11,color:C.muted}}>{tx(item.notitie)}</div>}
                  {item.status&&<span style={{fontSize:10,fontWeight:700,color:item.status==="open"||item.status==="actief"?C.blauw:C.groen}}>{tx(item.status).toUpperCase()}</span>}
                  {item.controleOpen&&<span title={tx("Melding staat op afgehandeld/verwerkt, maar de gekoppelde controletaak (huismeester/collega) staat nog open")} style={{marginLeft:6,fontSize:10,fontWeight:700,color:"#b45309",background:"#fef3c7",padding:"1px 6px",borderRadius:8}}>{tx("⚠️ CONTROLE OPEN")}</span>}
                </div>
                <div>
                  <div style={{color:C.muted,fontSize:11}}>{tx(item.adres)}{item.kamer?` · K${item.kamer}`:""}</div>
                  {item.extra&&(()=>{
                    const lang=item.extra.length>70;
                    const open=uitgeklapt.has(item.id);
                    return (
                      <div onClick={()=>lang&&setUitgeklapt(prev=>{const n=new Set(prev); n.has(item.id)?n.delete(item.id):n.add(item.id); return n;})}
                        title={lang?(open?tx("Klik om in te klappen"):tx("Klik om volledig bericht te lezen")):undefined}
                        style={{fontSize:11,color:C.text,fontStyle:"italic",cursor:lang?"pointer":"default",
                          whiteSpace:open?"pre-wrap":"nowrap",overflow:open?"visible":"hidden",textOverflow:open?"clip":"ellipsis"}}>
                        {open?item.extra:`${item.extra.slice(0,70)}${lang?"...":""}`}
                        {lang&&<span style={{color:C.blauw,fontWeight:700,marginLeft:4,fontStyle:"normal"}}>{open?tx("▲ minder"):tx("▼ meer")}</span>}
                      </div>
                    );
                  })()}
                </div>
                <span style={{fontWeight:600,color:C.blauw,fontSize:11}}>{tx(item.door)}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function AppWithBoundary() {
  return <ErrorBoundary><App /></ErrorBoundary>;
}
export default AppWithBoundary;
