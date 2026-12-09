/**
 * Команда /stats: расчёт и оформление. Чистые функции без БД и config —
 * «сейчас» и пороги приходят параметрами, чтобы тесты не зависели от часов.
 */
import type { ProxyRow } from "./db.js";
import { isBadCheck, percentile } from "./degraded.js";
import { escapeHtml } from "./html.js";

export const HANG_MS = 10_000;

const MIN = 60_000;
const HOUR = 3_600_000;
/** Плохие проверки ближе друг к другу, чем это, считаются одной полосой. */
const STREAK_GAP_MS = 10 * MIN;
/** «Хуже обычного»: доля плохих за час не ниже этой и не ниже двух норм. */
const WORSE_MIN_SHARE = 0.1;
const WORSE_FACTOR = 2;
const MAX_FAILURES = 3;
const MAX_ERROR_CHARS = 40;
/** Лимит Telegram на длину сообщения. */
const MESSAGE_LIMIT = 4096;
/** Длина имени прокси и аргумента в сообщениях. */
const MAX_NAME_CHARS = 64;

export interface StatsCheck {
  status: string;
  response_time: number | null;
  error: string | null;
  /** Момент проверки, мс UTC. */
  at: number;
}

export interface StatsParams {
  /** Порог медленного ответа — тот же, что у DEGRADED. */
  slowMs: number;
  /** Порог входа в DEGRADED (доля плохих за 15 мин). */
  enterRatio: number;
  /** Окно хранения проверок, часов: оно же — «норма». */
  retentionHours: number;
}

export interface PeriodStats {
  total: number;
  bad: number;
  hangs: number;
  medianMs: number | null;
  p90Ms: number | null;
}

export interface ProxyStats {
  m15: PeriodStats;
  hour: PeriodStats;
  norm: PeriodStats;
  /** Фактический охват нормы, часов: от первой проверки до «сейчас». */
  normHours: number;
}

export type Verdict = "now_bad" | "worse" | "ok" | "no_data";

export type NamedProxy = Pick<ProxyRow, "id" | "host" | "port" | "label" | "group_name" | "enabled">;

export interface StatsEntry {
  name: string;
  stats: ProxyStats;
}

export const proxyName = (p: Pick<ProxyRow, "label" | "group_name" | "host" | "port">): string =>
  p.label ?? p.group_name ?? `${p.host}:${p.port}`;

// --- расчёт ---

export function summarizePeriod(checks: StatsCheck[], slowMs: number): PeriodStats {
  let bad = 0;
  let hangs = 0;
  const times: number[] = [];
  for (const c of checks) {
    if (isBadCheck(c, slowMs)) bad++;
    if (c.response_time !== null) {
      times.push(c.response_time);
      if (c.response_time >= HANG_MS) hangs++;
    }
  }
  times.sort((a, b) => a - b);
  return {
    total: checks.length,
    bad,
    hangs,
    medianMs: percentile(times, 0.5),
    p90Ms: percentile(times, 0.9),
  };
}

/** checks — всё окно хранения; окна 15 мин и часа вырезаются из него. */
export function computeStats(checks: StatsCheck[], now: number, p: StatsParams): ProxyStats {
  const since = (ms: number) => checks.filter((c) => c.at > now - ms);
  const norm = since(p.retentionHours * HOUR);
  const first = norm.reduce((m, c) => Math.min(m, c.at), now);
  return {
    m15: summarizePeriod(since(15 * MIN), p.slowMs),
    hour: summarizePeriod(since(HOUR), p.slowMs),
    norm: summarizePeriod(norm, p.slowMs),
    normHours: norm.length ? (now - first) / HOUR : 0,
  };
}

export const badShare = (s: PeriodStats): number | null => (s.total ? s.bad / s.total : null);

/** Час ≥ 10% плохих и не меньше чем вдвое хуже нормы. */
export function isWorseThanUsual(hour: PeriodStats, norm: PeriodStats): boolean {
  const h = badShare(hour);
  const n = badShare(norm);
  return h !== null && n !== null && h >= WORSE_MIN_SHARE && h >= WORSE_FACTOR * n;
}

export function verdictOf(s: ProxyStats, p: StatsParams): Verdict {
  if (s.hour.total === 0) return "no_data";
  if ((badShare(s.m15) ?? 0) >= p.enterRatio) return "now_bad";
  if (isWorseThanUsual(s.hour, s.norm)) return "worse";
  return "ok";
}

/**
 * Начало текущей полосы плохих проверок: плохие соседи разделены не более
 * чем STREAK_GAP_MS, последняя плохая — не старше этого от «сейчас».
 */
export function badStreakStart(checks: StatsCheck[], now: number, slowMs: number): number | null {
  const times = checks
    .filter((c) => isBadCheck(c, slowMs))
    .map((c) => c.at)
    .sort((a, b) => b - a);
  let start: number | null = null;
  let prev = now;
  for (const t of times) {
    if (prev - t > STREAK_GAP_MS) break;
    start = t;
    prev = t;
  }
  return start;
}

export function recentFailures(checks: StatsCheck[], now: number): StatsCheck[] {
  return checks
    .filter((c) => c.status !== "up" && c.at > now - HOUR)
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_FAILURES);
}

/** Текст ошибки из checks.error: «основной: X; запасной: Y» схлопывается, если X = Y. */
export function shortError(err: string | null): string {
  if (!err) return "отказ";
  const pair = /^основной: (.*); запасной: (.*)$/s.exec(err);
  const parts = pair ? (pair[1] === pair[2] ? [pair[1]] : [pair[1], pair[2]]) : [err];
  return parts
    .map((x) => (x === "Timeout" ? "таймаут" : x))
    .join(" / ")
    .slice(0, MAX_ERROR_CHARS);
}

// --- выбор прокси ---

/** Имя или аргумент для сообщения: до MAX_NAME_CHARS символов (не рвёт суррогатные пары), экранированное. */
const truncate = (text: string): string => [...text].slice(0, MAX_NAME_CHARS).join("");
const shown = (text: string): string => escapeHtml(truncate(text));

/** Число — id, иначе имя без учёта регистра. Ошибка уже оформлена для отправки. */
export function selectStatsTarget<T extends NamedProxy>(
  arg: string,
  proxies: T[]
): { proxy?: T; error?: string } {
  const q = arg.trim();
  const numeric = /^\d+$/.test(q);
  if (numeric) {
    const proxy = proxies.find((p) => p.id === Number(q));
    if (proxy) return { proxy };
  }
  const matches = proxies.filter((p) => proxyName(p).toLowerCase() === q.toLowerCase());
  if (matches.length === 0) {
    return { error: numeric ? `Прокси #${Number(q)} не найдена.` : `Прокси "${shown(q)}" не найдена.` };
  }
  if (matches.length > 1) {
    const ids = matches.map((p) => `#${p.id}`).join(", ");
    return { error: `Несколько прокси с именем "${shown(q)}": ${ids}. Уточни: /stats <i>id</i>` };
  }
  return { proxy: matches[0] };
}

// --- оформление ---

const timeFmt = new Intl.DateTimeFormat("ru-RU", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "Europe/Kyiv",
});
const dayFmt = new Intl.DateTimeFormat("ru-RU", {
  day: "2-digit",
  month: "2-digit",
  timeZone: "Europe/Kyiv",
});

export const formatKyivTime = (ms: number): string => timeFmt.format(ms);

/** Подпись нормы по фактическому охвату: «7 сут», «30 ч», «<1 ч». */
export function formatNormSpan(hours: number): string {
  if (hours >= 48) return `${Math.round(hours / 24)} сут`;
  if (hours >= 1) return `${Math.round(hours)} ч`;
  return "<1 ч";
}

const shareInt = (s: number | null): string => {
  if (s === null) return "—";
  // Вниз, как и сравнение порогов: 24,9% не должно печататься «25%» при заголовке «в норме».
  // 1e-9 гасит ошибку double (0.29 * 100 = 28.999…).
  const pct = Math.floor(s * 100 + 1e-9);
  return pct === 0 && s > 0 ? "<1%" : `${pct}%`;
};
const shareDec = (s: number | null): string => (s === null ? "—" : `${(s * 100).toFixed(1)}%`);
const seconds = (ms: number | null): string =>
  ms === null ? "—" : ms >= HANG_MS ? `${Math.round(ms / 1000)} с` : `${(ms / 1000).toFixed(1)} с`;

/**
 * Элементы списка, пока влезают в budget символов; остаток — «… и ещё N».
 * Длина считается по готовой разметке, с запасом.
 */
function fitItems(items: string[], sep: string, budget: number): string {
  let out = "";
  for (let i = 0; i < items.length; i++) {
    const next = out ? out + sep + items[i] : items[i];
    const rest = items.length - i - 1;
    const tail = rest > 0 ? `${sep}… и ещё ${rest}` : "";
    if (next.length + tail.length > budget) {
      const more = `… и ещё ${items.length - i}`;
      return out ? out + sep + more : more;
    }
    out = next;
  }
  return out;
}

const verdictText: Record<Verdict, string> = {
  now_bad: "сейчас плохо",
  worse: "хуже обычного",
  ok: "в норме",
  no_data: "нет данных",
};

const NO_DATA_COLUMN = ["нет данных", "—", "—", "—"];

function periodColumn(s: PeriodStats): string[] {
  if (s.total === 0) return NO_DATA_COLUMN;
  return [shareInt(badShare(s)), String(s.hangs), seconds(s.medianMs), seconds(s.p90Ms)];
}

function normColumn(s: PeriodStats, hours: number): string[] {
  if (s.total === 0) return NO_DATA_COLUMN;
  const perHour = s.hangs / Math.max(1, hours);
  return [shareDec(badShare(s)), `${perHour.toFixed(1)}/час`, seconds(s.medianMs), seconds(s.p90Ms)];
}

/** Первый столбец — слева, остальные — по правому краю. */
function renderTable(rows: string[][]): string {
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  return rows
    .map((r) =>
      r
        .map((cell, c) => (c === 0 ? cell.padEnd(widths[c]) : cell.padStart(widths[c])))
        .join("   ")
        .trimEnd()
    )
    .join("\n");
}

function formatStart(start: number, now: number): string {
  const time = formatKyivTime(start);
  return dayFmt.format(start) === dayFmt.format(now) ? time : `${dayFmt.format(start)} ${time}`;
}

function formatSpanMin(ms: number): string {
  const mins = Math.floor(ms / MIN);
  return mins < 60 ? `${mins} мин` : `${Math.floor(mins / 60)} ч ${mins % 60} мин`;
}

export function formatProxyStats(
  target: { name: string; paused: boolean; checks: StatsCheck[] },
  others: StatsEntry[],
  now: number,
  p: StatsParams,
  limit = MESSAGE_LIMIT
): string {
  const stats = computeStats(target.checks, now, p);
  const verdict = verdictOf(stats, p);
  const troubled = !target.paused && (verdict === "now_bad" || verdict === "worse");
  const name = shown(target.name);

  const table = renderTable([
    ["", "15 мин", "час", `норма (${formatNormSpan(stats.normHours)})`],
    ...["плохих", "зависаний", "медиана", "p90"].map((label, i) => [
      label,
      periodColumn(stats.m15)[i],
      periodColumn(stats.hour)[i],
      normColumn(stats.norm, stats.normHours)[i],
    ]),
  ]);

  const lines = [
    `<b>${name}</b> — ${target.paused ? "на паузе" : verdictText[verdict]}`,
    `<pre>${escapeHtml(table)}</pre>`,
  ];

  const failures = recentFailures(target.checks, now).map((c) => {
    const slow = c.response_time !== null && c.response_time >= p.slowMs;
    return `${formatKyivTime(c.at)} ${escapeHtml(shortError(c.error))}${slow ? ` ${Math.round(c.response_time! / 1000)} с` : ""}`;
  });
  if (failures.length) lines.push(`Последние отказы: ${failures.join(" · ")}`);

  if (troubled) {
    const start = badStreakStart(target.checks, now, p.slowMs);
    if (start !== null) lines.push(`Плохо с ${formatStart(start, now)} (${formatSpanMin(now - start)})`);
  }

  if (others.length) {
    const alsoBad = troubled
      ? others.filter((o) => isWorseThanUsual(o.stats.hour, o.stats.norm)).map((o) => shown(o.name))
      : [];
    const alone = troubled && alsoBad.length === 0 ? `Проблема только у ${name}` : null;
    const prefix = "Остальные за час: ";
    const alsoPrefix = "Также плохо: ";

    // Место под списки: лимит минус остальной текст и переводы строк между строками.
    let room = limit - lines.join("\n").length - 1 - prefix.length;
    if (alone) room -= 1 + alone.length;
    // Оба списка могут быть длинными: делят остаток пополам.
    const alsoRoom = alsoBad.length ? Math.floor((room - 1 - alsoPrefix.length) / 2) : 0;
    const othersRoom = alsoBad.length ? room - 1 - alsoPrefix.length - alsoRoom : room;

    const list = others.map((o) =>
      escapeHtml(`${truncate(o.name)} ${o.stats.hour.total ? shareInt(badShare(o.stats.hour)) : "нет данных"}`)
    );
    lines.push(prefix + fitItems(list, " · ", othersRoom));
    if (alone) lines.push(alone);
    else if (alsoBad.length) lines.push(alsoPrefix + fitItems(alsoBad, ", ", alsoRoom));
  }

  return lines.join("\n");
}

export function formatOverview(entries: StatsEntry[], p: StatsParams, limit = MESSAGE_LIMIT): string {
  const rank = (s: PeriodStats) => badShare(s) ?? -1;
  const sorted = [...entries].sort(
    (a, b) => rank(b.stats.hour) - rank(a.stats.hour) || rank(b.stats.m15) - rank(a.stats.m15)
  );

  const cells = sorted.map((e) => ({
    icon:
      isWorseThanUsual(e.stats.hour, e.stats.norm) || (badShare(e.stats.m15) ?? 0) >= p.enterRatio
        ? "⚠️ "
        : "   ",
    name: truncate(e.name),
    hasData: e.stats.hour.total > 0,
    hour: shareInt(badShare(e.stats.hour)),
    m15: shareInt(badShare(e.stats.m15)),
    norm: shareDec(badShare(e.stats.norm)),
    p90: seconds(e.stats.hour.p90Ms),
  }));
  const width = (f: (c: (typeof cells)[number]) => string) => Math.max(...cells.map((c) => f(c).length));
  const [nameW, hourW, m15W, normW] = [
    width((c) => c.name),
    width((c) => c.hour),
    width((c) => c.m15),
    width((c) => c.norm),
  ];

  const rows = cells.map((c) => {
    const name = c.name.padEnd(nameW);
    const row = c.hasData
      ? `${c.icon}${name}  ${c.hour.padStart(hourW)} / ${c.m15.padStart(m15W)} / ${c.norm.padStart(normW)}   p90 ${c.p90}`
      : `${c.icon}${name}  нет данных`;
    return escapeHtml(row);
  });

  const head = "Последний час (плохих: час / 15 мин / норма)\n";
  const wrapper = "<pre></pre>".length;
  return `${head}<pre>${fitItems(rows, "\n", limit - head.length - wrapper)}</pre>`;
}
