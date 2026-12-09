/**
 * /stats через handleCommand: настоящая БД, Telegram подменён fetch-заглушкой.
 * Проверки вставляются напрямую, с временем относительно «сейчас».
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmSync } from "node:fs";

vi.mock("../config.js", () => ({
  config: {
    TELEGRAM_BOT_TOKEN: "test-token",
    TELEGRAM_CHAT_ID: "12345",
    CHECK_INTERVAL: 45000,
    FAIL_THRESHOLD: 4,
    MAX_PROXIES: 100,
    MAX_ADD_BODY_BYTES: 10000,
    MAX_CONCURRENT_CHECKS: 10,
    ALLOW_PRIVATE_TARGETS: false,
    ENCRYPTION_KEY: "a".repeat(64),
    IP_CHECK_INTERVAL: 300000,
    ROTATION_MAX_AGE: 2700000,
    IP_ECHO_URLS: ["http://api.ipify.org/"],
    CHECK_URL: "http://httpbin.org/status/200",
    CHECK_URL_FALLBACK: "http://www.gstatic.com/generate_204",
    IP_PROBE_FAIL_THRESHOLD: 3,
    HEALTHCHECK_URL: null,
    CHECKS_RETENTION_HOURS: 168,
    DEGRADED_WINDOW_MIN: 20,
    DEGRADED_SLOW_MS: 5000,
    DEGRADED_MIN_CHECKS: 14,
    DEGRADED_RATIO: 0.25,
    DEGRADED_RECOVER_RATIO: 0.1,
    SPEED_URL: "http://speed.cloudflare.com/__down?bytes=1048576",
  },
}));

const DB_FILE = join(tmpdir(), `pm-stats-test-${process.pid}.db`);
process.env.DB_PATH = DB_FILE;

let db: typeof import("../db.js");
let telegram: typeof import("../telegram.js");
let fetchMock: ReturnType<typeof vi.fn>;
let seq = 0;

function sentTexts(): string[] {
  return (fetchMock.mock.calls as Array<[string, { body?: string }]>)
    .filter(([url]) => String(url).includes("sendMessage"))
    .map(([, init]) => JSON.parse(init.body ?? "{}").text as string);
}

function addProxy(over: { label?: string; group_name?: string; enabled?: boolean } = {}): number {
  seq++;
  const res = db.addProxy({
    host: `stats-${seq}.example.com`,
    port: 9000 + seq,
    type: "socks5",
    username: "login-secret",
    password: "password-secret",
    label: over.label,
    group_name: over.group_name,
  });
  const id = Number(res.lastInsertRowid);
  if (over.enabled === false) db.toggleProxy(id, false);
  return id;
}

/** n проверок раз в минуту, начиная с offsetMin минут назад. */
function addChecks(
  id: number,
  n: number,
  opts: { status?: string; ms?: number | null; error?: string | null; offsetMin?: number } = {}
) {
  const stmt = db.default.prepare(
    `INSERT INTO checks (proxy_id, status, response_time, error, checked_at) VALUES (?, ?, ?, ?, ?)`
  );
  for (let i = 0; i < n; i++) {
    const at = db.toSqlTime(Date.now() - ((opts.offsetMin ?? 0) + i) * 60_000 - 5_000);
    stmt.run(id, opts.status ?? "up", opts.ms === undefined ? 800 : opts.ms, opts.error ?? null, at);
  }
}

beforeAll(async () => {
  db = await import("../db.js");
  telegram = await import("../telegram.js");
});

afterAll(() => {
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(`${DB_FILE}${suffix}`, { force: true });
  }
});

beforeEach(() => {
  db.default.exec("DELETE FROM proxies");
  fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, result: [] }),
    text: async () => "",
  });
  vi.stubGlobal("fetch", fetchMock);
});

const run = (text: string) => telegram.handleCommand("12345", text);

describe("/stats <прокси>", () => {
  it("по имени без учёта регистра: таблица и заголовок", async () => {
    const id = addProxy({ label: "USA4" });
    addChecks(id, 10, { status: "down", ms: 20_000, error: "Timeout" });
    addChecks(id, 40, { offsetMin: 10 });

    await run("/stats usa4");

    const [text] = sentTexts();
    expect(text).toContain("<b>USA4</b> — ");
    expect(text).toContain("<pre>");
    expect(text).toContain("Последние отказы:");
    expect(text).toContain("таймаут 20 с");
    expect(text).not.toMatch(/login-secret|password-secret/);
  });

  it("по id, в том числе для паузы: «на паузе»", async () => {
    const id = addProxy({ label: "Idle", enabled: false });
    addChecks(id, 5);

    await run(`/stats ${id}`);

    expect(sentTexts()[0]).toContain("<b>Idle</b> — на паузе");
  });

  it("несуществующий id: «Прокси #N не найдена.»", async () => {
    addProxy({ label: "A" });
    await run("/stats 99999");
    expect(sentTexts()).toEqual(["Прокси #99999 не найдена."]);
  });

  it("несуществующее имя: «не найдена»", async () => {
    addProxy({ label: "A" });
    await run("/stats nope");
    expect(sentTexts()[0]).toBe('Прокси "nope" не найдена.');
  });

  it("несуществующее имя из 4000 символов: ответ укладывается в лимит Telegram", async () => {
    addProxy({ label: "A" });
    await run(`/stats ${"&".repeat(4000)}`);
    const [text] = sentTexts();
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toMatch(/^Прокси "(&amp;){64}" не найдена\.$/);
  });

  it("прокси с историей меньше часа: «&lt;1 ч» экранировано в ответе", async () => {
    const id = addProxy({ label: "Young" });
    addChecks(id, 5);
    await run(`/stats ${id}`);
    const [text] = sentTexts();
    expect(text).toContain("норма (&lt;1 ч)");
    expect(text.replace(/<\/?(?:b|pre|i)>/g, "")).not.toMatch(/[<>]/);
  });

  it("несколько совпадений по имени: перечисляет id", async () => {
    const a = addProxy({ group_name: "DE" });
    const b = addProxy({ group_name: "DE" });
    await run("/stats de");
    const [text] = sentTexts();
    expect(text).toContain(`#${a}`);
    expect(text).toContain(`#${b}`);
  });

  it("сравнивает с остальными включёнными прокси за час и не берёт паузные", async () => {
    const target = addProxy({ label: "T" });
    addProxy({ label: "Quiet" });
    const paused = addProxy({ label: "Gone", enabled: false });
    addChecks(target, 30, { status: "down", ms: 20_000, error: "Timeout" });
    const quiet = db.getProxies().find((p) => p.label === "Quiet")!.id;
    addChecks(quiet, 30);
    addChecks(paused, 30);

    await run("/stats T");

    const [text] = sentTexts();
    expect(text).toContain("Остальные за час: Quiet 0%");
    expect(text).not.toContain("Gone");
    expect(text).toContain("Проблема только у T");
  });

  it("команда только читает: новых проверок и алертов не появляется", async () => {
    const id = addProxy({ label: "RO" });
    addChecks(id, 5);
    const count = () =>
      (db.default.prepare("SELECT COUNT(*) AS n FROM checks").get() as { n: number }).n +
      (db.default.prepare("SELECT COUNT(*) AS n FROM alerts").get() as { n: number }).n;
    const before = count();
    await run("/stats RO");
    await run("/stats");
    expect(count()).toBe(before);
  });
});

describe("/stats без аргумента", () => {
  it("строка на каждую включённую прокси, худшие сверху; паузные не показываются", async () => {
    const good = addProxy({ label: "Good" });
    const badOne = addProxy({ label: "Bad" });
    const paused = addProxy({ label: "Paused", enabled: false });
    addChecks(good, 30);
    addChecks(badOne, 30, { status: "down", ms: 20_000, error: "Timeout" });
    addChecks(paused, 30);

    await run("/stats");

    const [text] = sentTexts();
    expect(text).toContain("Последний час (плохих: час / 15 мин / норма)");
    expect(text.indexOf("Bad")).toBeGreaterThan(-1);
    expect(text.indexOf("Bad")).toBeLessThan(text.indexOf("Good"));
    expect(text).not.toContain("Paused");
    expect(text).toContain("⚠️");
  });

  it("нет включённых прокси — подсказка", async () => {
    addProxy({ label: "OnlyPaused", enabled: false });
    await run("/stats");
    expect(sentTexts()[0]).toBe("Нет активных прокси. Используй /add чтобы добавить.");
  });

  it("чужой чат игнорируется", async () => {
    addProxy({ label: "X" });
    await telegram.handleCommand("999", "/stats");
    expect(sentTexts()).toEqual([]);
  });
});

describe("/help и меню команд", () => {
  it("/help перечисляет /stats", async () => {
    await run("/help");
    expect(sentTexts()[0]).toContain("/stats");
  });

  it("setMyCommands содержит stats", async () => {
    // getUpdates зависает, как настоящий long polling; иначе цикл крутится без пауз
    fetchMock.mockImplementation((url: string) =>
      String(url).includes("getUpdates")
        ? new Promise(() => {})
        : Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }), text: async () => "" })
    );
    telegram.startPolling();
    await new Promise((r) => setTimeout(r, 20));
    telegram.stopPolling();

    const call = (fetchMock.mock.calls as Array<[string, { body?: string }]>).find(([url]) =>
      String(url).includes("setMyCommands")
    );
    const commands = JSON.parse(call![1].body!).commands as Array<{ command: string }>;
    expect(commands.map((c) => c.command)).toContain("stats");
  });
});
