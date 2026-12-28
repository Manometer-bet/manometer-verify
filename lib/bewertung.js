"use strict";
// lib/netz/bewertung.js — einen Vorschlag gegen den Markt beim Empfang bewerten, Schlusskurs (CLV) und Ergebnis (29.10.2026).
// Regeln (stehen so auch in der Methode der Scorecard):
//  • Gilt der Empfangszeitpunkt. Fair = Pinnacle ohne Marge aus dem Schnappschuss, bester ausführbarer Preis = höchste
//    Quote eines NETZ-Buchs (dort kann das Netzwerk setzen) für genau diesen Ausgang.
//  • Ausführbar = gültig (Vertrag v1, nicht abgelaufen, vor Anstoß), nicht zu alt (maxAgeMs der Quelle), Spiel gefunden,
//    Markt bewertbar, Netz-Buch-Preis vorhanden und ≥ minOdds der Quelle. Gründe in der Sprache der feed-docs.
//  • Nachgerechnetes EV (wie feed-docs): bester ausführbarer Preis ÷ fairOdds der Quelle − 1. Behauptet: p.ev.
//  • Board-Kante: bester Preis ÷ Pinnacle-Fair − 1. Ab 2 % stand die Kante schon auf dem Board (= nicht einzigartig).
//  • CLV = bester ausführbarer Preis beim Empfang ÷ Schlusskurs ohne Marge − 1. CS2 ohne Pinnacle (31.10.2026): Schlusskurs = letzte Sportmarket-Linie ohne Marge vor Anstoß, am Eintrag steht fs "smk".
//  • Ergebnis aus dem Endstand (Periode 0) des Pinnacle-Ereignisses; Papier-Einsatz 1 Einheit.
//  • 1. Halbzeit (16.12.2026): scope "h1" beim Fußball-1X2. Die Auswahl trägt per "h1", Preise und Fair kommen aus zeile.h1, der Schlusskurs aus schluss.h1,
//    das Ergebnis ist der Halbzeitstand (referee.js). Ohne scope bleibt alles wie vorher: Die Auswahl hat dann kein per.
//  • Live (p.live, 30.10.2026): Klartext, nur Sieger-Märkte (Handicaps laufen je Buch auf dem Restspiel oder dem ganzen Spiel), Netz-Preise höchstens 60 s alt, kein CLV: Im Spiel gibt es keinen Schlusskurs.
//    Fair beim Eingang (31.10.2026): Pinnacle live, sonst SMK ohne Marge, sonst keine. Gemessen wird die Kante beim Eingang (boardEdgePct), Quelle und Alter stehen am Eintrag.
// REIN; byte-gleich in netz-verify/lib/ (das Prüfprogramm rechnet CLV und Ergebnis damit nach).

// Bücher, auf denen das Netzwerk setzen kann (Bet-Engine-Adapter + eigenes Orbit-Konto). Referenzen (Sportmarket/Molly,
// Betfair-Ableitung, Pinnacle) und reine Lese-Bücher zählen nicht als ausführbar.
const NETZ_BUECHER = ["efbet", "elabet", "fonbet", "fonbetgr", "interwetten", "mystake", "jackbit", "pamestoixima", "stoiximan", "superbet", "trustdice", "orbitxch"];
const KANTE_SCHON_DA = 0.02;
const LIVE_FRISCH_MS = 60000;

function flipSeite(s) { return s === "home" ? "away" : s === "away" ? "home" : s; }
function n(x) { if (x == null) return null; const v = Number(x); return isFinite(v) ? v : null; }

// 16.12.2026: Feeds mit Sieger-Markt (ml) der 1. Halbzeit (feed-core.js scopes h1).
const H1_ML = { basket: true, amfootball: true };
// Welcher Markt / welche Seite / welche Linie aus Sicht der BOARD-Zeile. null = (noch) nicht bewertbar.
function auswahl(p, swapped) {
  const mkt = p && p.mkt, sel = p && p.sel;
  if (p && p.live === true && mkt !== "1x2" && mkt !== "ml") return null;
  if (mkt === "1x2") {
    let s = sel; if (swapped && (s === "1" || s === "2")) s = s === "1" ? "2" : "1"; if (["1", "X", "2"].indexOf(s) < 0) return null;
    return p.scope === "h1" && p.sport === "fb" ? { markt: "1x2", per: "h1", seite: s } : { markt: "1x2", seite: s };
  }
  if (mkt === "ml" && p.sport !== "cs2" || (mkt === "ml" && p.sport === "cs2" && (p.scope || "match") === "match")) {
    let s = sel === "home" ? "1" : sel === "away" ? "2" : null; if (!s) return null;
    if (swapped) s = s === "1" ? "2" : "1";
    // 16.12.2026: Basketball und Am. Football auch die 1. Halbzeit (Pinnacle Periode 1, 2-Weg). Ein anderer Abschnitt ist hier nicht bewertbar (nie still das ganze Spiel).
    const sc = p.scope || "match";
    if (sc === "h1" && H1_ML[p.sport]) return { markt: "1x2", per: "h1", seite: s };
    if (sc !== "match" && p.sport !== "cs2") return null;
    return { markt: "1x2", seite: s };
  }
  if ((mkt === "ah" && p.sport === "fb") || (mkt === "spread" && p.sport === "basket")) {
    const L = n(p.line); if (L == null || (sel !== "home" && sel !== "away")) return null;
    return { markt: "ah", seite: swapped ? flipSeite(sel) : sel, linie: swapped ? -L : L };
  }
  if (mkt === "total" && (p.sport === "fb" || p.sport === "basket")) {
    const L = n(p.line); if (L == null || (sel !== "over" && sel !== "under")) return null;
    return { markt: "tot", seite: sel, linie: L };
  }
  return null;
}
// Schnappschuss-Zeile (Gestalt s. schnappschuss.js): b = [[buch, q1, qX, q2, ts]], f = [f1, fX, f2],
// ah/tot = [[Linie, fairA, fairB, [[buch, a, b]]]].
const IX = { "1": 0, X: 1, "2": 2 };
function linie(lad, L) { if (!Array.isArray(lad)) return null; for (const e of lad) if (Math.abs(Number(e[0]) - L) < 1e-9) return e; return null; }

// Fair + Quoten je Buch für die Auswahl aus einer Schnappschuss-Zeile.
function preise(zeile, a, opt) {
  if (!zeile || !a) return { fair: null, buecher: {} };
  const buecher = {}, frischAb = opt && opt.frischAb;
  if (a.markt === "1x2") {
    const i = IX[a.seite], q = a.per === "h1" ? zeile.h1 : zeile;   // 1. Halbzeit: eigener Block der Zeile, ohne ihn kein Preis
    if (!q) return { fair: null, buecher };
    for (const e of q.b || []) { if (frischAb && !(n(e[4]) >= frischAb)) continue; const v = n(e[1 + i]); if (v > 1) buecher[e[0]] = v; }
    return { fair: n(q.f && q.f[i]), buecher };
  }
  const e = linie(a.markt === "ah" ? zeile.ah : zeile.tot, a.linie);
  if (!e) return { fair: null, buecher };
  const i = (a.seite === "home" || a.seite === "over") ? 0 : 1;
  for (const x of e[3] || []) { const v = n(x[1 + i]); if (v > 1) buecher[x[0]] = v; }
  return { fair: n(e[1 + i]), buecher };
}
function bestesNetzBuch(buecher) {
  let best = null;
  for (const bk of NETZ_BUECHER) { const v = buecher[bk]; if (v > 1 && (!best || v > best.odds)) best = { book: bk, odds: v }; }
  return best;
}

// Bewertung beim Empfang. ctx = { receivedTs, valid:{ok,errors}, maxAgeMs, treffer:{index,swapped,grund}, zeile }
function beiEmpfang(p, ctx) {
  const out = { executable: false, reason: null, fairAtReceipt: null, best: null, evRealPct: null, evClaimedPct: n(p && p.ev),
    boardEdgePct: null, unique: null, leadMs: null, kickoff: null, auswahl: null, bestAll: null };
  const ei = (p && p.eventIdentity) || {};
  out.kickoff = (ctx.zeile && ctx.zeile.ko) || n(ei.startsTs);
  if (out.kickoff) out.leadMs = out.kickoff - ctx.receivedTs;
  if (!ctx.valid || !ctx.valid.ok) {
    const e = (ctx.valid && ctx.valid.errors) || ["invalid"];
    const t = e.join("; ");
    out.reason = /^expired/.test(t) ? "expired" : /kickoff gate|already started/.test(t) ? "event already started" : "invalid proposal: " + t.slice(0, 200);
    return out;
  }
  // Markt beim Empfang IMMER festhalten, wenn das Spiel gefunden ist (auch bei „stale"/„line moved") — das sind Fakten.
  const a = ctx.zeile ? auswahl(p, !!(ctx.treffer && ctx.treffer.swapped)) : null;
  out.auswahl = a;
  let best = null;
  if (a) {
    const pr = preise(ctx.zeile, a, p && p.live === true ? { frischAb: ctx.receivedTs - LIVE_FRISCH_MS } : null);
    out.fairAtReceipt = pr.fair;
    const fq = a.per === "h1" ? (ctx.zeile.h1 || {}) : ctx.zeile;   // Quelle und Alter der Fair, die hier gilt
    if (p && p.live === true && pr.fair) { out.fairSrc = fq.fs || null; if (fq.fa != null) out.fairAlterS = fq.fa; }
    best = bestesNetzBuch(pr.buecher);
    out.best = best;
    const alle = Object.keys(pr.buecher).map((bk) => ({ book: bk, odds: pr.buecher[bk] })).sort((x, y) => y.odds - x.odds);
    out.bestAll = alle[0] || null;
    if (best && pr.fair > 1) { out.boardEdgePct = Math.round((best.odds / pr.fair - 1) * 10000) / 100; out.unique = (best.odds / pr.fair - 1) < KANTE_SCHON_DA; }
  }
  const alter = ctx.receivedTs - (n(p.tsCreated) || ctx.receivedTs);
  if (ctx.maxAgeMs && alter > ctx.maxAgeMs) { out.reason = "stale signal"; return out; }
  if (!ctx.zeile) { out.reason = "no executable book odds / no match"; out.matchNote = ctx.treffer && ctx.treffer.grund || null; return out; }
  if (!a) { out.reason = "market not scored yet"; return out; }
  if (!best) { out.reason = "no executable book odds / no match"; return out; }
  if (best.odds < (n(p.minOdds) || 0)) { out.reason = "line moved below originator minOdds"; return out; }
  out.executable = true;
  if (n(p.fairOdds) > 1) out.evRealPct = Math.round((best.odds / Number(p.fairOdds) - 1) * 10000) / 100;
  return out;
}

// 31.10.2026: Ohne Pinnacle-Nummer richtet sich eine Zeile nach dem ersten Buch, das sie führt. Fällt es weg, kann sie bis zum Anstoß die Seiten tauschen: Der Schlusskurs steht dann gedreht zur Zeile beim Empfang,
// und der CLV träfe die andere Mannschaft. Erkannt an den Namen, die beide Einträge tragen; dreht nur, wenn über Kreuz einer passt und geradeaus keiner.
function namenKern(s) { return String(s == null ? "" : s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, ""); }
function schlussGedreht(schluss, zeile) {
  if (!schluss || !zeile) return false;
  const sh = namenKern(schluss.h), sa = namenKern(schluss.a), zh = namenKern(zeile.h), za = namenKern(zeile.a);
  if (!sh || !sa || !zh || !za || sh === zh || sa === za) return false;
  return sh === za || sa === zh;
}
// Schlusskurs ohne Marge für die Auswahl aus einem Schluss-Eintrag ({ f, ah:[[L, a, b]], tot:[[L, o, u]] }). zeile = Schnappschuss-Zeile beim Empfang, auf die sich die Auswahl bezieht.
// 25.12.2026: Pinnacle führt Handball ohne Remis, die Bücher als 1X2. Die Fair beim Empfang ist schon umgerechnet (drop-agenten.js): Was ihr zu 100 % fehlt, ist der Remis-Anteil.
// Mit demselben Anteil wird der Schlusskurs umgerechnet. Vorher stand eine 1X2-Quote gegen einen Schlusskurs ohne Remis, der CLV war um den Remis-Anteil zu hoch.
// Trägt der Schlusskurs das Remis schon (Summe unter 97 %), bleibt er, wie er ist. Ohne Remis-Anteil beim Empfang: kein CLV.
function handballSchluss(f, seite, zeile) {
  const s1 = n(f && f[0]), s2 = n(f && f[2]), w = n(f && f[IX[seite]]); if (!(w > 1)) return null;
  if (n(f[1]) > 1 || (s1 > 1 && s2 > 1 && 1 / s1 + 1 / s2 < 0.97)) return w;
  const z = zeile && zeile.f, z1 = n(z && z[0]), z2 = n(z && z[2]); if (!(z1 > 1) || !(z2 > 1)) return null;
  const px = 1 - 1 / z1 - 1 / z2; if (!(px > 0.03 && px < 0.3)) return null;
  return Math.round(w / (1 - px) * 1000) / 1000;
}
function schlussFair(schluss, a, zeile) {
  if (!schluss || !a) return null;
  const dreh = schlussGedreht(schluss, zeile);
  if (a.markt === "1x2" && a.per !== "h1" && zeile && zeile.s === "handball") return handballSchluss(schluss.f, dreh ? (a.seite === "1" ? "2" : a.seite === "2" ? "1" : a.seite) : a.seite, zeile);
  if (a.markt === "1x2") { const f = a.per === "h1" ? schluss.h1 : schluss.f; return n(f && f[IX[dreh ? (a.seite === "1" ? "2" : a.seite === "2" ? "1" : a.seite) : a.seite]]); }
  const istAh = a.markt === "ah", d = dreh && istAh;
  const e = linie(istAh ? schluss.ah : schluss.tot, d ? -a.linie : a.linie);
  const vorn = a.seite === "home" || a.seite === "over";
  return e ? n(e[(d ? !vorn : vorn) ? 1 : 2]) : null;
}
function clvPct(odds, schlussFairQuote) { const o = n(odds), c = n(schlussFairQuote); if (!(o > 1) || !(c > 1)) return null; return Math.round((o / c - 1) * 10000) / 100; }

// 28.12.2026: Ein Ergebnis steht je Pinnacle-Nummer nur einmal, die Zeilen dazu nennen Heim und Gast aber manchmal andersherum (andere Buchreihenfolge, US-Spiele auf neutralem Platz).
// Der Stand wurde trotzdem unverändert dagegen gerechnet, WIN und LOSS standen dann falsch herum. Jetzt wird der Stand je Zeile an den Namen ausgerichtet.
// Welche Mannschaft zu h gehört, sagt der Eintrag selbst (roh: Namen und Stand der Quelle). Gedreht wird nur bei klarem Befund: über Kreuz passt es, geradeaus nicht. Im Zweifel bleibt der Stand, wie er ist.
function namenWorte(s) { return [...new Set(String(s == null ? "" : s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/['’`]/g, "").split(/[^a-z0-9]+/).filter((w) => w.length >= 3))]; }
function zweiteMannschaft(s) { return /(^|[\s(])(ii|iii|b)([\s)]|$)/i.test(String(s == null ? "" : s).trim()); }
// Nähe zweier Teamnamen: wert 0 bis 1 (Anteil gemeinsamer Worte), drin = der kürzere Name steckt ganz im längeren. Erste gegen zweite Mannschaft: nie nah.
function namenNaehe(x, y) {
  const kx = namenKern(x), ky = namenKern(y); if (!kx || !ky) return { wert: 0, drin: false };
  if (kx === ky) return { wert: 1, drin: true };
  const X = namenWorte(x), Y = namenWorte(y); if (!X.length || !Y.length || zweiteMannschaft(x) !== zweiteMannschaft(y)) return { wert: 0, drin: false };
  const g = X.filter((v) => Y.some((w) => v === w || (v.length >= 6 && w.length >= 6 && v.slice(0, 6) === w.slice(0, 6)))).length;
  return { wert: 2 * g / (X.length + Y.length), drin: g > 0 && g >= Math.min(X.length, Y.length) };
}
function ergebnisGedreht(erg, zeile) {
  const r = erg && erg.roh; if (!r || !zeile || erg.void) return false;
  const tausch = r.t1 != null && r.t2 != null && erg.h !== r.t1 && erg.h === r.t2 && erg.g === r.t1, heim = tausch ? r.away : r.home, gast = tausch ? r.home : r.away;   // heim = Mannschaft, zu der erg.h gehört
  const hh = namenNaehe(zeile.h, heim), aa = namenNaehe(zeile.a, gast), ha = namenNaehe(zeile.h, gast), ah = namenNaehe(zeile.a, heim), gerade = hh.wert + aa.wert, kreuz = ha.wert + ah.wert;
  if (gerade > 0) return kreuz >= 1.5 && kreuz > gerade + 0.25;                                     // „Iowa State – Iowa“ gegen „Iowa – Iowa State“
  if (ha.wert > 0 && ah.wert > 0) return ha.drin || ah.drin || zeile.s === "tennis";                 // Tennis-Doppel: die Quelle nennt je Paar nur einen Nachnamen
  return ha.wert === 1 || ah.wert === 1;
}
// Endstand aus Sicht der Zeile: { h: Heim der Zeile, g: Gast der Zeile, gedreht }.
function standFuer(erg, zeile) { if (!erg) return null; const d = ergebnisGedreht(erg, zeile); return d ? { h: erg.g, g: erg.h, gedreht: true } : { h: erg.h, g: erg.g, gedreht: false }; }

// Ergebnis aus Endstand (Sicht der Board-Zeile: heim = zeile.h). Viertel-Linien werden geteilt.
function halbe(d) { return d > 0 ? 1 : d < 0 ? -1 : 0; }
function kombi(x, y) {
  const s = x + y;
  if (s === 2) return "WIN"; if (s === -2) return "LOSS"; if (s === 0 && x === 0) return "PUSH";
  if (s === 1) return "HALF_WIN"; if (s === -1) return "HALF_LOSS"; return "PUSH";
}
function linienErgebnis(diffOhne, L) {   // diffOhne = Vorsprung der gewählten Seite ohne Linie; L = Linie dieser Seite
  const q = Math.round(L * 4);
  if (Math.abs(q % 2) === 1) return kombi(halbe(diffOhne + (L - 0.25)), halbe(diffOhne + (L + 0.25)));
  const d = diffOhne + L; return d > 0 ? "WIN" : d < 0 ? "LOSS" : "PUSH";
}
// sportZeile = "soccer" | "basketball" …; zweiWege = Sieger-Markt ohne Remis (ml).
function ergebnis(a, heim, gast, opt) {
  const h = n(heim), g = n(gast); if (h == null || g == null || !a) return null;
  const sport = (opt && opt.sport) || "soccer", zweiWege = !!(opt && opt.zweiWege);
  // 01.11.2026: Die Sperre auf Fußball und Basketball ist weg. Gemessen: POD nennt in Periode 0 bei Tennis und Volleyball die Sätze, bei Eishockey und Handball die Tore; wer mehr hat, hat gewonnen. CS2: gewonnene Maps (lib/cs2-ergebnis.js).
  // 16.12.2026: 1. Halbzeit im 2-Weg-Sieger (Basketball, Am. Football): unentschieden = Einsatz zurück (Branchenregel 2-Weg ohne Remis-Ausgang; feed-core.js).
  if (a.per === "h1" && zweiWege && h === g) return "VOID";
  if (sport === "basketball" && h === g) return null;              // Periode 0 unentschieden = Stand vor Verlängerung → nicht werten
  if (a.markt === "1x2") {
    if (zweiWege && h === g) return sport === "esports" ? "VOID" : sport === "handball" ? "LOSS" : null;   // CS2 Best of 2 endet 1:1: Einsatz zurück. 25.12.2026: Handball ist 1X2 beim Buch, ein Remis verliert (feed-core.js)
    const w = a.seite === "1" ? h > g : a.seite === "2" ? g > h : h === g;
    return w ? "WIN" : "LOSS";
  }
  if (a.markt === "ah") return linienErgebnis(a.seite === "home" ? h - g : g - h, a.seite === "home" ? a.linie : -a.linie);
  if (a.markt === "tot") return linienErgebnis(a.seite === "over" ? (h + g) : -(h + g), a.seite === "over" ? -a.linie : a.linie);
  return null;
}
function gewinn(res, odds) {
  const o = n(odds); if (!res || !(o > 1)) return null;
  return { WIN: o - 1, HALF_WIN: (o - 1) / 2, PUSH: 0, VOID: 0, HALF_LOSS: -0.5, LOSS: -1 }[res] ?? null;
}

module.exports = { NETZ_BUECHER, KANTE_SCHON_DA, LIVE_FRISCH_MS, auswahl, preise, bestesNetzBuch, beiEmpfang, schlussFair, schlussGedreht, clvPct, ergebnis, gewinn, linienErgebnis, namenNaehe, ergebnisGedreht, standFuer };
