import { describe, it, expect } from "vitest";
import {
  HANG_MS,
  summarizePeriod,
  computeStats,
  verdictOf,
  isWorseThanUsual,
  badStreakStart,
  recentFailures,
  shortError,
  formatKyivTime,
  formatNormSpan,
  proxyName,
  selectStatsTarget,
  formatProxyStats,
  formatOverview,
  type StatsCheck,
  type StatsParams,
  type StatsEntry,
} from "../stats-command.js";
import type { ProxyRow } from "../db.js";

/** Разрешённые Telegram-теги, которые использует вывод. */
const ALLOWED_TAGS = /<\/?(?:b|pre|i)>/g;

/** После вырезания разрешённых тегов не должно остаться «<», «>» и «&», не входящего в сущность. */
function expectValidHtml(text: string) {
  const rest = text.replace(ALLOWED_TAGS, "");
  expect(rest).not.toMatch(/[<>]/);
  expect(rest).not.toMatch(/&(?!(?:amp|lt|gt|quot);)/);
}

const fp: typeof formatProxyStats = (...args) => {
  const text = formatProxyStats(...args);
  expectValidHtml(text);
  return text;
};
const fo: typeof formatOverview = (...args) => {
  const text = formatOverview(...args);
  expectValidHtml(text);
  return text;
};

const MIN = 60_000;
const HOUR = 3_600_000;
// 09.12.2026 19:50 UTC = 21:50 в Киеве (зима, UTC+2)
const NOW = Date.UTC(2026, 11, 9, 19, 50, 0);
const P: StatsParams = { slowMs: 5000, enterRatio: 0.25, retentionHours: 168 };

const ok = (minAgo: number, ms = 800): StatsCheck => ({
  status: "up",
  response_time: ms,
  error: null,
  at: NOW - minAgo * MIN,
});
const bad = (minAgo: number, ms: number | null = 20_000, error = "Timeout"): StatsCheck => ({
  status: "down",
  response_time: ms,
  error,
  at: NOW - minAgo * MIN,
});

/** n проверок подряд с шагом stepMin, начиная с fromMin минут назад. */
function series(n: number, fromMin: number, stepMin: number, make: (minAgo: number) => StatsCheck) {
  return Array.from({ length: n }, (_, i) => make(fromMin + i * stepMin));
}

function proxy(over: Partial<ProxyRow> = {}): ProxyRow {
  return {
    id: 1,
    host: "p1.example.com",
    port: 1080,
    type: "socks5",
    username: "user-secret",
    password: "pass-secret",
    label: null,
    group_name: null,
    enabled: 1,
    created_at: "2026-01-01 00:00:00",
    ...over,
  };
}

describe("summarizePeriod", () => {
  it("считает плохие по общему определению и зависания при любом статусе", () => {
    const s = summarizePeriod(
      [
        { status: "up", response_time: 100, error: null, at: 0 },
        { status: "up", response_time: 6000, error: null, at: 0 }, // медленный: плохой, не зависание
        { status: "up", response_time: HANG_MS, error: null, at: 0 }, // зависание при up
        { status: "down", response_time: 20_000, error: "Timeout", at: 0 },
        { status: "down", response_time: 300, error: "Refused", at: 0 }, // плохой, не зависание
        { status: "down", response_time: null, error: "x", at: 0 }, // плохой, без времени
      ],
      5000
    );
    expect(s.total).toBe(6);
    expect(s.bad).toBe(5);
    expect(s.hangs).toBe(2);
  });

  it("зависание — от 10 000 мс включительно", () => {
    expect(summarizePeriod([ok(0, 9_999)], 5000).hangs).toBe(0);
    expect(summarizePeriod([ok(0, 10_000)], 5000).hangs).toBe(1);
  });

  it("медиана и p90 включают отказы с записанным временем и пропускают null", () => {
    const checks = [
      ...[100, 200, 300, 400, 500, 600, 700, 800, 900].map((ms) => ok(0, ms)),
      bad(0, 20_000),
      bad(0, null),
    ];
    const s = summarizePeriod(checks, 5000);
    expect(s.total).toBe(11);
    // 10 значений со временем: ближайший ранг — 5-е и 9-е
    expect(s.medianMs).toBe(500);
    expect(s.p90Ms).toBe(900);
    const withFailure = summarizePeriod([ok(0, 100), bad(0, 20_000)], 5000);
    expect(withFailure.p90Ms).toBe(20_000);
  });

  it("пустой период: нули и null", () => {
    expect(summarizePeriod([], 5000)).toEqual({
      total: 0,
      bad: 0,
      hangs: 0,
      medianMs: null,
      p90Ms: null,
    });
  });
});

describe("computeStats: окна", () => {
  it("15 мин и час — строго внутри окна, норма — всё", () => {
    const checks = [ok(1), ok(15), ok(16), ok(59), ok(60), ok(61), ok(3000)];
    const s = computeStats(checks, NOW, P);
    expect(s.m15.total).toBe(1); // 1 мин; ровно 15 мин назад уже вне окна
    expect(s.hour.total).toBe(4); // 1, 15, 16, 59; ровно 60 мин назад — уже вне окна
    expect(s.norm.total).toBe(7);
  });

  it("проверка ровно на границе часа в час не входит", () => {
    const s = computeStats([ok(60), ok(59)], NOW, P);
    expect(s.hour.total).toBe(1);
  });

  it("охват нормы — от первой проверки в окне хранения", () => {
    expect(computeStats([ok(0), ok(180)], NOW, P).normHours).toBeCloseTo(3, 5);
    expect(computeStats([ok(0), ok(167 * 60)], NOW, P).normHours).toBe(167);
    expect(computeStats([], NOW, P).normHours).toBe(0);
  });

  it("проверки старше окна хранения в норму не попадают", () => {
    const s = computeStats([ok(0), ok(169 * 60)], NOW, P);
    expect(s.norm.total).toBe(1);
  });
});

describe("verdictOf", () => {
  /** share% плохих за 15 мин из 20 и фоновая норма bad% из ~2000 проверок. */
  function scenario(bad15: number, badHour: number, normBadPct: number) {
    const checks: StatsCheck[] = [];
    for (let i = 0; i < 20; i++) checks.push(i < bad15 ? bad(i * 0.7) : ok(i * 0.7));
    // ещё 40 проверок на 16–59 мин
    for (let i = 0; i < 40; i++) checks.push(i < badHour - bad15 ? bad(16 + i) : ok(16 + i));
    // норма: 1000 проверок раньше часа
    for (let i = 0; i < 1000; i++) checks.push(i < normBadPct * 10 ? bad(61 + i) : ok(61 + i));
    return computeStats(checks, NOW, P);
  }

  it("«сейчас плохо» при 25% за 15 мин (включительно), 24% — нет", () => {
    expect(verdictOf(scenario(5, 5, 0), P)).toBe("now_bad"); // 5/20 = 25%
    expect(verdictOf(scenario(4, 4, 0), P)).not.toBe("now_bad"); // 4/20 = 20%
  });

  it("«хуже обычного»: час ≥ 10% и ≥ 2× нормы", () => {
    // час: 6 из 60 = 10%, 15 мин чисто, норма 3% (3×10/1000..): 10% >= 2*~2.8%
    expect(verdictOf(scenario(0, 6, 3), P)).toBe("worse");
  });

  it("час ≥ 10%, но меньше 2× нормы — «в норме»", () => {
    // норма уже ~10%: час 10% не в два раза хуже
    expect(verdictOf(scenario(0, 6, 10), P)).toBe("ok");
  });

  it("час 8% — «в норме» даже при почти нулевой норме", () => {
    expect(verdictOf(scenario(0, 4, 0), P)).toBe("ok"); // 4/60 = 6.7%
  });

  it("нет проверок за час — «нет данных»", () => {
    expect(verdictOf(computeStats([ok(300)], NOW, P), P)).toBe("no_data");
    expect(verdictOf(computeStats([], NOW, P), P)).toBe("no_data");
  });

  it("порог входа берётся из параметров, а не зашит", () => {
    const s = scenario(4, 4, 0); // 20%
    expect(verdictOf(s, { ...P, enterRatio: 0.2 })).toBe("now_bad");
  });

  it("медленный успех считается плохим по порогу параметров", () => {
    const checks = series(20, 0, 0.7, (m) => ok(m, 6000));
    expect(verdictOf(computeStats(checks, NOW, P), P)).toBe("now_bad");
    expect(verdictOf(computeStats(checks, NOW, { ...P, slowMs: 7000 }), { ...P, slowMs: 7000 })).toBe("ok");
  });
});

describe("isWorseThanUsual", () => {
  const mk = (total: number, badN: number) => ({ total, bad: badN, hangs: 0, medianMs: null, p90Ms: null });
  it("граница 10% и 2×: ровно на границе — хуже", () => {
    expect(isWorseThanUsual(mk(100, 10), mk(1000, 50))).toBe(true); // 10% vs 5%
    expect(isWorseThanUsual(mk(100, 10), mk(1000, 51))).toBe(false);
    expect(isWorseThanUsual(mk(100, 9), mk(1000, 0))).toBe(false);
  });
  it("без данных за час — нет", () => {
    expect(isWorseThanUsual(mk(0, 0), mk(10, 0))).toBe(false);
  });
});

describe("badStreakStart", () => {
  it("склеивает плохие с промежутками не более 10 мин и находит начало", () => {
    const checks = [ok(60), bad(30), ok(25), bad(20), bad(10), ok(8), bad(2)];
    expect(badStreakStart(checks, NOW, P.slowMs)).toBe(NOW - 30 * MIN);
  });

  it("промежуток ровно 10 мин склеивает, больше — рвёт", () => {
    expect(badStreakStart([bad(25), bad(15), bad(5)], NOW, P.slowMs)).toBe(NOW - 25 * MIN);
    expect(badStreakStart([bad(26), bad(15), bad(5)], NOW, P.slowMs)).toBe(NOW - 15 * MIN);
  });

  it("полоса, закончившаяся больше 10 мин назад, не текущая", () => {
    expect(badStreakStart([bad(30), bad(20), ok(1)], NOW, P.slowMs)).toBeNull();
  });

  it("медленный успех — тоже плохая проверка полосы", () => {
    expect(badStreakStart([ok(10, 7000), ok(3, 8000)], NOW, P.slowMs)).toBe(NOW - 10 * MIN);
  });

  it("порядок входных данных не важен; без плохих — null", () => {
    expect(badStreakStart([bad(2), bad(9)], NOW, P.slowMs)).toBe(NOW - 9 * MIN);
    expect(badStreakStart([ok(1), ok(2)], NOW, P.slowMs)).toBeNull();
  });
});

describe("recentFailures", () => {
  it("до трёх последних не-up проверок за час, новые первыми", () => {
    const checks = [bad(50), bad(40), bad(30), bad(5), ok(3), bad(70)];
    const f = recentFailures(checks, NOW);
    expect(f.map((c) => (NOW - c.at) / MIN)).toEqual([5, 30, 40]);
  });

  it("медленные успехи отказами не считаются", () => {
    expect(recentFailures([ok(2, 9000)], NOW)).toEqual([]);
  });
});

describe("shortError", () => {
  it("Timeout по-русски", () => {
    expect(shortError("Timeout")).toBe("таймаут");
  });
  it("одинаковые причины основного и запасного адреса схлопываются", () => {
    expect(shortError("основной: Timeout; запасной: Timeout")).toBe("таймаут");
  });
  it("разные причины — через слэш", () => {
    expect(shortError("основной: Timeout; запасной: HTTP 503")).toBe("таймаут / HTTP 503");
  });
  it("нет текста — «отказ»; длинный режется", () => {
    expect(shortError(null)).toBe("отказ");
    expect(shortError("x".repeat(100)).length).toBeLessThanOrEqual(40);
  });
});

describe("время в Киеве", () => {
  it("зима UTC+2: 19:41 UTC → 21:41", () => {
    expect(formatKyivTime(Date.UTC(2026, 11, 9, 19, 41))).toBe("21:41");
  });
  it("лето UTC+3: 18:41 UTC → 21:41", () => {
    expect(formatKyivTime(Date.UTC(2026, 6, 1, 18, 41))).toBe("21:41");
  });
  it("полночь по Киеву — 00:xx, не 24:xx", () => {
    expect(formatKyivTime(Date.UTC(2026, 11, 9, 22, 5))).toBe("00:05");
  });
});

describe("formatNormSpan", () => {
  it("168 ч — «7 сут», меньше двух суток — часы, меньше часа — «<1 ч»", () => {
    expect(formatNormSpan(168)).toBe("7 сут");
    expect(formatNormSpan(167.9)).toBe("7 сут");
    expect(formatNormSpan(30)).toBe("30 ч");
    expect(formatNormSpan(0.3)).toBe("<1 ч");
  });
});

describe("proxyName и selectStatsTarget", () => {
  const fleet = [
    proxy({ id: 1, label: "USA4", group_name: "US" }),
    proxy({ id: 2, label: null, group_name: "DE" }),
    proxy({ id: 3, label: null, group_name: "DE" }),
    proxy({ id: 4, label: null, group_name: null, host: "h4.example.com", port: 8080 }),
    proxy({ id: 5, label: "Paused", enabled: 0 }),
  ];

  it("имя: label, затем группа, затем host:port", () => {
    expect(proxyName(fleet[0])).toBe("USA4");
    expect(proxyName(fleet[1])).toBe("DE");
    expect(proxyName(fleet[3])).toBe("h4.example.com:8080");
  });

  it("по id, в том числе паузнутая", () => {
    expect(selectStatsTarget("1", fleet).proxy?.id).toBe(1);
    expect(selectStatsTarget("5", fleet).proxy?.id).toBe(5);
  });

  it("несуществующий id — «не найдена», как у /pause", () => {
    expect(selectStatsTarget("99", fleet).error).toBe("Прокси #99 не найдена.");
  });

  it("по имени без учёта регистра", () => {
    expect(selectStatsTarget("usa4", fleet).proxy?.id).toBe(1);
    expect(selectStatsTarget("USA4", fleet).proxy?.id).toBe(1);
    expect(selectStatsTarget("H4.EXAMPLE.COM:8080", fleet).proxy?.id).toBe(4);
  });

  it("имя не найдено — «не найдена», экранируется", () => {
    expect(selectStatsTarget("<b>x", fleet).error).toBe('Прокси "&lt;b&gt;x" не найдена.');
  });

  it("несколько совпадений — перечисляет id и просит уточнить", () => {
    const r = selectStatsTarget("de", fleet);
    expect(r.proxy).toBeUndefined();
    expect(r.error).toContain("#2");
    expect(r.error).toContain("#3");
    expect(r.error).toContain("/stats");
  });

  it("лишние пробелы вокруг аргумента не мешают", () => {
    expect(selectStatsTarget("  usa4  ", fleet).proxy?.id).toBe(1);
  });
});

// --- сценарий из спеки: USA4 на 21:50 по Киеву -------------------------------

/** Норма: ~3,5% плохих, 6 зависаний за неделю на полторы тысячи проверок, быстрые отклики 800 мс. */
function normFixture(): StatsCheck[] {
  const out: StatsCheck[] = [];
  for (let i = 0; i < 2000; i++) {
    const minAgo = 61 + i * 5;
    if (minAgo > 168 * 60 - 1) break;
    out.push(i % 29 === 0 ? bad(minAgo, 20_000, "Timeout") : ok(minAgo, 800));
  }
  return out;
}

/** Последний час: с 21:12 Киева (38 мин назад) проверки плохие, 15 мин — 35% плохих. */
function usa4Checks(): StatsCheck[] {
  const checks = normFixture();
  // 15 мин: 20 проверок, 7 плохих (35%): три отказа в 21:41, 21:39, 21:36 (9, 11, 14 мин назад)
  // и четыре успеха с откликом 20 с
  const fresh: StatsCheck[] = [];
  for (let i = 0; i < 20; i++) fresh.push(ok(0.5 + i * 0.7, 2100));
  const replace = (minAgo: number, c: StatsCheck) => {
    const idx = fresh.findIndex((f) => Math.abs((NOW - f.at) / MIN - minAgo) < 0.4);
    fresh[idx] = c;
  };
  for (const m of [1, 3, 5, 7]) replace(m, ok(m, 20_000));
  replace(9, bad(9, 20_000, "основной: Timeout; запасной: Timeout"));
  replace(11, bad(11, 20_000, "Timeout"));
  replace(14, bad(14, 300, "NetworkUnreachable"));
  checks.push(...fresh);
  // 17–59 мин: плохие до 38 мин назад (21:12 по Киеву), дальше — хорошие
  for (let m = 17; m <= 59; m += 3) checks.push(m <= 38 ? bad(m, 12_000, "Timeout") : ok(m, 900));
  return checks;
}

const others = (rows: Array<[string, number, number]>): StatsEntry[] =>
  rows.map(([name, hourBad, normBad]) => ({
    name,
    stats: computeStats(
      [
        ...series(100, 0, 0.6, (m) => ok(m)),
        ...series(hourBad, 0.3, 0.6, (m) => bad(m, 20_000, "Timeout")),
        ...series(1000, 61, 5, (m) => ok(m)),
        ...series(normBad, 61 + 2.5, 5, (m) => bad(m)),
      ],
      NOW,
      P
    ),
  }));

describe("formatProxyStats", () => {
  const checks = usa4Checks();
  const target = { name: "USA4", paused: false, checks };

  it("полный вид: заголовок, таблица, отказы, «Плохо с», сравнение", () => {
    const text = fp(
      target,
      others([
        ["USA2", 2, 20],
        ["USA3", 1, 20],
        ["USA5", 3, 20],
      ]),
      NOW,
      P
    );
    expect(text).toContain("<b>USA4</b> — сейчас плохо");
    expect(text).toContain("<pre>");
    expect(text).toMatch(/15 мин\s+час\s+норма \(7 сут\)/);
    expect(text).toMatch(/плохих\s+35%\s+\d+%\s+\d+\.\d%/);
    expect(text).toMatch(/зависаний\s+\d+\s+\d+\s+\d+\.\d\/час/);
    expect(text).toMatch(/медиана\s+[\d.]+ с/);
    expect(text).toMatch(/p90\s+20 с/);
    expect(text).toContain(
      "Последние отказы: 21:41 таймаут 20 с · 21:39 таймаут 20 с · 21:36 NetworkUnreachable"
    );
    expect(text).toMatch(/Плохо с 21:12 \(3\d мин\)/);
    expect(text).toMatch(/Остальные за час: USA2 \d+% · USA3 (?:\d+|&lt;1)% · USA5 \d+%/);
    expect(text).toContain("Проблема только у USA4");
  });

  it("другая прокси тоже плохая — «Также плохо: …», о причине не утверждается", () => {
    const text = fp(
      target,
      others([
        ["USA2", 30, 20],
        ["USA3", 1, 20],
        ["USA5", 25, 20],
      ]),
      NOW,
      P
    );
    expect(text).toContain("Также плохо: USA2, USA5");
    expect(text).not.toContain("Проблема только");
    expect(text.toLowerCase()).not.toContain("причин");
  });

  it("нет отказов за час — строки «Последние отказы» нет", () => {
    const clean = [...series(60, 0, 1, (m) => ok(m)), ...normFixture()];
    const text = fp({ name: "DE1", paused: false, checks: clean }, [], NOW, P);
    expect(text).toContain("<b>DE1</b> — в норме");
    expect(text).not.toContain("Последние отказы");
    expect(text).not.toContain("Плохо с");
    expect(text).not.toContain("Остальные");
    expect(text).not.toContain("Проблема только");
  });

  it("время ответа в отказе — только если ≥ 5 с", () => {
    const text = fp(
      { name: "X", paused: false, checks: [bad(3, 4999, "Refused"), bad(4, 5000, "Refused"), ok(1)] },
      [],
      NOW,
      P
    );
    expect(text).toContain("21:47 Refused");
    expect(text).not.toContain("21:47 Refused 5");
    expect(text).toContain("21:46 Refused 5 с");
  });

  it("прокси на паузе — заголовок «на паузе», таблица по имеющимся данным, без «Плохо с»", () => {
    const text = fp({ ...target, paused: true }, [], NOW, P);
    expect(text).toContain("<b>USA4</b> — на паузе");
    expect(text).toMatch(/плохих\s+35%/);
    expect(text).not.toContain("Плохо с");
  });

  it("нет проверок в окне — «нет данных» в ячейке", () => {
    const text = fp(
      { name: "New", paused: false, checks: [ok(300), ok(400)] },
      [],
      NOW,
      P
    );
    expect(text).toContain("<b>New</b> — нет данных");
    expect(text).toMatch(/плохих\s+нет данных\s+нет данных/);
  });

  it("«Плохо с» показывает дату, если полоса началась не сегодня по Киеву", () => {
    const longRun = series(200, 0, 9, (m) => bad(m, 20_000));
    const text = fp({ name: "Z", paused: false, checks: longRun }, [], NOW, P);
    expect(text).toMatch(/Плохо с 08\.12 \d\d:\d\d \(\d+ ч \d+ мин\)/);
  });

  it("не выводит логин и пароль, экранирует имя", () => {
    const text = fp(
      { name: "<i>X&", paused: false, checks: [bad(3, 20_000, "Socks5 Authentication failed")] },
      [],
      NOW,
      P
    );
    expect(text).toContain("<b>&lt;i&gt;X&amp;</b>");
    expect(text).not.toMatch(/user-secret|pass-secret/);
  });

  it("укладывается в лимит 4096 при трёх сотнях прокси, обрезая список «Остальные»", () => {
    const many = Array.from({ length: 300 }, (_, i) => ({
      name: `Proxy-with-a-long-name-${i}`,
      stats: computeStats(series(30, 0, 1, (m) => ok(m)), NOW, P),
    }));
    const text = fp(target, many, NOW, P);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toMatch(/… и ещё \d+/);
    expect(text).toContain("Проблема только у USA4");
  });
});

describe("formatOverview", () => {
  const entries: StatsEntry[] = [
    ...others([["DE1", 4, 40]]),
    {
      name: "USA4",
      stats: computeStats(usa4Checks(), NOW, P),
    },
    { name: "Empty", stats: computeStats([ok(300)], NOW, P) },
    ...others([["Calm", 0, 0]]),
  ];

  it("строка на прокси, от худших по доле плохих за час, без данных — в конце", () => {
    const text = fo(entries, P);
    expect(text).toContain("Последний час (плохих: час / 15 мин / норма)");
    const rows = text.split("\n").filter((l) => /USA4|DE1|Calm|Empty/.test(l));
    expect(rows.map((r) => r.match(/USA4|DE1|Calm|Empty/)![0])).toEqual(["USA4", "DE1", "Calm", "Empty"]);
    expect(rows[3]).toContain("нет данных");
  });

  it("значок ⚠️ у «тоже плохой» (час ≥ 10% и ≥ 2× нормы) или с 15 мин ≥ 25%", () => {
    const text = fo(entries, P);
    const usa4 = text.split("\n").find((l) => l.includes("USA4"))!;
    const calm = text.split("\n").find((l) => l.includes("Calm"))!;
    expect(usa4).toContain("⚠️");
    expect(calm).not.toContain("⚠️");
    // только 15 мин ≥ 25%, час при этом ниже порога «хуже обычного»
    const spike = {
      name: "Spike",
      stats: computeStats(
        [...series(5, 0, 1, (m) => bad(m)), ...series(15, 5, 1, (m) => ok(m)), ...series(300, 61, 5, (m) => bad(m))],
        NOW,
        P
      ),
    };
    const t = fo([spike], P);
    expect(t.split("\n").find((l) => l.includes("Spike"))).toContain("⚠️");
  });

  it("строка содержит час / 15 мин / норму и p90 за час", () => {
    const text = fo(entries, P);
    const usa4 = text.split("\n").find((l) => l.includes("USA4"))!;
    expect(usa4).toMatch(/\d+% \/\s*35% \/ \d+\.\d%\s+p90 \d+ с/);
  });

  it("укладывается в 4096 символов, добавляя «… и ещё N»", () => {
    const big: StatsEntry[] = Array.from({ length: 200 }, (_, i) => ({
      name: `Proxy-${i}`,
      stats: computeStats(series(30, 0, 1, (m) => ok(m)), NOW, P),
    }));
    const text = fo(big, P);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toMatch(/… и ещё \d+/);
  });

  it("экранирует имена внутри <pre>", () => {
    const text = fo(
      [{ name: "<b>", stats: computeStats([ok(1)], NOW, P) }],
      P
    );
    expect(text).toContain("&lt;b&gt;");
  });
});

// --- ревью: экранирование, округление, числовое имя, длина имён ---

describe("экранирование разметки", () => {
  /** Прокси с историей меньше часа: подпись нормы «<1 ч». */
  const young = [ok(0), ok(10), ok(20)];

  it("«<1 ч» в подписи нормы экранируется, сырого «<» нет", () => {
    const text = fp({ name: "Young", paused: false, checks: young }, [], NOW, P);
    expect(text).toContain("норма (&lt;1 ч)");
  });

  /** 300 проверок за час, одна плохая: доля 1/300 < 1%. */
  const rare = [...series(299, 0, 0.19, (m) => ok(m)), bad(50)];

  it("доля меньше 1% печатается как «&lt;1%» в таблице", () => {
    const text = fp({ name: "Rare", paused: false, checks: rare }, [], NOW, P);
    expect(text).toMatch(/плохих\s+0%\s+&lt;1%/);
  });

  it("доля меньше 1% в списке «Остальные» экранируется целиком", () => {
    const text = fp(
      { name: "T", paused: false, checks: young },
      [{ name: "Rare", stats: computeStats(rare, NOW, P) }],
      NOW,
      P
    );
    expect(text).toContain("Остальные за час: Rare &lt;1%");
  });

  it("доля меньше 1% в обзоре и «<1 ч» не ломают разметку", () => {
    const text = fo([{ name: "Rare", stats: computeStats(rare, NOW, P) }], P);
    expect(text).toContain("&lt;1%");
    expect(text).toContain("&lt;1%");
  });

  it("имя с «<» и «&» в списке «Остальные» и «Также плохо» экранируется один раз", () => {
    const worse = computeStats(
      [...series(100, 0, 0.5, (m) => bad(m)), ...series(1000, 61, 5, (m) => ok(m))],
      NOW,
      P
    );
    const text = fp(
      { name: "T", paused: false, checks: series(20, 0, 0.7, (m) => bad(m)) },
      [{ name: "<a&b>", stats: worse }],
      NOW,
      P
    );
    expect(text).toContain("&lt;a&amp;b&gt; ");
    expect(text).toContain("Также плохо: &lt;a&amp;b&gt;");
    expect(text).not.toContain("&amp;amp;");
    expect(text).not.toContain("&amp;lt;");
  });

  it("ошибки выбора прокси — валидная разметка", () => {
    expectValidHtml(selectStatsTarget("<b>x&", [proxy()]).error!);
    expectValidHtml(
      selectStatsTarget("de<", [proxy({ id: 1, group_name: "de<" }), proxy({ id: 2, group_name: "DE<" })]).error!
    );
  });
});

describe("округление доли согласовано с вердиктом", () => {
  /** n плохих из 1000 проверок за последние 10 минут. */
  const withBad = (n: number) =>
    series(1000, 0, 0.01, (m) => (m < n * 0.01 ? bad(m, 300, "Refused") : ok(m)));
  const render = (n: number) => fp({ name: "R", paused: false, checks: withBad(n) }, [], NOW, P);

  it("24,9% печатается «24%» и заголовок не «сейчас плохо»", () => {
    const text = render(249);
    expect(text).toMatch(/плохих\s+24%/);
    expect(text).not.toContain("сейчас плохо");
  });

  it("25% печатается «25%» и заголовок «сейчас плохо»", () => {
    const text = render(250);
    expect(text).toMatch(/плохих\s+25%/);
    expect(text).toContain("сейчас плохо");
  });

  it("ошибка float не съедает процент: 29 из 100 — «29%»", () => {
    const text = fp(
      { name: "R", paused: false, checks: series(100, 0, 0.1, (m) => (m < 2.9 ? bad(m) : ok(m))) },
      [],
      NOW,
      P
    );
    expect(text).toMatch(/плохих\s+29%/);
  });

  it("доля меньше 1% по-прежнему «&lt;1%», а не «0%»", () => {
    const text = fp(
      { name: "R", paused: false, checks: withBad(1) },
      [],
      NOW,
      P
    );
    expect(text).toMatch(/плохих\s+&lt;1%/);
  });
});

describe("числовое имя", () => {
  const digits = (id: number, label: string | null) => proxy({ id, label });

  it("имя «1080» без прокси #1080 находится по имени", () => {
    expect(selectStatsTarget("1080", [digits(1, "1080"), digits(2, "A")]).proxy?.id).toBe(1);
  });

  it("есть и id 1080, и имя «1080» у другой — берётся id", () => {
    const r = selectStatsTarget("1080", [digits(1080, "x"), digits(2, "1080")]);
    expect(r.proxy?.id).toBe(1080);
  });

  it("нет ни id, ни имени — «Прокси #N не найдена.»", () => {
    expect(selectStatsTarget("1080", [digits(1, "A")]).error).toBe("Прокси #1080 не найдена.");
  });

  it("числовое имя у нескольких прокси — просьба уточнить id", () => {
    const r = selectStatsTarget("7", [proxy({ id: 1, label: "7" }), proxy({ id: 2, label: "7" })]);
    expect(r.error).toContain("#1");
    expect(r.error).toContain("#2");
  });
});

describe("длина имён и аргумента", () => {
  const long = "&".repeat(4000);
  const quiet = computeStats(series(30, 0, 1, (m) => ok(m)), NOW, P);

  it("имя прокси обрезается до 64 символов до экранирования, в обеих формах", () => {
    const single = fp({ name: long, paused: false, checks: series(30, 0, 1, (m) => ok(m)) }, [], NOW, P);
    expect(single.length).toBeLessThanOrEqual(4096);
    expect(single).toContain(`<b>${"&amp;".repeat(64)}</b>`);
    const overview = fo([{ name: long, stats: quiet }], P);
    expect(overview.length).toBeLessThanOrEqual(4096);
    expect(overview).toContain("&amp;".repeat(64));
    expect(overview).not.toContain("&amp;".repeat(65));
  });

  it("в списках «Остальные» имена тоже обрезаются", () => {
    const text = fp(
      { name: "T", paused: false, checks: series(30, 0, 1, (m) => ok(m)) },
      [{ name: long, stats: quiet }],
      NOW,
      P
    );
    expect(text).not.toContain("&amp;".repeat(65));
  });

  it("аргумент в «не найдена» и «несколько прокси» обрезается до 64 символов", () => {
    const notFound = selectStatsTarget("x".repeat(4000), [proxy()]).error!;
    expect(notFound.length).toBeLessThan(200);
    expect(notFound).toContain("x".repeat(64));
    expect(notFound).not.toContain("x".repeat(65));
    const name = "y".repeat(4000);
    const multi = selectStatsTarget(name, [proxy({ id: 1, label: name }), proxy({ id: 2, label: name })]).error!;
    expect(multi.length).toBeLessThan(200);
    expect(multi).not.toContain("y".repeat(65));
  });

  it("обрезка не рвёт суррогатные пары", () => {
    const out = fo([{ name: "😀".repeat(100), stats: quiet }], P);
    expect(out).toContain("😀".repeat(64));
    expect(out).not.toContain("😀".repeat(65));
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("много «остальных» с длинными именами и плохая цель — итог ≤ 4096", () => {
    const worse = computeStats(
      [...series(100, 0, 0.5, (m) => bad(m)), ...series(1000, 61, 5, (m) => ok(m))],
      NOW,
      P
    );
    const many = Array.from({ length: 300 }, (_, i) => ({
      name: `${long}${i}`,
      stats: i % 2 ? worse : quiet,
    }));
    const text = fp({ name: long, paused: false, checks: series(20, 0, 0.7, (m) => bad(m)) }, many, NOW, P);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toMatch(/Также плохо: /);
  });

  it("плохая цель с длинным именем и без плохих соседей — «Проблема только у» входит в лимит", () => {
    const many = Array.from({ length: 300 }, (_, i) => ({ name: `${long}${i}`, stats: quiet }));
    const text = fp({ name: long, paused: false, checks: series(20, 0, 0.7, (m) => bad(m)) }, many, NOW, P);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain("Проблема только у ");
  });
});
