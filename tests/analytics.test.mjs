// Tests für web/analytics.js.  Aufruf:  node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const A = createRequire(import.meta.url)("../web/analytics.js");

const categories = [
  { id: 1, name: "Wohnen", kind: "expense", icon: "home" },
  { id: 2, name: "Lebensmittel", kind: "expense", icon: "basket" },
  { id: 3, name: "Sparen", kind: "expense", icon: "piggy", is_savings: true },
  { id: 4, name: "Gehalt", kind: "income", icon: "wallet", shift_next_month: true },
  { id: 5, name: "Technologie", kind: "expense", icon: "laptop" },
];

let n = 0;
const tx = (date, amount, who, cat, budget = date.slice(0, 7)) =>
  ({ id: `t${n++}`, booking_date: date, amount_cents: amount, counterparty: who, purpose: "", category_id: cat, budget_month: budget });

function sample() {
  const list = [];
  for (const m of ["2026-07", "2026-08", "2026-09", "2026-10"]) {
    list.push(tx(`${m}-01`, -85000, "Hausverwaltung", 1));
    list.push(tx(`${m}-02`, -20000, "Extra-Konto", 3));
    for (const d of ["05", "12", "19"]) list.push(tx(`${m}-${d}`, -3000, "REWE", 2));
  }
  // Gehalt am Monatsende, zählt für den Folgemonat
  for (const [d, b] of [["2026-06-30", "2026-07"], ["2026-07-31", "2026-08"], ["2026-08-31", "2026-09"], ["2026-09-30", "2026-10"]]) {
    list.push(tx(d, 285000, "Muster GmbH", 4, b));
  }
  list.push(tx("2026-09-10", -49900, "MediaMarkt", 5));
  return list;
}

const ctxFor = (today, extra = {}) =>
  A.createContext({ transactions: sample(), categories, settings: { large_expense_cents: 25000 }, today, ...extra });

test("Miete und Gehalt werden als regelmäßig erkannt, Einkäufe nicht", () => {
  const ctx = ctxFor("2026-10-14");
  assert.equal(ctx.recurring.get("expense|hausverwaltung").fixed, true);
  assert.equal(ctx.recurring.get("income|muster gmbh").fixed, true);
  assert.equal(ctx.recurring.get("expense|rewe").fixed, false);   // 3× pro Monat
  assert.equal(ctx.recurring.has("expense|extra-konto"), false); // Sparen zählt nicht
});

test("Korrektur von Hand schlägt die Erkennung", () => {
  const ctx = ctxFor("2026-10-14", { overrides: { hausverwaltung: false, rewe: true } });
  assert.equal(ctx.recurring.get("expense|hausverwaltung").fixed, false);
  assert.equal(ctx.recurring.get("expense|rewe").fixed, true);
});

test("Monatssummen trennen Fix, variabel, groß und Ersparnis", () => {
  const ctx = ctxFor("2026-10-14");
  const t = A.monthTotals("2026-09", ctx);
  assert.equal(t.income, 285000);
  assert.equal(t.fixed, 85000);
  assert.equal(t.variable, 9000);
  assert.equal(t.large, 49900);
  assert.equal(t.savings, 20000);
  assert.equal(t.surplus, 285000 - 85000 - 9000 - 49900);
  assert.equal(t.net, t.surplus - 20000);
});

test("Laufender Monat: Budget, Tagesbudget und Prognose", () => {
  // Am 1.10. ist die Miete noch nicht da -> offene Fixkosten
  const all = sample()
    .filter((t) => t.booking_date <= "2026-10-14")   // nichts aus der Zukunft
    .filter((t) => !(t.booking_date >= "2026-10-01" && t.counterparty === "Hausverwaltung"));
  const ctx = A.createContext({ transactions: all, categories, settings: {}, today: "2026-10-14" });
  const r = A.monthReport("2026-10", ctx);
  assert.equal(r.status, "current");
  assert.equal(r.openFixed.length, 1);
  assert.equal(r.openFixed[0].amount_cents, 85000);
  assert.equal(r.openFixed[0].overdue, true);

  const net = 285000 - 20000 - 6000; // Gehalt − Sparen − zwei Einkäufe bisher
  assert.equal(r.totals.net, net);
  assert.equal(r.budgetLeft, net - 85000);
  assert.equal(r.daysLeftIncl, 18);   // 14. bis 31.
  assert.ok(Math.abs(r.dailyBudget - (net - 85000) / 18) < 1e-9);
  assert.equal(r.preview.length, 3);
  assert.ok(r.forecastEnd < r.budgetLeft);   // es wird noch etwas ausgegeben
  // Der Verlauf endet genau bei der Prognose
  assert.equal(r.series.forecast.at(-1).value, r.forecastEnd);
});

test("Vergangener Monat hat keine Prognose und keine offenen Posten", () => {
  const ctx = ctxFor("2026-10-14");
  const r = A.monthReport("2026-08", ctx);
  assert.equal(r.status, "past");
  assert.equal(r.openFixed.length, 0);
  assert.equal(r.forecastEnd, r.totals.net);
  assert.equal(r.series.forecast.length, 0);
});

test("Jahresstatistik und angesparter Überschuss", () => {
  const ctx = ctxFor("2026-10-14");
  const s = A.stats("year", "2026", ctx);
  assert.equal(s.monthsWithData, 4);
  assert.equal(s.totals.income, 4 * 285000);
  const cum = A.cumulative(ctx);
  assert.equal(cum.at(-1).cumSurplus, s.totals.surplus);
  assert.equal(cum.at(-1).cumSavings, 4 * 20000);
});

// ------------------------------------------------------------ Vermögen
const wtx = (date, amount, who, purpose = "", iban = "") =>
  ({ id: `w${n++}`, booking_date: date, amount_cents: amount, counterparty: who, purpose, counterparty_iban: iban, category_id: null, budget_month: date.slice(0, 7) });

test("Sparkonto rechnet mit Umbuchungen vor und zurück", () => {
  const txs = [
    wtx("2026-08-02", -20000, "Ich", "Dauerauftrag", "DE00 1111 2222 3333 4444 01"),
    wtx("2026-09-02", -20000, "Ich", "Dauerauftrag", "DE00111122223333444401"),
    wtx("2026-10-02", -20000, "Ich", "Dauerauftrag", "DE00111122223333444401"),
  ];
  const acc = { type: "savings", match: "de00111122223333444401", values: [{ date: "2026-09-15", value_cents: 100000 }] };
  assert.equal(A.accountValueAt(acc, "2026-10-14", txs).value, 120000);
  assert.equal(A.accountValueAt(acc, "2026-08-01", txs).value, 60000);
  assert.equal(A.accountValueAt(acc, "2026-09-15", txs).estimated, false);
});

test("Kredit: Tilgungsplan vor und zurück, Ende absehbar", () => {
  const acc = { type: "loan", loan_rate_percent: 6, loan_payment_cents: 50000, loan_original_cents: 2000000, values: [{ date: "2026-10-01", value_cents: 1000000 }] };
  const next = A.accountValueAt(acc, "2026-11-01", []).value;
  assert.equal(next, Math.round(1000000 * 1.005 - 50000));
  const back = A.accountValueAt(acc, "2026-09-01", []).value;
  assert.equal(A.accountValueAt({ ...acc, values: [{ date: "2026-09-01", value_cents: back }] }, "2026-10-01", []).value, 1000000);
  const info = A.loanInfo(acc, 1000000, "2026-10-14");
  assert.ok(info.months > 20 && info.months < 23);
  assert.equal(info.progress, 0.5);
});

test("Kredit: Sondertilgung senkt die Restschuld ab ihrem Monat und spart Zinsen", () => {
  const acc = { type: "loan", loan_rate_percent: 6, loan_payment_cents: 50000, values: [{ date: "2026-10-01", value_cents: 1000000 }],
    extra_payments: [{ id: 1, date: "2026-10-20", amount_cents: 100000 }] };
  // im Oktober direkt 1.000 € weniger, im November danach Zins und Rate auf den kleineren Betrag
  assert.equal(A.accountValueAt(acc, "2026-10-25", []).value, 900000);
  assert.equal(A.accountValueAt(acc, "2026-11-01", []).value, Math.round(900000 * 1.005 - 50000));
  // vor der Sondertilgung zählt sie nicht
  assert.equal(A.accountValueAt(acc, "2026-10-10", []).value, 1000000);
  // war sie vor dem eingetragenen Stand, steckt sie schon darin
  const older = { ...acc, extra_payments: [{ id: 2, date: "2026-09-20", amount_cents: 100000 }] };
  assert.equal(A.accountValueAt(older, "2026-10-25", []).value, 1000000);
  // am Tag des Stands eingetragen: zählt (erst Stand, dann Sondertilgung)
  const same = { ...acc, extra_payments: [{ id: 3, date: "2026-10-01", amount_cents: 50000 }] };
  assert.equal(A.accountValueAt(same, "2026-10-01", []).value, 950000);
  // Auswertung: früher fertig, Zinsen gespart
  const w = A.wealth(A.createContext({ transactions: [], categories: [], today: "2026-11-03" }), [acc]).items[0];
  assert.equal(w.loan.extra.total, 100000);
  assert.ok(w.loan.extra.monthsEarlier >= 2);
  assert.ok(w.loan.extra.interestSaved > 0);
});

test("Depot: Wertentwicklung ohne Einzahlungen, Nettovermögen", () => {
  const txs = [wtx("2026-09-03", -15000, "ING-DiBa AG", "Sparplan Direkt-Depot"), wtx("2026-10-01", 100000, "Gehalt", "")];
  const depot = { id: 1, type: "depot", match: "direkt-depot", include_in_total: true, values: [{ date: "2026-08-31", value_cents: 1000000 }, { date: "2026-10-10", value_cents: 1060000 }] };
  const loan = { id: 2, type: "loan", include_in_total: true, loan_rate_percent: 0, loan_payment_cents: 0, values: [{ date: "2026-10-01", value_cents: 300000 }] };
  const giro = { id: 3, type: "giro", match: "", include_in_total: true, values: [{ date: "2026-10-14", value_cents: 200000 }] };
  const ctx = A.createContext({ transactions: txs, categories: [], today: "2026-10-14" });
  const w = A.wealth(ctx, [depot, loan, giro]);
  const d = w.items.find((x) => x.id === 1);
  assert.equal(d.depot.gain, 1060000 - 1000000 - 15000);
  assert.equal(w.net, 1060000 + 200000 - 300000);
  assert.equal(w.series.at(-1).net, w.net);
});


test("Suche: Empfänger, Betrag und Summen", () => {
  const ctx = ctxFor("2026-10-14");
  const r = A.searchTransactions(ctx, "rewe", "all");
  assert.equal(r.count, 12);
  assert.equal(r.expense, 12 * 3000);
  assert.equal(A.searchTransactions(ctx, "rewe", "month").count, 3);
  assert.equal(A.searchTransactions(ctx, "499.00", "all").count, 1);   // Betrag mit Punkt
  assert.equal(A.searchTransactions(ctx, "technologie", "year").count, 1); // Kategoriename
  assert.equal(A.searchTransactions(ctx, "rewe 2026-09", "all").count, 3); // mehrere Wörter
  assert.equal(A.searchTransactions(ctx, "  ", "all"), null);
});

test("Girokonto: fällige Vormerkungen werden vom gebuchten Stand abgezogen", () => {
  const acc = { type: "giro", values: [{ date: "2026-10-18", value_cents: 146424 }] };
  const txs = [
    { ...tx("2026-10-16", -2200, "Friseur", null), pending: true },   // Kartenzahlung, schon reserviert
    { ...tx("2026-10-18", -6282, "Karte", null), pending: true },
    { ...tx("2026-10-19", -3610, "Lastschrift", null), pending: true }, // erst morgen fällig
    tx("2026-10-17", -999, "gebucht, schon im Stand", null),
  ];
  const heute = A.accountValueAt(acc, "2026-10-18", txs);
  assert.equal(heute.value, 137942);
  assert.equal(heute.pendingCents, -8482);
  assert.equal(A.accountValueAt(acc, "2026-10-19", txs).value, 137942 - 3610);
  // Andere Konten bleiben unberührt
  assert.equal(A.accountValueAt({ type: "savings", values: acc.values, match: "x" }, "2026-10-18", txs).value, 146424);
});

test("Ersparnisse: je Spartopf, dieser Monat und insgesamt, dazu Prüfhinweise", () => {
  const cats = [...categories, { id: 6, name: "Sparen-Kleingeld", kind: "expense", icon: "piggy", is_savings: true }, { id: 7, name: "Kredit", kind: "expense", icon: "bank" }];
  const txs = [
    { ...tx("2026-09-01", -15000, "Mustermann", 3), purpose: "Sparplan Monatliche Einzahlung" },
    { ...tx("2026-10-01", -15000, "Mustermann", 3), purpose: "Sparplan Monatliche Einzahlung" },
    { ...tx("2026-10-01", -15000, "Mustermann", 7), purpose: "Sparplan Monatliche Einzahlung" },   // gleich wie die Ersparnis, aber Kredit
    { ...tx("2026-10-15", -50000, "Mustermann", 7), purpose: "Bank AG 12345 Rate" },              // echte Kreditrate: kein Hinweis
    { ...tx("2026-10-03", -40, "Kleingeld Plus - Sparen", 6), purpose: "Überweisung / Aus Kauf 9,60- bei REWE" },
    { ...tx("2026-09-12", -27, "Kleingeld Plus - Sparen", 6), purpose: "Überweisung / Aus Kauf 3,73- bei Kiosk" },
    { ...tx("2026-10-05", -2399, "Beispiel Markt", 6), purpose: "Kaufumsatz VISA Card EUR 23,99" },  // Einkauf im Spartopf
    { ...tx("2026-10-06", -10000, "Beispiel Bank", 1), purpose: "Tagesgeld Einzahlung" },            // klingt nach Sparen
  ];
  const ctx = A.createContext({ transactions: txs, categories: cats, overrides: {}, settings: { shift_from_day: 15, large_expense_cents: 25000 }, today: "2026-10-18" });
  const s = A.savingsOverview(ctx);
  const sparen = s.pots.find((p) => p.name === "Sparen");
  assert.equal(sparen.total, 30000);
  assert.equal(sparen.thisMonth, 15000);
  assert.equal(sparen.recipients[0].name, "Mustermann");
  const klein = s.pots.find((p) => p.name === "Sparen-Kleingeld");
  assert.equal(klein.count, 3);
  assert.equal(s.thisMonth, 15000 + 40 + 2399);
  const reasons = Object.fromEntries(s.checks.map((c) => [c.tx.counterparty + " " + c.tx.amount_cents, c.reason]));
  assert.deepEqual(reasons, {
    "Mustermann -15000": "like_other",
    "Beispiel Markt -2399": "card",
    "Beispiel Bank -10000": "words",
  });
});

test("Ersparnisse: ein einzelner Ausreißer im Spartopf meldet nicht alle ähnlichen Umsätze", () => {
  const txs = [
    { ...tx("2026-10-02", -500, "Bäckerei Beispiel", 3), purpose: "Kaufumsatz VISA Card" },   // falsch im Spartopf
    { ...tx("2026-10-03", -500, "Bäckerei Beispiel", 2), purpose: "Kaufumsatz VISA Card" },
    { ...tx("2026-10-04", -500, "Bäckerei Beispiel", 2), purpose: "Kaufumsatz VISA Card" },
  ];
  const ctx = A.createContext({ transactions: txs, categories, overrides: {}, settings: { shift_from_day: 15, large_expense_cents: 25000 }, today: "2026-10-18" });
  const checks = A.savingsOverview(ctx).checks;
  assert.equal(checks.length, 1);
  assert.equal(checks[0].reason, "card");
});

test("Heatmap: nur variable Ausgaben nach Buchungstag, Stufen und Wochenanfang", () => {
  const ctx = ctxFor("2026-10-14");
  const h = A.heatMonth(ctx, "2026-09");
  assert.equal(h.days.length, 30);
  assert.equal(h.offset, 1);                                   // 1.9.2026 ist ein Dienstag
  const byDay = Object.fromEntries(h.days.map((d) => [d.day, d]));
  assert.equal(byDay[5].cents, 3000);                          // REWE
  assert.equal(byDay[1].cents, 0);                             // Miete ist Fixkosten
  assert.equal(byDay[2].cents, 0);                             // Sparen zählt nie
  assert.equal(byDay[10].cents, 0);                            // MediaMarkt ist eine große Ausgabe
  assert.ok(byDay[5].level >= 1 && byDay[1].level === 0);
  const all = A.heatMonth(ctx, "2026-09", "all");
  assert.equal(all.days[0].cents, 85000);                      // mit allen Ausgaben zählt die Miete
  assert.equal(all.days[9].cents, 49900);
  assert.equal(all.days[1].cents, 0);
  const oct = A.heatMonth(ctx, "2026-10");
  assert.equal(oct.days.find((d) => d.day === 20).future, true);
});

test("Heatmap Jahr: Wochentag-Schnitt nur über Tage mit Daten", () => {
  const ctx = ctxFor("2026-10-14");
  const y = A.heatYear(ctx, "2026");
  assert.equal(y.days.length, 365);
  assert.equal(y.offset, 3);                                    // 1.1.2026 ist ein Donnerstag
  const total = y.weekdays.reduce((s, w) => s + w.avg, 0);
  assert.ok(total > 0);
  assert.ok(y.top.avg >= Math.max(...y.weekdays.map((w) => w.avg)));
});

// Beispieldaten: Überschuss Jul 1.910 €, Aug 1.910 €, Sep 1.411 € (MediaMarkt), Okt läuft
test("Sparziel: Rate aus Ziel und Datum, nur die Rate zählt, Plan und Status", () => {
  const ctx = ctxFor("2026-10-14");
  const goal = { id: 1, name: "Urlaub", target_cents: 240000, target_month: "2027-05", start_month: "2026-08", start_cents: 0 };
  const r = A.goalsReport(ctx, [goal]);
  const g = r.goals[0];
  assert.deepEqual(g.history.map((h) => [h.month, h.rate, h.credit]), [["2026-08", 24000, 24000], ["2026-09", 24000, 24000]]);
  assert.equal(g.saved, 48000);                // mehr Überschuss zählt nicht mit
  assert.equal(g.rate, 24000);                 // (2.400 − 480) ÷ 8 Monate Okt–Mai
  assert.equal(r.planned, 24000);
  assert.equal(g.planned, 48000);              // laut Plan nach 2 von 10 Monaten
  assert.equal(g.status, "ok");
  assert.equal(g.reach, "2027-05");
});

test("Sparziel: zu wenig Überschuss wird im Verhältnis der Raten verteilt", () => {
  const ctx = ctxFor("2026-10-14");
  const a = { id: 1, name: "A", target_cents: 240000, target_month: "2027-05", start_month: "2026-09", start_cents: 0 };
  const b = { id: 2, name: "B", target_cents: 500000, monthly_cents: 200000, start_month: "2026-09", start_cents: 0 };
  const r = A.goalsReport(ctx, [a, b]);
  const [ga, gb] = r.goals;
  // September: Raten 26.667 + 200.000 > Überschuss 141.100 → anteilig
  assert.equal(ga.history[0].rate, 26667);
  assert.equal(ga.history[0].credit + gb.history[0].credit, 141100);
  assert.equal(ga.history[0].credit, Math.round((26667 * 141100) / 226667));
  assert.equal(gb.status, "watch");            // ohne Datum: 2.000 € Rate sind diesen Monat nicht mehr drin
  assert.ok(gb.reach > "2026-10");
});

test("Sparziel: Minus-Monat zieht ab, nie unter 0; erreicht und archiviert", () => {
  const extra = sample();
  extra.push(tx("2026-08-20", -400000, "Autohaus", 5));         // August wird ein Minus-Monat
  const ctx = A.createContext({ transactions: extra, categories, settings: { large_expense_cents: 25000 }, today: "2026-10-14" });
  const g = { id: 1, name: "X", target_cents: 100000, monthly_cents: 30000, start_month: "2026-07", start_cents: 0 };
  const r = A.goalsReport(ctx, [g]).goals[0];
  assert.deepEqual(r.history.map((h) => h.credit), [30000, -30000, 30000]);
  assert.equal(r.saved, 30000);
  const done = A.goalsReport(ctxFor("2026-10-14"), [{ ...g, target_cents: 50000 }]).goals[0];
  assert.equal(done.status, "reached");
  assert.equal(done.reached, "2026-08");
  assert.equal(done.rate, 0);
  assert.deepEqual(A.goalsReport(ctxFor("2026-10-14"), [{ ...g, archived: true }]), { goals: [], planned: 0 });
});

test("Sparziel taggenau: Rate nach Tagen im Zeitraum, pro Tag und Soll zum Monatsende", () => {
  const ctx = ctxFor("2026-10-14");
  // 14.10. bis 31.12.: 79 Tage, im Oktober 18 davon → 900 € × 18/79
  const g = { id: 1, name: "Reise", target_cents: 90000, start_month: "2026-10", target_month: "2026-12",
    start_date: "2026-10-14", end_date: "2026-12-31", start_cents: 0 };
  const r = A.goalsReport(ctx, [g]);
  const x = r.goals[0];
  assert.equal(x.rate, Math.ceil((90000 * 18) / 79));
  assert.equal(Math.round(x.perDay), Math.round(x.rate / 18));
  assert.equal(x.plannedMonthEnd, Math.round((90000 * 18) / 79));
  assert.equal(typeof r.forecastEnd, "number");
  assert.equal(typeof r.tipDaily, "number");
});

test("Sparziel: hinter dem Plan → zu spät und höhere Rate ab nächstem Monat", () => {
  const ctx = ctxFor("2026-10-14");
  const g = { id: 1, name: "Groß", target_cents: 2000000, target_month: "2026-12", start_month: "2026-09", start_cents: 0 };
  const r = A.goalsReport(ctx, [g]).goals[0];
  assert.equal(r.status, "late");
  assert.ok(r.lateBy >= 2);
  assert.ok(r.needNext > r.rate);
});

test("Kategorie-Vorschlag: gleicher Empfänger, ähnliche Wörter, typische Begriffe", () => {
  const cats = [...categories, { id: 6, name: "Restaurant", kind: "expense", icon: "utensils" },
    { id: 7, name: "Gesundheit", kind: "expense", icon: "stethoscope" }];
  const list = [
    tx("2026-10-01", -2300, "REWE Markt GmbH", 2), tx("2026-10-03", -1800, "REWE Markt GmbH", 2),
    tx("2026-10-02", -900, "SumUp *Cafe Lotte", 6), tx("2026-10-04", -1100, "SumUp *Cafe Lotte Filiale 2", 6),
    tx("2026-10-05", -700, "SumUp *Baeckerei Kraus", 2),
  ];
  const ctx = A.createContext({ transactions: list, categories: cats, today: "2026-10-20" });
  const open = (who, amount = -1000) => ({ ...tx("2026-10-20", amount, who, null) });
  // gleicher Empfänger (andere Schreibweise)
  assert.deepEqual(A.suggestCategory(open("REWE Markt GmbH 123"), ctx), { categoryId: 2, reason: "payee", count: 2 });
  // ähnliche Wörter: „cafe lotte“ – „sumup“ allein zählt nicht
  assert.equal(A.suggestCategory(open("SumUp *Cafe Lotte Hbf"), ctx).categoryId, 6);
  assert.equal(A.suggestCategory(open("SumUp *Schreinerei Holz"), ctx), null);
  // typischer Begriff, ohne Vorgeschichte
  assert.deepEqual(A.suggestCategory(open("Stern-Apotheke"), ctx), { categoryId: 7, reason: "keyword", count: 0 });
  // „gas“ nur als Wort, nicht in „Gasthaus“
  assert.equal(A.suggestCategory(open("Gasthaus Krone"), ctx), null);
  // schon zugeordnet oder Einnahme ohne Vorgeschichte: kein Vorschlag
  assert.equal(A.suggestCategory({ ...open("REWE"), category_id: 2 }, ctx), null);
  assert.equal(A.suggestCategory(open("Stern-Apotheke", 500), ctx), null);
});

test("Auffälligkeiten: Kategorie über dem Üblichen bis zum selben Tag, doppelte Abbuchung", () => {
  const list = sample();
  // Oktober bis zum 14.: Lebensmittel 2× 30 € (05., 12.) wie sonst + Extra-Einkäufe
  list.push(tx("2026-10-08", -4000, "Kaufland", 2), tx("2026-10-09", -3500, "Kaufland", 2));
  // doppelt: zweimal 49,90 an denselben Empfänger, 1 Tag auseinander
  list.push(tx("2026-10-10", -4990, "Fitness Studio", 5), tx("2026-10-11", -4990, "Fitness Studio", 5));
  // kein Doppel: gleicher Betrag, aber 9 Tage auseinander / unter 10 €
  list.push(tx("2026-10-01", -2000, "Kino", 5), tx("2026-10-10", -2000, "Kino", 5));
  list.push(tx("2026-10-12", -500, "Bäcker", 2), tx("2026-10-13", -500, "Bäcker", 2));
  const ctx = A.createContext({ transactions: list, categories, today: "2026-10-14" });
  const hints = A.anomalies(ctx);
  const cat = hints.find((h) => h.kind === "category" && h.categoryId === 2);
  // bis zum 14.: sonst 2 × 30 € = 60 €; jetzt 60 + 75 + 10 = 145 €
  assert.equal(cat.usual, 6000);
  assert.equal(cat.current, 14500);
  assert.equal(cat.id, "cat:2:2026-10");
  const dups = hints.filter((h) => h.kind === "duplicate");
  assert.equal(dups.length, 1);
  assert.equal(dups[0].amount, 4990);
  // Ohne genug Vormonate keine Kategorie-Meldung
  const young = A.createContext({ transactions: list.filter((t) => t.budget_month >= "2026-09"), categories, today: "2026-10-14" });
  assert.equal(A.anomalies(young).filter((h) => h.kind === "category").length, 0);
});

test("Monatsrückblick auf den Vormonat", () => {
  const ctx = ctxFor("2026-10-02");
  const r = A.monthReview(ctx);
  assert.equal(r.month, "2026-09");
  assert.equal(r.income, 285000);
  assert.equal(r.biggest.counterparty, "Hausverwaltung");
  assert.equal(r.top.name, "Wohnen");
  // September 85000 + 9000 + 49900 Ausgaben, August 85000 + 9000
  assert.equal(r.expense, 143900);
  assert.equal(r.expenseChange, Math.round((143900 / 94000 - 1) * 100));
  assert.equal(r.left, 285000 - 143900 - 20000);
  assert.equal(A.monthReview(ctx, "2025-01"), null);
});

test("Sparkonto mit Zinssatz: Zinsen seit dem letzten Stand werden geschätzt", () => {
  const acc = { type: "savings", match: "extra", loan_rate_percent: 3.65,
    values: [{ date: "2026-01-01", value_cents: 100000 }] };
  // 1.000 € × 3,65 % / 365 Tage = 10 Cent pro Tag; 10 Tage → 1,00 €
  const noTx = A.accountValueAt(acc, "2026-01-11", []);
  assert.equal(noTx.interest, 100);
  assert.equal(noTx.value, 100100);
  // Einzahlung von 365 € am 6.1. bringt bis zum 11.1. (5 Tage) noch 0,18 € dazu
  const tx = [{ id: "e1", booking_date: "2026-01-06", amount_cents: -36500, counterparty: "Extra", purpose: "", category_id: null }];
  const withTx = A.accountValueAt(acc, "2026-01-11", tx);
  assert.equal(withTx.interest, 100 + 18);
  assert.equal(withTx.value, 100000 + 36500 + 118);
  // ohne Zinssatz und am Stichtag selbst: keine Zinsen
  assert.equal(A.accountValueAt({ ...acc, loan_rate_percent: null }, "2026-01-11", []).interest, 0);
  assert.equal(A.accountValueAt(acc, "2026-01-01", []).interest, 0);
});

test("Kredit: Rate dieses Monats erkannt, „noch nicht abgebucht“ erst nach dem üblichen Tag", () => {
  const loan = { id: 9, type: "loan", match: "kredit", include_in_total: true, loan_rate_percent: 5, loan_payment_cents: 32000,
    values: [{ date: "2026-07-01", value_cents: 1000000 }] };
  const pay = (d) => ({ id: "k" + d, booking_date: d, amount_cents: -32000, counterparty: "Kredit Bank", purpose: "", category_id: null, budget_month: d.slice(0, 7) });
  const past = [pay("2026-08-01"), pay("2026-09-01")];
  const mk = (today, list) => A.wealth(A.createContext({ transactions: list, categories, today }), [loan]).items[0].loanPayment;
  assert.equal(mk("2026-10-02", past).late, false);                 // 1. + 3 Tage Puffer
  assert.equal(mk("2026-10-06", past).late, true);
  const ok = mk("2026-10-06", [...past, pay("2026-10-01")]);
  assert.equal(ok.paid, true);
  assert.equal(ok.amount, 32000);
  assert.equal(ok.usualDay, 1);
});

test("Vorgemerkte Fixkosten unter anderem Namen werden nicht doppelt abgezogen", () => {
  const list = sample();
  // Versicherung und Fitness laufen jeden Monat; im November erst als Vormerkung, anders benannt
  for (const m of ["2026-08", "2026-09", "2026-10"]) {
    list.push(tx(`${m}-01`, -36750, "Swiss Life SE", 1));
    list.push(tx(`${m}-01`, -3300, "A.I. Fitness GmbH", 1));
    list.push(tx(`${m}-02`, -8439, "SIGNAL IDUNA Gruppe", 1));
  }
  list.push(tx("2026-10-30", 285000, "Muster GmbH", 4, "2026-11"));
  list.push({ ...tx("2026-11-02", -36750, "Swiss Life Lebensver", 1), pending: 1 });
  list.push({ ...tx("2026-11-02", -3300, "all inclusive Fitness GmbH", 1), pending: 1 });
  list.push({ ...tx("2026-11-02", -8692, "SIGNAL IDUNA Gruppe", 1), pending: 1 });
  const ctx = A.createContext({ transactions: list, categories, settings: { large_expense_cents: 25000 }, today: "2026-11-01" });
  const r = A.monthReport("2026-11", ctx);
  const open = r.openFixed.map((x) => x.name).sort();
  assert.deepEqual(open, ["Hausverwaltung"]);            // nur die Miete steht noch aus
  // Gehalt minus Vormerkungen minus Miete
  assert.equal(r.budgetLeft, 285000 - 36750 - 3300 - 8692 - 85000);
});

test("Eine fremde Zahlung mit gleichem Betrag deckt keine Fixkosten", () => {
  const list = sample();
  list.push(tx("2026-10-30", 285000, "Muster GmbH", 4, "2026-11"));
  list.push(tx("2026-11-01", -85000, "Autohaus Beispiel", 1));
  const ctx = A.createContext({ transactions: list, categories, settings: { large_expense_cents: 25000 }, today: "2026-11-01" });
  assert.ok(A.monthReport("2026-11", ctx).openFixed.some((x) => x.name === "Hausverwaltung"));
});

test("3-Tage-Vorschau: (Einnahmen − Abgebuchtes − offene Fixkosten) ÷ Resttage, gleichbleibend", () => {
  const list = sample();
  list.push(tx("2026-10-30", 285000, "Muster GmbH", 4, "2026-11"));
  const ctx = A.createContext({ transactions: list, categories, settings: { large_expense_cents: 25000 }, today: "2026-11-01" });
  const r = A.monthReport("2026-11", ctx);
  const perDay = r.budgetLeft / 30;
  assert.equal(r.budgetLeft, 285000 - 85000);            // Gehalt minus Miete (noch offen)
  assert.deepEqual(r.preview.map((p) => Math.round(p.daily)), [perDay, perDay, perDay].map(Math.round));
  // angezeigt wird, was bis zu dem Tag zusammen frei ist: 1×, 2×, 3× das Tagesbudget
  assert.deepEqual(r.preview.map((p) => Math.round(p.available)), [1, 2, 3].map((k) => Math.round(perDay * k)));
});

test("Beispiel: 200 € übrig, 10 Tage → 20, 40, 60 €", () => {
  const p = A.fillPreview([{ income: 0 }, { income: 0 }, { income: 0 }], 20000, 10);
  assert.deepEqual(p.map((x) => x.available), [2000, 4000, 6000]);
});

test("Prognose lernt aus den Vormonaten und mischt mit dem laufenden Monat", () => {
  const list = sample();                                   // Vormonate: 3 × 30 € REWE je Monat
  list.push(tx("2026-10-30", 285000, "Muster GmbH", 4, "2026-11"));
  const at = (today, extra = []) => A.monthReport("2026-11",
    A.createContext({ transactions: [...list, ...extra], categories, settings: { large_expense_cents: 25000 }, today }));
  // noch nichts ausgegeben → kein Tempo aus diesem Monat, aber die Vormonate sagen: es kommt noch etwas
  const r0 = at("2026-11-02");
  assert.equal(r0.pace, 0);
  assert.ok(r0.learnedMonths >= 3);
  assert.ok(Math.abs(r0.weight - 2 / 9) < 1e-9);
  assert.ok(r0.forecastEnd < r0.budgetLeft && r0.forecastEnd > r0.budgetLeft - 9000);
  assert.ok(r0.forecastLow <= r0.forecastEnd && r0.forecastEnd <= r0.forecastHigh);
  assert.equal(r0.outlook, "early");
  // 70 € am 2. → Tempo 10 €/Tag (auf 7 Tage verteilt), nicht 35 €/Tag
  const r1 = at("2026-11-02", [tx("2026-11-02", -7000, "REWE", 2)]);
  assert.equal(r1.pace, 1000);
  // ab Tag 7 zählt der echte Schnitt, dieser Monat wiegt mehr
  const r2 = at("2026-11-14", [tx("2026-11-02", -7000, "REWE", 2)]);
  assert.equal(r2.pace, 500);
  assert.ok(Math.abs(r2.weight - 14 / 21) < 1e-9);
  // Verlauf: heute = Übrig, Prognose endet bei forecastEnd, Spanne umschließt die Linie
  assert.equal(r2.series.actual.at(-1).value, Math.round(r2.budgetLeft));
  assert.equal(r2.series.forecast.at(-1).value, r2.forecastEnd);
  for (const p of r2.series.forecast) assert.ok(p.lo <= p.value && p.value <= p.hi);
  assert.equal(r2.series.typical.length, 30);
});

test("Prognose lernt aus eigenen Fehlern und lässt sich abschalten", () => {
  // Vormonate: am Monatsanfang viel (60 € am 2.), danach wenig (10 € am 20.) → reines Tempo erwartet zu viel
  const list = [];
  for (const m of ["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10"]) {
    list.push(tx(`${m}-01`, 285000, "Muster GmbH", 4), tx(`${m}-02`, -6000, "REWE", 2), tx(`${m}-20`, -1000, "REWE", 2));
  }
  list.push(tx("2026-11-01", 285000, "Muster GmbH", 4), tx("2026-11-02", -6000, "REWE", 2));
  const at = (settings) => A.monthReport("2026-11", A.createContext({ transactions: list, categories, settings, today: "2026-11-10" }));
  const on = at({});
  assert.equal(on.learning, true);
  assert.ok(on.calibration && on.calibration.months >= 3);
  assert.ok(on.calibration.factor < 1);            // hat zuletzt zu viel erwartet → weniger abziehen
  assert.ok(on.calibration.bias > 0);              // „lag zu tief“
  const off = at({ forecast_learning: false });
  assert.equal(off.learning, false);
  assert.equal(off.calibration, null);
  assert.equal(off.learnedMonths, 0);
  assert.equal(off.series.typical.length, 0);
  assert.equal(off.forecastEnd, Math.round(off.budgetLeft - (6000 / 10) * 20));   // nur das Tempo dieses Monats
  assert.ok(on.forecastEnd > off.forecastEnd);
});

test("Tagesbudget als Topf: fester Tagessatz, Unverbrauchtes bleibt drin", () => {
  // 30 Tage, 600 € fürs Monat, nichts ausgegeben: Tag 1 → 20/40/60, Tag 2 → 40/60/80
  const pre = [{ income: 0 }, { income: 0 }, { income: 0 }];
  const day1 = A.fillPreview(pre, 60000, 30, { spent: 0, days: 30, income: 0 });
  assert.deepEqual(day1.map((p) => Math.round(p.available)), [2000, 4000, 6000]);
  assert.equal(day1[0].daily, 2000);
  const day2 = A.fillPreview(pre, 60000, 29, { spent: 0, days: 30, income: 0 });
  assert.deepEqual(day2.map((p) => Math.round(p.available)), [4000, 6000, 8000]);
  // 30 € am ersten Tag ausgegeben → am zweiten Tag heute nur 10 €
  const spent = A.fillPreview(pre, 57000, 29, { spent: 3000, days: 30, income: 0 });
  assert.equal(Math.round(spent[0].available), 1000);
  // ohne Topf wie bisher: neu verteilt
  assert.equal(Math.round(A.fillPreview(pre, 60000, 29)[0].available), Math.round(60000 / 29));
  // im Bericht: Einstellung schaltet um
  const list = [tx("2026-11-01", 300000, "Muster GmbH", 4), tx("2026-11-02", -3000, "REWE", 2)];
  const r = A.monthReport("2026-11", A.createContext({ transactions: list, categories, settings: { daily_mode: "pot" }, today: "2026-11-08" }));
  assert.ok(r.pot && r.pot.spent === 3000);
  assert.equal(Math.round(r.preview[0].daily), Math.round((r.budgetLeft + 3000) / 30));
});

test("Prognose ohne Vormonate: nur das Tempo dieses Monats", () => {
  const list = [tx("2026-11-01", 285000, "Muster GmbH", 4), tx("2026-11-02", -7000, "REWE", 2)];
  const r = A.monthReport("2026-11", A.createContext({ transactions: list, categories, settings: {}, today: "2026-11-02" }));
  assert.equal(r.learnedMonths, 0);
  assert.equal(r.weight, 1);
  assert.equal(r.forecastEnd, Math.round(r.budgetLeft - 1000 * 28));
  assert.equal(r.series.typical.length, 0);
  // Frei-Linie: vor dem Einkauf am 2. war mehr frei
  assert.equal(r.series.actual[0].value, Math.round(r.budgetLeft + 7000));
});

test("Sparziel-Bewertung: im Plan, im Blick, gefährdet (nach Geld jetzt und Schaffbarkeit)", () => {
  const ctx = ctxFor("2026-10-14");
  const rep = A.monthReport("2026-10", ctx);
  const free = rep.budgetLeft + rep.expectedIncomeTotal;      // jetzt noch da
  const base = { id: 1, name: "Z", start_month: "2026-10", start_cents: 0 };
  // kleine Rate, Geld da → im Plan
  const ok = A.goalsReport(ctx, [{ ...base, target_cents: 70000, target_month: "2027-05" }]).goals[0];
  assert.equal(ok.status, "ok");
  assert.ok(ok.monthOk);
  // Rate diesen Monat höher als das, was noch da ist, ab November aber gut schaffbar → im Blick
  // (Oktober mit großer Einzelausgabe: wenig übrig, Vormonate normal)
  const extra = sample();
  extra.push(tx("2026-10-10", -150000, "Werkstatt", 5));
  const tight = A.createContext({ transactions: extra, categories, settings: { large_expense_cents: 25000 }, today: "2026-10-14" });
  const rt = A.monthReport("2026-10", tight);
  const freeT = rt.budgetLeft + rt.expectedIncomeTotal;
  const rest = 2 * (freeT + 50000);
  const r = A.goalsReport(tight, [{ ...base, target_cents: rest, target_month: "2026-11" }]);
  const w = r.goals[0];
  assert.ok(w.needNext <= r.avgSurplus, "Testannahme: im November schaffbar");
  assert.equal(w.status, "watch");
  assert.equal(w.coverNow, freeT);
  assert.equal(w.needNext, rest - freeT);
  assert.ok(free > freeT);
  // nötige Rate weit über dem üblichen Überschuss → gefährdet
  const late = A.goalsReport(ctx, [{ ...base, target_cents: 5000000, target_month: "2026-12" }]).goals[0];
  assert.equal(late.status, "late");
  assert.ok(late.needNext > r.avgSurplus);
  // ohne Vormonate gibt es keinen Vergleich → nicht gefährdet
  const fresh = A.createContext({ transactions: [], categories, today: "2026-10-14" });
  assert.notEqual(A.goalsReport(fresh, [{ ...base, target_cents: 5000000, target_month: "2026-12" }]).goals[0].status, "late");
});

test("Auffälligkeit aufgeschlüsselt: höher, neu, weggefallen, wie sonst – je Empfänger", () => {
  const list = sample();
  // Oktober bis zum 14.: REWE wie sonst (05., 12.), Kaufland neu
  list.push(tx("2026-10-08", -4000, "Kaufland", 2), tx("2026-10-09", -3500, "Kaufland", 2));
  // Vormonate: Bäcker jeden Monat am 03. (10 €) – im Oktober nicht; Edeka im Oktober doppelt so viel
  // (Beträge schwanken, sonst wären es erkannte Fixkosten)
  [["2026-07", 900, 2000], ["2026-08", 1300, 1500], ["2026-09", 1100, 2500]].forEach(([m, b, e]) =>
    list.push(tx(`${m}-03`, -b, "Bäcker Müller", 2), tx(`${m}-07`, -e, "Edeka", 2)));
  list.push(tx("2026-10-07", -6000, "Edeka", 2));
  const ctx = A.createContext({ transactions: list, categories, today: "2026-10-14" });
  const b = A.anomalyBreakdown(ctx, 2);
  const by = Object.fromEntries(b.rows.map((r) => [r.key, r]));
  assert.equal(by["kaufland"].kind, "new");
  assert.equal(by["kaufland"].now, 7500);
  assert.equal(by["kaufland"].ids.length, 2);
  assert.equal(by["bäcker müller"].kind, "gone");
  assert.equal(by["rewe"].kind, "same");
  assert.equal(by["rewe"].now, 6000);
  const months = b.months;
  assert.equal(by["edeka"].kind, "higher");
  assert.equal(by["edeka"].usual, Math.round((3 * 2000) / months));
  assert.equal(by["edeka"].months, 3);
  // Reihenfolge: höher, neu, weggefallen, wie sonst
  assert.deepEqual([...new Set(b.rows.map((r) => r.kind))], ["higher", "new", "gone", "same"]);
});

test("Auffälligkeit: monatliche Zahlung, die mal am 1., mal am 3. kommt, ist am 1. nicht „höher als sonst“", () => {
  const list = sample();
  // 400 € jeden Monat, nicht als Fixkosten (z. B. von Hand abgeschaltet) – mal am 1., mal am 3. (Wochenende)
  [["2026-05-01"], ["2026-06-03"], ["2026-07-01"], ["2026-08-03"], ["2026-09-01"], ["2026-10-01"]].forEach(([d]) => list.push(tx(d, -40000, "Swiss Life SE", 5)));
  list.push(tx("2026-11-01", -40000, "Swiss Life SE", 5));
  const ctx = A.createContext({ transactions: list, categories, overrides: { [A.norm("Swiss Life SE")]: false }, today: "2026-11-01" });
  assert.equal(ctx.classOf(list[list.length - 1]), "large");
  assert.equal(A.anomalies(ctx).filter((h) => h.kind === "category" && h.categoryId === 5).length, 0);
  const row = A.anomalyBreakdown(ctx, 5).rows.find((r) => r.key === "swiss life se");
  assert.equal(row.kind, "same");
  assert.equal(row.months, 6);
});
