import Database, { type Database as DatabaseType } from "better-sqlite3";
import { existsSync, mkdirSync, chmodSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { encrypt, decrypt, isEncrypted, isEncryptionEnabled } from "./crypto.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = join(__dirname, "..", "data");
const DB_PATH = process.env.DB_PATH ?? join(DATA_DIR, "proxy-monitor.db");

// Secure directory and file permissions
if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

const db: DatabaseType = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// Set DB file permissions (owner-only)
try {
  chmodSync(DB_PATH, 0o600);
} catch {
  // May fail on some platforms (e.g., Windows) — non-critical
}

// --- Migrations ---

db.exec(`
  CREATE TABLE IF NOT EXISTS proxies (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    type TEXT NOT NULL DEFAULT 'http',
    username TEXT,
    password TEXT,
    label TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS checks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    proxy_id INTEGER NOT NULL REFERENCES proxies(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    response_time INTEGER,
    error TEXT,
    checked_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_checks_proxy_time ON checks(proxy_id, checked_at DESC);

  CREATE TABLE IF NOT EXISTS alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    proxy_id INTEGER NOT NULL REFERENCES proxies(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    sent_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_alerts_proxy ON alerts(proxy_id, sent_at DESC);

  CREATE TABLE IF NOT EXISTS ip_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    proxy_id INTEGER NOT NULL REFERENCES proxies(id) ON DELETE CASCADE,
    ip TEXT NOT NULL,
    changed_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_ip_changes_proxy ON ip_changes(proxy_id, changed_at DESC);

  CREATE TABLE IF NOT EXISTS proxy_ip_state (
    proxy_id INTEGER PRIMARY KEY REFERENCES proxies(id) ON DELETE CASCADE,
    ip TEXT NOT NULL,
    ip_since TEXT NOT NULL,
    last_probe_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ip_probe_failures (
    proxy_id INTEGER PRIMARY KEY REFERENCES proxies(id) ON DELETE CASCADE,
    fails INTEGER NOT NULL,
    since TEXT NOT NULL,
    last_failed_at TEXT NOT NULL,
    last_error TEXT
  );

  CREATE TABLE IF NOT EXISTS system_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    sent_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_system_alerts_type ON system_alerts(type, sent_at DESC);
`);

// Migration: add group_name column
try {
  db.exec(`ALTER TABLE proxies ADD COLUMN group_name TEXT`);
} catch {
  // Column already exists
}

// Migration: remember whether the check fell back to the backup target.
// Записи, сделанные до этой миграции, получают 0 — доля fallback за первое
// окно после обновления будет занижена, дальше выровняется.
try {
  db.exec(`ALTER TABLE checks ADD COLUMN used_fallback INTEGER NOT NULL DEFAULT 0`);
} catch {
  // Column already exists
}

// Migration: quality counters — добавляем только отсутствующие колонки;
// если любая из четырёх q_*-колонок отсутствовала (неполная миграция),
// все четыре пересчитываются из checks одним окном для согласованности.
{
  const existingCols = new Set(
    (db.pragma("table_info(proxies)") as Array<{ name: string }>).map((c) => c.name)
  );
  // Бэкфилл нужен если ЛЮБАЯ из четырёх q_*-колонок отсутствовала (частичная миграция).
  const needsAnyQCol =
    !existingCols.has("q_total") ||
    !existingCols.has("q_down") ||
    !existingCols.has("q_fallback") ||
    !existingCols.has("q_since");
  db.transaction(() => {
    const cols: Record<string, string> = {
      q_total: "INTEGER NOT NULL DEFAULT 0",
      q_down: "INTEGER NOT NULL DEFAULT 0",
      q_fallback: "INTEGER NOT NULL DEFAULT 0",
      q_since: "TEXT",
    };
    for (const [name, type] of Object.entries(cols)) {
      if (!existingCols.has(name)) db.exec(`ALTER TABLE proxies ADD COLUMN ${name} ${type}`);
    }
    if (needsAnyQCol) {
      // Бэкфилл при первом запуске или частичной миграции:
      // пересчитываем ВСЕ четыре колонки из checks для согласованности.
      db.exec(`
        UPDATE proxies SET
          q_total   = COALESCE((SELECT COUNT(*) FROM checks WHERE proxy_id = proxies.id), 0),
          q_down    = COALESCE((SELECT SUM(CASE WHEN status != 'up' THEN 1 ELSE 0 END) FROM checks WHERE proxy_id = proxies.id), 0),
          q_fallback= COALESCE((SELECT SUM(CASE WHEN used_fallback = 1 THEN 1 ELSE 0 END) FROM checks WHERE proxy_id = proxies.id), 0),
          q_since   = COALESCE((SELECT MIN(checked_at) FROM checks WHERE proxy_id = proxies.id), proxies.created_at)
      `);
    }
  })();
  // Backfill q_since for 1.9.0-era rows: q_total>0 but q_since=NULL (neither addProxy
  // nor stmtIncrCounters wrote q_since in 1.9.0). Guard avoids write-txn on clean DBs.
  const needsQSinceBackfill = db
    .prepare("SELECT 1 FROM proxies WHERE q_since IS NULL AND q_total > 0 LIMIT 1")
    .get();
  if (needsQSinceBackfill) {
    db.exec("UPDATE proxies SET q_since = created_at WHERE q_since IS NULL AND q_total > 0");
  }
}

// --- Encrypt existing plaintext passwords if encryption is now enabled ---

function migrateCredentials() {
  if (!isEncryptionEnabled()) return;

  const rows = db
    .prepare(`SELECT id, password FROM proxies WHERE password IS NOT NULL`)
    .all() as Array<{ id: number; password: string }>;

  const update = db.prepare(`UPDATE proxies SET password = ? WHERE id = ?`);
  let migrated = 0;

  for (const row of rows) {
    if (!isEncrypted(row.password)) {
      update.run(encrypt(row.password), row.id);
      migrated++;
    }
  }

  if (migrated > 0) {
    console.log(`[db] Encrypted ${migrated} existing plaintext passwords`);
  }
}

migrateCredentials();

// --- Types ---

export interface ProxyRow {
  id: number;
  host: string;
  port: number;
  type: string;
  username: string | null;
  password: string | null;
  label: string | null;
  group_name: string | null;
  enabled: number;
  created_at: string;
}

export interface CheckRow {
  id: number;
  proxy_id: number;
  status: string;
  response_time: number | null;
  error: string | null;
  checked_at: string;
  /** 1, если успех получен только через запасной адрес. */
  used_fallback: number;
}

export interface AlertRow {
  id: number;
  proxy_id: number;
  type: string;
  sent_at: string;
}

export interface SystemAlertRow {
  id: number;
  type: string;
  sent_at: string;
}

export interface IpStateRow {
  proxy_id: number;
  ip: string;
  ip_since: string;
  last_probe_at: string;
}

export interface ProbeFailureRow {
  proxy_id: number;
  fails: number;
  since: string;
  last_failed_at: string;
  last_error: string | null;
}

// --- Proxies ---

const stmtInsertProxy = db.prepare(
  `INSERT INTO proxies (host, port, type, username, password, label, group_name) VALUES (?, ?, ?, ?, ?, ?, ?)`
);

const stmtGetProxies = db.prepare(`SELECT * FROM proxies ORDER BY id`);
const stmtGetProxy = db.prepare(`SELECT * FROM proxies WHERE id = ?`);
const stmtGetEnabled = db.prepare(`SELECT * FROM proxies WHERE enabled = 1`);
const stmtDeleteProxy = db.prepare(`DELETE FROM proxies WHERE id = ?`);
const stmtToggleProxy = db.prepare(
  `UPDATE proxies SET enabled = ? WHERE id = ?`
);

export function addProxy(p: {
  host: string;
  port: number;
  type: string;
  username?: string;
  password?: string;
  label?: string;
  group_name?: string;
}) {
  const encPassword = p.password ? encrypt(p.password) : null;
  return stmtInsertProxy.run(
    p.host,
    p.port,
    p.type,
    p.username ?? null,
    encPassword,
    p.label ?? null,
    p.group_name ?? null
  );
}

export function getProxies(): ProxyRow[] {
  return stmtGetProxies.all() as ProxyRow[];
}

export function getProxyById(id: number): ProxyRow | undefined {
  return stmtGetProxy.get(id) as ProxyRow | undefined;
}

/** Пароль в базе зашифрован; сетевым проверкам нужен открытый. */
export function decryptProxy(p: ProxyRow): ProxyRow {
  return { ...p, password: p.password ? decrypt(p.password) : null };
}

/**
 * Get enabled proxies with decrypted passwords for network checks.
 */
export function getEnabledProxies(): ProxyRow[] {
  return (stmtGetEnabled.all() as ProxyRow[]).map(decryptProxy);
}

export function deleteProxy(id: number) {
  return stmtDeleteProxy.run(id);
}

export function toggleProxy(id: number, enabled: boolean) {
  return stmtToggleProxy.run(enabled ? 1 : 0, id);
}

const stmtSetLabel = db.prepare(`UPDATE proxies SET label = ? WHERE id = ?`);
const stmtSetGroup = db.prepare(`UPDATE proxies SET group_name = ? WHERE id = ?`);

export function setLabel(id: number, label: string | null) {
  return stmtSetLabel.run(label, id);
}

export function setGroup(id: number, groupName: string | null) {
  return stmtSetGroup.run(groupName, id);
}

const stmtUpdateEndpoint = db.prepare(
  `UPDATE proxies SET host = ?, port = ?, type = ?, username = ?, password = ? WHERE id = ?`
);
const stmtDeleteIpState = db.prepare(`DELETE FROM proxy_ip_state WHERE proxy_id = ?`);
const stmtEditClearProbeFailure = db.prepare(`DELETE FROM ip_probe_failures WHERE proxy_id = ?`);
const stmtInsertRecoveryMarker = db.prepare(`INSERT INTO alerts (proxy_id, type) VALUES (?, 'recovery')`);
const stmtLastUptimeAlertForEdit = db.prepare(
  `SELECT * FROM alerts WHERE proxy_id = ? AND type IN ('down', 'recovery')
   ORDER BY sent_at DESC, id DESC LIMIT 1`
);

const txnUpdateEndpoint = db.transaction(
  (id: number, host: string, port: number, type: string, username: string | null, encPassword: string | null) => {
    stmtUpdateEndpoint.run(host, port, type, username, encPassword, id);
    stmtDeleteIpState.run(id);
    stmtEditClearProbeFailure.run(id);
    resetQuality(id);
    const lastUptime = stmtLastUptimeAlertForEdit.get(id) as AlertRow | undefined;
    if (lastUptime?.type === "down") {
      stmtInsertRecoveryMarker.run(id);
    }
    // Новое устройство — окно деградации начинается заново, старые проверки не в счёт.
    saveAlert(id, "window_reset");
    closeDegraded(id);
  }
);

/**
 * Заменяет сетевой адрес и учётные данные прокси, сохраняя id, группу, псевдоним и историю.
 * Состояние IP-ротации и счётчик сбоев пробы сбрасываются — старый IP больше не актуален.
 * Если последний uptime-алерт — 'down', вставляется маркер 'recovery', чтобы машина
 * состояний не слала ложный RECOVERED при первой удачной проверке нового адреса.
 * Возвращает { before, after } или null, если id не существует.
 */
export function updateProxyEndpoint(
  id: number,
  fields: { host: string; port: number; type: string; username: string | null; password: string | null }
): { before: ProxyRow; after: ProxyRow } | null {
  const before = getProxyById(id);
  if (!before) return null;

  const encPassword = fields.password ? encrypt(fields.password) : null;
  txnUpdateEndpoint(id, fields.host, fields.port, fields.type, fields.username, encPassword);

  const after = getProxyById(id)!;
  return { before, after };
}

// --- Checks ---

const stmtSaveCheck = db.prepare(
  `INSERT INTO checks (proxy_id, status, response_time, error, used_fallback) VALUES (?, ?, ?, ?, ?)`
);

const stmtIncrCounters = db.prepare(`
  UPDATE proxies SET
    q_total    = q_total + 1,
    q_down     = q_down     + (CASE WHEN ? != 'up' THEN 1 ELSE 0 END),
    q_fallback = q_fallback + ?,
    q_since    = COALESCE(q_since, datetime('now'))
  WHERE id = ?
`);

const stmtRecentChecks = db.prepare(
  `SELECT * FROM checks WHERE proxy_id = ? ORDER BY checked_at DESC LIMIT ?`
);

const stmtConsecutiveFails = db.prepare(`
  SELECT COUNT(*) as cnt FROM (
    SELECT status FROM checks WHERE proxy_id = ? ORDER BY checked_at DESC, id DESC LIMIT ?
  ) WHERE status = 'down'
`);

const stmtLastCheck = db.prepare(
  `SELECT * FROM checks WHERE proxy_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1`
);

const txnSaveCheck = db.transaction(
  (proxyId: number, status: string, responseTime: number | null, error: string | null, usedFallback: number) => {
    stmtSaveCheck.run(proxyId, status, responseTime, error, usedFallback);
    stmtIncrCounters.run(status, usedFallback, proxyId);
  }
);

export function saveCheck(
  proxyId: number,
  status: "up" | "down",
  responseTime: number | null,
  error: string | null,
  usedFallback = false
) {
  return txnSaveCheck(proxyId, status, responseTime, error, usedFallback ? 1 : 0);
}

export interface QualityRow {
  proxy_id: number;
  total: number;
  down: number;
  /** Справочный счётчик: сколько раз успешная проверка прошла через запасной адрес.
   *  В процент качества не входит — при системной недоступности основного URL
   *  с IP прокси (кейс DE2, 14.09.2026) fallback врёт о реальном состоянии прокси. */
  fallback: number;
  /** Доля проверок со статусом up, в процентах. Равна uptime. */
  quality: number;
  /** Медиана отклика; null, если ни у одной проверки нет времени. */
  medianMs: number | null;
  /** Фактический охват данных по этой прокси, часов (≤ hours окна). null когда медиана не запрашивалась. */
  spanHours: number | null;
  /** Момент начала отсчёта (UTC, SQLite datetime). COALESCE(q_since, created_at). */
  since: string;
}

/** Счётчики качества из таблицы proxies (без временного потолка). */
const stmtCounters = db.prepare(`
  SELECT id AS proxy_id,
         q_total AS total,
         q_down  AS down,
         q_fallback AS fallback,
         COALESCE(q_since, created_at) AS since
  FROM proxies
  WHERE q_total > 0 AND enabled = 1
`);

/**
 * Медиана отклика по каждой прокси. Отдельный запрос с оконной функцией:
 * агрегатной медианы в SQLite нет, а тянуть все отклики в память нельзя —
 * за неделю это сотня тысяч строк. При чётном числе проверок берётся
 * верхняя из двух средних: усреднять смысла нет, это не денежная величина.
 */
const stmtMedian = db.prepare(
  `SELECT proxy_id, response_time AS median FROM (
     SELECT proxy_id, response_time,
            ROW_NUMBER() OVER (PARTITION BY proxy_id ORDER BY response_time) AS rn,
            COUNT(*) OVER (PARTITION BY proxy_id) AS cnt
     FROM checks
     WHERE checked_at > datetime('now', ? || ' hours') AND response_time IS NOT NULL
   ) WHERE rn = cnt / 2 + 1`
);

/** Фактический охват по каждой прокси отдельно — чтобы новая прокси не показывала «7д». */
const stmtPerProxySpan = db.prepare(
  `SELECT proxy_id,
          CAST((julianday('now') - julianday(MIN(checked_at))) * 24 AS INTEGER) AS hours
   FROM checks
   WHERE checked_at > datetime('now', ? || ' hours')
   GROUP BY proxy_id`
);

/** Агрегат по checks строго за окно hours — для stats.json (window_hours). */
const stmtQualityWindow = db.prepare(`
  SELECT proxy_id,
         COUNT(*) AS total,
         SUM(CASE WHEN status != 'up' THEN 1 ELSE 0 END) AS down,
         SUM(CASE WHEN used_fallback = 1 THEN 1 ELSE 0 END) AS fallback
  FROM checks
  WHERE checked_at > datetime('now', ? || ' hours')
  GROUP BY proxy_id
`);

const stmtResetQuality = db.prepare(`
  UPDATE proxies SET q_total=0, q_down=0, q_fallback=0, q_since=datetime('now')
  WHERE (? IS NULL OR id = ?)
`);
const stmtGetSince = db.prepare(`
  SELECT MIN(COALESCE(q_since, created_at)) AS since FROM proxies
  WHERE (? IS NULL AND q_total > 0 AND enabled = 1) OR id = ?
`);

/**
 * Сбрасывает счётчики качества (всех или одной прокси).
 * Возвращает прежнее начало отсчёта (UTC, SQLite datetime) или null если прокси нет.
 */
export function resetQuality(proxyId?: number): string | null {
  const key = proxyId ?? null;
  const prev = stmtGetSince.get(key, key) as { since: string | null };
  stmtResetQuality.run(key, key);
  return prev?.since ?? null;
}

/** Объединяет строки с медианами и per-proxy охватом; вычисляет quality = uptime.
 *  Если hours не задан — медиана и spanHours не запрашиваются (null). */
function withMedians<T extends { proxy_id: number; total: number; down: number }>(
  rows: T[],
  hours?: number
): Array<T & { quality: number; medianMs: number | null; spanHours: number | null }> {
  // ceiling: медиана только за retention-окно → агрегат по дням, если понадобится с момента сброса
  const medians = new Map<number, number>();
  const spans = new Map<number, number>();
  if (hours !== undefined) {
    for (const m of stmtMedian.all(`-${hours}`) as Array<{ proxy_id: number; median: number }>) {
      medians.set(m.proxy_id, m.median);
    }
    for (const s of stmtPerProxySpan.all(`-${hours}`) as Array<{ proxy_id: number; hours: number }>) {
      spans.set(s.proxy_id, Math.min(hours, s.hours));
    }
  }
  return rows.map((r) => ({
    ...r,
    quality: r.total === 0 ? 0 : ((r.total - r.down) / r.total) * 100,
    medianMs: medians.get(r.proxy_id) ?? null,
    spanHours: spans.get(r.proxy_id) ?? null,
  }));
}

/**
 * Качество каждой прокси — total/down/fallback/since из счётчиков proxies;
 * медиана — из checks за retention-окно hours (на случай большого объёма).
 * Без hours медиана не запрашивается (для /list).
 *
 * quality = uptime: процент проверок со статусом up. fallback — справочный
 * счётчик, в формулу не входит: при системной недоступности основного URL
 * с IP прокси (кейс DE2, 14.09.2026) он занижает реальный аптайм.
 */
export function getQualityAll(hours?: number): QualityRow[] {
  return withMedians(
    stmtCounters.all() as Array<Omit<QualityRow, "quality" | "medianMs" | "spanHours">>,
    hours
  );
}

/** Агрегат строго за окно hours по checks — для stats.json (window_hours). */
export function getQualityWindow(hours: number): Array<Omit<QualityRow, "since">> {
  return withMedians(
    stmtQualityWindow.all(`-${hours}`) as Array<Omit<QualityRow, "quality" | "medianMs" | "spanHours" | "since">>,
    hours
  );
}

export function getRecentChecks(proxyId: number, limit = 10): CheckRow[] {
  return stmtRecentChecks.all(proxyId, limit) as CheckRow[];
}

export function getConsecutiveFailCount(
  proxyId: number,
  threshold: number
): number {
  const row = stmtConsecutiveFails.get(proxyId, threshold) as { cnt: number };
  return row.cnt;
}

export function getLastCheck(proxyId: number): CheckRow | undefined {
  return stmtLastCheck.get(proxyId) as CheckRow | undefined;
}

// --- IP rotation ---

/** SQLite datetime('now') format: UTC "YYYY-MM-DD HH:MM:SS". */
export function toSqlTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

export function fromSqlTime(value: string): number {
  return new Date(value + "Z").getTime();
}

const stmtGetIpState = db.prepare(
  `SELECT * FROM proxy_ip_state WHERE proxy_id = ?`
);

const stmtUpsertIpState = db.prepare(`
  INSERT INTO proxy_ip_state (proxy_id, ip, ip_since, last_probe_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(proxy_id) DO UPDATE SET
    ip = excluded.ip,
    ip_since = excluded.ip_since,
    last_probe_at = excluded.last_probe_at
`);

const stmtSaveIpChange = db.prepare(
  `INSERT INTO ip_changes (proxy_id, ip) VALUES (?, ?)`
);

const stmtCountIpChanges = db.prepare(`
  SELECT COUNT(*) as cnt FROM ip_changes
  WHERE proxy_id = ? AND changed_at >= datetime('now', ? || ' hours')
`);

const stmtDeleteOldIpChanges = db.prepare(
  `DELETE FROM ip_changes WHERE changed_at < datetime('now', ? || ' days')`
);

export function getIpState(proxyId: number): IpStateRow | undefined {
  return stmtGetIpState.get(proxyId) as IpStateRow | undefined;
}

export function upsertIpState(
  proxyId: number,
  ip: string,
  ipSince: string,
  lastProbeAt: string
) {
  return stmtUpsertIpState.run(proxyId, ip, ipSince, lastProbeAt);
}

export function saveIpChange(proxyId: number, ip: string) {
  return stmtSaveIpChange.run(proxyId, ip);
}

/**
 * Атомарно записывает смену IP и обновляет состояние.
 * Оба изменения видны вместе или не видны вовсе.
 */
const txnIpChangeAndState = db.transaction(
  (proxyId: number, ip: string, ipSince: string, lastProbeAt: string) => {
    stmtSaveIpChange.run(proxyId, ip);
    stmtUpsertIpState.run(proxyId, ip, ipSince, lastProbeAt);
  }
);

export function saveIpChangeAndState(
  proxyId: number,
  ip: string,
  ipSince: string,
  lastProbeAt: string
): void {
  txnIpChangeAndState(proxyId, ip, ipSince, lastProbeAt);
}

export function countIpChanges(proxyId: number, hours = 24): number {
  const row = stmtCountIpChanges.get(proxyId, `-${hours}`) as { cnt: number };
  return row.cnt;
}

export function deleteOldIpChanges(days = 7) {
  return stmtDeleteOldIpChanges.run(`-${days}`);
}

// --- IP probe failures ---

const stmtGetProbeFailure = db.prepare(
  `SELECT * FROM ip_probe_failures WHERE proxy_id = ?`
);

const stmtUpsertProbeFailure = db.prepare(`
  INSERT INTO ip_probe_failures (proxy_id, fails, since, last_failed_at, last_error)
  VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(proxy_id) DO UPDATE SET
    fails = excluded.fails,
    since = excluded.since,
    last_failed_at = excluded.last_failed_at,
    last_error = excluded.last_error
`);

const stmtClearProbeFailure = db.prepare(
  `DELETE FROM ip_probe_failures WHERE proxy_id = ?`
);

export function getProbeFailure(proxyId: number): ProbeFailureRow | undefined {
  return stmtGetProbeFailure.get(proxyId) as ProbeFailureRow | undefined;
}

export function upsertProbeFailure(
  proxyId: number,
  fails: number,
  since: string,
  lastFailedAt: string,
  lastError: string | null
) {
  return stmtUpsertProbeFailure.run(proxyId, fails, since, lastFailedAt, lastError);
}

export function clearProbeFailure(proxyId: number) {
  return stmtClearProbeFailure.run(proxyId);
}

// --- Alerts ---

const stmtSaveAlert = db.prepare(
  `INSERT INTO alerts (proxy_id, type) VALUES (?, ?)`
);

// better-sqlite3 не биндит массив в IN (...) — по стейтменту на каждый вид.
const stmtLastUptimeAlert = db.prepare(
  `SELECT * FROM alerts WHERE proxy_id = ? AND type IN ('down', 'recovery')
   ORDER BY sent_at DESC, id DESC LIMIT 1`
);

const stmtLastRotationAlert = db.prepare(
  `SELECT * FROM alerts WHERE proxy_id = ? AND type IN ('stale_ip', 'rotation_ok')
   ORDER BY sent_at DESC, id DESC LIMIT 1`
);

// Ключ probe отделён от rotation, чтобы дедупликация stale_ip/rotation_ok не поехала.
const stmtLastProbeAlert = db.prepare(
  `SELECT * FROM alerts WHERE proxy_id = ? AND type IN ('ip_probe_down', 'ip_probe_ok')
   ORDER BY sent_at DESC, id DESC LIMIT 1`
);

// Деградация: состояние «в деградации» = последняя запись degraded/degraded_recovery.
// Рестарт его не теряет, in-memory копии нет.
const stmtLastDegradedAlert = db.prepare(
  `SELECT * FROM alerts WHERE proxy_id = ? AND type IN ('degraded', 'degraded_recovery')
   ORDER BY sent_at DESC, id DESC LIMIT 1`
);

export type AlertType =
  | "down"
  | "recovery"
  | "degraded"
  | "degraded_recovery"
  | "window_reset"
  | "stale_ip"
  | "rotation_ok"
  | "ip_probe_down"
  | "ip_probe_ok";

export function saveAlert(proxyId: number, type: AlertType) {
  return stmtSaveAlert.run(proxyId, type);
}

export function getLastAlert(
  proxyId: number,
  kind: "uptime" | "rotation" | "probe" | "degraded"
): AlertRow | undefined {
  const stmt =
    kind === "uptime"
      ? stmtLastUptimeAlert
      : kind === "rotation"
        ? stmtLastRotationAlert
        : kind === "probe"
          ? stmtLastProbeAlert
          : stmtLastDegradedAlert;
  return stmt.get(proxyId) as AlertRow | undefined;
}

/** id последней метки window_reset (/edit, /resume) — по смене видно, что окно сброшено. */
export function getLastWindowResetId(proxyId: number): number {
  const row = db
    .prepare("SELECT MAX(id) AS id FROM alerts WHERE proxy_id = ? AND type = 'window_reset'")
    .get(proxyId) as { id: number | null };
  return row.id ?? 0;
}

/**
 * Молча закрывает деградацию (без сообщения): /edit и /pause — прежняя
 * деградация к новому устройству или к паузе отношения не имеет.
 * Возвращает true, если деградация была открыта.
 */
export function closeDegraded(proxyId: number): boolean {
  if (getLastAlert(proxyId, "degraded")?.type !== "degraded") return false;
  saveAlert(proxyId, "degraded_recovery");
  return true;
}

// Проверки окна деградации. Нижняя граница — не раньше последнего recovery
// (хвост DOWN-эпизода не должен давать деградацию свежевосстановленной прокси)
// и window_reset (/edit: проверки старого устройства). since — UTC "YYYY-MM-DD HH:MM:SS".
const stmtDegradedWindow = db.prepare(
  `SELECT status, response_time FROM checks
   WHERE proxy_id = @id
     AND checked_at > MAX(@since, COALESCE(
       (SELECT MAX(sent_at) FROM alerts WHERE proxy_id = @id AND type IN ('recovery', 'window_reset')), ''))`
);

export function getDegradedWindow(
  proxyId: number,
  since: string
): Array<{ status: string; response_time: number | null }> {
  return stmtDegradedWindow.all({ id: proxyId, since }) as Array<{
    status: string;
    response_time: number | null;
  }>;
}

// --- /stats: только чтение, колонки перечислены явно (пароль в выборку не попадает) ---

const stmtStatsProxies = db.prepare(
  `SELECT id, host, port, label, group_name, enabled FROM proxies ORDER BY id`
);

export function getStatsProxies(): Array<
  Pick<ProxyRow, "id" | "host" | "port" | "label" | "group_name" | "enabled">
> {
  return stmtStatsProxies.all() as ReturnType<typeof getStatsProxies>;
}

const stmtStatsChecks = db.prepare(
  `SELECT status, response_time, error, checked_at FROM checks
   WHERE proxy_id = ? AND checked_at > ? ORDER BY checked_at, id`
);

/** Проверки прокси новее since (UTC "YYYY-MM-DD HH:MM:SS"). */
export function getStatsChecks(
  proxyId: number,
  since: string
): Array<Pick<CheckRow, "status" | "response_time" | "error" | "checked_at">> {
  return stmtStatsChecks.all(proxyId, since) as ReturnType<typeof getStatsChecks>;
}

// --- System alerts ---
//
// Отдельная таблица, потому что в alerts обязателен proxy_id. Системные типы
// намеренно не входят в AlertType: иначе они попали бы в выборки uptime/rotation
// и сломали бы существующую дедупликацию.

const stmtSaveSystemAlert = db.prepare(
  `INSERT INTO system_alerts (type) VALUES (?)`
);

const stmtLastMassAlert = db.prepare(
  `SELECT * FROM system_alerts WHERE type IN ('mass_down', 'mass_recovery')
   ORDER BY sent_at DESC, id DESC LIMIT 1`
);

const stmtLastProbeSystemAlert = db.prepare(
  `SELECT * FROM system_alerts WHERE type IN ('ip_probe_system_down', 'ip_probe_system_ok')
   ORDER BY sent_at DESC, id DESC LIMIT 1`
);

export type SystemAlertType =
  | "mass_down"
  | "mass_recovery"
  | "ip_probe_system_down"
  | "ip_probe_system_ok";

export function saveSystemAlert(type: SystemAlertType) {
  return stmtSaveSystemAlert.run(type);
}

export function getLastSystemAlert(
  kind: "mass" | "ip_probe"
): SystemAlertRow | undefined {
  const stmt = kind === "mass" ? stmtLastMassAlert : stmtLastProbeSystemAlert;
  return stmt.get() as SystemAlertRow | undefined;
}

// --- Cleanup ---

const stmtCleanup = db.prepare(
  `DELETE FROM checks WHERE checked_at < datetime('now', ? || ' hours')`
);

export function deleteOldChecks(olderThanHours = 24) {
  return stmtCleanup.run(`-${olderThanHours}`);
}

export default db;
