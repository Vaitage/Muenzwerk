// Auswertungen: Fixkosten-Erkennung, Monatsbudget, Prognose und Statistik.
//
// Reine Rechenfunktionen ohne Bildschirm-Code. Sie laufen im Browser (App und
// Vorschau) und lassen sich mit Node testen (tests/analytics.test.mjs).
//
// Begriffe (alle Beträge in Cent):
//   Einnahmen    = regelmäßige + variable Einnahmen (ohne Spar-Umbuchungen)
//   Ausgaben     = Fixkosten + variable Ausgaben + große Ausgaben (ohne Sparen)
//   Ersparnisse  = aufs Sparkonto gelegt minus wieder abgehoben
//   Überschuss   = Einnahmen − Ausgaben  (das, was man im Monat "behalten" hat)
//   Übrig        = Überschuss − Ersparnisse − noch offene Fixkosten
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.Analytics = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Ab wann eine Zahlung als "regelmäßig" gilt.
  const RECURRING = {
    minMonths: 2,          // in mindestens 2 verschiedenen Monaten
    maxPerMonth: 2,        // höchstens 2× pro Monat (sonst eher Einkauf)
    maxAmountRatio: 1.3,   // Beträge schwanken höchstens um 30 %
  };
  const PACE_MIN_DAYS = 7;
  const BLEND_DAYS = 7;        // Prognose: dieser Monat zählt mit elapsed ÷ (elapsed + 7), der Rest kommt aus den Vormonaten
  const HIST_MONTHS = 6;       // so viele Vormonate lernt die Prognose
  const LEARN_MIN_MONTHS = 3;
  const CHECK_DAYS = [5, 10, 15, 20, 25];   // an diesen Tagen prüft die Prognose sich selbst in den Vormonaten
  const CALIB_MIN = 0.7, CALIB_MAX = 1.4;   // so weit darf der Ausgleich höchstens gehen  // ab so vielen Vormonaten: Spanne, „so läuft es sonst“, Rhythmus     // Prognose im laufenden Monat: Ausgaben der ersten Tage auf mind. eine Woche verteilen

  // ------------------------------------------------------------ Hilfen
  const norm = (s) => String(s || "").toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  // Übersetzung, falls i18n.js geladen ist (im Browser); in den Tests bleibt es deutsch
  const tr = (s) => (typeof self !== "undefined" && self.I18N ? self.I18N.t(s) : s);
  const pad = (n) => String(n).padStart(2, "0");
  const addMonths = (m, n) => {
    let [y, mo] = m.split("-").map(Number);
    mo += n;
    while (mo > 12) { mo -= 12; y++; }
    while (mo < 1) { mo += 12; y--; }
    return `${y}-${pad(mo)}`;
  };
  const daysIn = (m) => { const [y, mo] = m.split("-").map(Number); return new Date(y, mo, 0).getDate(); };
  const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const median = (arr) => {
    const s = [...arr].sort((a, b) => a - b);
    const mid = s.length >> 1;
    return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
  };
  const monthRange = (from, to) => {
    const out = [];
    for (let m = from; m <= to; m = addMonths(m, 1)) out.push(m);
    return out;
  };

  // ------------------------------------------------------------ Kontext
  // Bündelt alles, was die Auswertungen brauchen. Einmal pro Datenstand bauen.
  function createContext({ transactions, categories, overrides = {}, settings = {}, today = new Date() }) {
    const catMap = new Map(categories.map((c) => [c.id, c]));
    const ctx = {
      transactions,
      catMap,
      overrides,
      large: settings.large_expense_cents ?? 25000,
      learn: settings.forecast_learning !== false,
      dailyPot: settings.daily_mode === "pot",       // Tagesbudget als Topf statt jeden Tag neu verteilt   // Prognose lernt aus Vormonaten und eigenen Fehlern
      todayIso: typeof today === "string" ? today : isoOf(today),
    };
    ctx.currentMonth = ctx.todayIso.slice(0, 7);
    ctx.todayDay = Number(ctx.todayIso.slice(8, 10));
    ctx.isSavings = (t) => !!catMap.get(t.category_id)?.is_savings;
    ctx.recurring = detectRecurring(ctx);
    ctx.classOf = (t) => classify(t, ctx);
    ctx.byMonth = new Map();
    for (const t of transactions) {
      if (!ctx.byMonth.has(t.budget_month)) ctx.byMonth.set(t.budget_month, []);
      ctx.byMonth.get(t.budget_month).push(t);
    }
    const months = [...ctx.byMonth.keys()].sort();
    ctx.firstMonth = months[0] || ctx.currentMonth;
    ctx.lastMonth = months.length && months[months.length - 1] > ctx.currentMonth ? months[months.length - 1] : ctx.currentMonth;
    return ctx;
  }

  // ------------------------------------------------------------ Fixkosten-Erkennung
  function recurringKey(t) {
    return `${t.amount_cents > 0 ? "income" : "expense"}|${norm(t.counterparty)}`;
  }

  function detectRecurring(ctx) {
    const groups = new Map();
    for (const t of ctx.transactions) {
      // Vorgemerkte zählen nicht mit: Betrag kann sich noch ändern
      if (ctx.isSavings(t) || t.pending) continue;
      const pattern = norm(t.counterparty);
      if (!pattern) continue;
      const key = recurringKey(t);
      if (!groups.has(key)) groups.set(key, { key, pattern, kind: t.amount_cents > 0 ? "income" : "expense", items: [] });
      groups.get(key).items.push(t);
    }
    const result = new Map();
    for (const g of groups.values()) {
      const perMonth = new Map();
      for (const t of g.items) perMonth.set(t.budget_month, (perMonth.get(t.budget_month) || 0) + 1);
      const amounts = g.items.map((t) => Math.abs(t.amount_cents));
      const ratio = Math.max(...amounts) / Math.max(1, Math.min(...amounts));
      const auto = perMonth.size >= RECURRING.minMonths
        && Math.max(...perMonth.values()) <= RECURRING.maxPerMonth
        && ratio <= RECURRING.maxAmountRatio;
      const override = ctx.overrides[g.pattern];
      const latest = g.items.reduce((a, b) => (a.booking_date >= b.booking_date ? a : b));
      result.set(g.key, {
        key: g.key,
        pattern: g.pattern,
        kind: g.kind,
        name: latest.counterparty,
        category_id: latest.category_id,
        auto,
        overridden: override !== undefined,
        fixed: override !== undefined ? override : auto,
        amount_cents: Math.abs(latest.amount_cents),
        day: median(g.items.map((t) => Number(t.booking_date.slice(8, 10)))),
        months: new Set(perMonth.keys()),
        lastMonth: [...perMonth.keys()].sort().pop(),
        count: g.items.length,
      });
    }
    return result;
  }

  function classify(t, ctx) {
    if (ctx.isSavings(t)) return "savings";
    const info = ctx.recurring.get(recurringKey(t));
    if (t.amount_cents > 0) return info?.fixed ? "income_regular" : "income_variable";
    if (info?.fixed) return "fixed";
    return -t.amount_cents >= ctx.large ? "large" : "variable";
  }

  // ------------------------------------------------------------ Summen
  function emptyTotals() {
    return {
      income_regular: 0, income_variable: 0, income: 0,
      fixed: 0, variable: 0, large: 0, expense: 0,
      savings: 0, saved_in: 0, saved_out: 0,
      surplus: 0, net: 0, count: 0,
    };
  }

  function addTotals(a, b) {
    const out = emptyTotals();
    for (const k of Object.keys(out)) out[k] = a[k] + b[k];
    return out;
  }

  // Summen für eine Liste von Umsätzen (Ausgaben als positive Beträge).
  function totalsFor(list, ctx) {
    const s = emptyTotals();
    for (const t of list) {
      const a = t.amount_cents;
      switch (ctx.classOf(t)) {
        case "savings":
          if (a < 0) s.saved_in += -a; else s.saved_out += a;
          break;
        case "income_regular": s.income_regular += a; break;
        case "income_variable": s.income_variable += a; break;
        case "fixed": s.fixed += -a; break;
        case "large": s.large += -a; break;
        default: s.variable += -a;
      }
      s.count++;
    }
    s.income = s.income_regular + s.income_variable;
    s.expense = s.fixed + s.variable + s.large;
    s.savings = s.saved_in - s.saved_out;
    s.surplus = s.income - s.expense;
    s.net = s.surplus - s.savings;
    return s;
  }

  const monthTotals = (m, ctx) => totalsFor(ctx.byMonth.get(m) || [], ctx);

  function byCategory(list, ctx) {
    const groups = new Map();
    for (const t of list) {
      if (t.amount_cents >= 0 || ctx.isSavings(t)) continue;
      const k = t.category_id ?? "none";
      const c = ctx.catMap.get(t.category_id);
      if (!groups.has(k)) groups.set(k, { id: t.category_id ?? null, name: c?.name ?? tr("Nicht zugeordnet"), icon: c?.icon ?? "help", total: 0, count: 0 });
      const g = groups.get(k);
      g.total += -t.amount_cents;
      g.count++;
    }
    return [...groups.values()].sort((a, b) => b.total - a.total);
  }

  // ------------------------------------------------------------ Fixkosten schon im Monat?
  // Banken melden Vormerkungen oft unter anderem Namen („Swiss Life Lebensver“ statt „Swiss Life SE“,
  // „all inclusive Fitness“ statt „A.I. Fitness“) und mit leicht anderem Betrag. Eine Zahlung des Monats
  // deckt eine erwartete Fixkosten-Position, wenn Richtung und Betrag passen (±20 % bzw. ±5 €) und der
  // Empfänger gleich ist oder ein Wort teilt. Jede Zahlung deckt höchstens eine Position.
  const COVER_STOP = new Set(["gmbh", "mbh", "ag", "se", "kg", "co", "ug", "ohg", "ev", "eg", "ltd", "inc", "und",
    "der", "die", "das", "von", "fuer", "für", "gruppe", "group", "bank", "sagt", "danke", "deutschland", "germany"]);
  const coverWords = (s) => new Set(norm(s).split(/[^a-z0-9äöüß]+/).filter((w) => w.length >= 3 && !COVER_STOP.has(w)));
  function coverFinder(list) {
    const used = new Set();
    return (info) => {
      const want = info.kind === "income" ? 1 : -1;
      const words = coverWords(info.name);
      let best = null, bestDiff = Infinity;
      for (const t of list) {
        if (used.has(t) || Math.sign(t.amount_cents) !== want) continue;
        const a = Math.abs(t.amount_cents), b = info.amount_cents;
        const diff = Math.abs(a - b);
        if (diff > Math.max(b * 0.2, 500)) continue;
        const same = norm(t.counterparty) === info.pattern;
        if (!same && ![...coverWords(t.counterparty)].some((w) => words.has(w))) continue;
        if (diff < bestDiff) { best = t; bestDiff = diff; }
      }
      if (best) used.add(best);
      return !!best;
    };
  }

  // Tagesbudget k Tage nach heute (siehe Vorschau in monthReport)
  const previewDaily = (budgetLeft, daysLeftIncl, k, income = 0) =>
    budgetLeft / daysLeftIncl + income / Math.max(1, daysLeftIncl - k);
  // Beispiel: 200 € übrig, 10 Tage → heute 20 €, morgen 40 €, übermorgen 60 € (zusammen frei bis dahin)
  // Topf (Einstellung daily_mode = "pot", pot = { spent, days, income }): fester Tagessatz = Geld des ganzen
  // Monats (Übrig + schon frei ausgegeben + noch erwartete Einnahmen) ÷ Tage des Monats; jeden Tag kommt er dazu,
  // was nicht ausgegeben wird, bleibt drin. Heute frei = Übrig − Tagessatz × Tage nach heute (kann negativ sein).
  function fillPreview(preview, budgetLeft, daysLeftIncl, pot = null) {
    if (pot) {
      const rate = (budgetLeft + pot.spent + pot.income) / pot.days;
      return preview.map((p, k) => ({ ...p, daily: rate, available: budgetLeft + p.income - rate * (daysLeftIncl - 1 - k) }));
    }
    let sum = 0;
    return preview.map((p, k) => {
      const daily = previewDaily(budgetLeft, daysLeftIncl, k, p.income);
      sum += daily;
      return { ...p, daily, available: sum };
    });
  }

  // ------------------------------------------------------------ Ausgaben-Rhythmus der Vormonate
  // Kumulierte variable Ausgaben je Tag eines Monats (cum[d] = bis einschl. Tag d).
  function spendCurve(mm, ctx) {
    const D = daysIn(mm);
    const cum = new Array(D + 1).fill(0);
    for (const t of ctx.byMonth.get(mm) || []) {
      if (ctx.classOf(t) !== "variable") continue;
      const bm = t.booking_date.slice(0, 7);
      cum[bm === mm ? Number(t.booking_date.slice(8, 10)) : bm < mm ? 1 : D] += -t.amount_cents;
    }
    for (let d = 1; d <= D; d++) cum[d] += cum[d - 1];
    return { month: mm, D, cum, total: cum[D] };
  }
  // Bis zu HIST_MONTHS abgeschlossene Monate vor m; ein angebrochener erster Monat (Daten erst ab dem 6.) zählt nicht.
  function spendHistory(m, ctx) {
    const out = [];
    for (let k = 1; out.length < HIST_MONTHS && k <= 24; k++) {
      const hm = addMonths(m, -k);
      if (hm >= ctx.currentMonth) continue;
      const list = ctx.byMonth.get(hm);
      if (!list || !list.length) { if (out.length) break; continue; }
      const first = list.reduce((a, t) => (t.booking_date < a ? t.booking_date : a), "9999");
      if (first.slice(0, 7) === hm && Number(first.slice(8, 10)) > 5) break;
      out.push(spendCurve(hm, ctx));
    }
    return out;
  }
  // Ausgaben bis Tag d eines Monats mit D Tagen, auf die Länge des Vormonats umgerechnet
  function cumAt(h, d, D) {
    const x = (d / D) * h.D;
    const i = Math.floor(x);
    if (i >= h.D) return h.total;
    return h.cum[i] + (h.cum[i + 1] - h.cum[i]) * (x - i);
  }
  // Was die Prognose an Tag d für den Rest des Monats erwartet hätte (nur variable Ausgaben, wie in monthReport)
  function predictRemaining(curve, d, hist) {
    const cur = (curve.cum[d] / Math.max(d, PACE_MIN_DAYS)) * (curve.D - d);
    if (!hist.length) return cur;
    const w = d / (d + BLEND_DAYS);
    return w * cur + (1 - w) * median(hist.map((x) => Math.max(0, x.total - cumAt(x, d, curve.D))));
  }
  // Lernt aus eigenen Fehlern: für die abgeschlossenen Vormonate rückwirkend durchrechnen, was die Prognose am
  // 5., 10., 15., 20. und 25. erwartet hätte, und mit dem vergleichen, was danach wirklich ausgegeben wurde.
  // factor = tatsächlich ÷ erwartet (0,7–1,4) gleicht eine dauerhafte Schieflage aus; bias = typische Abweichung
  // (Median, Cent; > 0: zu viel erwartet, Prognose war zu pessimistisch).
  function calibration(ctx) {
    if (ctx._calib !== undefined) return ctx._calib;
    let pred = 0, act = 0;
    const diffs = [];
    const tested = spendHistory(ctx.currentMonth, ctx);
    for (const curve of tested) {
      const hist = spendHistory(curve.month, ctx);
      for (const d of CHECK_DAYS) {
        const p = predictRemaining(curve, Math.min(d, curve.D), hist);
        const a = curve.total - curve.cum[Math.min(d, curve.D)];
        pred += p; act += a; diffs.push(p - a);
      }
    }
    ctx._calib = tested.length >= LEARN_MIN_MONTHS && pred > 0
      ? { factor: Math.min(CALIB_MAX, Math.max(CALIB_MIN, act / pred)), bias: median(diffs), months: tested.length }
      : null;
    return ctx._calib;
  }
  function quantile(arr, q) {
    const s = [...arr].sort((a, b) => a - b);
    if (!s.length) return 0;
    const p = (s.length - 1) * q;
    const i = Math.floor(p);
    return s[i] + (s[Math.min(s.length - 1, i + 1)] - s[i]) * (p - i);
  }

  // ------------------------------------------------------------ Monatsbericht
  function monthReport(m, ctx) {
    const list = ctx.byMonth.get(m) || [];
    const totals = totalsFor(list, ctx);
    const D = daysIn(m);
    const status = m < ctx.currentMonth ? "past" : m === ctx.currentMonth ? "current" : "future";
    const elapsed = status === "past" ? D : status === "current" ? ctx.todayDay : 0;

    // Noch nicht gebuchte Fixkosten und regelmäßige Einnahmen.
    const openFixed = [];
    const expectedIncome = [];
    if (status !== "past") {
      const recent = new Set([addMonths(m, -1), addMonths(m, -2)]);
      const covers = coverFinder(list);
      for (const info of ctx.recurring.values()) {
        if (!info.fixed || info.months.has(m)) continue;
        if (![...info.months].some((x) => recent.has(x))) continue;
        // Schon im Monat, nur anders gemeldet (Vormerkung, anderer Empfängername, Betrag leicht anders)?
        // Dann zählt sie bereits in den Summen und darf nicht noch einmal abgezogen werden.
        if (covers(info)) continue;
        let day = Math.min(info.day, D);
        const overdue = status === "current" && day < ctx.todayDay;
        if (overdue) day = ctx.todayDay;
        const item = { name: info.name, pattern: info.pattern, amount_cents: info.amount_cents, day, overdue, category_id: info.category_id };
        (info.kind === "expense" ? openFixed : expectedIncome).push(item);
      }
      openFixed.sort((a, b) => a.day - b.day);
      expectedIncome.sort((a, b) => a.day - b.day);
    }
    const openFixedTotal = openFixed.reduce((s, x) => s + x.amount_cents, 0);
    const expectedIncomeTotal = expectedIncome.reduce((s, x) => s + x.amount_cents, 0);

    const budgetLeft = totals.net - openFixedTotal;
    const daysLeftIncl = status === "current" ? D - ctx.todayDay + 1 : status === "future" ? D : 0;
    const dailyBudget = daysLeftIncl > 0 ? budgetLeft / daysLeftIncl : null;

    // ---------------- Prognose: was bis Monatsende noch ausgegeben wird (ohne Fixkosten und große Einzelausgaben)
    // a) aus diesem Monat: bisheriges Tempo, in der ersten Woche auf mind. 7 Tage verteilt, damit ein Einkauf
    //    am 1. nicht gleich hochgerechnet wird;
    // b) gelernt aus bis zu 6 Vormonaten: was dort ab dem gleichen Monatstag noch ausgegeben wurde (Median).
    // Mischung: dieser Monat zählt mit elapsed ÷ (elapsed + 7) – am 1. wenig, am 15. rund 70 %.
    const dayNow = status === "current" ? elapsed : 0;     // bis einschl. dieses Tages gebucht
    const remDays = D - dayNow;
    const hist = status === "past" || !ctx.learn ? [] : spendHistory(m, ctx);
    const calib = status === "past" || !ctx.learn ? null : calibration(ctx);
    const corr = calib ? calib.factor : 1;
    const learned = hist.length >= LEARN_MIN_MONTHS;
    let pace;
    if (status === "past") pace = totals.variable / D;
    else if (elapsed === 0) pace = 0;
    else pace = totals.variable / Math.max(elapsed, PACE_MIN_DAYS);
    const curRem = pace * remDays;
    const histRems = hist.map((h) => Math.max(0, h.total - cumAt(h, dayNow, D)));
    const weight = status === "past" ? 1 : !hist.length ? (status === "current" ? 1 : 0) : elapsed / (elapsed + BLEND_DAYS);
    const histRem = hist.length ? median(histRems) : 0;
    const remaining = status === "past" ? 0 : (weight * curRem + (1 - weight) * histRem) * corr;
    const forecastEnd = status === "past" ? totals.net : Math.round(budgetLeft + expectedIncomeTotal - remaining);
    // Spanne: wie stark die Vormonate ab hier schwankten (mittlere 60 %), mindestens 10 % des Rests;
    // ohne genug Vormonate pauschal ±25 %
    const spread = status === "past" ? 0 : learned
      ? Math.max(((quantile(histRems, 0.8) - quantile(histRems, 0.2)) / 2) * corr, remaining * 0.1)
      : remaining * 0.25;
    const forecastLow = Math.round(forecastEnd - spread);
    const forecastHigh = Math.round(forecastEnd + spread);

    // Anteil des Rests, der bis Tag d ausgegeben ist: Rhythmus der Vormonate, gemischt mit gleichmäßig
    const done = (d) => {
      if (remDays <= 0) return 1;
      const lin = (d - dayNow) / remDays;
      if (!hist.length || histRem <= 0) return lin;
      const h = Math.min(1, Math.max(0, median(hist.map((x) => cumAt(x, d, D) - cumAt(x, dayNow, D))) / histRem));
      return weight * lin + (1 - weight) * h;
    };

    // Vorschau heute, morgen, übermorgen: Tagesbudget = (Einnahmen − Abgebuchtes − noch offene Fixkosten)
    // ÷ Tage bis Monatsende (erwartete Einnahmen bis dahin heben es an). Angezeigt wird, was bis zu diesem
    // Tag zusammen frei ist, wenn bis dahin nichts ausgegeben wird (`available`, siehe fillPreview).
    // Topf: was diesen Monat schon frei ausgegeben wurde (ohne Fixkosten und Sparen)
    const potFor = () => (ctx.dailyPot ? { spent: totals.variable + totals.large, days: D, income: expectedIncomeTotal } : null);
    let preview = [];
    if (status === "current") {
      for (let k = 0; k < 3 && ctx.todayDay + k <= D; k++) {
        const day = ctx.todayDay + k;
        const income = expectedIncome.filter((x) => x.day > ctx.todayDay && x.day <= day).reduce((s, x) => s + x.amount_cents, 0);
        preview.push({
          day,
          iso: `${m}-${pad(day)}`,
          income,
          due: openFixed.filter((x) => x.day === day),
          incoming: expectedIncome.filter((x) => x.day === day),
        });
      }
      preview = fillPreview(preview, budgetLeft, daysLeftIncl, potFor());
    }

    // Verlauf: was am Ende jedes Tages bis Monatsende frei war (wie „Übrig bis Monatsende“): heute = budgetLeft,
    // davor ohne alles, was danach kam – außer Fixkosten, die von Anfang an eingeplant sind.
    const dayIndex = (t) => {
      const bm = t.booking_date.slice(0, 7);
      const d = bm === m ? Number(t.booking_date.slice(8, 10)) : bm < m ? 1 : D;   // z. B. Gehalt vom Vormonat ab Tag 1
      return status === "current" ? Math.min(d, elapsed) : d;                      // Vormerkungen mit Datum in der Zukunft
    };
    const perDay = new Array(D + 2).fill(0);
    for (const t of list) if (ctx.classOf(t) !== "fixed") perDay[dayIndex(t)] += t.amount_cents;
    const lastDay = status === "past" ? D : elapsed;
    const actual = [];
    for (let d = lastDay, later = 0; d >= 1; d--) { actual.push({ day: d, value: Math.round(budgetLeft - later) }); later += perDay[d]; }
    actual.reverse();
    const forecast = [];
    if (status !== "past") {
      const start = Math.max(dayNow, 1);
      for (let d = start; d <= D; d++) {
        const inc = expectedIncome.filter((x) => x.day > dayNow && x.day <= d).reduce((s, x) => s + x.amount_cents, 0);
        const k = done(d);
        const value = d === D ? forecastEnd : Math.round(budgetLeft + inc - remaining * k);
        forecast.push({ day: d, value, lo: Math.round(value - spread * k), hi: Math.round(value + spread * k) });
      }
    }
    // „So läuft es sonst“: gleicher Start, Ausgaben wie im Median der Vormonate
    const typical = [];
    if (status !== "past" && learned) {
      const base = budgetLeft + totals.variable;
      for (let d = 1; d <= D; d++) {
        const inc = expectedIncome.filter((x) => x.day > dayNow && x.day <= d).reduce((s, x) => s + x.amount_cents, 0);
        typical.push({ day: d, value: Math.round(base + inc - median(hist.map((x) => cumAt(x, d, D)))) });
      }
    }
    const halves = hist.filter((h) => h.total > 0).map((h) => cumAt(h, D / 2, D) / h.total);
    const firstHalfShare = halves.length >= LEARN_MIN_MONTHS ? median(halves) : null;
    const outlook = status === "past" ? null
      : forecastEnd < 0 ? "minus"
      : status === "current" && learned && weight < 0.4 ? "early"
      : forecastLow < 0 ? "tight" : "ok";

    return {
      month: m, status, days: D, elapsed, daysLeftIncl,
      totals, openFixed, openFixedTotal, expectedIncome, expectedIncomeTotal,
      pace, remaining, remainingDaily: remDays > 0 ? remaining / remDays : 0, weight, learnedMonths: hist.length,
      pot: status === "current" ? potFor() : null,
      firstHalfShare, outlook, learning: ctx.learn, calibration: calib, budgetLeft, dailyBudget, forecastEnd, forecastLow, forecastHigh, preview,
      series: { actual, forecast, typical },
      byCategory: byCategory(list, ctx),
    };
  }

  // ------------------------------------------------------------ Statistik
  function periodList(period, value, ctx) {
    if (period === "month") return [value];
    if (period === "year") return monthRange(`${value}-01`, `${value}-12`).filter((m) => m <= ctx.lastMonth);
    return monthRange(ctx.firstMonth, ctx.lastMonth);
  }

  function stats(period, value, ctx) {
    const months = periodList(period, value, ctx);
    const rows = months.map((m) => ({ month: m, ...monthTotals(m, ctx) }));
    const withData = rows.filter((r) => r.count > 0);
    const totals = rows.reduce((a, r) => addTotals(a, r), emptyTotals());
    const list = months.flatMap((m) => ctx.byMonth.get(m) || []);
    const n = Math.max(1, withData.length);
    const average = {};
    for (const k of ["income", "expense", "fixed", "variable", "large", "savings", "surplus"]) average[k] = totals[k] / n;

    // Vergleich mit dem vorigen Zeitraum
    let previous = null, previousMonths = 0;
    if (period === "month") { previous = monthTotals(addMonths(value, -1), ctx); previousMonths = 1; }
    if (period === "year") {
      const prevRows = periodList("year", String(Number(value) - 1), ctx).map((m) => monthTotals(m, ctx));
      previous = prevRows.reduce((a, r) => addTotals(a, r), emptyTotals());
      previousMonths = prevRows.filter((r) => r.count > 0).length;
      if (!previousMonths) previous = null;
    }

    // Jahre (für "Alles")
    const years = [];
    if (period === "all") {
      const byYear = new Map();
      for (const r of rows) {
        const y = r.month.slice(0, 4);
        byYear.set(y, addTotals(byYear.get(y) || emptyTotals(), r));
      }
      for (const [year, t] of byYear) years.push({ year, ...t });
    }

    return { period, value, months: rows, monthsWithData: withData.length, totals, average, previous, previousMonths, years, byCategory: byCategory(list, ctx) };
  }

  // Angesparter Überschuss über die ganze Zeit (Monat für Monat aufaddiert).
  // ------------------------------------------------------------ Ersparnisse
  // Wohin das Geld geht: je Spartopf (= Spar-Kategorie) dieser Monat, insgesamt
  // und der Monatsschnitt, dazu Hinweise auf Buchungen, die wohl falsch sitzen.
  // Grundlage sind nur die Überweisungen, die die App sieht (keine Kontostände).
  const counterpartyKey = (s) => String(s || "").toLowerCase().replace(/[^a-zäöüß ]+/g, " ").split(/\s+/).filter(Boolean).join(" ");
  const SAVINGS_WORDS = /spar(plan|en|konto|rate)|invest|depot|\betf\b|tagesgeld|extra-?konto|festgeld|bauspar|wertpapier|vermögenswirksam/i;
  const CARD_PAYMENT = /kaufumsatz|visa card|girocard|mastercard|kartenzahlung/i;

  function savingsOverview(ctx) {
    const booked = ctx.transactions.filter((t) => !t.pending);
    const saved = booked.filter((t) => ctx.isSavings(t));
    const pots = new Map();
    for (const t of saved) {
      const c = ctx.catMap.get(t.category_id);
      if (!pots.has(c.id)) pots.set(c.id, { id: c.id, name: c.name, icon: c.icon, thisMonth: 0, total: 0, count: 0, months: new Set(), recipients: new Map() });
      const p = pots.get(c.id);
      const v = -t.amount_cents;   // Einzahlen positiv, Abheben negativ
      p.total += v;
      p.count++;
      p.months.add(t.budget_month);
      if (t.budget_month === ctx.currentMonth) p.thisMonth += v;
      // Wer bekommt das Geld? Empfänger, bei Überweisungen an sich selbst lieber der Zweck
      const who = t.counterparty || "?";
      const r = p.recipients.get(who) || { name: who, purpose: t.purpose || "", total: 0, count: 0 };
      r.total += v;
      r.count++;
      p.recipients.set(who, r);
    }
    const months = Math.max(1, monthRange(ctx.firstMonth, ctx.currentMonth).length);
    const list = [...pots.values()].map((p) => ({
      ...p, months: p.months.size, avg: Math.round(p.total / months),
      recipients: [...p.recipients.values()].sort((a, b) => b.total - a.total),
    })).sort((a, b) => b.total - a.total);

    // Prüfen: (1) klingt nach Sparen, zählt aber als Ausgabe
    //         (2) gleicher Empfänger und Zweck wie eine Ersparnis, aber anders zugeordnet
    //         (3) Kartenzahlung in einer Spar-Kategorie (eher ein Einkauf)
    // Muster, die mindestens zweimal als Ersparnis vorkommen (kein Einkauf) – ein
    // einzelner Ausreißer im Spartopf soll nicht alle ähnlichen Umsätze melden
    const keyOf = (t) => `${counterpartyKey(t.counterparty)}|${counterpartyKey(t.purpose).split(" ").slice(0, 3).join(" ")}`;
    const keyCount = new Map();
    for (const t of saved) if (!CARD_PAYMENT.test(t.purpose || "")) keyCount.set(keyOf(t), (keyCount.get(keyOf(t)) || 0) + 1);
    const savedKeys = new Set([...keyCount].filter(([, n]) => n >= 2).map(([k]) => k));
    const checks = [];
    for (const t of booked) {
      if (ctx.isSavings(t)) {
        if (t.amount_cents < 0 && CARD_PAYMENT.test(t.purpose || "") && !SAVINGS_WORDS.test(t.counterparty || "")) checks.push({ tx: t, reason: "card" });
        continue;
      }
      if (t.amount_cents >= 0) continue;
      if (savedKeys.has(keyOf(t))) checks.push({ tx: t, reason: "like_other" });
      else if (SAVINGS_WORDS.test(`${t.counterparty} ${t.purpose}`)) checks.push({ tx: t, reason: "words" });
    }
    checks.sort((a, b) => b.tx.booking_date.localeCompare(a.tx.booking_date));

    return {
      pots: list,
      thisMonth: list.reduce((s, p) => s + p.thisMonth, 0),
      total: list.reduce((s, p) => s + p.total, 0),
      avg: Math.round(list.reduce((s, p) => s + p.total, 0) / months),
      since: ctx.firstMonth,
      checks,
    };
  }

  function cumulative(ctx, upto = ctx.lastMonth) {
    let surplus = 0, savings = 0;
    return monthRange(ctx.firstMonth, upto).map((m) => {
      const t = monthTotals(m, ctx);
      surplus += t.surplus;
      savings += t.savings;
      return { month: m, surplus: t.surplus, cumSurplus: surplus, cumSavings: savings };
    });
  }

  function recurringList(ctx) {
    return [...ctx.recurring.values()]
      .filter((r) => r.fixed || r.auto || r.overridden || r.months.size >= 2)
      .sort((a, b) => Number(b.fixed) - Number(a.fixed) || b.amount_cents - a.amount_cents);
  }

  // ------------------------------------------------------------ Suche
  // Sucht in Empfänger, Verwendungszweck, Kategorie, IBAN und Betrag.
  // Mehrere Wörter müssen alle vorkommen ("amazon 2026" findet nur Treffer mit beidem).
  const amountText = (cents) => (Math.abs(cents) / 100).toFixed(2).replace(".", ",");

  function searchTransactions(ctx, query, range = "all") {
    // Beträge vereinheitlichen: "39.95" und "1.234,56" werden wie "39,95" bzw. "1234,56" gesucht.
    const fixAmount = (t) => (/^\d+\.\d{1,2}$/.test(t) ? t.replace(".", ",") : /^\d{1,3}(\.\d{3})+(,\d+)?$/.test(t) ? t.replace(/\./g, "") : t);
    const terms = norm(query).split(" ").map((t) => fixAmount(t.replace(/€/g, ""))).filter(Boolean);
    if (!terms.length) return null;
    let months;
    if (range === "month") months = [ctx.currentMonth];
    else if (range === "year") months = monthRange(`${ctx.currentMonth.slice(0, 4)}-01`, ctx.currentMonth);
    else months = monthRange(ctx.firstMonth, ctx.currentMonth);
    const inRange = new Set(months);
    const list = ctx.transactions.filter((t) => {
      if (!inRange.has(t.budget_month)) return false;
      const cat = ctx.catMap.get(t.category_id);
      const hay = `${haystack(t)} ${norm(cat?.name || tr("Nicht zugeordnet"))} ${amountText(t.amount_cents)} ${t.booking_date}`;
      return terms.every((term) => hay.includes(term));
    }).sort((a, b) => b.booking_date.localeCompare(a.booking_date));
    let expense = 0, income = 0, saved = 0;
    for (const t of list) {
      if (ctx.isSavings(t)) saved -= t.amount_cents;
      else if (t.amount_cents < 0) expense -= t.amount_cents;
      else income += t.amount_cents;
    }
    return { list, count: list.length, expense, income, saved, months: months.length, perMonth: expense / Math.max(1, months.length) };
  }

  // ------------------------------------------------------------ Vermögen
  // Konten: Girokonto, Sparkonten, Depots, Kredite. Jedes Konto hat Stichtagswerte
  // (von Hand oder von der Bank). Dazwischen und davor rechnet die App mit den
  // Umbuchungen vom Girokonto weiter, Kredite mit dem Tilgungsplan.
  const ibanKey = (s) => String(s || "").replace(/\s+/g, "").toLowerCase();
  const haystack = (t) => `${norm(`${t.counterparty} ${t.purpose}`)} ${ibanKey(t.counterparty_iban)}`;
  const monthIdx = (iso) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7)) - 1;
  const monthEnd = (m, todayIso) => { const e = `${m}-${pad(daysIn(m))}`; return e > todayIso ? todayIso : e; };

  // Umsätze des Girokontos, die zu diesem Konto gehören.
  function linkedTransfers(acc, transactions) {
    if (acc.type === "giro") return transactions;
    if (!acc.match) return [];
    return transactions.filter((t) => haystack(t).includes(acc.match));
  }
  // Was ein Umsatz für das Konto bedeutet: aufs Sparkonto überwiesen = mehr drauf.
  const flowOf = (acc, t) => (acc.type === "giro" ? t.amount_cents : -t.amount_cents);

  // Restschuld am Tag iso, ausgehend vom eingetragenen Stand: Monat für Monat Zins und Rate, dazu Sondertilgungen
  // ab dem Tag des Stands in ihrem Monat (davor stecken sie schon im eingetragenen Betrag; am selben Tag gilt:
  // erst der Stand, dann die Sondertilgung – so wie man sie meist nachträgt). Rückwärts genauso.
  function loanValueAt(acc, snap, iso) {
    const r = (acc.loan_rate_percent || 0) / 100 / 12;
    const pay = acc.loan_payment_cents || 0;
    const extras = acc.extra_payments || [];
    const sum = (k, lo, hi, loIncl) => extras.filter((x) => monthIdx(x.date) === k && (loIncl ? x.date >= lo : x.date > lo) && (loIncl ? x.date <= hi : x.date < hi))
      .reduce((s, x) => s + x.amount_cents, 0);
    const from = monthIdx(snap.date), to = monthIdx(iso);
    let b = snap.value_cents;
    if (to >= from) {
      b = Math.max(0, b - sum(from, snap.date, iso, true));
      for (let k = from + 1; k <= to; k++) b = Math.max(0, b * (1 + r) - pay - sum(k, snap.date, iso, true));
    } else {
      b += sum(from, iso, snap.date);
      for (let k = from - 1; k >= to; k--) b = (b + pay) / (1 + r) + sum(k, iso, snap.date);
    }
    return Math.round(b);
  }

  function accountValueAt(acc, iso, transactions) {
    const values = [...(acc.values || [])].sort((a, b) => a.date.localeCompare(b.date));
    if (!values.length) return null;
    let snap = null;
    for (const v of values) if (v.date <= iso) snap = v;
    const exact = snap && snap.date === iso;
    if (!snap) snap = values[0];
    if (acc.type === "loan") return { value: loanValueAt(acc, snap, iso), estimated: !exact, snapDate: snap.date };
    let v = snap.value_cents;
    // Vorgemerkte Umsätze stecken nicht im gebuchten Stand der Bank. Beim
    // Girokonto zählen die fälligen trotzdem mit – so wie in der Banking-App.
    const linked = linkedTransfers(acc, transactions).filter((t) => !t.pending);
    let pendingCents = 0;
    if (acc.type === "giro" && iso >= snap.date) {
      for (const t of transactions) if (t.pending && t.booking_date <= iso) pendingCents += t.amount_cents;
      v += pendingCents;
    }
    let interest = 0;
    if (iso >= snap.date) {
      for (const t of linked) if (t.booking_date > snap.date && t.booking_date <= iso) v += flowOf(acc, t);
      // Sparkonto mit Zinssatz: Zinsen seit dem letzten eingetragenen Stand schätzen (taggenau, ohne Zinseszins;
      // Banken schreiben sie meist erst zum Quartals- oder Jahresende gut – deshalb nur eine Schätzung)
      if (acc.type === "savings" && acc.loan_rate_percent > 0) {
        const days = (a, b) => Math.max(0, (Date.parse(b) - Date.parse(a)) / 864e5);
        const r = acc.loan_rate_percent / 100 / 365;
        interest = snap.value_cents * r * days(snap.date, iso);
        for (const t of linked) if (t.booking_date > snap.date && t.booking_date <= iso) interest += flowOf(acc, t) * r * days(t.booking_date, iso);
        interest = Math.max(0, Math.round(interest));
        v += interest;
      }
    } else {
      for (const t of linked) if (t.booking_date > iso && t.booking_date <= snap.date) v -= flowOf(acc, t);
      // Ein Sparkonto oder Depot kann nicht ins Minus gehen: dann gab es das Konto noch nicht.
      if (acc.type !== "giro" && v < 0) v = 0;
    }
    return { value: v, estimated: !exact, snapDate: snap.date, pendingCents, interest };
  }

  function loanInfo(acc, balance, todayIso) {
    const r = (acc.loan_rate_percent || 0) / 100 / 12;
    const pay = acc.loan_payment_cents || 0;
    const out = { balance, payment: pay, months: null, payoffMonth: null, interestLeft: null, progress: null, interestThisMonth: Math.round(balance * r) };
    if (acc.loan_original_cents) out.progress = Math.max(0, Math.min(1, 1 - balance / acc.loan_original_cents));
    if (!pay || pay <= balance * r) return out;   // Rate deckt die Zinsen nicht
    let b = balance, n = 0, interest = 0;
    while (b > 0 && n < 600) { const i = b * r; interest += i; b = b + i - pay; n++; }
    out.months = n;
    out.payoffMonth = addMonths(todayIso.slice(0, 7), n);
    out.interestLeft = Math.round(interest);
    return out;
  }

  function wealth(ctx, accounts) {
    const tx = ctx.transactions;
    const today = ctx.todayIso;
    const items = accounts.map((acc) => {
      const cur = accountValueAt(acc, today, tx);
      const item = { ...acc, current: cur ? cur.value : null, estimated: cur ? cur.estimated : false, pendingCents: cur?.pendingCents || 0,
        interest: cur?.interest || 0 };
      const values = [...(acc.values || [])].sort((a, b) => a.date.localeCompare(b.date));
      item.lastValueDate = values.length ? values[values.length - 1].date : null;
      const linked = linkedTransfers(acc, tx);
      if (acc.type === "depot" && values.length && cur) {
        const first = values[0];
        const contributions = linked.filter((t) => t.booking_date > first.date && t.booking_date <= today).reduce((s, t) => s + flowOf(acc, t), 0);
        // Wertentwicklung: nur die Bewertungen zählen, Einzahlungen werden herausgerechnet
        const last = values[values.length - 1];
        const contribToLast = linked.filter((t) => t.booking_date > first.date && t.booking_date <= last.date).reduce((s, t) => s + flowOf(acc, t), 0);
        const base = first.value_cents + contribToLast;
        item.depot = {
          since: first.date,
          contributions,
          gain: last.value_cents - base,
          gainPct: base ? (last.value_cents - base) / base : 0,
          stale: monthIdx(today) - monthIdx(last.date) >= 2 || (Date.parse(today) - Date.parse(last.date)) / 86400000 > 45,
        };
      }
      if (acc.type === "savings" || acc.type === "depot") {
        const from = `${addMonths(today.slice(0, 7), -3)}-01`;
        item.monthlyIn = linked.filter((t) => t.booking_date >= from && t.booking_date < `${today.slice(0, 7)}-01`).reduce((s, t) => s + flowOf(acc, t), 0) / 3;
      }
      if (acc.type === "loan" && cur) {
        item.loan = loanInfo(acc, cur.value, today);
        // Sondertilgungen nach dem letzten eingetragenen Stand: was sie bisher gebracht haben (gegenüber ohne)
        const extras = (acc.extra_payments || []).filter((x) => x.date >= cur.snapDate && x.date <= today);
        if (extras.length) {
          const base = accountValueAt({ ...acc, extra_payments: [] }, today, tx).value;
          const without = loanInfo(acc, base, today);
          const paid = extras.reduce((s, x) => s + x.amount_cents, 0);
          item.loan.extra = {
            total: paid,
            monthsEarlier: without.months != null && item.loan.months != null ? without.months - item.loan.months : null,
            // gesparte Zinsen = künftig weniger Zinsen + seit der Sondertilgung schon weniger angefallen
            interestSaved: without.interestLeft != null && item.loan.interestLeft != null
              ? Math.round(without.interestLeft - item.loan.interestLeft + (base - cur.value - paid)) : null,
          };
        }
        // Rate in diesem Monat schon abgebucht? (Überweisungen, die zum Kredit passen)
        if (acc.match) {
          const outs = linked.filter((t) => t.amount_cents < 0 && !t.pending);
          const month = today.slice(0, 7);
          const paid = outs.filter((t) => t.booking_date.slice(0, 7) === month);
          const days = outs.filter((t) => t.booking_date.slice(0, 7) < month).map((t) => Number(t.booking_date.slice(8, 10))).sort((a, b) => a - b);
          const usualDay = days.length ? days[Math.floor(days.length / 2)] : null;
          item.loanPayment = {
            month,
            paid: paid.length > 0,
            date: paid.length ? paid[paid.length - 1].booking_date : null,
            amount: paid.reduce((s, t) => s - t.amount_cents, 0),
            usualDay,
            // erst als „fehlt“ melden, wenn der übliche Abbuchungstag ein paar Tage vorbei ist
            late: !paid.length && usualDay !== null && ctx.todayDay > usualDay + 3,
          };
        }
      }
      return item;
    });

    const counted = items.filter((a) => a.include_in_total && a.current != null);
    const assets = counted.filter((a) => a.type !== "loan").reduce((s, a) => s + a.current, 0);
    const debts = counted.filter((a) => a.type === "loan").reduce((s, a) => s + a.current, 0);

    const series = [];
    const included = accounts.filter((a) => a.include_in_total && (a.values || []).length);
    for (const m of monthRange(ctx.firstMonth, ctx.currentMonth)) {
      const iso = monthEnd(m, today);
      let a = 0, d = 0;
      for (const acc of included) {
        const v = accountValueAt(acc, iso, tx);
        if (!v) continue;
        if (acc.type === "loan") d += v.value; else a += v.value;
      }
      series.push({ month: m, date: iso, assets: a, debts: d, net: a - d });
    }

    const groups = [
      { type: "giro", title: "Girokonto" },
      { type: "savings", title: "Sparen" },
      { type: "depot", title: "Investieren" },
      { type: "loan", title: "Kredit" },
    ].map((g) => {
      const list = items.filter((a) => a.type === g.type);
      return { ...g, items: list, total: list.reduce((s, a) => s + (a.current || 0), 0) };
    }).filter((g) => g.items.length);

    return { items, groups, assets, debts, net: assets - debts, series };
  }

  // ------------------------------------------------------------ Sparziele
  // Das Geld bleibt auf dem Girokonto. Je Monat gibt es eine Rate, die im Budget eingeplant wird.
  // Fürs Ziel zählt, was am Monatsende übrig bleibt (Überschuss), höchstens aber die Rate.
  // Reicht der Überschuss nicht für alle Raten, wird er im Verhältnis der Raten verteilt;
  // ein Minus-Monat zieht im selben Verhältnis wieder ab (nie unter 0).
  const monthsBetween = (a, b) => (Number(b.slice(0, 4)) * 12 + Number(b.slice(5, 7))) - (Number(a.slice(0, 4)) * 12 + Number(a.slice(5, 7)));

  // Taggenaue Ziele (start_date/end_date): Tage des Monats m, die im Zeitraum liegen, und Tage ab dort bis zum Ende
  const dayNo = (iso) => Math.round(Date.parse(iso + "T12:00:00Z") / 86400000);
  function goalWindow(g, m) {
    const mStart = `${m}-01`, mEnd = `${m}-${pad(daysIn(m))}`;
    const from = g.start_date && g.start_date > mStart ? g.start_date : mStart;
    const to = g.end_date < mEnd ? g.end_date : mEnd;
    return { inMonth: Math.max(0, dayNo(to) - dayNo(from) + 1), left: dayNo(g.end_date) - dayNo(from) + 1 };
  }

  function goalRate(s, m) {
    const g = s.goal;
    if (s.reached || m < g.start_month) return 0;
    const rest = g.target_cents - s.saved;
    if (rest <= 0) return 0;
    if (g.end_date) {
      if (m >= g.end_date.slice(0, 7)) return rest;               // letzter Monat (oder schon vorbei): der ganze Rest
      const w = goalWindow(g, m);
      return w.left > 0 ? Math.ceil((rest * w.inMonth) / w.left) : rest;
    }
    if (g.target_month) return Math.ceil(rest / Math.max(1, monthsBetween(m, g.target_month) + 1));
    return Math.min(rest, g.monthly_cents || 0);
  }

  function distribute(rates, surplus) {
    const total = rates.reduce((a, b) => a + b, 0);
    if (!total) return rates.map(() => 0);
    if (surplus >= total) return rates.slice();
    return rates.map((r) => Math.round((r * surplus) / total));
  }

  function step(states, m, surplus, record) {
    const rates = states.map((s) => goalRate(s, m));
    const credits = distribute(rates, surplus);
    states.forEach((s, i) => {
      if (m < s.goal.start_month || s.reached) return;
      const before = s.saved;
      s.saved = Math.max(0, s.saved + credits[i]);
      // was tatsächlich dazukam bzw. wegging (ein Minus-Monat kann das Ziel nicht unter 0 drücken)
      if (record) s.history.push({ month: m, rate: rates[i], credit: s.saved - before });
      if (s.saved >= s.goal.target_cents) s.reached = m;
    });
    return { rates, credits };
  }

  function goalsReport(ctx, goals) {
    const active = (goals || []).filter((g) => !g.archived);
    const cur = ctx.currentMonth;
    const states = active.map((g) => ({ goal: g, saved: g.start_cents || 0, history: [], reached: null }));
    if (!states.length) return { goals: [], planned: 0 };

    // Abgeschlossene Monate: tatsächlicher Überschuss
    const first = active.map((g) => g.start_month).sort()[0];
    for (let m = first; m < cur; m = addMonths(m, 1)) step(states, m, monthTotals(m, ctx).surplus, true);

    // Laufender Monat: Rate ist eingeplant; was voraussichtlich dazukommt, sagt die Prognose der Übersicht
    const report = monthReport(cur, ctx);
    const ratesNow = states.map((s) => goalRate(s, cur));
    const expectedNow = distribute(ratesNow, report.forecastEnd);
    // Ist das Geld für die Raten jetzt noch da? (Übrig bis Monatsende + noch erwartete Einnahmen)
    const coverNow = distribute(ratesNow, report.budgetLeft + report.expectedIncomeTotal);

    // Prognose: Schnitt der letzten 3 abgeschlossenen Monate mit Umsätzen
    const past = [];
    for (let m = addMonths(cur, -1); past.length < 3 && m >= ctx.firstMonth; m = addMonths(m, -1)) past.push(monthTotals(m, ctx).surplus);
    const avg = past.length ? past.reduce((a, b) => a + b, 0) / past.length : report.forecastEnd;
    const sim = states.map((s, i) => ({ goal: s.goal, saved: Math.max(0, s.saved + (s.reached ? 0 : expectedNow[i])), history: [], reached: s.reached }));
    sim.forEach((s) => { if (!s.reached && s.saved >= s.goal.target_cents) s.reached = cur; });
    if (avg > 0) for (let m = addMonths(cur, 1), n = 0; n < 240 && sim.some((s) => !s.reached); m = addMonths(m, 1), n++) step(sim, m, avg, false);

    // Bewertung (1.30.0): „gefährdet“ erst, wenn die Zeit zu knapp wird und das Geld nicht mehr da ist:
    //   ok    = Rate dieses Monats ist noch gedeckt und das Ziel ist bis zum Enddatum schaffbar
    //   watch = diesen Monat reicht es nicht (ganz), das Ziel ist aber weiter schaffbar (Rate ab nächstem Monat höher)
    //   late  = schaffbar nur mit mehr pro Monat, als in den letzten Monaten im Schnitt übrig blieb
    // Schaffbar: Summe der ab nächstem Monat nötigen Raten aller Ziele ≤ Schnitt-Überschuss (ohne Vormonate: ja).
    const months = (g) => (g.target_month ? monthsBetween(cur, g.target_month) : null);   // Monate nach dem laufenden
    const keepNow = states.map((s, i) => Math.min(ratesNow[i], Math.max(0, coverNow[i])));
    const needFrom = (s, i, kept) => {
      const g = s.goal, left = months(g);
      if (s.reached) return 0;
      if (!g.target_month) return Math.min(g.target_cents - s.saved - kept, g.monthly_cents || 0);
      return left > 0 ? Math.max(0, Math.ceil((g.target_cents - s.saved - kept) / left)) : 0;
    };
    const needs = states.map((s, i) => needFrom(s, i, keepNow[i]));
    const needsNone = states.map((s, i) => needFrom(s, i, 0));
    const capacity = past.length ? avg : null;
    const fits = (list) => capacity == null || list.reduce((a, b) => a + b, 0) <= Math.max(0, capacity);
    const feasible = fits(needs), feasibleIfNone = fits(needsNone);

    const result = states.map((s, i) => {
      const g = s.goal;
      const rate = ratesNow[i];
      const reach = sim[i].reached;
      const monthOk = keepNow[i] >= rate;
      let status = null, lateBy = 0, needNext = null, planned = null, plannedMonthEnd = null;
      if (s.reached) status = "reached";
      else if (g.target_month) {
        lateBy = reach ? Math.max(0, monthsBetween(g.target_month, reach)) : null;
        const left = months(g);
        // letzter Monat: schaffbar nur, wenn das Geld jetzt da ist
        const ok = left > 0 ? feasible : monthOk;
        status = !ok ? "late" : monthOk ? "ok" : "watch";
        needNext = left > 0 ? needs[i] : null;
        const total = monthsBetween(g.start_month, g.target_month) + 1;
        const done = Math.min(total, Math.max(0, monthsBetween(g.start_month, cur)));
        planned = Math.round((g.start_cents || 0) + (g.target_cents - (g.start_cents || 0)) * (done / total));
        // Soll am Ende dieses Monats (für den Strich und „Ende November sollten es … sein“)
        let frac = Math.min(total, done + 1) / total;
        if (g.end_date && g.start_date) {
          const end = `${cur}-${pad(daysIn(cur))}`;
          frac = Math.min(1, Math.max(0, (dayNo(end < g.end_date ? end : g.end_date) - dayNo(g.start_date) + 1) / (dayNo(g.end_date) - dayNo(g.start_date) + 1)));
        }
        plannedMonthEnd = Math.round((g.start_cents || 0) + (g.target_cents - (g.start_cents || 0)) * frac);
      } else if (!monthOk && rate > 0) status = "watch";           // ohne Datum: nur „diesen Monat reicht es nicht“
      // Tage des laufenden Monats, auf die sich die Rate verteilt (taggenau: nur die im Zeitraum)
      const days = g.end_date ? Math.max(1, goalWindow(g, cur).inMonth) : daysIn(cur);
      return {
        goal: g, saved: s.saved, reached: s.reached, rate, perDay: rate / days,
        expectedNow: expectedNow[i], coverNow: keepNow[i], monthOk, forecastOk: expectedNow[i] >= rate,
        needIfNone: g.target_month && months(g) > 0 ? needsNone[i] : null, feasibleIfNone,
        reach, status, lateBy, needNext, planned, plannedMonthEnd,
        history: s.history.slice(-3),
      };
    });
    const plannedNow = ratesNow.reduce((a, b) => a + b, 0);
    // Tipp: höchstens so viel pro Tag (variabel) ausgeben, damit alle Raten dieses Monats drin sind
    const remDays = report.days - report.elapsed;
    const tipDaily = remDays > 0 ? (report.budgetLeft + report.expectedIncomeTotal - plannedNow) / remDays : null;
    // so viel pro Tag rechnet die Prognose bis Monatsende noch an Ausgaben
    const paceDaily = remDays > 0 ? (report.budgetLeft + report.expectedIncomeTotal - report.forecastEnd) / remDays : null;
    return { goals: result, planned: plannedNow, avgSurplus: avg, hasHistory: past.length > 0, forecastEnd: report.forecastEnd, tipDaily, paceDaily };
  }

  // ------------------------------------------------------------ Heatmap: Ausgaben je Tag
  // mode "variable": nur variable Ausgaben (ohne Fixkosten, große Ausgaben, Sparen);
  // mode "all": alle Ausgaben außer Sparen. Zählt nach Buchungstag, Vorgemerktes zählt mit.
  function spendDays(ctx, mode = "variable") {
    const days = new Map();
    for (const t of ctx.transactions) {
      if (t.amount_cents >= 0) continue;
      const cls = ctx.classOf(t);
      if (cls === "savings" || (mode === "variable" && cls !== "variable")) continue;
      const iso = t.booking_date.slice(0, 10);
      if (!days.has(iso)) days.set(iso, { cents: 0, items: [] });
      const d = days.get(iso);
      d.cents -= t.amount_cents;
      d.items.push(t);
    }
    return days;
  }

  // Stufen 1–4 nach den eigenen Werten der letzten 365 Tage (Viertel der Tage mit Ausgaben),
  // damit auch ruhige Monate Unterschiede zeigen. 0 = keine Ausgabe.
  function heatLevels(days, todayIso) {
    const from = isoOf(new Date(new Date(todayIso + "T12:00:00").getTime() - 365 * 86400000));
    const vals = [...days.entries()].filter(([iso, d]) => iso > from && iso <= todayIso && d.cents > 0)
      .map(([, d]) => d.cents).sort((a, b) => a - b);
    const q = (p) => (vals.length ? vals[Math.min(vals.length - 1, Math.floor(p * vals.length))] : 0);
    const cuts = [q(0.25), q(0.5), q(0.75)];
    return (cents) => (cents <= 0 ? 0 : cents <= cuts[0] ? 1 : cents <= cuts[1] ? 2 : cents <= cuts[2] ? 3 : 4);
  }

  function heatMonth(ctx, month, mode = "variable") {
    const days = spendDays(ctx, mode);
    const level = heatLevels(days, ctx.todayIso);
    const n = daysIn(month);
    const list = [];
    for (let d = 1; d <= n; d++) {
      const iso = `${month}-${pad(d)}`;
      const e = days.get(iso) || { cents: 0, items: [] };
      list.push({ iso, day: d, cents: e.cents, items: e.items, level: level(e.cents), future: iso > ctx.todayIso });
    }
    const first = new Date(month + "-01T12:00:00").getDay();       // 0 = Sonntag
    return { month, offset: (first + 6) % 7, days: list, total: list.reduce((s, x) => s + x.cents, 0) };
  }

  function heatYear(ctx, year, mode = "variable") {
    const days = spendDays(ctx, mode);
    const level = heatLevels(days, ctx.todayIso);
    const list = [];
    const sums = new Array(7).fill(0), counts = new Array(7).fill(0);   // Mo = 0
    for (let dt = new Date(`${year}-01-01T12:00:00`); dt.getFullYear() === Number(year); dt.setDate(dt.getDate() + 1)) {
      const iso = isoOf(dt);
      const e = days.get(iso);
      const cents = e ? e.cents : 0;
      const wd = (dt.getDay() + 6) % 7;
      const future = iso > ctx.todayIso;
      // Für den Wochentag-Schnitt nur Tage, für die es schon Umsätze gibt
      if (!future && iso.slice(0, 7) >= ctx.firstMonth) { sums[wd] += cents; counts[wd]++; }
      list.push({ iso, wd, cents, level: level(cents), future });
    }
    const weekdays = sums.map((s, i) => ({ wd: i, avg: counts[i] ? s / counts[i] : 0 }));
    const max = weekdays.reduce((a, b) => (b.avg > a.avg ? b : a), weekdays[0]);
    return { year: String(year), offset: (new Date(`${year}-01-01T12:00:00`).getDay() + 6) % 7, days: list, weekdays, top: max };
  }


  // ------------------------------------------------------------ Kategorie-Vorschläge
  // Für noch offene Zahlungen: wahrscheinlichste Kategorie aus ähnlichen, schon zugeordneten
  // Zahlungen (gleiche Richtung). Wörter aus Empfänger und Verwendungszweck werden verglichen;
  // Wörter, die bei vielen verschiedenen Kategorien vorkommen (z. B. „gmbh“, „sumup“), zählen
  // kaum. Reicht das nicht, helfen ein paar typische Begriffe (nach Symbol der Kategorie).
  const STOP = new Set(("gmbh ag kg ohg ug mbh co sarl s.a r.l eu de com www und the inc ltd llc sumup paypal zettle " +
    "sagt danke kartenzahlung karte lastschrift ueberweisung überweisung dauerauftrag gutschrift einzug sepa visa " +
    "debit mastercard girocard ref eref mref mandat end kref bestellung order rechnung kunde kundennr nr vom fuer für " +
    "online shop markt filiale europe services payment payments zahlung").split(" "));
  const KEYWORDS = [
    [/b(ä|ae|a)cker|backshop|backstube|brot/, "basket"],
    [/apotheke|arzt|praxis|klinik|optik|zahn/, "stethoscope"],
    [/tankstelle|\baral\b|\bshell\b|\besso\b|\bjet\b|\btotalenergies\b|parkhaus|parkster|easypark|db vertrieb|\bbahn\b|flixbus|\bbvg\b|\bmvg\b|\bhvv\b|\bkvb\b|\buber\b|\bbolt\b/, "car"],
    [/caf(é|e)|coffee|kaffee|restaurant|pizza|burger|kebab|döner|doener|sushi|mcdonald|lieferando|wolt/, "utensils"],
    [/\bkino|netflix|spotify|disney|\bdazn\b|\bsteam\b|playstation|xbox|nintendo|audible|eventim/, "headphones"],
    [/zalando|h&m|primark|zara|c&a|about you|deichmann|snipes/, "shirt"],
    [/fressnapf|futterhaus|\bzoo\b|tierarzt/, "paw"],
    [/hotel|booking\.com|airbnb|lufthansa|ryanair|eurowings|condor|\btui\b|expedia/, "plane"],
    [/stromanbieter|\bstrom\b|\bgas\b|stadtwerke|telekom|vodafone|\bo2\b|1&1|rundfunk|beitragsservice/, "plug"],
  ];
  const words = (t) => [...new Set(norm(`${t.counterparty || ""} ${t.purpose || ""}`)
    .replace(/[^\p{L}\p{N}&]+/gu, " ").split(" ").filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOP.has(w)))];

  function suggestionIndex(ctx) {
    if (ctx._suggest) return ctx._suggest;
    const idx = { expense: new Map(), income: new Map(), byPayee: new Map() };
    for (const t of ctx.transactions) {
      if (!t.category_id || !ctx.catMap.has(t.category_id)) continue;
      const dir = t.amount_cents > 0 ? "income" : "expense";
      for (const w of words(t)) {
        const m = idx[dir];
        if (!m.has(w)) m.set(w, new Map());
        m.get(w).set(t.category_id, (m.get(w).get(t.category_id) || 0) + 1);
      }
      const key = `${dir}|${counterpartyKey(t.counterparty)}`;
      if (!idx.byPayee.has(key)) idx.byPayee.set(key, new Map());
      idx.byPayee.get(key).set(t.category_id, (idx.byPayee.get(key).get(t.category_id) || 0) + 1);
    }
    return (ctx._suggest = idx);
  }

  // -> { categoryId, reason: "payee" | "similar" | "keyword", count } oder null
  function suggestCategory(t, ctx) {
    if (!t || t.category_id) return null;
    const dir = t.amount_cents > 0 ? "income" : "expense";
    const idx = suggestionIndex(ctx);
    const best = (m) => [...m.entries()].sort((a, b) => b[1] - a[1])[0];
    // 1. Gleicher Empfänger, schon zugeordnet (z. B. andere Schreibweise einer Filiale)
    const payee = idx.byPayee.get(`${dir}|${counterpartyKey(t.counterparty)}`);
    if (counterpartyKey(t.counterparty) && payee) {
      const [cat, cnt] = best(payee);
      const all = [...payee.values()].reduce((a, b) => a + b, 0);
      if (cnt / all >= 0.6) return { categoryId: cat, reason: "payee", count: cnt };
    }
    // 2. Ähnliche Wörter
    const score = new Map(), support = new Map();
    for (const w of words(t)) {
      const m = idx[dir].get(w);
      if (!m) continue;
      const total = [...m.values()].reduce((a, b) => a + b, 0);
      const spread = 1 / m.size;                    // Wort bei vielen Kategorien → wenig Gewicht
      for (const [cat, cnt] of m) {
        score.set(cat, (score.get(cat) || 0) + (cnt / total) * spread);
        support.set(cat, (support.get(cat) || 0) + cnt);
      }
    }
    if (score.size) {
      const [cat, s] = best(score);
      const sum = [...score.values()].reduce((a, b) => a + b, 0);
      if (s / sum >= 0.6 && s >= 0.5 && support.get(cat) >= 2) return { categoryId: cat, reason: "similar", count: support.get(cat) };
    }
    // 3. Typische Begriffe (nur Ausgaben; Kategorie mit passendem Symbol)
    if (dir === "expense") {
      const hay = ` ${norm(`${t.counterparty || ""} ${t.purpose || ""}`)} `;
      for (const [re, ic] of KEYWORDS) {
        if (!re.test(hay)) continue;
        const cat = [...ctx.catMap.values()].find((c) => c.icon === ic && c.kind === "expense" && !c.is_savings);
        if (cat) return { categoryId: cat.id, reason: "keyword", count: 0 };
      }
    }
    return null;
  }

  // ------------------------------------------------------------ Auffälligkeiten
  // Für den laufenden Monat:
  //  - Kategorie deutlich über dem Üblichen: Ausgaben bis heute im Vergleich zum Schnitt der
  //    letzten (bis zu 6) Monate bis zum selben Tag. Fixkosten zählen nicht (die sind erwartet).
  //  - Mögliche doppelte Abbuchung: gleicher Empfänger, gleicher Betrag (ab 10 €), ≤ 3 Tage
  //    auseinander, in den letzten 30 Tagen.
  // Jede Meldung hat eine feste Kennung (id), damit sie sich wegklicken lässt.
  const ANOMALY = { minRatio: 1.4, minExtra: 3000, minMonths: 3, lookback: 6, dupMin: 1000, dupDays: 3, dupWindow: 30 };

  // Vergleichsfenster: dieser Monat bis heute und die Vormonate jeweils bis zum selben Tag (ohne Fixkosten/Sparen)
  // Vormonate mit 2 Tagen Spielraum: Abbuchungen rutschen am Wochenende vom 1. auf den 2./3. – ohne Spielraum
  // sah eine monatliche Zahlung am 1. sonst „höher als sonst“ aus (Ø zählte nur die Monate, in denen sie am 1. kam).
  const ANOMALY_SLACK_DAYS = 2;
  function anomalyWindow(ctx) {
    const m = ctx.currentMonth, day = ctx.todayDay;
    const upToDay = (month) => {
      const last = month === m ? day : day + ANOMALY_SLACK_DAYS;
      return (ctx.byMonth.get(month) || []).filter((t) =>
        t.amount_cents < 0 && !ctx.isSavings(t) && t.category_id && ctx.classOf(t) !== "fixed"
        && t.booking_date.slice(0, 7) === month && Number(t.booking_date.slice(8, 10)) <= last);
    };
    const months = [];
    for (let i = 1; i <= ANOMALY.lookback; i++) {
      const pm = addMonths(m, -i);
      if (pm < ctx.firstMonth) break;
      months.push(pm);
    }
    return { month: m, day, upToDay, months };
  }

  function anomalies(ctx) {
    const out = [];
    const { month: m, upToDay, months } = anomalyWindow(ctx);
    const sumBy = (list) => { const s = new Map(); for (const t of list) s.set(t.category_id, (s.get(t.category_id) || 0) - t.amount_cents); return s; };
    const now = sumBy(upToDay(m));
    const past = months.map((pm) => sumBy(upToDay(pm)));
    if (past.length >= ANOMALY.minMonths) {
      for (const [cat, cur] of now) {
        const avg = past.reduce((a, s) => a + (s.get(cat) || 0), 0) / past.length;
        if (cur >= avg * ANOMALY.minRatio && cur - avg >= ANOMALY.minExtra) {
          out.push({ id: `cat:${cat}:${m}`, kind: "category", categoryId: cat, current: cur, usual: Math.round(avg),
            percent: avg > 0 ? Math.round((cur / avg - 1) * 100) : null });
        }
      }
      out.sort((a, b) => (b.current - b.usual) - (a.current - a.usual));
    }
    // Doppelte Abbuchungen
    const since = isoOf(new Date(new Date(ctx.todayIso + "T12:00:00").getTime() - ANOMALY.dupWindow * 864e5));
    const recent = ctx.transactions.filter((t) => t.amount_cents <= -ANOMALY.dupMin && t.booking_date >= since && !ctx.isSavings(t))
      .sort((a, b) => a.booking_date.localeCompare(b.booking_date));
    const seen = new Set();
    for (let i = 0; i < recent.length; i++) {
      for (let j = i + 1; j < recent.length; j++) {
        const a = recent[i], b = recent[j];
        const gap = (new Date(b.booking_date) - new Date(a.booking_date)) / 864e5;
        if (gap > ANOMALY.dupDays) break;
        if (a.amount_cents !== b.amount_cents || !counterpartyKey(a.counterparty)
          || counterpartyKey(a.counterparty) !== counterpartyKey(b.counterparty)) continue;
        if (a.pending !== b.pending) continue;       // Vormerkung + Buchung derselben Zahlung
        if (seen.has(a.id) || seen.has(b.id)) continue;
        seen.add(a.id); seen.add(b.id);
        out.push({ id: `dup:${a.id}:${b.id}`, kind: "duplicate", amount: -a.amount_cents, counterparty: a.counterparty, dates: [a.booking_date, b.booking_date], ids: [a.id, b.id] });
      }
    }
    return out;
  }

  // Aufschlüsselung einer Kategorie-Auffälligkeit nach Empfänger: gleiches Fenster wie anomalies().
  // kind: "higher" (deutlich mehr als sonst), "new" (in den Vergleichsmonaten bis zu diesem Tag nie),
  // "gone" (sonst bis zu diesem Tag dabei, diesmal nicht), "same" (etwa wie sonst).
  // usual = Schnitt über alle Vergleichsmonate (auch die ohne Zahlung), months = in wie vielen davon er vorkam.
  function anomalyBreakdown(ctx, categoryId) {
    const { month: m, upToDay, months } = anomalyWindow(ctx);
    const inCat = (list) => list.filter((t) => t.category_id === categoryId);
    const keyOf = (t) => counterpartyKey(t.counterparty) || counterpartyKey(t.purpose).split(" ").slice(0, 3).join(" ") || "?";
    const rows = new Map();
    const row = (t) => {
      const k = keyOf(t);
      if (!rows.has(k)) rows.set(k, { key: k, name: t.counterparty || t.purpose || "", now: 0, ids: [], past: 0, seen: new Set() });
      return rows.get(k);
    };
    for (const t of inCat(upToDay(m))) { const r = row(t); r.now -= t.amount_cents; r.ids.push(t.id); }
    for (const pm of months) for (const t of inCat(upToDay(pm))) { const r = row(t); r.past -= t.amount_cents; r.seen.add(pm); }
    const n = months.length || 1;
    const out = [...rows.values()].map((r) => {
      const usual = Math.round(r.past / n);
      const kind = !r.seen.size ? "new" : !r.now ? "gone"
        : r.now - usual >= 500 && r.now > usual * 1.1 ? "higher" : "same";
      return { key: r.key, name: r.name, now: r.now, usual, months: r.seen.size, of: months.length, ids: r.ids, kind, diff: r.now - usual };
    });
    const order = { higher: 0, new: 1, gone: 2, same: 3 };
    out.sort((a, b) => order[a.kind] - order[b.kind] || Math.abs(b.diff) - Math.abs(a.diff));
    // Fixkosten derselben Kategorie zählen bei der Auffälligkeit nicht mit – zur Info mitliefern
    const fixed = (ctx.byMonth.get(m) || []).filter((t) => t.category_id === categoryId && t.amount_cents < 0
      && ctx.classOf(t) === "fixed" && t.booking_date.slice(0, 7) === m);
    return { rows: out, months: months.length, fixedCount: fixed.length, fixedSum: fixed.reduce((a, t) => a - t.amount_cents, 0), fixedIds: fixed.map((t) => t.id) };
  }

  // ------------------------------------------------------------ Monatsrückblick
  // Rückblick auf den Vormonat (für die ersten Tage eines neuen Monats)
  function monthReview(ctx, month = addMonths(ctx.currentMonth, -1)) {
    const list = ctx.byMonth.get(month) || [];
    if (!list.length) return null;
    const r = monthReport(month, ctx);
    const prev = ctx.byMonth.has(addMonths(month, -1)) ? monthReport(addMonths(month, -1), ctx) : null;
    const biggest = list.filter((t) => t.amount_cents < 0 && !ctx.isSavings(t))
      .reduce((a, t) => (!a || t.amount_cents < a.amount_cents ? t : a), null);
    const top = r.byCategory.find((c) => c.id) || null;
    return {
      month, left: r.totals.net, income: r.totals.income, expense: r.totals.expense, saved: r.totals.savings,
      biggest, top,
      expenseChange: prev && prev.totals.expense > 0 ? Math.round((r.totals.expense / prev.totals.expense - 1) * 100) : null,
    };
  }

  return {
    RECURRING, norm, addMonths, daysIn, isoOf, ibanKey, spendDays, heatMonth, heatYear, goalsReport,
    createContext, classify, recurringKey, totalsFor, monthTotals, monthReport, previewDaily, fillPreview, stats, cumulative, recurringList,
    savingsOverview, counterpartyKey, suggestCategory, anomalies, anomalyBreakdown, monthReview,
    linkedTransfers, accountValueAt, loanInfo, wealth, searchTransactions,
  };
});
