// Huurbetalingen Module v2
import { useState, useEffect, useCallback } from "react";
import { supabase } from "./supabaseClient";
import WeekDatePicker from "./WeekDatePicker";
import { MedewerkerKiezer, naamProbleem, normaliseerNaam, vernieuwMedewerkerNamen } from "./MedewerkerKiezer";
import { tx, txv } from "./i18n";
import { BetaalverzoekKnop, BetaalverzoekenOverzicht, maakBetaalverzoek, useTaalPerMedewerker, naamSleutel } from "./BetaalverzoekenModule";

// ─── EMAILJS ──────────────────────────────────────────────────────────────────
const EMAILJS_SERVICE  = "service_1af258e";
const EMAILJS_TEMPLATE = "template_2mjnbok";
const EMAILJS_PUBLIC   = "CJEVdAOdA03ZQxE28";

async function stuurMail(params) {
  try {
    const res = await fetch("https://api.emailjs.com/api/v1.0/email/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ service_id: EMAILJS_SERVICE, template_id: EMAILJS_TEMPLATE, user_id: EMAILJS_PUBLIC, template_params: params }),
    });
    if (!res.ok) console.error("EmailJS fout:", await res.text());
  } catch (e) { console.error("EmailJS fout:", e); }
}

const C = {
  blauw:"#1B3A6B", blauwDark:"#132b52", blauwLight:"#2a52a0",
  groen:"#4A9B3C", groenDark:"#357a2b",
  bg:"#f0f4f8", card:"#ffffff", border:"#d1dbe8",
  text:"#1a2b47", muted:"#6b7a8d", rood:"#ef4444",
  oranje:"#f97316", // ← toegevoegd
};

function fmtDate(d) {
  if (!d) return "";
  const dt = typeof d === "string" ? new Date(d) : d;
  return dt.toLocaleDateString("nl-NL", { day:"2-digit", month:"2-digit", year:"numeric" });
}
function todayISO() { return new Date().toISOString().slice(0,10); }

function Label({ children }) {
  return <label style={{fontSize:11,fontWeight:600,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:6,display:"block"}}>{children}</label>;
}
function Input(props) {
  return <input style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"10px 14px",fontSize:14,outline:"none",fontFamily:"inherit",boxSizing:"border-box"}} {...props}/>;
}

// Bereken welke maandagen er zijn vanaf startdatum t/m vandaag (of einddatum)
// Elke maandag = 1 week vooraf verschuldigd
function berekenVerschuldigdeWeken(schuld) {
  if (!schuld.startdatum) return 0;
  const weekbedrag = schuld.tarief_bedrag ? Number(schuld.tarief_bedrag) : 140;
  
  // Vind de eerste maandag op of na de startdatum
  const start = new Date(schuld.startdatum);
  start.setHours(0,0,0,0);
  const dag = start.getDay(); // 0=zo, 1=ma, ..., 6=za
  const dagenNaarMaandag = dag === 1 ? 0 : dag === 0 ? 1 : 8 - dag;
  const eersteMaandag = new Date(start);
  eersteMaandag.setDate(start.getDate() + dagenNaarMaandag);

  // Tel maandagen t/m vandaag (of einddatum)
  const grens = new Date();
  grens.setHours(23,59,59,999);
  if (schuld.einddatum) {
    const eind = new Date(schuld.einddatum);
    eind.setHours(23,59,59,999);
    if (eind < grens) grens.setTime(eind.getTime());
  }
  // Als niet actief en einddatum al gepasseerd: gebruik einddatum als grens
  if (!schuld.actief && schuld.einddatum) {
    const eind = new Date(schuld.einddatum);
    eind.setHours(23,59,59,999);
    grens.setTime(eind.getTime());
  }

  let weken = 0;
  let restDagen = 0;
  const nieuweRegel = valtOnderNieuweRegel(schuld);
  // Geplande periode (start ligt nog in de toekomst, bijv. vakantie): meteen het hele bedrag
  // t/m einddatum tonen, zodat recruiters vooraf zien wat er betaald moet worden.
  const geplandePeriode = schuld.startdatum && datumZonderTijd(schuld.startdatum) > datumZonderTijd(new Date());
  const eindIsGrens = schuld.einddatum && (!schuld.actief || geplandePeriode || datumZonderTijd(schuld.einddatum) <= datumZonderTijd(new Date()));
  if (nieuweRegel && eindIsGrens) {
    // Nieuwe regel (vertrek vanaf 10-11-2026): laatste, onvolledige week per dag
    // (t/m vertrekdag), volledige weken per weekbedrag.
    const dagenTotEind = Math.round((datumZonderTijd(schuld.einddatum) - eersteMaandag) / DAG_MS) + 1;
    if (dagenTotEind > 0) {
      weken = Math.floor(dagenTotEind / 7);
      restDagen = dagenTotEind % 7;
    }
  } else {
    const d = new Date(eersteMaandag);
    while (d <= grens) {
      weken++;
      d.setDate(d.getDate() + 7);
    }
  }
  return { weken, restDagen, weekbedrag, eersteMaandag };
}

// Vanaf deze vertrekdatum: laatste week per dag en eerste week max. 1 weekbedrag.
// Oudere schulden blijven op de oude berekening, zodat afgesloten/betaalde schulden niet veranderen.
const NIEUWE_REGEL_VANAF = "2026-11-10";
const DAG_MS = 1000 * 60 * 60 * 24;
function datumZonderTijd(d) {
  const x = typeof d === "string" ? new Date(d + (d.length === 10 ? "T00:00:00" : "")) : new Date(d);
  x.setHours(0,0,0,0);
  return x;
}
function valtOnderNieuweRegel(schuld) {
  return !schuld.einddatum || String(schuld.einddatum).slice(0,10) >= NIEUWE_REGEL_VANAF;
}

// Specificatie van wat er verschuldigd is, regel voor regel. Eén bron voor zowel het
// totaal op de kaart als het betaalverzoek, zodat die nooit van elkaar afwijken.
export function berekenSpecificatie(schuld) {
  const result = berekenVerschuldigdeWeken(schuld);
  const { weken, restDagen = 0, weekbedrag, eersteMaandag } = (result && typeof result === "object") ? result : { weken: 0, restDagen: 0, weekbedrag: 140, eersteMaandag: null };
  const dagbedrag = schuld.tarief_dagen ? Number(schuld.tarief_dagen) : 20;
  const plusDagen = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const regels = [];

  // Gedeeltelijke eerste week: als niet op maandag gestart, €20/dag tot eerste maandag
  if (eersteMaandag && schuld.startdatum) {
    const start = new Date(schuld.startdatum);
    start.setHours(0,0,0,0);
    if (start.getDay() !== 1) { // 1 = maandag
      let dagen, bedrag, tot = eersteMaandag;
      if (valtOnderNieuweRegel(schuld)) {
        // Nieuwe regel: niet verder dan de vertrekdag, en maximaal één weekbedrag
        if (schuld.einddatum) {
          const naEind = datumZonderTijd(schuld.einddatum);
          naEind.setDate(naEind.getDate() + 1);
          if (naEind < tot) tot = naEind;
        }
        dagen = Math.max(0, Math.round((tot - start) / DAG_MS));
        bedrag = Math.min(dagen * dagbedrag, weekbedrag);
      } else {
        dagen = Math.round((eersteMaandag - start) / DAG_MS);
        bedrag = dagen * dagbedrag;
      }
      if (bedrag > 0) regels.push({ soort: "dagen", aantal: dagen, prijs: bedrag < dagen * dagbedrag ? null : dagbedrag, bedrag, van: start, tot: plusDagen(tot, -1) });
    }
  }
  if (weken > 0 && eersteMaandag) {
    regels.push({ soort: "weken", aantal: weken, prijs: weekbedrag, bedrag: weken * weekbedrag, van: new Date(eersteMaandag), tot: plusDagen(eersteMaandag, weken * 7 - 1) });
  }
  if (restDagen > 0 && eersteMaandag) {
    const van = plusDagen(eersteMaandag, weken * 7);
    regels.push({ soort: "dagen", aantal: restDagen, prijs: dagbedrag, bedrag: restDagen * dagbedrag, van, tot: plusDagen(van, restDagen - 1) });
  }
  if (Number(schuld.beginsaldo || 0) !== 0) {
    regels.push({ soort: "achterstand", bedrag: Number(schuld.beginsaldo) });
  }
  (schuld.betalingen || []).filter(b => Number(b.bedrag) < 0).forEach(b => {
    regels.push({ soort: "extra", bedrag: Math.abs(Number(b.bedrag)), omschrijving: b.opmerking || "", van: b.datum ? new Date(b.datum) : null });
  });
  const totaal = regels.reduce((s, r) => s + r.bedrag, 0);
  return { regels, totaal, weekbedrag, dagbedrag };
}

function berekenTotaalVerschuldigd(schuld) {
  return berekenSpecificatie(schuld).totaal;
}

export function berekenTotaalBetaald(schuld) {
  return (schuld.betalingen || []).filter(b => Number(b.bedrag) > 0).reduce((s, b) => s + Number(b.bedrag), 0);
}

export function berekenOpenstaand(schuld) {
  return Math.max(0, berekenTotaalVerschuldigd(schuld) - berekenTotaalBetaald(schuld));
}

function volgendeBetalingsDatum(schuld) {
  const { eersteMaandag } = berekenVerschuldigdeWeken(schuld);
  if (!eersteMaandag) return null;
  // Vind de eerstvolgende maandag na vandaag
  const nu = new Date();
  nu.setHours(0,0,0,0);
  const d = new Date(eersteMaandag);
  while (d <= nu) d.setDate(d.getDate() + 7);
  return d;
}

export function HuurbetalingenModule({ gebruiker, showToast, readonly = false }) {
  const [schulden, setSchulden] = useState([]);
  const [loading, setLoading] = useState(true);
  const [zoek, setZoek] = useState("");
  const [filterStatus, setFilterStatus] = useState("alle");
  const [sorteer, setSorteer] = useState("openstaand");
  const [toonNieuw, setToonNieuw] = useState(false);
  const [weergave, setWeergave] = useState("schulden"); // schulden | verzoeken
  const taalMap = useTaalPerMedewerker();
  const maakVoorSchuld = (schuld, taal, herinneringen = 0) => maakBetaalverzoek({
    schuld, spec: berekenSpecificatie(schuld), betaald: berekenTotaalBetaald(schuld), taal, gebruiker, herinneringen, showToast,
  });
  const kaartProps = s => ({ taalAuto: taalMap[naamSleutel(s.naam_medewerker)], maakVoorSchuld });

  const isBackoffice = (gebruiker?.rol === "backoffice" || gebruiker?.rol === "financieel") && !readonly;

  const loadSchulden = useCallback(async () => {
    const { data: schuldData, error } = await supabase
      .from("huurschulden")
      .select("*, betalingen:huurbetalingen(*)")
      .order("created_at", { ascending: false });
    if (error) { console.error(error); return; }
    setSchulden(schuldData || []);
  }, []);

  useEffect(() => {
    async function init() { setLoading(true); await loadSchulden(); setLoading(false); }
    init();
  }, [loadSchulden]);

  useEffect(() => {
    const s1 = supabase.channel("hsc-rt").on("postgres_changes",{event:"*",schema:"public",table:"huurschulden"},()=>loadSchulden()).subscribe();
    const s2 = supabase.channel("hbt-rt").on("postgres_changes",{event:"*",schema:"public",table:"huurbetalingen"},()=>loadSchulden()).subscribe();
    return () => { supabase.removeChannel(s1); supabase.removeChannel(s2); };
  }, [loadSchulden]);

  async function addSchuld(data) {
    const { error } = await supabase.from("huurschulden").insert([{
      naam_medewerker: data.naam_medewerker,
      startdatum: data.startdatum,
      einddatum: data.einddatum || null,
      opmerkingen: data.opmerkingen || null,
      omschrijving: data.omschrijving?.trim() || null,
      aangemaakt_door: gebruiker.naam,
      actief: true,
      beginsaldo: data.beginsaldo || 0,
      tarief_bedrag: data.tarief_bedrag || null,
      tarief_dagen: data.tarief_dagen || null,
    }]);
    if (error) { showToast(tx("Fout bij opslaan"),"err"); return false; }
    showToast(tx("✓ Huurschuld aangemaakt")); return true;
  }

  async function addBetaling(schuldId, bedrag, opmerking, datum) {
    const { error } = await supabase.from("huurbetalingen").insert([{
      schuld_id: schuldId,
      bedrag: Number(bedrag),
      datum: datum || todayISO(),
      opmerking: opmerking || null,
      geregistreerd_door: gebruiker.naam,
    }]);
    if (error) { showToast(tx("Fout bij opslaan betaling"),"err"); return false; }
    // Auto-afsluiten: als schuld een einddatum heeft en nu volledig betaald is → actief=false
    const schuld = schulden.find(s => s.id === schuldId);
    if (schuld?.einddatum && schuld?.actief) {
      const bijgewerkt = { ...schuld, betalingen: [...(schuld.betalingen||[]), {bedrag: Number(bedrag), datum: datum||todayISO()}] };
      if (berekenOpenstaand(bijgewerkt) <= 0) {
        await supabase.from("huurschulden").update({ actief: false }).eq("id", schuldId);
        showToast(tx("✓ Betaling opgeslagen — schuld volledig afgerond en afgesloten"));
        return true;
      }
    }
    showToast(tx("✓ Betaling geregistreerd")); return true;
  }

  async function sluitAf(schuldId) {
    const { error } = await supabase.from("huurschulden").update({
      actief: false, einddatum: todayISO(),
    }).eq("id", schuldId);
    if (error) { showToast(tx("Fout bij afsluiten"),"err"); return false; }
    showToast(tx("✓ Huurschuld afgesloten")); return true;
  }

  // Afschrijven = schuld is oninbaar (medewerker weg, geen inhouding mogelijk).
  // Er wordt GEEN betaling geboekt: het bedrag blijft apart staan als "afgeschreven",
  // zodat je aan het eind van het jaar ziet wat er aan huur gemist is.
  // Daarnaast komt er een activiteit in de log met de naam → de dagelijkse
  // Cockpit-sync (18:55) zet dit als intern contactmoment (Betreft: Woning) bij de kandidaat.
  async function schrijfAf(schuld, reden) {
    const einddatum = schuld.einddatum || todayISO();
    const bedrag = Math.round(berekenOpenstaand({ ...schuld, einddatum }) * 100) / 100;
    if (bedrag <= 0) { showToast(tx("Er staat niets open om af te schrijven"),"err"); return false; }
    const { error } = await supabase.from("huurschulden").update({
      actief: false,
      einddatum,
      afgeschreven_bedrag: bedrag,
      afgeschreven_op: new Date().toISOString(),
      afgeschreven_door: gebruiker.naam,
      afgeschreven_reden: reden,
    }).eq("id", schuld.id);
    if (error) { console.error(error); showToast(tx("Fout bij afschrijven"),"err"); return false; }
    const periode = `${fmtDate(schuld.startdatum)} t/m ${fmtDate(einddatum)}`;
    const { error: logErr } = await supabase.from("activiteiten").insert([{
      type: "huurschuld_afgeschreven",
      omschrijving: `💸 Huurschuld afgeschreven (oninbaar): nog €${bedrag.toFixed(2)} huur open bij vertrek (periode ${periode}). Reden: ${reden}. LET OP bij terugkomst: dit bedrag eerst afspreken/verrekenen.`,
      gedaan_door: gebruiker.naam,
      extra: { naam: (schuld.naam_medewerker || "").trim(), schuld_id: schuld.id, bedrag },
    }]);
    if (logErr) console.error("Log afschrijving mislukt:", logErr);
    showToast(txv("✓ €{0} afgeschreven — komt vanavond in Cockpit bij {1}", bedrag.toFixed(2), schuld.naam_medewerker));
    return true;
  }

  async function addOpmerking(schuldId, tekst) {
    const schuld = schulden.find(s => s.id === schuldId);
    const huidige = schuld?.opmerkingen || "";
    const nieuw = huidige ? huidige + "\n" + tekst : tekst;
    const { error } = await supabase.from("huurschulden").update({ opmerkingen: nieuw }).eq("id", schuldId);
    if (error) { showToast(tx("Fout bij opslaan"),"err"); return false; }
    showToast(tx("✓ Opmerking toegevoegd")); return true;
  }

  if (loading) return <div style={{textAlign:"center",padding:"60px",color:C.muted}}>{tx("⏳ Laden...")}</div>;

  const actief   = schulden.filter(s => s.actief);
  const gesloten = schulden.filter(s => !s.actief);
  const totaalOpen = actief.reduce((s, d) => s + berekenOpenstaand(d), 0);
  const afgeschreven = schulden.filter(s => Number(s.afgeschreven_bedrag) > 0);
  const ditJaar = new Date().getFullYear();
  const afgeschrevenDitJaar = afgeschreven
    .filter(s => s.afgeschreven_op && new Date(s.afgeschreven_op).getFullYear() === ditJaar)
    .reduce((t, s) => t + Number(s.afgeschreven_bedrag), 0);

  // Zoek + filter
  const q = zoek.toLowerCase().trim();
  const gefilterd = schulden
    .filter(s => {
      if (filterStatus === "openstaand") return s.actief;
      if (filterStatus === "afgesloten") return !s.actief;
      if (filterStatus === "afgeschreven") return Number(s.afgeschreven_bedrag) > 0;
      return true;
    })
    .filter(s => !q || (s.naam_medewerker || "").toLowerCase().includes(q) || (s.opmerkingen || "").toLowerCase().includes(q))
    .sort((a, b) => {
      // Altijd actief voor afgesloten
      if (a.actief !== b.actief) return a.actief ? -1 : 1;
      if (sorteer === "openstaand") return berekenOpenstaand(b) - berekenOpenstaand(a);
      if (sorteer === "naam") return (a.naam_medewerker||"").localeCompare(b.naam_medewerker||"");
      if (sorteer === "laatste_betaling") {
        const laatsteA = (a.betalingen||[]).filter(p=>Number(p.bedrag)>0).sort((x,y)=>new Date(y.datum)-new Date(x.datum))[0]?.datum || "0";
        const laatsteB = (b.betalingen||[]).filter(p=>Number(p.bedrag)>0).sort((x,y)=>new Date(y.datum)-new Date(x.datum))[0]?.datum || "0";
        return new Date(laatsteA) - new Date(laatsteB); // oudste betaling bovenaan
      }
      if (sorteer === "startdatum") return new Date(a.startdatum||0) - new Date(b.startdatum||0);
      return 0;
    });

  const actiefGefilterd  = gefilterd.filter(s => s.actief);
  const geslotenGefilterd = gefilterd.filter(s => !s.actief);

  return (
    <div>
      {/* Header met stats + knop */}
      <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",marginBottom:16,flexWrap:"wrap",gap:12}}>
        <div>
          <h2 style={{fontSize:20,fontWeight:800,color:C.blauw,marginBottom:3}}>{tx("💶 Huurbetalingen")}</h2>
          <p style={{fontSize:13,color:C.muted}}>
            {tx(actief.length)} {tx("openstaand ·")} {tx(gesloten.length)} {tx("afgesloten")}
            {totaalOpen > 0 && <> · <strong style={{color:C.rood}}>€{totaalOpen.toFixed(2)} {tx("open")}</strong></>}
            {afgeschrevenDitJaar > 0 && <> · <span style={{color:C.muted}}>💸 €{afgeschrevenDitJaar.toFixed(2)} {tx("afgeschreven in")} {tx(ditJaar)}</span></>}
          </p>
        </div>
        {isBackoffice && (
          <button onClick={() => setToonNieuw(!toonNieuw)}
            style={{background:toonNieuw?"white":C.blauw,color:toonNieuw?C.blauw:"white",border:`2px solid ${C.blauw}`,borderRadius:8,padding:"9px 18px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
            {toonNieuw ? tx("✕ Annuleren") : tx("+ Nieuwe schuld")}
          </button>
        )}
      </div>

      {/* Weergave: huurschulden of betaalverzoeken-overzicht */}
      <div style={{display:"flex",gap:4,marginBottom:16,borderBottom:`2px solid ${C.border}`}}>
        {[["schulden",tx("💶 Huurschulden")],["verzoeken",tx("📄 Betaalverzoeken")]].map(([v,l]) => (
          <button key={v} onClick={() => setWeergave(v)}
            style={{background:"none",border:"none",borderBottom:`3px solid ${weergave===v?C.blauw:"transparent"}`,marginBottom:-2,color:weergave===v?C.blauw:C.muted,padding:"8px 14px",fontSize:14,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
            {l}
          </button>
        ))}
      </div>

      {weergave === "verzoeken" ? (
        <BetaalverzoekenOverzicht schulden={schulden} gebruiker={gebruiker} isBackoffice={isBackoffice} showToast={showToast}
          openstaandVan={berekenOpenstaand} maakVoorSchuld={maakVoorSchuld} />
      ) : (<>
      {/* Nieuw schuld form */}
      {toonNieuw && isBackoffice && (
        <div style={{marginBottom:20}}>
          <NieuweSchuld onSubmit={async (d) => { const ok = await addSchuld(d); if (ok) setToonNieuw(false); }} showToast={showToast} />
        </div>
      )}

      {/* Rode banner als er openstaand is */}
      {totaalOpen > 0 && !toonNieuw && (
        <div style={{background:"#fef2f2",border:"1px solid #fecaca",borderRadius:10,padding:"10px 16px",marginBottom:16,display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:8}}>
          <div style={{fontWeight:700,color:"#b91c1c",fontSize:13}}>{tx("⚠️ Totaal openstaand: €")}{totaalOpen.toFixed(2)}</div>
          <div style={{fontSize:12,color:"#b91c1c"}}>{tx("Verdeeld over")} {tx(actief.length)} {tx("medewerker")}{actief.length !== 1 ? "s" : ""}</div>
        </div>
      )}

      {/* Zoekbalk + filters + sortering */}
      <div style={{display:"flex",gap:10,marginBottom:12,flexWrap:"wrap"}}>
        <input
          value={zoek} onChange={e => setZoek(e.target.value)}
          placeholder={tx("🔍 Zoek op naam...")}
          style={{flex:1,minWidth:200,background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"9px 14px",fontSize:13,outline:"none",fontFamily:"inherit"}}
        />
        <select value={sorteer} onChange={e => setSorteer(e.target.value)}
          style={{background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"9px 14px",fontSize:13,outline:"none",fontFamily:"inherit",cursor:"pointer"}}>
          <option value="openstaand">{tx("↓ Hoogst openstaand")}</option>
          <option value="laatste_betaling">{tx("⏰ Langst geen betaling")}</option>
          <option value="naam">{tx("A–Z Naam")}</option>
          <option value="startdatum">{tx("📅 Startdatum")}</option>
        </select>
      </div>
      <div style={{display:"flex",gap:4,marginBottom:16,flexWrap:"wrap"}}>
        {[["alle",txv("Alles ({0})", schulden.length)],["openstaand",txv("💶 Openstaand ({0})", actief.length)],["afgesloten",txv("✅ Afgesloten ({0})", gesloten.length)],["afgeschreven",txv("💸 Afgeschreven ({0})", afgeschreven.length)]].map(([v,l]) => (
          <button key={v} onClick={() => setFilterStatus(v)}
            style={{background:filterStatus===v?C.blauw:"white",color:filterStatus===v?"white":C.muted,border:`1.5px solid ${filterStatus===v?C.blauw:C.border}`,borderRadius:20,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit",whiteSpace:"nowrap"}}>
            {tx(l)}
          </button>
        ))}
      </div>

      {q && <div style={{fontSize:12,color:C.muted,marginBottom:10}}>{tx(gefilterd.length)} {tx("resultaten voor \"")}<strong>{tx(zoek)}</strong>"</div>}

      {gefilterd.length === 0 ? (
        <div style={{textAlign:"center",padding:"60px",color:C.muted}}>
          <div style={{fontSize:40,marginBottom:10}}>🔍</div>
          <div>{q ? txv("Geen resultaten voor \"{0}\"", zoek) : tx("Geen huurschulden gevonden 🎉")}</div>
        </div>
      ) : (
        <div style={{display:"grid",gap:16}}>
          {/* Openstaande schulden */}
          {actiefGefilterd.length > 0 && (
            <>
              {filterStatus === "alle" && (
                <div style={{display:"flex",alignItems:"center",gap:10,marginTop:4}}>
                  <span style={{fontWeight:700,fontSize:13,color:C.rood}}>{tx("💶 Openstaand (")}{tx(actiefGefilterd.length)})</span>
                  <div style={{flex:1,height:1,background:C.border}}/>
                </div>
              )}
              {actiefGefilterd.map(s => (
                <SchuldKaart key={s.id} schuld={s} isBackoffice={isBackoffice} onBetaling={addBetaling} onAfsluiten={sluitAf} onAfschrijven={schrijfAf} onOpmerking={addOpmerking} showToast={showToast} readonly={readonly} gebruiker={gebruiker} {...kaartProps(s)} />
              ))}
            </>
          )}

          {/* Afgesloten schulden */}
          {geslotenGefilterd.length > 0 && (
            <>
              {filterStatus === "alle" && (
                <div style={{display:"flex",alignItems:"center",gap:10,marginTop:8}}>
                  <span style={{fontWeight:700,fontSize:13,color:C.groen}}>{tx("✅ Afgesloten (")}{tx(geslotenGefilterd.length)})</span>
                  <div style={{flex:1,height:1,background:C.border}}/>
                </div>
              )}
              {geslotenGefilterd.map(s => (
                <SchuldKaart key={s.id} schuld={s} isBackoffice={isBackoffice} onBetaling={addBetaling} onAfsluiten={sluitAf} onOpmerking={addOpmerking} showToast={showToast} readonly={true} gebruiker={gebruiker} />
              ))}
            </>
          )}
        </div>
      )}
      </>)}
    </div>
  );
}

// ─── OMSCHRIJVING OP BETAALVERZOEK ────────────────────────────────────────────
function OmschrijvingRegel({ schuld, showToast, kanBewerken }) {
  const [bewerk, setBewerk] = useState(false);
  const [tekst, setTekst] = useState(schuld.omschrijving || "");
  const [bezig, setBezig] = useState(false);
  useEffect(() => { if (!bewerk) setTekst(schuld.omschrijving || ""); }, [schuld.omschrijving, bewerk]);
  async function bewaar() {
    setBezig(true);
    const { error } = await supabase.from("huurschulden").update({ omschrijving: tekst.trim() || null }).eq("id", schuld.id);
    setBezig(false);
    if (error) { showToast(tx("Fout bij opslaan"), "err"); return; }
    setBewerk(false); showToast(tx("✓ Omschrijving opgeslagen"));
  }
  if (bewerk) return (
    <div style={{display:"flex",gap:6,marginBottom:12,alignItems:"center",flexWrap:"wrap"}}>
      <input value={tekst} onChange={e=>setTekst(e.target.value)} maxLength={120} autoFocus placeholder={tx("bijv. Kamer 2.1, Misterstraat 160")}
        onKeyDown={e=>{ if (e.key==="Enter") bewaar(); if (e.key==="Escape") setBewerk(false); }}
        style={{flex:1,minWidth:200,border:`1.5px solid ${C.border}`,borderRadius:6,padding:"6px 10px",fontSize:13,fontFamily:"inherit"}}/>
      <button onClick={bewaar} disabled={bezig} style={{background:C.blauw,color:"white",border:"none",borderRadius:6,padding:"6px 12px",fontSize:12,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>{bezig?"⏳":tx("Opslaan")}</button>
      <button onClick={()=>setBewerk(false)} style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:6,padding:"6px 10px",fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>{tx("Annuleren")}</button>
      <div style={{width:"100%",fontSize:11,color:C.muted}}>{tx("⚠️ De medewerker ziet deze tekst op het betaalverzoek. Interne notities horen bij Opmerking.")}</div>
    </div>
  );
  if (!schuld.omschrijving && !kanBewerken) return null;
  return (
    <div style={{fontSize:12,color:C.muted,marginBottom:10,display:"flex",gap:6,alignItems:"center"}}>
      <span>📄 {tx("Op betaalverzoek:")}</span>
      {schuld.omschrijving ? <strong style={{color:C.text}}>{schuld.omschrijving}</strong> : <em>{tx("geen omschrijving")}</em>}
      {kanBewerken && <button onClick={()=>setBewerk(true)} title={tx("Omschrijving aanpassen")}
        style={{background:"none",border:"none",color:C.blauw,cursor:"pointer",fontSize:12,padding:0,textDecoration:"underline",fontFamily:"inherit"}}>{tx("aanpassen")}</button>}
    </div>
  );
}

// ─── SCHULDEN LIJST ───────────────────────────────────────────────────────────
function SchuldenLijst({ schulden, gebruiker, isBackoffice, onBetaling, onAfsluiten, onOpmerking, showToast, readonly }) {
  if (schulden.length === 0) return (
    <div style={{textAlign:"center",padding:"60px",color:C.muted}}>
      <div style={{fontSize:40,marginBottom:10}}>💶</div>
      <div>{readonly ? tx("Geen afgesloten schulden") : tx("Geen openstaande huurschulden 🎉")}</div>
    </div>
  );

  return (
    <div style={{display:"grid",gap:16}}>
      {schulden.map(s => (
        <SchuldKaart key={s.id} schuld={s} isBackoffice={isBackoffice} onBetaling={onBetaling} onAfsluiten={onAfsluiten} onOpmerking={onOpmerking} showToast={showToast} readonly={readonly} gebruiker={gebruiker} />
      ))}
    </div>
  );
}

// ─── SCHULD KAART ─────────────────────────────────────────────────────────────
function SchuldKaart({ schuld, isBackoffice, onBetaling, onAfsluiten, onAfschrijven, onOpmerking, showToast, readonly, gebruiker, taalAuto, maakVoorSchuld }) {
  const [toonStopzetten, setToonStopzetten] = useState(false);
  const [toonAfschrijven, setToonAfschrijven] = useState(false);
  const [afschrijfReden, setAfschrijfReden] = useState("");
  const [stopDatum, setStopDatum] = useState("");
  const [toonViaLoon, setToonViaLoon] = useState(false);
  const [viaLoonDatum, setViaLoonDatum] = useState("");
  const [toonBetalingen, setToonBetalingen] = useState(false);
  const [toonBetalingForm, setToonBetalingForm] = useState(false);
  const [toonExtraForm, setToonExtraForm] = useState(false);
  const [toonOpmerkingForm, setToonOpmerkingForm] = useState(false);
  const [bedrag, setBedrag] = useState("");
  const [extraBedrag, setExtraBedrag] = useState("");
  const [extraOpmerking, setExtraOpmerking] = useState("");
  const [betalingOpmerking, setBetalingOpmerking] = useState("");
  const [nieuweOpmerking, setNieuweOpmerking] = useState("");
  const [toonCollegaOpmerkingForm, setToonCollegaOpmerkingForm] = useState(false);
  const [collegaOpmerking, setCollegaOpmerking] = useState("");
  const [savingCollegaOpm, setSavingCollegaOpm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [betalingDatum, setBetalingDatum] = useState(todayISO());

  const openstaand    = berekenOpenstaand(schuld);
  const totaalBetaald = berekenTotaalBetaald(schuld);
  const totaalVerschuldigd = berekenTotaalVerschuldigd(schuld);
  const { weken, restDagen = 0, weekbedrag } = berekenVerschuldigdeWeken(schuld);
  const volgendeDatum = volgendeBetalingsDatum(schuld);
  const pct   = totaalVerschuldigd > 0 ? Math.min(100, (totaalBetaald / totaalVerschuldigd) * 100) : 0;

  async function handleBetaling() {
    if (!bedrag || isNaN(Number(bedrag)) || Number(bedrag) <= 0) { showToast(tx("Vul een geldig bedrag in"),"err"); return; }
    setSaving(true);
    await onBetaling(schuld.id, bedrag, betalingOpmerking, betalingDatum);
    setSaving(false);
    setBedrag(""); setBetalingOpmerking(""); setBetalingDatum(todayISO()); setToonBetalingForm(false);
  }

  async function handleOpmerking() {
    if (!nieuweOpmerking.trim()) return;
    setSaving(true);
    await onOpmerking(schuld.id, `[${new Date().toLocaleDateString("nl-NL")}] ${nieuweOpmerking.trim()}`);
    setSaving(false);
    setNieuweOpmerking(""); setToonOpmerkingForm(false);
  }

  const afgeschrevenBedrag = Number(schuld.afgeschreven_bedrag) || 0;
  const isAfgeschreven = afgeschrevenBedrag > 0;
  const kleur = isAfgeschreven ? C.muted : openstaand === 0 ? C.groen : openstaand > 200 ? C.rood : "#f59e0b";

  return (
    <div style={{background:"white",border:`1px solid ${C.border}`,borderLeft:`4px solid ${kleur}`,borderRadius:12,padding:20,boxShadow:"0 1px 4px rgba(27,58,107,.06)"}}>
      {/* Header */}
      <div style={{display:"flex",alignItems:"flex-start",justifyContent:"space-between",flexWrap:"wrap",gap:12,marginBottom:16}}>
        <div>
          <div style={{fontWeight:800,fontSize:17,color:C.text,marginBottom:4}}>
            {tx(schuld.naam_medewerker)}
            {schuld.einddatum && schuld.actief && openstaand > 0 && (
              <span style={{marginLeft:8,fontSize:11,fontWeight:700,background:"#fef2f2",color:"#ef4444",padding:"2px 8px",borderRadius:8,border:"1px solid #fecaca"}}>
                {tx("🛑 Gestopt — schuld loopt nog")}
              </span>
            )}
            {schuld.huur_via_loon_vanaf && (
              <span style={{marginLeft:8,fontSize:11,fontWeight:700,background:"#eff6ff",color:"#1d4ed8",padding:"2px 8px",borderRadius:8,border:"1px solid #bfdbfe"}}>
                {tx("💼 Huur via loon vanaf")} {fmtDate(schuld.huur_via_loon_vanaf)}
              </span>
            )}
            {isAfgeschreven && (
              <span style={{marginLeft:8,fontSize:11,fontWeight:700,background:"#f1f5f9",color:"#475569",padding:"2px 8px",borderRadius:8,border:"1px solid #cbd5e1"}}>
                {tx("💸 Afgeschreven — oninbaar")}
              </span>
            )}
            {schuld.actief && openstaand === 0 && totaalVerschuldigd > 0 && (
              <span style={{marginLeft:8,fontSize:11,fontWeight:700,background:"#f0fdf4",color:C.groen,padding:"2px 8px",borderRadius:8,border:"1px solid #bbf7d0"}}>
                {tx("✅ Volledig betaald — klaar om af te sluiten")}
              </span>
            )}
          </div>
          <div style={{fontSize:12,color:C.muted}}>
            {tx("Vanaf")} {fmtDate(schuld.startdatum)}
            {schuld.einddatum ? ` t/m ${fmtDate(schuld.einddatum)}` : tx(" (lopend)")}
            {" · "}{tx(weken)} {tx("week")}{weken !== 1 ? tx("en") : ""}{restDagen > 0 ? ` + ${restDagen} ${tx(restDagen === 1 ? "dag" : "dagen")}` : ""}
            {" · €"}{tx(weekbedrag)}{tx("/week")}
          </div>
          {volgendeDatum && !schuld.einddatum && (
            <div style={{fontSize:12,color:"#f59e0b",fontWeight:600,marginTop:3}}>
              {tx("📅 Volgende betaling verwacht:")} {fmtDate(volgendeDatum)} (€{tx(weekbedrag)})
            </div>
          )}
        </div>
        <div style={{textAlign:"right"}}>
          {isAfgeschreven ? (
            <>
              <div style={{fontSize:24,fontWeight:800,color:"#475569",textDecoration:"line-through"}}>€{afgeschrevenBedrag.toFixed(2)}</div>
              <div style={{fontSize:11,color:C.muted}}>{tx("afgeschreven (gemist)")}</div>
            </>
          ) : (
            <>
              <div style={{fontSize:24,fontWeight:800,color:kleur}}>€{openstaand.toFixed(2)}</div>
              <div style={{fontSize:11,color:C.muted}}>{tx("openstaand")}</div>
            </>
          )}
        </div>
      </div>

      {/* Voortgangsbalk */}
      <div style={{marginBottom:16}}>
        <div style={{display:"flex",justifyContent:"space-between",fontSize:12,color:C.muted,marginBottom:6}}>
          <span>{tx("Betaald:")} <strong style={{color:C.groen}}>€{totaalBetaald.toFixed(2)}</strong></span>
          <span>{tx("Totaal verschuldigd:")} <strong style={{color:C.rood}}>€{totaalVerschuldigd.toFixed(2)}</strong></span>
        </div>
        <div style={{background:C.bg,borderRadius:99,height:10,overflow:"hidden"}}>
          <div style={{height:"100%",width:`${pct}%`,background:C.groen,borderRadius:99,transition:"width .5s"}}/>
        </div>
        <div style={{fontSize:11,color:C.muted,marginTop:4,textAlign:"right"}}>{pct.toFixed(0)}{tx("% betaald")}</div>
      </div>

      {/* Omschrijving op betaalverzoek — zichtbaar en aan te passen door iedereen die verzoeken maakt */}
      <OmschrijvingRegel schuld={schuld} showToast={showToast} kanBewerken={!(readonly && schuld.actief === false)} />

      {/* Opmerkingen */}
      {schuld.opmerkingen && (
        <div style={{background:C.bg,borderRadius:8,padding:"10px 14px",fontSize:13,color:C.muted,marginBottom:12,whiteSpace:"pre-wrap"}}>
          💬 {tx(schuld.opmerkingen)}
        </div>
      )}

      {isAfgeschreven && (
        <div style={{background:"#f1f5f9",border:"1px solid #cbd5e1",borderRadius:8,padding:"10px 14px",fontSize:13,color:"#475569",marginBottom:12}}>
          💸 €{afgeschrevenBedrag.toFixed(2)} {tx("afgeschreven op")} {fmtDate(schuld.afgeschreven_op)}{schuld.afgeschreven_door ? txv(" door {0}", schuld.afgeschreven_door) : ""}
          {schuld.afgeschreven_reden && <> — {tx(schuld.afgeschreven_reden)}</>}
          <div style={{fontSize:11,marginTop:4}}>{tx("Niet betaald. Staat als contactmoment in Cockpit voor als deze medewerker terugkomt.")}</div>
        </div>
      )}

      {/* Betalingen toggle */}
      {(schuld.betalingen || []).length > 0 && (
        <button onClick={() => setToonBetalingen(!toonBetalingen)}
          style={{background:"none",border:"none",color:C.blauw,fontSize:13,cursor:"pointer",fontFamily:"inherit",padding:"4px 0",marginBottom:8,fontWeight:600}}>
          {toonBetalingen ? "▲" : "▼"} {tx((schuld.betalingen || []).length)} {tx("betaling")}{(schuld.betalingen || []).length !== 1 ? tx("en") : ""} {tx("bekijken")}
        </button>
      )}
      {toonBetalingen && (
        <div style={{background:C.bg,borderRadius:8,padding:12,marginBottom:12}}>
          {(schuld.betalingen || []).sort((a,b) => new Date(b.created_at) - new Date(a.created_at)).map(b => (
            <div key={b.id} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 0",borderBottom:`1px solid ${C.border}`,fontSize:13}}>
              <div>
                <span style={{fontWeight:700,color:C.groen}}>€{Number(b.bedrag).toFixed(2)}</span>
                <span style={{color:C.muted,marginLeft:10}}>{fmtDate(b.datum)}</span>
                {b.opmerking && <span style={{color:C.muted,marginLeft:10,fontStyle:"italic"}}>"{tx(b.opmerking)}"</span>}
              </div>
              <span style={{fontSize:11,color:C.muted}}>{tx("door")} {tx(b.geregistreerd_door)}</span>
            </div>
          ))}
        </div>
      )}

      {/* Betaalverzoek in factuurstijl — taal automatisch uit huurcontract, vastgelegd in overzicht */}
      {openstaand > 0 && !isAfgeschreven && schuld.actief !== false && maakVoorSchuld && (
        <BetaalverzoekKnop schuld={schuld} taalAuto={taalAuto} maakVoorSchuld={maakVoorSchuld} />
      )}

      {/* Readonly: collega mag opmerking plaatsen */}
      {readonly && (
        <div style={{marginTop:12}}>
          {toonCollegaOpmerkingForm ? (
            <div style={{background:C.bg,border:`1px solid ${C.border}`,borderRadius:10,padding:16}}>
              <label style={{fontSize:11,fontWeight:600,color:C.muted,letterSpacing:".8px",textTransform:"uppercase",marginBottom:6,display:"block"}}>{tx("Opmerking plaatsen")}</label>
              <input value={collegaOpmerking} onChange={e=>setCollegaOpmerking(e.target.value)}
                placeholder={tx("bijv. ik betaal op 15 mei de helft...")}
                style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"10px 14px",fontSize:14,outline:"none",fontFamily:"inherit",boxSizing:"border-box",marginBottom:10}}
                autoFocus/>
              <div style={{display:"flex",gap:8}}>
                <button onClick={async()=>{
                  if(!collegaOpmerking.trim()){return;}
                  setSavingCollegaOpm(true);
                  stuurMail({
                    type: "💬 Opmerking huurschuld",
                    type_icon: "💬",
                    medewerker: schuld.naam_medewerker,
                    woning: "Huurschuld",
                    kamer: "—",
                    datum: new Date().toISOString().slice(0,10),
                    ingediend_door: gebruiker?.naam || "Collega",
                    opmerkingen: collegaOpmerking.trim(),
                  });
                  setSavingCollegaOpm(false);
                  setCollegaOpmerking(""); setToonCollegaOpmerkingForm(false);
                  showToast(tx("✓ Opmerking verstuurd naar backoffice"));
                }} disabled={savingCollegaOpm}
                  style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"9px 18px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                  {savingCollegaOpm ? "⏳" : tx("✓ Verstuur naar backoffice")}
                </button>
                <button onClick={()=>setToonCollegaOpmerkingForm(false)}
                  style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"9px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx("Annuleren")}
                </button>
              </div>
            </div>
          ) : (
            <button onClick={()=>setToonCollegaOpmerkingForm(true)}
              style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"9px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
              {tx("💬 Opmerking plaatsen")}
            </button>
          )}
        </div>
      )}

      {/* Acties voor backoffice */}
      {isBackoffice && !readonly && (
        <div>
          {toonExtraForm ? (
            <div style={{background:"#fffbeb",border:"1px solid #fcd34d",borderRadius:10,padding:16,marginBottom:10}}>
              <div style={{fontWeight:700,fontSize:13,color:"#b45309",marginBottom:12}}>{tx("➕ Extra bedrag toevoegen")}</div>
              <div style={{fontSize:12,color:"#b45309",marginBottom:12}}>{tx("Voeg een extra bedrag toe aan de schuld (bijv. boete, schade of correctie). Dit verhoogt het openstaande bedrag.")}</div>
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12,marginBottom:12}}>
                <div>
                  <Label>{tx("Bedrag (€) *")}</Label>
                  <Input type="number" step="0.01" min="0.01" value={extraBedrag} onChange={e=>setExtraBedrag(e.target.value)} placeholder={tx("bijv. 60.00")} autoFocus/>
                </div>
                <div>
                  <Label>{tx("Reden *")}</Label>
                  <Input value={extraOpmerking} onChange={e=>setExtraOpmerking(e.target.value)} placeholder={tx("bijv. schade aan kamer, boete...")}/>
                </div>
              </div>
              <div style={{display:"flex",gap:8}}>
                <button onClick={async()=>{
                  if(!extraBedrag||isNaN(Number(extraBedrag))||Number(extraBedrag)<=0){showToast(tx("Vul een geldig bedrag in"),"err");return;}
                  if(!extraOpmerking.trim()){showToast(tx("Vul een reden in"),"err");return;}
                  setSaving(true);
                  await onBetaling(schuld.id, -Number(extraBedrag), "➕ Extra: "+extraOpmerking);
                  setSaving(false);
                  setExtraBedrag(""); setExtraOpmerking(""); setToonExtraForm(false);
                }} disabled={saving}
                  style={{background:"#f59e0b",color:"white",border:"none",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                  {saving ? "⏳" : tx("✓ Toevoegen aan schuld")}
                </button>
                <button onClick={()=>setToonExtraForm(false)}
                  style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"10px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx("Annuleren")}
                </button>
              </div>
            </div>
          ) : toonBetalingForm ? (
            <div style={{background:"#f0fdf4",border:"1px solid #bbf7d0",borderRadius:10,padding:16,marginBottom:10}}>
              <div style={{fontWeight:700,fontSize:13,color:C.groen,marginBottom:12}}>{tx("💶 Betaling registreren")}</div>
              <BetalingsKalender
                betalingen={schuld.betalingen || []}
                geselecteerdeDatum={betalingDatum}
                onSelecteer={setBetalingDatum}
              />
              <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12,marginBottom:12,marginTop:12}}>
                <div>
                  <Label>{tx("Bedrag (€) *")}</Label>
                  <Input type="number" step="0.01" min="0.01" value={bedrag} onChange={e=>setBedrag(e.target.value)} placeholder={tx("bijv. 130.00")} autoFocus/>
                </div>
                <div>
                  <Label>{tx("Opmerking")}</Label>
                  <Input value={betalingOpmerking} onChange={e=>setBetalingOpmerking(e.target.value)} placeholder={tx("bijv. betaalt rest volgende week")}/>
                </div>
              </div>
              <div style={{display:"flex",gap:8,alignItems:"center"}}>
                <button onClick={handleBetaling} disabled={saving}
                  style={{background:C.groen,color:"white",border:"none",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                  {saving ? "⏳" : tx("✓ Betaling opslaan")}
                </button>
                <button onClick={()=>setToonBetalingForm(false)}
                  style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"10px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx("Annuleren")}
                </button>
                <span style={{fontSize:12,color:C.muted,marginLeft:4}}>
                  {tx("Datum:")} <strong style={{color:C.blauw}}>{tx(betalingDatum)}</strong>
                </span>
              </div>
            </div>
          ) : toonAfschrijven ? (
            <div style={{background:"#f8fafc",border:"1px solid #cbd5e1",borderRadius:10,padding:16,marginBottom:10}}>
              <div style={{fontWeight:700,fontSize:13,color:"#475569",marginBottom:8}}>{tx("💸 Afschrijven — wordt niet meer betaald")}</div>
              <div style={{fontSize:12,color:"#475569",marginBottom:12,lineHeight:1.5}}>
                {tx("Er wordt")} <strong>€{berekenOpenstaand({ ...schuld, einddatum: schuld.einddatum || todayISO() }).toFixed(2)}</strong> {tx("afgeschreven")}
                {!schuld.einddatum && <> {tx("(huur stopt vandaag,")} {fmtDate(todayISO())})</>}{tx(". Dit telt")} <strong>{tx("niet")}</strong> {tx("als betaling: het bedrag blijft zichtbaar als gemiste huur. De schuld verdwijnt uit \"Openstaand\" en vanavond komt er een contactmoment in Cockpit bij")} {tx(schuld.naam_medewerker)}.
              </div>
              <Label>{tx("Reden *")}</Label>
              <div style={{marginBottom:10}}>
                <Input value={afschrijfReden} onChange={e=>setAfschrijfReden(e.target.value)} placeholder={tx("bijv. vertrokken, geen loon meer om in te houden")} autoFocus/>
              </div>
              <div style={{display:"flex",gap:8}}>
                <button onClick={async()=>{
                  if(!afschrijfReden.trim()){showToast(tx("Vul een reden in"),"err");return;}
                  setSaving(true);
                  const ok = await onAfschrijven(schuld, afschrijfReden.trim());
                  setSaving(false);
                  if (ok) { setAfschrijfReden(""); setToonAfschrijven(false); }
                }} disabled={saving}
                  style={{background:"#475569",color:"white",border:"none",borderRadius:8,padding:"10px 20px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                  {saving ? "⏳" : tx("✓ Definitief afschrijven")}
                </button>
                <button onClick={()=>setToonAfschrijven(false)}
                  style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"10px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx("Annuleren")}
                </button>
              </div>
            </div>
          ) : toonOpmerkingForm ? (
            <div style={{background:C.bg,border:`1px solid ${C.border}`,borderRadius:10,padding:16,marginBottom:10}}>
              <Label>{tx("Opmerking toevoegen")}</Label>
              <Input value={nieuweOpmerking} onChange={e=>setNieuweOpmerking(e.target.value)} placeholder={tx("bijv. Pietje betaalt op 15 mei")} autoFocus style={{marginBottom:10}}/>
              <div style={{display:"flex",gap:8}}>
                <button onClick={handleOpmerking} disabled={saving}
                  style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"9px 18px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                  {saving ? "⏳" : tx("✓ Opslaan")}
                </button>
                <button onClick={()=>setToonOpmerkingForm(false)}
                  style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"9px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx("Annuleren")}
                </button>
              </div>
            </div>
          ) : (
            <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
              <button onClick={()=>setToonBetalingForm(true)}
                style={{background:C.groen,color:"white",border:"none",borderRadius:8,padding:"9px 18px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("💶 Betaling toevoegen")}
              </button>
              <button onClick={()=>setToonExtraForm(true)}
                style={{background:"white",border:`1.5px solid #f59e0b`,color:"#b45309",borderRadius:8,padding:"9px 14px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("➕ Extra bedrag")}
              </button>
              <button onClick={()=>setToonOpmerkingForm(true)}
                style={{background:"white",border:`1.5px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"9px 14px",fontSize:13,cursor:"pointer",fontFamily:"inherit"}}>
                {tx("💬 Opmerking")}
              </button>
              {toonViaLoon && (
                <div style={{background:"#eff6ff",border:"1px solid #bfdbfe",borderRadius:10,padding:12,minWidth:280}}>
                  <div style={{fontSize:12,fontWeight:700,color:"#1d4ed8",marginBottom:8}}>{tx("💼 Huur via loon")}</div>
                  <div style={{fontSize:12,color:C.muted,marginBottom:8}}>{tx("Vanaf deze datum wordt de huur op het loon ingehouden. De opbouw stopt de dag ervoor; wat daarvoor open staat blijft open. Max vraagt deze huur niet meer uit.")}</div>
                  <WeekDatePicker value={viaLoonDatum} onChange={v=>setViaLoonDatum(v)}
                    style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text,boxSizing:"border-box",marginBottom:8}}/>
                  <div style={{display:"flex",gap:8}}>
                    <button onClick={async()=>{
                      if(!viaLoonDatum){showToast(tx("Vul een datum in"),"err");return;}
                      const d=new Date(viaLoonDatum+"T00:00:00"); d.setDate(d.getDate()-1);
                      const eind=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
                      const regel=`[${new Date().toLocaleDateString("nl-NL")}] ${gebruiker?.naam ? gebruiker.naam+": " : ""}huur vanaf ${fmtDate(viaLoonDatum)} via loon ingehouden.`;
                      const { error } = await supabase.from("huurschulden").update({
                        huur_via_loon_vanaf: viaLoonDatum,
                        einddatum: eind,
                        actief: true,
                        opmerkingen: schuld.opmerkingen ? schuld.opmerkingen+"\n"+regel : regel,
                      }).eq("id",schuld.id);
                      if(error){console.error(error);showToast(tx("Opslaan mislukt"),"err");return;}
                      showToast("✓ "+tx("Huur via loon vanaf")+" "+fmtDate(viaLoonDatum));
                      setToonViaLoon(false);
                    }} style={{background:"#1d4ed8",color:"white",border:"none",borderRadius:8,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                      {tx("✓ Opslaan")}
                    </button>
                    <button onClick={()=>setToonViaLoon(false)}
                      style={{background:"white",border:`1px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"7px 12px",fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>
                      {tx("Annuleren")}
                    </button>
                  </div>
                </div>
              )}
              {!toonViaLoon && !schuld.huur_via_loon_vanaf && (
                <button onClick={()=>{setToonViaLoon(true);setViaLoonDatum(new Date().toISOString().slice(0,10));}}
                  style={{background:"white",border:"1.5px solid #1d4ed8",color:"#1d4ed8",borderRadius:8,padding:"9px 14px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                  {tx("💼 Huur via loon")}
                </button>
              )}
              {toonStopzetten ? (
                <div style={{background:"#f0fdf4",border:"1px solid #bbf7d0",borderRadius:10,padding:12,minWidth:280}}>
                  <div style={{fontSize:12,fontWeight:700,color:C.groen,marginBottom:8}}>{tx("📅 Einddatum instellen")}</div>
                  <div style={{fontSize:12,color:C.muted,marginBottom:8}}>{tx("De huur wordt berekend t/m deze datum. Daarna stopt de opbouw.")}</div>
                  <WeekDatePicker value={stopDatum} onChange={v=>setStopDatum(v)}
                    style={{width:"100%",padding:"8px 10px",borderRadius:8,border:`1.5px solid ${C.border}`,fontSize:13,fontFamily:"inherit",background:"white",color:C.text,boxSizing:"border-box",marginBottom:8}}/>
                  <div style={{display:"flex",gap:8}}>
                    <button onClick={async()=>{
                      if(!stopDatum){showToast(tx("Vul een einddatum in"),"err");return;}
                      await supabase.from("huurschulden").update({
                        einddatum: stopDatum,
                        actief: true,
                      }).eq("id",schuld.id);
                      showToast("✓ Einddatum ingesteld — huur stopt op "+fmtDate(new Date(stopDatum))+", schuld blijft open tot volledig betaald");
                      setToonStopzetten(false);
                    }} style={{background:C.groen,color:"white",border:"none",borderRadius:8,padding:"7px 14px",fontSize:12,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                      {tx("✓ Opslaan")}
                    </button>
                    <button onClick={()=>setToonStopzetten(false)}
                      style={{background:"white",border:`1px solid ${C.border}`,color:C.muted,borderRadius:8,padding:"7px 12px",fontSize:12,cursor:"pointer",fontFamily:"inherit"}}>
                      {tx("Annuleren")}
                    </button>
                  </div>
                </div>
              ) : (
                // ─── FIX: fragment wrapper zodat twee buttons naast elkaar kunnen staan ───
                <>
                  <button onClick={()=>{setToonStopzetten(true);setStopDatum(new Date().toISOString().slice(0,10));}}
                    style={{background:"white",border:`1.5px solid ${C.oranje}`,color:C.oranje,borderRadius:8,padding:"9px 14px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                    {tx("🛑 Stopzetten")}
                  </button>
                  {openstaand > 0 && onAfschrijven && (
                    <button onClick={()=>setToonAfschrijven(true)}
                      style={{background:"white",border:"1.5px solid #64748b",color:"#475569",borderRadius:8,padding:"9px 14px",fontSize:13,fontWeight:600,cursor:"pointer",fontFamily:"inherit"}}>
                      {tx("💸 Afschrijven (oninbaar)")}
                    </button>
                  )}
                  {openstaand === 0 && (
                    <button onClick={()=>{ if(window.confirm(txv("Schuld van {0} afsluiten? Alles is betaald.", schuld.naam_medewerker))) onAfsluiten(schuld.id); }}
                      style={{background:"#f0fdf4",border:`1.5px solid ${C.groen}`,color:C.groen,borderRadius:8,padding:"9px 14px",fontSize:13,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
                      {tx("✅ Afsluiten")}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}


// ─── BETALINGS KALENDER ───────────────────────────────────────────────────────
function BetalingsKalender({ betalingen, geselecteerdeDatum, onSelecteer }) {
  const nu = new Date();
  const initDatum = geselecteerdeDatum ? new Date(geselecteerdeDatum) : nu;
  const [huidigJaar, setHuidigJaar] = useState(initDatum.getFullYear());
  const [huidigMaand, setHuidigMaand] = useState(initDatum.getMonth()); // 0-based
  const [tooltip, setTooltip] = useState(null);

  const maandNamen = ["Januari","Februari","Maart","April","Mei","Juni","Juli","Augustus","September","Oktober","November","December"];

  // Maak een map: "YYYY-MM-DD" -> betalingen[]
  const betalingMap = {};
  (betalingen || []).filter(b => Number(b.bedrag) > 0).forEach(b => {
    const key = b.datum ? b.datum.slice(0,10) : null;
    if (!key) return;
    if (!betalingMap[key]) betalingMap[key] = [];
    betalingMap[key].push(b);
  });

  // Bereken dagen van de maand
  const eersteDag = new Date(huidigJaar, huidigMaand, 1);
  const aantalDagen = new Date(huidigJaar, huidigMaand + 1, 0).getDate();
  // Maandag = 0, ..., Zondag = 6
  let startDag = eersteDag.getDay() - 1;
  if (startDag < 0) startDag = 6;

  function dagISO(dag) {
    const m = String(huidigMaand + 1).padStart(2,"0");
    const d = String(dag).padStart(2,"0");
    return `${huidigJaar}-${m}-${d}`;
  }

  function vorigeM() {
    if (huidigMaand === 0) { setHuidigMaand(11); setHuidigJaar(y => y-1); }
    else setHuidigMaand(m => m-1);
  }
  function volgendeM() {
    if (huidigMaand === 11) { setHuidigMaand(0); setHuidigJaar(y => y+1); }
    else setHuidigMaand(m => m+1);
  }

  const vandaag = new Date().toISOString().slice(0,10);
  const cellen = [];
  for (let i = 0; i < startDag; i++) cellen.push(null);
  for (let d = 1; d <= aantalDagen; d++) cellen.push(d);

  return (
    <div style={{background:"white",border:`1px solid ${C.border}`,borderRadius:10,padding:14,marginBottom:4}}>
      {/* Navigatie */}
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:10}}>
        <button onClick={vorigeM} style={{background:"none",border:"none",cursor:"pointer",fontSize:16,color:C.muted,padding:"2px 8px"}}>‹</button>
        <span style={{fontWeight:700,fontSize:13,color:C.blauw}}>{tx(maandNamen[huidigMaand])} {tx(huidigJaar)}</span>
        <button onClick={volgendeM} style={{background:"none",border:"none",cursor:"pointer",fontSize:16,color:C.muted,padding:"2px 8px"}}>›</button>
      </div>

      {/* Dagnamen */}
      <div style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)",gap:2,marginBottom:4}}>
        {["Ma","Di","Wo","Do","Vr","Za","Zo"].map(d => (
          <div key={d} style={{textAlign:"center",fontSize:10,fontWeight:700,color:C.muted,padding:"2px 0"}}>{tx(d)}</div>
        ))}
      </div>

      {/* Dagen grid */}
      <div style={{display:"grid",gridTemplateColumns:"repeat(7,1fr)",gap:2}}>
        {cellen.map((dag, i) => {
          if (!dag) return <div key={"e"+i}/>;
          const iso = dagISO(dag);
          const heeftBetaling = !!betalingMap[iso];
          const isGeselecteerd = iso === geselecteerdeDatum;
          const isVandaag = iso === vandaag;
          const bets = betalingMap[iso] || [];

          return (
            <div key={iso} style={{position:"relative"}}
              onMouseEnter={() => heeftBetaling && setTooltip({iso, bets})}
              onMouseLeave={() => setTooltip(null)}>
              <div onClick={() => onSelecteer(iso)}
                style={{
                  textAlign:"center", borderRadius:7, padding:"5px 2px", fontSize:12, fontWeight:isGeselecteerd||isVandaag?700:400,
                  cursor:"pointer", userSelect:"none", transition:"all .15s",
                  background: heeftBetaling ? "#dcfce7" : isGeselecteerd ? C.blauw+"15" : "white",
                  border: isGeselecteerd ? `2px solid ${C.blauw}` : heeftBetaling ? `1.5px solid ${C.groen}` : `1px solid ${C.border}`,
                  color: heeftBetaling ? C.groenDark : isGeselecteerd ? C.blauw : C.text,
                }}>
                {tx(dag)}
                {isVandaag && <div style={{width:4,height:4,borderRadius:"50%",background:C.blauw,margin:"1px auto 0"}}/>}
                {heeftBetaling && <div style={{fontSize:8,color:C.groenDark,fontWeight:700}}>✓</div>}
              </div>
              {/* Tooltip */}
              {tooltip?.iso === iso && (
                <div style={{position:"absolute",bottom:"110%",left:"50%",transform:"translateX(-50%)",background:C.blauwDark,color:"white",borderRadius:8,padding:"6px 10px",fontSize:11,whiteSpace:"nowrap",zIndex:99,boxShadow:"0 4px 12px rgba(0,0,0,.2)",pointerEvents:"none"}}>
                  {bets.map((b,bi) => (
                    <div key={bi}>💶 €{Number(b.bedrag).toFixed(2)} — {tx(b.geregistreerd_door)}</div>
                  ))}
                  <div style={{position:"absolute",bottom:-5,left:"50%",width:10,height:10,background:C.blauwDark,borderRadius:2,transform:"translateX(-50%) rotate(45deg)"}}/>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Legenda */}
      <div style={{display:"flex",gap:14,marginTop:10,fontSize:11,color:C.muted}}>
        <span style={{display:"flex",alignItems:"center",gap:4}}>
          <span style={{width:12,height:12,borderRadius:3,background:"#dcfce7",border:`1px solid ${C.groen}`,display:"inline-block"}}/>
          {tx("Al verwerkt")}
        </span>
        <span style={{display:"flex",alignItems:"center",gap:4}}>
          <span style={{width:12,height:12,borderRadius:3,background:"white",border:`2px solid ${C.blauw}`,display:"inline-block"}}/>
          {tx("Geselecteerd")}
        </span>
      </div>
    </div>
  );
}

// ─── NIEUWE SCHULD FORMULIER ──────────────────────────────────────────────────
function NieuweSchuld({ onSubmit, showToast }) {
  const [naam, setNaam]           = useState("");
  const [startdatum, setStart]    = useState(todayISO());
  const [einddatum, setEind]      = useState("");
  const [opmerkingen, setOpm]     = useState("");
  const [omschrijving, setOmschr] = useState("");
  const [beginsaldo, setBeginsaldo] = useState("");
  const [tariefType, setTariefType] = useState("standaard");
  const [tariefBedrag, setTariefBedrag] = useState("");
  const [saving, setSaving]       = useState(false);
  const [submitted, setSubmitted] = useState(false);

  async function handleSubmit() {
    const naamFout = naamProbleem(naam);
    if (naamFout)          { showToast(naamFout,"err"); return; }
    if (!startdatum)       { showToast(tx("Vul een startdatum in"),"err"); return; }
    setSaving(true);
    const ok = await onSubmit({ naam_medewerker: normaliseerNaam(naam), startdatum, einddatum, opmerkingen, omschrijving, beginsaldo: beginsaldo ? Number(beginsaldo) : 0, tarief_bedrag: tariefType==="handmatig" && tariefBedrag ? Number(tariefBedrag) : null });
    setSaving(false);
    if (ok) { vernieuwMedewerkerNamen(); setNaam(""); setStart(todayISO()); setEind(""); setOpm(""); setOmschr(""); setSubmitted(true); setTimeout(()=>setSubmitted(false),2000); }
  }

  if (submitted) return (
    <div style={{textAlign:"center",padding:"60px",color:C.groen}}>
      <div style={{fontSize:40,marginBottom:10}}>✅</div>
      <div style={{fontWeight:700,fontSize:16}}>{tx("Huurschuld aangemaakt!")}</div>
    </div>
  );

  return (
    <div style={{maxWidth:600}}>
      <h3 style={{fontSize:16,fontWeight:800,color:C.blauw,marginBottom:20}}>{tx("Nieuwe huurschuld aanmaken")}</h3>
      <div style={{background:"#fef3c7",border:"1px solid #fcd34d",borderRadius:10,padding:"12px 16px",marginBottom:20,fontSize:13,color:"#b45309"}}>
        {tx("ℹ️ Elke maandag op of na de startdatum wordt automatisch het weekbedrag bijgeteld. Standaard €140 per week, vooraf te betalen.")}
      </div>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:16,marginBottom:16}}>
        <div style={{gridColumn:"1/-1"}}>
          <Label>{tx("Naam medewerker *")}</Label>
          <MedewerkerKiezer value={naam} onChange={setNaam} placeholder={tx("Voor- en achternaam (typ om te zoeken)")}/>
        </div>
        <div>
          <Label>{tx("Startdatum (eerste dag niet werken) *")}</Label>
          <WeekDatePicker value={startdatum} onChange={v=>setStart(v)}
            style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"10px 14px",fontSize:14,outline:"none",fontFamily:"inherit",boxSizing:"border-box"}}/>
        </div>
        <div>
          <Label>{tx("Einddatum (indien bekend)")}</Label>
          <WeekDatePicker value={einddatum} onChange={v=>setEind(v)}
            style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"10px 14px",fontSize:14,outline:"none",fontFamily:"inherit",boxSizing:"border-box"}}/>
          <div style={{fontSize:11,color:C.muted,marginTop:4}}>{tx("Leeg = teller loopt nog")}</div>
        </div>
        <div style={{gridColumn:"1/-1"}}>
          <Label>{tx("Weekbedrag")}</Label>
          <div style={{display:"flex",gap:10,marginBottom:12}}>
            {[["standaard","€140 per week (standaard)"],["handmatig","Afwijkend weekbedrag"]].map(([v,l])=>(
              <div key={v} onClick={()=>setTariefType(v)}
                style={{flex:1,border:`2px solid ${tariefType===v?C.blauw:C.border}`,borderRadius:10,padding:"14px 16px",cursor:"pointer",background:tariefType===v?C.blauw+"10":"white",textAlign:"center"}}>
                <div style={{fontWeight:700,fontSize:13,color:tariefType===v?C.blauw:C.muted}}>{tx(l)}</div>
                {v==="standaard" && <div style={{fontSize:11,color:C.muted,marginTop:4}}>{tx("Elke maandag €140")}</div>}
              </div>
            ))}
          </div>
          {tariefType==="handmatig" && (
            <div style={{background:"#fffbeb",border:"1px solid #fcd34d",borderRadius:10,padding:14}}>
              <Label>{tx("Weekbedrag (€)")}</Label>
              <Input type="number" step="0.01" min="1" value={tariefBedrag} onChange={e=>setTariefBedrag(e.target.value)} placeholder={tx("bijv. 70")}/>
              <div style={{fontSize:11,color:C.muted,marginTop:6}}>{tx("Dit bedrag wordt elke maandag bijgeteld")}</div>
            </div>
          )}
        </div>
        <div>
          <Label>{tx("Beginsaldo (€) — bestaande achterstand")}</Label>
          <Input type="number" step="0.01" min="0" value={beginsaldo} onChange={e=>setBeginsaldo(e.target.value)} placeholder={tx("bijv. 200.00 — laat leeg als er geen achterstand is")}/>
          <div style={{fontSize:11,color:C.muted,marginTop:4}}>{tx("Dit bedrag wordt direct bovenop de dagelijkse teller gezet")}</div>
        </div>
        <div style={{gridColumn:"1/-1"}}>
          <Label>{tx("Omschrijving op betaalverzoek")}</Label>
          <Input value={omschrijving} onChange={e=>setOmschr(e.target.value)} maxLength={120} placeholder={tx("bijv. Kamer 2.1, Misterstraat 160")}/>
          <div style={{fontSize:11,color:C.muted,marginTop:4}}>{tx("⚠️ De medewerker ziet deze tekst op het betaalverzoek. Interne notities horen bij Opmerking.")}</div>
        </div>
        <div style={{gridColumn:"1/-1"}}>
          <Label>{tx("Opmerking (intern)")}</Label>
          <textarea value={opmerkingen} onChange={e=>setOpm(e.target.value)} placeholder={tx("bijv. ziek gemeld, verwacht terug 15 mei...")}
            style={{width:"100%",background:"white",border:`1.5px solid ${C.border}`,borderRadius:8,color:C.text,padding:"10px 14px",fontSize:14,outline:"none",fontFamily:"inherit",resize:"vertical",boxSizing:"border-box"}} rows={3}/>
        </div>
      </div>
      <button onClick={handleSubmit} disabled={saving}
        style={{background:C.blauw,color:"white",border:"none",borderRadius:8,padding:"12px 28px",fontSize:14,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>
        {saving ? tx("⏳ Opslaan...") : tx("✓ Huurschuld aanmaken")}
      </button>
    </div>
  );
}


// ─── HUUR BETALING INLINE ───────────────────────────────────────────────────
// Compact betaalformulier voor op de medewerkerpagina
export function HuurBetalingInline({ schuldId, onOpgeslagen }) {
  const [toon, setToon] = useState(false);
  const [bedrag, setBedrag] = useState("");
  const [datum, setDatum] = useState(todayISO());
  const [opmerking, setOpmerking] = useState("");
  const [bezig, setBezig] = useState(false);

  if (!toon) return (
    <button
      onClick={() => setToon(true)}
      style={{ marginTop: 6, padding: "4px 10px", borderRadius: 6, border: "1px solid #3b82f6", background: "white", color: "#3b82f6", fontSize: 11, cursor: "pointer", fontFamily: "inherit" }}
    >
      {tx("+ Betaling registreren")}
    </button>
  );

  async function opslaan() {
    if (!bedrag || isNaN(Number(bedrag))) return;
    setBezig(true);
    const { error } = await supabase.from("huurbetalingen").insert([{
      schuld_id: schuldId,
      bedrag: Number(bedrag),
      datum: datum || todayISO(),
      opmerking: opmerking || null,
    }]);
    setBezig(false);
    if (error) { alert("Fout: " + error.message); return; }
    setBedrag(""); setOpmerking(""); setDatum(todayISO()); setToon(false);
    if (onOpgeslagen) onOpgeslagen();
  }

  return (
    <div style={{ marginTop: 8, padding: 10, background: "#f0f9ff", borderRadius: 8, border: "1px solid #bae6fd" }}>
      <div style={{ fontWeight: 600, fontSize: 11, color: "#0369a1", marginBottom: 6 }}>{tx("BETALING REGISTREREN")}</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
        <div>
          <div style={{ fontSize: 10, color: "#64748b", marginBottom: 2 }}>{tx("Bedrag (€)")}</div>
          <input type="number" min="0" step="0.01" value={bedrag} onChange={e => setBedrag(e.target.value)}
            style={{ width: 80, padding: "4px 6px", border: "1px solid #cbd5e1", borderRadius: 4, fontSize: 12 }} />
        </div>
        <div>
          <div style={{ fontSize: 10, color: "#64748b", marginBottom: 2 }}>{tx("Datum")}</div>
          <WeekDatePicker value={datum} onChange={v => setDatum(v)}
            style={{ padding: "4px 6px", border: "1px solid #cbd5e1", borderRadius: 4, fontSize: 12 }} />
        </div>
        <div style={{ flex: 1, minWidth: 120 }}>
          <div style={{ fontSize: 10, color: "#64748b", marginBottom: 2 }}>{tx("Opmerking")}</div>
          <input type="text" value={opmerking} onChange={e => setOpmerking(e.target.value)} placeholder={tx("Optioneel")}
            style={{ width: "100%", padding: "4px 6px", border: "1px solid #cbd5e1", borderRadius: 4, fontSize: 12 }} />
        </div>
        <button onClick={opslaan} disabled={bezig}
          style={{ padding: "5px 12px", borderRadius: 6, border: "none", background: "#3b82f6", color: "white", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>
          {bezig ? "..." : tx("✓ Opslaan")}
        </button>
        <button onClick={() => setToon(false)}
          style={{ padding: "5px 10px", borderRadius: 6, border: "1px solid #e5e7eb", background: "white", color: "#64748b", fontSize: 12, cursor: "pointer", fontFamily: "inherit" }}>
          {tx("Annuleer")}
        </button>
      </div>
    </div>
  );
}
