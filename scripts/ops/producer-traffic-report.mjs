import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

const DAY_MS = 24 * 60 * 60 * 1_000;
const HOUR_MS = 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;
export const OPS_SAFE_EDGE_TOLERANCE_MS = 60 * 60 * 1_000;
export const DEFAULT_MAX_OPS_SAFE_GAP_HOURS = 6;
export const MIN_OPS_SAFE_GAP_HOURS = 1;
export const MAX_OPS_SAFE_GAP_HOURS = 48;
export const OPS_SAFE_MAX_GAP_MS = DEFAULT_MAX_OPS_SAFE_GAP_HOURS * HOUR_MS;
export const DEFAULT_MAX_OPS_SAFE_PARSE_ERRORS = 0;
const OPS_SAFE_TOP_GAPS_LIMIT = 5;

const INGEST_ROUTE_BY_TEMPLATE = new Map([
  ['/api/v1/ingest/browser', 'ingest_browser'],
  ['/api/v1/ingest/server', 'ingest_server'],
  ['/api/v1/ingest/server/batch', 'ingest_server_batch'],
  ['/api/v1/releases', 'releases'],
]);

const WEBHOOK_TEMPLATES = new Set([
  '/api/zalo-bot/webhook',
  '/ops-hooks/zalo-bot',
]);

const INGRESS_BY_HOST = new Map([
  ['man.thienuy.edu.vn', 'man'],
  ['vps.thienuy.edu.vn', 'vps'],
]);

const INGRESSES = ['man', 'vps', 'loopback', 'unknown'];
const OUTCOMES = ['accepted', 'duplicate', 'rejected_4xx', 'failed_5xx'];
const STATUS_CLASSES = ['2xx', '4xx', '5xx'];

function emptyOutcomeCounts() {
  return { accepted: 0, duplicate: 0, rejected_4xx: 0, failed_5xx: 0 };
}

function emptyProducerBuckets() {
  return {
    man: emptyOutcomeCounts(),
    vps: emptyOutcomeCounts(),
    loopback: emptyOutcomeCounts(),
    unknown: emptyOutcomeCounts(),
  };
}

function emptyStatusBuckets() {
  return { '2xx': 0, '4xx': 0, '5xx': 0 };
}

function toEpochMs(value, label) {
  const ms =
    typeof value === 'number'
      ? value
      : value instanceof Date
        ? value.getTime()
        : Date.parse(String(value));
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid timestamp for ${label}: ${String(value)}`);
  }
  return ms;
}

function minuteBucketIso(value) {
  const ms = toEpochMs(value, 'bucket');
  return new Date(Math.floor(ms / MINUTE_MS) * MINUTE_MS).toISOString();
}

function utcDateKey(value) {
  const ms = typeof value === 'number' ? value : toEpochMs(value, 'date');
  return new Date(ms).toISOString().slice(0, 10);
}

function enumerateUtcDates(sinceMs, untilMs) {
  if (untilMs <= sinceMs) return [];
  const dates = [];
  let cursor = Date.parse(`${utcDateKey(sinceMs)}T00:00:00.000Z`);
  const lastDateStart = Date.parse(`${utcDateKey(untilMs - 1)}T00:00:00.000Z`);
  while (cursor <= lastDateStart) {
    dates.push(utcDateKey(cursor));
    cursor += DAY_MS;
  }
  return dates;
}

function positiveCount(value) {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid non-negative integer count: ${String(value)}`);
  }
  return parsed;
}

function normalizeMaxOpsSafeGapHours(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/u.test(trimmed)) {
      throw new Error(
        `--max-ops-safe-gap-hours must be an integer between ${MIN_OPS_SAFE_GAP_HOURS} and ${MAX_OPS_SAFE_GAP_HOURS}`
      );
    }
    value = Number(trimmed);
  }
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_OPS_SAFE_GAP_HOURS ||
    value > MAX_OPS_SAFE_GAP_HOURS
  ) {
    throw new Error(
      `--max-ops-safe-gap-hours must be an integer between ${MIN_OPS_SAFE_GAP_HOURS} and ${MAX_OPS_SAFE_GAP_HOURS}`
    );
  }
  return value;
}

function statusClassOf(status) {
  const code = Number(status);
  if (Number.isInteger(code) && code >= 200 && code < 300) return '2xx';
  if (Number.isInteger(code) && code >= 400 && code < 500) return '4xx';
  if (Number.isInteger(code) && code >= 500 && code < 600) return '5xx';
  return 'other';
}

function isEdgeOnlyUpstream(upstreamStatus) {
  if (upstreamStatus === null || upstreamStatus === undefined) return true;
  const trimmed = String(upstreamStatus).trim();
  return trimmed === '' || trimmed === '-';
}

function parseCronField(field, min, max, { allowSevenAsZero = false } = {}) {
  const values = new Set();
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Invalid cron field: ${field}`);
    const [rangePart, stepPart] = trimmed.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Invalid cron step: ${field}`);

    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) {
          throw new Error(`Invalid cron range: ${field}`);
        }
        start = a;
        end = b;
      } else {
        const single = Number(rangePart);
        if (!Number.isInteger(single)) throw new Error(`Invalid cron value: ${field}`);
        start = single;
        end = single;
      }
    }
    for (let current = start; current <= end; current += step) {
      const normalized = allowSevenAsZero && current === 7 ? 0 : current;
      if (normalized < min || normalized > max) throw new Error(`Cron value out of range: ${field}`);
      values.add(normalized);
    }
  }
  return [...values].sort((a, b) => a - b);
}

function maxCyclicGap(values, periodSize) {
  if (values.length <= 1) return periodSize;
  let maxGap = 0;
  for (let i = 1; i < values.length; i += 1) {
    maxGap = Math.max(maxGap, values[i] - values[i - 1]);
  }
  maxGap = Math.max(maxGap, periodSize - values[values.length - 1] + values[0]);
  return maxGap;
}

function zonedDateParts(ms, timeZone) {
  if (timeZone === 'Asia/Ho_Chi_Minh') {
    const shifted = new Date(ms + 7 * 60 * 60 * 1_000);
    return {
      year: shifted.getUTCFullYear(),
      month: shifted.getUTCMonth() + 1,
      day: shifted.getUTCDate(),
      dow: shifted.getUTCDay(),
      hour: shifted.getUTCHours(),
      minute: shifted.getUTCMinutes(),
    };
  }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    weekday: 'short',
    hour: 'numeric',
    minute: 'numeric',
    hourCycle: 'h23',
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
  const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    dow: dowMap[parts.weekday] ?? 0,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function cronDayMatches(z, months, doms, dows, domRestricted, dowRestricted) {
  if (!months.has(z.month)) return false;
  if (domRestricted && dowRestricted) {
    return doms.has(z.day) || dows.has(z.dow);
  }
  return doms.has(z.day) && dows.has(z.dow);
}

function hcmDayStartMs(ms) {
  const shifted = ms + 7 * 60 * 60 * 1_000;
  return Math.floor(shifted / DAY_MS) * DAY_MS - 7 * 60 * 60 * 1_000;
}

function collectDayFirings(
  dayMidnightMs,
  hours,
  minutes,
  months,
  doms,
  dows,
  domRestricted,
  dowRestricted,
  timeZone
) {
  if (timeZone === 'Asia/Ho_Chi_Minh') {
    const z = zonedDateParts(dayMidnightMs + 12 * 60 * 60 * 1_000, timeZone);
    if (!cronDayMatches(z, months, doms, dows, domRestricted, dowRestricted)) return [];
    const firings = [];
    for (const hour of hours) {
      for (const minute of minutes) {
        firings.push(dayMidnightMs + hour * 60 * 60 * 1_000 + minute * MINUTE_MS);
      }
    }
    return firings;
  }

  const hourSet = new Set(hours);
  const firings = [];
  for (let offset = 0; offset < 24; offset += 1) {
    const hourMs = dayMidnightMs + offset * 60 * 60 * 1_000;
    const z = zonedDateParts(hourMs, timeZone);
    if (!cronDayMatches(z, months, doms, dows, domRestricted, dowRestricted)) continue;
    if (!hourSet.has(z.hour)) continue;
    for (const minute of minutes) {
      firings.push(hourMs + minute * MINUTE_MS);
    }
  }
  return firings;
}

/**
 * Evaluates whether [sinceMs, untilMs) covers at least one full cycle of a 5-field cron expression
 * and contains at least one scheduled firing minute in the target timezone.
 * For calendar-restricted crons (month/dom/dow), cycleMs is computed from actual scheduled firing
 * intervals across calendar boundaries (including leap days/years and sparse months like dom=31).
 */
export function evaluateCronWindow(cronExpression, sinceMs, untilMs, timeZone = 'Asia/Ho_Chi_Minh') {
  const fields = cronExpression.trim().split(/\s+/u);
  if (fields.length !== 5) {
    throw new Error(`Unsupported cron expression (expected 5 fields): ${cronExpression}`);
  }
  const [minField, hourField, domField, monthField, dowField] = fields;
  const minutes = parseCronField(minField, 0, 59);
  const hours = parseCronField(hourField, 0, 23);
  const doms = new Set(parseCronField(domField, 1, 31));
  const months = new Set(parseCronField(monthField, 1, 12));
  const dows = new Set(parseCronField(dowField, 0, 7, { allowSevenAsZero: true }));
  const domRestricted = domField !== '*';
  const dowRestricted = dowField !== '*';
  const calendarRestricted = monthField !== '*' || domRestricted || dowRestricted;

  const windowMs = untilMs - sinceMs;

  if (!calendarRestricted) {
    let cycleMs;
    if (hourField === '*' && minField === '*') cycleMs = MINUTE_MS;
    else if (hourField === '*') cycleMs = maxCyclicGap(minutes, 60) * MINUTE_MS;
    else cycleMs = maxCyclicGap(hours, 24) * 60 * MINUTE_MS;

    let scheduledCount = 0;
    if (windowMs > 0) {
      const hourSet = new Set(hours);
      const startHourMs = Math.floor(sinceMs / (60 * MINUTE_MS)) * 60 * MINUTE_MS;
      for (let cursor = startHourMs; cursor < untilMs; cursor += 60 * MINUTE_MS) {
        const z = zonedDateParts(cursor, timeZone);
        if (!hourSet.has(z.hour)) continue;
        for (const minute of minutes) {
          const fireMs = cursor + minute * MINUTE_MS;
          if (fireMs >= sinceMs && fireMs < untilMs) scheduledCount += 1;
        }
      }
    }
    return {
      cycleMs,
      windowMs,
      scheduledCount,
      sufficientCycle: windowMs >= cycleMs && scheduledCount >= 1,
    };
  }

  const dayOrigin = (ms) =>
    timeZone === 'Asia/Ho_Chi_Minh'
      ? hcmDayStartMs(ms)
      : Math.floor(ms / DAY_MS) * DAY_MS;

  const sinceDayMs = dayOrigin(sinceMs) - DAY_MS;
  const untilDayMs = dayOrigin(Math.max(sinceMs, untilMs)) + DAY_MS;
  const inWindowFirings = [];
  if (windowMs > 0) {
    for (let dayMs = sinceDayMs; dayMs <= untilDayMs; dayMs += DAY_MS) {
      const firings = collectDayFirings(
        dayMs,
        hours,
        minutes,
        months,
        doms,
        dows,
        domRestricted,
        dowRestricted,
        timeZone
      );
      for (const fireMs of firings) {
        if (fireMs >= sinceMs && fireMs < untilMs) inWindowFirings.push(fireMs);
      }
    }
  }
  const scheduledCount = inWindowFirings.length;

  const MAX_CALENDAR_LOOK_DAYS = 3000;
  let prevBeforeSince = null;
  for (let offset = 0; offset <= MAX_CALENDAR_LOOK_DAYS; offset += 1) {
    const dayMs = dayOrigin(sinceMs) - offset * DAY_MS;
    const firings = collectDayFirings(
      dayMs,
      hours,
      minutes,
      months,
      doms,
      dows,
      domRestricted,
      dowRestricted,
      timeZone
    ).filter((fireMs) => fireMs < sinceMs);
    if (firings.length > 0) {
      prevBeforeSince = firings[firings.length - 1];
      break;
    }
  }

  const forwardEndMs =
    monthField === '*' || months.size > 1
      ? Math.max(untilMs, sinceMs + 370 * DAY_MS)
      : untilMs;
  const spanFirings = [...inWindowFirings];
  if (forwardEndMs > untilMs) {
    for (let dayMs = dayOrigin(untilMs) - DAY_MS; dayMs <= dayOrigin(forwardEndMs) + DAY_MS; dayMs += DAY_MS) {
      const firings = collectDayFirings(
        dayMs,
        hours,
        minutes,
        months,
        doms,
        dows,
        domRestricted,
        dowRestricted,
        timeZone
      );
      for (const fireMs of firings) {
        if (fireMs >= untilMs && fireMs < forwardEndMs) spanFirings.push(fireMs);
      }
    }
  }

  let nextAfterSpan = null;
  const spanOriginMs = dayOrigin(forwardEndMs);
  for (let offset = -1; offset <= MAX_CALENDAR_LOOK_DAYS; offset += 1) {
    const dayMs = spanOriginMs + offset * DAY_MS;
    const firings = collectDayFirings(
      dayMs,
      hours,
      minutes,
      months,
      doms,
      dows,
      domRestricted,
      dowRestricted,
      timeZone
    ).filter((fireMs) => fireMs >= forwardEndMs);
    if (firings.length > 0) {
      nextAfterSpan = firings[0];
      break;
    }
  }

  const timeline = [...new Set([
    ...(prevBeforeSince !== null ? [prevBeforeSince] : []),
    ...spanFirings,
    ...(nextAfterSpan !== null ? [nextAfterSpan] : []),
  ])].sort((a, b) => a - b);

  let cycleMs = null;
  if (timeline.length >= 2) {
    let maxGap = 0;
    for (let i = 1; i < timeline.length; i += 1) {
      maxGap = Math.max(maxGap, timeline[i] - timeline[i - 1]);
    }
    cycleMs = maxGap;
  }

  return {
    cycleMs,
    windowMs,
    scheduledCount,
    sufficientCycle: cycleMs !== null && windowMs >= cycleMs && scheduledCount >= 1,
  };
}

function normalizeInventory(inventory) {
  const entries = Array.isArray(inventory) ? inventory : inventory?.producers;
  if (!Array.isArray(entries)) {
    throw new Error('Inventory must be an array or { producers: [...] }');
  }
  return entries.map((entry) => {
    if (!entry || typeof entry.producer !== 'string' || !entry.producer.trim()) {
      throw new Error('Inventory entry requires producer');
    }
    if (typeof entry.cohort !== 'string' || !entry.cohort.trim()) {
      throw new Error(`Inventory entry ${entry.producer} requires cohort`);
    }
    if (typeof entry.period !== 'string' || !entry.period.trim()) {
      throw new Error(`Inventory entry ${entry.producer} requires period`);
    }
    return {
      ...entry,
      producer: entry.producer.trim(),
      cohort: entry.cohort.trim(),
      period: entry.period.trim(),
      retired: Boolean(entry.retired),
      retiredAt:
        typeof entry.retiredAt === 'string' && entry.retiredAt.trim()
          ? entry.retiredAt.trim()
          : undefined,
      requireVpsAccepted: entry.requireVpsAccepted !== false,
    };
  });
}

function parseOpsSafeRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.message === 'string') {
    const trimmed = raw.message.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return {
        at: parsed.at ?? raw.occurred_at ?? raw.occurredAt,
        host: parsed.host,
        route_template: parsed.route_template,
        method: parsed.method,
        status: parsed.status,
        upstream_status: parsed.upstream_status,
      };
    } catch {
      return null;
    }
  }
  if ('route_template' in raw || 'host' in raw) {
    return raw;
  }
  return null;
}

function normalizeOpsSafeMethod(method) {
  if (method === undefined || method === null) return null;
  const trimmed = String(method).trim();
  if (!trimmed) return null;
  return trimmed.toUpperCase();
}

function emptyNonPostBuckets() {
  return { man: {}, vps: {}, unknown: {} };
}

function recordNonPostRow(target, ingress, route, method) {
  if (!target[ingress]) target[ingress] = {};
  if (!target[ingress][route]) target[ingress][route] = {};
  target[ingress][route][method] = (target[ingress][route][method] ?? 0) + 1;
}

function mergeNonPostBuckets(target, source) {
  for (const ingress of ['man', 'vps', 'unknown']) {
    for (const [route, methods] of Object.entries(source?.[ingress] ?? {})) {
      for (const [method, count] of Object.entries(methods ?? {})) {
        if (!target[ingress][route]) target[ingress][route] = {};
        target[ingress][route][method] = (target[ingress][route][method] ?? 0) + count;
      }
    }
  }
}

function createEmptyDayAccumulator(date) {
  return {
    schemaVersion: 1,
    date,
    generatedAt: new Date().toISOString(),
    producers: {},
    requests: {},
    edge: {},
    edgeOnly: {
      man: { ingest_browser: 0, ingest_server: 0, ingest_server_batch: 0, releases: 0 },
      vps: { ingest_browser: 0, ingest_server: 0, ingest_server_batch: 0, releases: 0 },
      unknown: { ingest_browser: 0, ingest_server: 0, ingest_server_batch: 0, releases: 0 },
    },
    edgeNonPost: emptyNonPostBuckets(),
    edgeMissingMethodCount: 0,
    webhook: {
      man: { '2xx': 0, '4xx': 0, '5xx': 0, edge_only: 0 },
      vps: { '2xx': 0, '4xx': 0, '5xx': 0, edge_only: 0 },
      unknown: { '2xx': 0, '4xx': 0, '5xx': 0, edge_only: 0 },
    },
    unknownIngressCount: 0,
    provenanceWriteFailures: [],
    minuteAppCounts: {},
    minuteEdgeCounts: {},
    coverageGaps: [],
  };
}

function ensureProducerInDay(day, producer) {
  if (!day.producers[producer]) day.producers[producer] = emptyProducerBuckets();
  return day.producers[producer];
}

function ensureRouteInMap(map, route) {
  if (!map[route]) {
    map[route] = {
      man: emptyStatusBuckets(),
      vps: emptyStatusBuckets(),
      loopback: emptyStatusBuckets(),
      unknown: emptyStatusBuckets(),
    };
  }
  return map[route];
}

function applyParsedOpsSafeRow(getDay, ms, row) {
  const ingress = INGRESS_BY_HOST.get(String(row.host || '').trim()) ?? 'unknown';
  const edgeOnly = isEdgeOnlyUpstream(row.upstream_status);
  const statusClass = statusClassOf(row.status);
  const template = String(row.route_template || '').trim();
  const method = normalizeOpsSafeMethod(row.method);

  if (WEBHOOK_TEMPLATES.has(template)) {
    const day = getDay(ms);
    if (ingress === 'unknown') day.unknownIngressCount += 1;
    if (method === null) {
      day.edgeMissingMethodCount += 1;
    } else if (method !== 'POST') {
      recordNonPostRow(day.edgeNonPost, ingress, 'webhook', method);
      return;
    }
    if (edgeOnly) day.webhook[ingress].edge_only += 1;
    else if (STATUS_CLASSES.includes(statusClass)) day.webhook[ingress][statusClass] += 1;
    return;
  }

  const route = INGEST_ROUTE_BY_TEMPLATE.get(template);
  if (!route) return;
  const day = getDay(ms);
  if (ingress === 'unknown') day.unknownIngressCount += 1;
  if (method === null) {
    day.edgeMissingMethodCount += 1;
  } else if (method !== 'POST') {
    recordNonPostRow(day.edgeNonPost, ingress, route, method);
    return;
  }

  if (edgeOnly) {
    day.edgeOnly[ingress][route] = (day.edgeOnly[ingress][route] ?? 0) + 1;
    return;
  }

  if (STATUS_CLASSES.includes(statusClass)) {
    const routeMap = ensureRouteInMap(day.edge, route);
    routeMap[ingress][statusClass] += 1;
    if (ingress === 'man' || ingress === 'vps') {
      const key = `${minuteBucketIso(ms)}|${route}|${ingress}|${statusClass}`;
      day.minuteEdgeCounts[key] = (day.minuteEdgeCounts[key] ?? 0) + 1;
    }
  }
}

function mergeOpsSafeDayIntoLiveDay(liveDay, edgeDay) {
  liveDay.unknownIngressCount += edgeDay.unknownIngressCount ?? 0;
  liveDay.edgeMissingMethodCount += edgeDay.edgeMissingMethodCount ?? 0;
  mergeNonPostBuckets(liveDay.edgeNonPost, edgeDay.edgeNonPost);
  for (const ingress of ['man', 'vps', 'unknown']) {
    for (const [route, count] of Object.entries(edgeDay.edgeOnly?.[ingress] ?? {})) {
      liveDay.edgeOnly[ingress][route] = (liveDay.edgeOnly[ingress][route] ?? 0) + count;
    }
    for (const field of ['2xx', '4xx', '5xx', 'edge_only']) {
      liveDay.webhook[ingress][field] += edgeDay.webhook?.[ingress]?.[field] ?? 0;
    }
  }
  for (const [route, buckets] of Object.entries(edgeDay.edge ?? {})) {
    const routeMap = ensureRouteInMap(liveDay.edge, route);
    for (const ingress of INGRESSES) {
      for (const statusClass of STATUS_CLASSES) {
        routeMap[ingress][statusClass] += buckets[ingress]?.[statusClass] ?? 0;
      }
    }
  }
  for (const [key, count] of Object.entries(edgeDay.minuteEdgeCounts ?? {})) {
    liveDay.minuteEdgeCounts[key] = (liveDay.minuteEdgeCounts[key] ?? 0) + count;
  }
}

function opsSafeRangesOverlap(a, b) {
  if (
    a.firstAtMs === null ||
    a.lastAtMs === null ||
    b.firstAtMs === null ||
    b.lastAtMs === null
  ) {
    return false;
  }
  if (a.firstAtMs < b.lastAtMs && b.firstAtMs < a.lastAtMs) {
    return true;
  }
  if (a.firstAtMs === a.lastAtMs && b.firstAtMs === b.lastAtMs) {
    return a.firstAtMs === b.firstAtMs;
  }
  if (a.firstAtMs === a.lastAtMs) {
    return a.firstAtMs > b.firstAtMs && a.firstAtMs < b.lastAtMs;
  }
  if (b.firstAtMs === b.lastAtMs) {
    return b.firstAtMs > a.firstAtMs && b.firstAtMs < a.lastAtMs;
  }
  return false;
}

async function streamSingleOpsSafeLogFile(filePath, sinceMs, untilMs, getEdgeDay, minuteTimeline) {
  const resolvedPath = resolve(filePath);
  const isGzip = resolvedPath.toLowerCase().endsWith('.gz');
  const fileStream = createReadStream(resolvedPath);
  const gunzipStream = isGzip ? createGunzip() : null;
  if (gunzipStream) {
    fileStream.on('error', (error) => {
      if (!gunzipStream.destroyed) gunzipStream.destroy(error);
    });
    gunzipStream.on('error', () => {
      fileStream.destroy();
    });
  }
  const inputStream = gunzipStream ? fileStream.pipe(gunzipStream) : fileStream;
  const rl = createInterface({
    input: inputStream,
    crlfDelay: Infinity,
  });

  let lines = 0;
  let inWindowRows = 0;
  let parseErrors = 0;
  let blankLines = 0;
  let firstAtMs = null;
  let lastAtMs = null;
  try {
    for await (const line of rl) {
      lines += 1;
      if (line.trim() === '') {
        blankLines += 1;
        continue;
      }
      const row = parseOpsSafeRow({ message: line });
      if (!row) {
        parseErrors += 1;
        continue;
      }
      let ms;
      try {
        ms = toEpochMs(row.at, 'ops_safe.at');
      } catch {
        parseErrors += 1;
        continue;
      }
      if (ms < sinceMs || ms >= untilMs) continue;
      inWindowRows += 1;
      if (firstAtMs === null || ms < firstAtMs) firstAtMs = ms;
      if (lastAtMs === null || ms > lastAtMs) lastAtMs = ms;
      const minuteKey = Math.floor(ms / MINUTE_MS);
      const bucket = minuteTimeline.get(minuteKey);
      if (!bucket) {
        minuteTimeline.set(minuteKey, { min: ms, max: ms });
      } else {
        if (ms < bucket.min) bucket.min = ms;
        if (ms > bucket.max) bucket.max = ms;
      }
      applyParsedOpsSafeRow(getEdgeDay, ms, row);
    }
  } finally {
    rl.close();
    gunzipStream?.destroy();
    fileStream.destroy();
  }
  return {
    path: filePath,
    lines,
    inWindowRows,
    parseErrors,
    blankLines,
    firstAtMs,
    lastAtMs,
    firstAt: firstAtMs !== null ? new Date(firstAtMs).toISOString() : null,
    lastAt: lastAtMs !== null ? new Date(lastAtMs).toISOString() : null,
  };
}

async function loadOpsSafeLogsFromFiles({
  paths,
  since,
  until,
  maxOpsSafeGapHours = DEFAULT_MAX_OPS_SAFE_GAP_HOURS,
  maxOpsSafeGapHoursSource = 'default',
}) {
  const maxAllowedGapHours = normalizeMaxOpsSafeGapHours(maxOpsSafeGapHours);
  const maxAllowedGapSource = maxOpsSafeGapHoursSource === 'flag' ? 'flag' : 'default';
  const maxAllowedGapMs = maxAllowedGapHours * HOUR_MS;
  const sinceMs = toEpochMs(since, 'since');
  const untilMs = toEpochMs(until, 'until');
  const edgeDays = new Map();
  const getEdgeDay = (ms) => {
    const date = utcDateKey(ms);
    let day = edgeDays.get(date);
    if (!day) {
      day = createEmptyDayAccumulator(date);
      edgeDays.set(date, day);
    }
    return day;
  };

  const minuteTimeline = new Map();
  const seenRealPaths = new Set();
  const seenInodes = new Set();
  const fileResults = [];
  let opsSafeParseErrors = 0;

  for (const filePath of paths) {
    const resolvedPath = resolve(filePath);
    const realPath = await realpath(resolvedPath);
    const st = await stat(realPath);
    const inodeKey = `${st.dev}:${st.ino}`;
    if (seenRealPaths.has(realPath) || seenInodes.has(inodeKey)) {
      continue;
    }
    seenRealPaths.add(realPath);
    seenInodes.add(inodeKey);

    const fileResult = await streamSingleOpsSafeLogFile(
      filePath,
      sinceMs,
      untilMs,
      getEdgeDay,
      minuteTimeline
    );
    fileResults.push(fileResult);
    opsSafeParseErrors += fileResult.parseErrors;
  }

  const opsSafeOverlaps = [];
  for (let i = 0; i < fileResults.length; i += 1) {
    for (let j = i + 1; j < fileResults.length; j += 1) {
      const a = fileResults[i];
      const b = fileResults[j];
      if (opsSafeRangesOverlap(a, b)) {
        const overlapStartMs = Math.max(a.firstAtMs, b.firstAtMs);
        const overlapEndMs = Math.min(a.lastAtMs, b.lastAtMs);
        opsSafeOverlaps.push({
          fileA: a.path,
          fileB: b.path,
          overlapStart: new Date(overlapStartMs).toISOString(),
          overlapEnd: new Date(overlapEndMs).toISOString(),
        });
      }
    }
  }

  let globalMinAtMs = null;
  let globalMaxAtMs = null;
  let totalInWindowRows = 0;
  for (const file of fileResults) {
    totalInWindowRows += file.inWindowRows;
    if (file.firstAtMs !== null && (globalMinAtMs === null || file.firstAtMs < globalMinAtMs)) {
      globalMinAtMs = file.firstAtMs;
    }
    if (file.lastAtMs !== null && (globalMaxAtMs === null || file.lastAtMs > globalMaxAtMs)) {
      globalMaxAtMs = file.lastAtMs;
    }
  }

  const sortedMinutes = [...minuteTimeline.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, span]) => span);
  const topGapCandidates = [];
  const recordTopGap = (fromMs, toMs, gapMs) => {
    if (gapMs <= 0) return;
    if (topGapCandidates.length === OPS_SAFE_TOP_GAPS_LIMIT) {
      const smallest = topGapCandidates[topGapCandidates.length - 1];
      if (gapMs < smallest.gapMs || (gapMs === smallest.gapMs && fromMs >= smallest.fromMs)) {
        return;
      }
    }
    topGapCandidates.push({ fromMs, toMs, gapMs });
    topGapCandidates.sort((a, b) => b.gapMs - a.gapMs || a.fromMs - b.fromMs);
    if (topGapCandidates.length > OPS_SAFE_TOP_GAPS_LIMIT) {
      topGapCandidates.length = OPS_SAFE_TOP_GAPS_LIMIT;
    }
  };

  let maxObservedGapMs = null;
  if (sortedMinutes.length === 1) {
    maxObservedGapMs = sortedMinutes[0].max - sortedMinutes[0].min;
    if (maxObservedGapMs > 0) {
      recordTopGap(sortedMinutes[0].min, sortedMinutes[0].max, maxObservedGapMs);
    }
  } else if (sortedMinutes.length > 1) {
    maxObservedGapMs = 0;
    for (let i = 1; i < sortedMinutes.length; i += 1) {
      const fromMs = sortedMinutes[i - 1].max;
      const toMs = sortedMinutes[i].min;
      const gapMs = toMs - fromMs;
      maxObservedGapMs = Math.max(maxObservedGapMs, gapMs);
      recordTopGap(fromMs, toMs, gapMs);
    }
  }

  const topGaps = topGapCandidates.map((gap) => ({
    from: new Date(gap.fromMs).toISOString(),
    to: new Date(gap.toMs).toISOString(),
    minutes: Math.round((gap.gapMs / MINUTE_MS) * 100) / 100,
  }));

  const coverageReasons = [];
  if (totalInWindowRows === 0 || globalMinAtMs === null || globalMaxAtMs === null) {
    coverageReasons.push('NO_IN_WINDOW_ROWS');
  } else {
    if (globalMinAtMs > sinceMs + OPS_SAFE_EDGE_TOLERANCE_MS) {
      coverageReasons.push('START_GAP_EXCEEDS_TOLERANCE');
    }
    if (globalMaxAtMs < untilMs - OPS_SAFE_EDGE_TOLERANCE_MS) {
      coverageReasons.push('END_GAP_EXCEEDS_TOLERANCE');
    }
    if (maxObservedGapMs !== null && maxObservedGapMs > maxAllowedGapMs) {
      coverageReasons.push('INTERNAL_GAP_EXCEEDS_MAX');
    }
  }

  const opsSafeFiles = fileResults.map((file) => ({
    path: file.path,
    lines: file.lines,
    inWindowRows: file.inWindowRows,
    parseErrors: file.parseErrors,
    blankLines: file.blankLines,
    firstAt: file.firstAt,
    lastAt: file.lastAt,
  }));

  return {
    opsSafeDays: Object.fromEntries(edgeDays.entries()),
    opsSafeFiles,
    opsSafeParseErrors,
    opsSafeOverlaps,
    opsSafeCoverage: {
      firstAt: globalMinAtMs !== null ? new Date(globalMinAtMs).toISOString() : null,
      lastAt: globalMaxAtMs !== null ? new Date(globalMaxAtMs).toISOString() : null,
      inWindowRows: totalInWindowRows,
      maxObservedGapMs,
      edgeToleranceMs: OPS_SAFE_EDGE_TOLERANCE_MS,
      maxAllowedGapMs,
      maxAllowedGapHours,
      maxAllowedGapSource,
      topGaps,
      reasons: coverageReasons,
    },
  };
}

function finalizeDayCoverageGaps(day) {
  const allKeys = new Set([
    ...Object.keys(day.minuteAppCounts),
    ...Object.keys(day.minuteEdgeCounts),
  ]);
  const gaps = [];
  for (const key of [...allKeys].sort()) {
    const [minute, route, ingress, statusClass] = key.split('|');
    const appCount = day.minuteAppCounts[key] ?? 0;
    const nginxCount = day.minuteEdgeCounts[key] ?? 0;
    if (nginxCount !== appCount) {
      gaps.push({
        minute,
        route,
        ingress,
        statusClass,
        reason: nginxCount > appCount ? 'APP_COUNT_BELOW_NGINX' : 'NGINX_COUNT_BELOW_APP',
        nginxCount,
        appCount,
      });
    }
  }
  for (const failure of day.provenanceWriteFailures) {
    gaps.push({
      minute: failure.minute,
      route: null,
      ingress: null,
      statusClass: null,
      reason: 'INGEST_PROVENANCE_WRITE_FAILED',
      nginxCount: null,
      appCount: null,
    });
  }
  day.coverageGaps = gaps;
}

function writeDailySummaryAtomic(outDir, date, summary) {
  mkdirSync(outDir, { recursive: true });
  const destination = join(outDir, `${date}.json`);
  const tmp = join(outDir, `.${date}.json.tmp.${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(summary, null, 2)}\n`);
  renameSync(tmp, destination);
}

/**
 * Aggregates OM-51 provenance/request counters and OM-23 ops_safe edge logs for OM-53 cutover
 * reporting and sign-off gating. Persists and re-reads daily aggregate JSON files under outDir
 * so windows longer than 30 days retain full evidence.
 */
export function buildProducerTrafficReport(input) {
  const sinceMs = toEpochMs(input.since, 'since');
  const untilMs = toEpochMs(input.until, 'until');
  if (untilMs <= sinceMs) {
    throw new Error('--until must be strictly after --since');
  }
  const minContinuousDays = input.minContinuousDays ?? 7;
  const cronTimezone = input.cronTimezone ?? 'Asia/Ho_Chi_Minh';
  const inventoryEntries = normalizeInventory(input.inventory);
  const outDir = input.outDir ? resolve(input.outDir) : null;

  const liveDays = new Map();
  const getLiveDay = (ms) => {
    const date = utcDateKey(ms);
    let day = liveDays.get(date);
    if (!day) {
      day = createEmptyDayAccumulator(date);
      liveDays.set(date, day);
    }
    return day;
  };

  for (const row of input.provenanceRows ?? []) {
    const ms = toEpochMs(row.bucket, 'provenance.bucket');
    if (ms < sinceMs || ms >= untilMs) continue;
    const count = positiveCount(row.count);
    const day = getLiveDay(ms);
    if (!INGRESSES.includes(row.ingress) || !OUTCOMES.includes(row.outcome)) {
      throw new Error(`Invalid provenance row: ${JSON.stringify(row)}`);
    }
    const bucket = ensureProducerInDay(day, row.producer);
    bucket[row.ingress][row.outcome] += count;
    if (row.ingress === 'unknown' && count > 0) day.unknownIngressCount += count;
  }

  for (const row of input.requestRows ?? []) {
    const ms = toEpochMs(row.bucket, 'request.bucket');
    if (ms < sinceMs || ms >= untilMs) continue;
    const count = positiveCount(row.count);
    const statusClass = row.http_status_class ?? row.httpStatusClass;
    if (!INGRESSES.includes(row.ingress) || !STATUS_CLASSES.includes(statusClass)) {
      throw new Error(`Invalid request row: ${JSON.stringify(row)}`);
    }
    const day = getLiveDay(ms);
    const routeMap = ensureRouteInMap(day.requests, row.route);
    routeMap[row.ingress][statusClass] += count;
    if (row.ingress === 'unknown' && count > 0) day.unknownIngressCount += count;

    if (row.ingress === 'man' || row.ingress === 'vps') {
      const key = `${minuteBucketIso(ms)}|${row.route}|${row.ingress}|${statusClass}`;
      day.minuteAppCounts[key] = (day.minuteAppCounts[key] ?? 0) + count;
    }
  }

  const edgeSource = input.edgeSource === 'file' ? 'file' : 'log_events';
  const maxOpsSafeParseErrors =
    input.maxOpsSafeParseErrors !== undefined
      ? positiveCount(input.maxOpsSafeParseErrors)
      : DEFAULT_MAX_OPS_SAFE_PARSE_ERRORS;
  const maxOpsSafeGapHours =
    input.maxOpsSafeGapHours !== undefined
      ? normalizeMaxOpsSafeGapHours(input.maxOpsSafeGapHours)
      : DEFAULT_MAX_OPS_SAFE_GAP_HOURS;
  const maxOpsSafeGapHoursSource =
    input.maxOpsSafeGapHours !== undefined
      ? input.maxOpsSafeGapHoursSource === 'default'
        ? 'default'
        : 'flag'
      : 'default';
  const opsSafeFiles = Array.isArray(input.opsSafeFiles)
    ? input.opsSafeFiles.map((file) => ({
        path: String(file.path),
        lines: Number(file.lines),
        inWindowRows: Number(file.inWindowRows ?? 0),
        parseErrors: Number(file.parseErrors ?? 0),
        blankLines: Number(file.blankLines ?? 0),
        firstAt: file.firstAt ?? null,
        lastAt: file.lastAt ?? null,
      }))
    : [];
  const opsSafeParseErrors = Number.isSafeInteger(input.opsSafeParseErrors)
    ? input.opsSafeParseErrors
    : 0;
  const opsSafeOverlaps = Array.isArray(input.opsSafeOverlaps) ? input.opsSafeOverlaps : [];
  const opsSafeCoverage = edgeSource === 'file' ? (input.opsSafeCoverage ?? null) : null;

  if (edgeSource === 'file') {
    for (const [date, edgeDay] of Object.entries(input.opsSafeDays ?? {})) {
      const dayMs = Date.parse(`${date}T00:00:00.000Z`);
      if (!Number.isFinite(dayMs)) continue;
      const liveDay = getLiveDay(dayMs);
      mergeOpsSafeDayIntoLiveDay(liveDay, edgeDay);
    }
  } else {
    for (const rawRow of input.opsSafeRows ?? []) {
      const row = parseOpsSafeRow(rawRow);
      if (!row) continue;
      const ms = toEpochMs(row.at, 'ops_safe.at');
      if (ms < sinceMs || ms >= untilMs) continue;
      applyParsedOpsSafeRow(getLiveDay, ms, row);
    }
  }

  for (const row of input.provenanceWriteFailureRows ?? []) {
    const timestamp = row.occurred_at ?? row.occurredAt ?? row.at;
    const ms = toEpochMs(timestamp, 'provenanceWriteFailure');
    if (ms < sinceMs || ms >= untilMs) continue;
    if (typeof row.message === 'string' && !row.message.includes('INGEST_PROVENANCE_WRITE_FAILED')) {
      continue;
    }
    const day = getLiveDay(ms);
    day.provenanceWriteFailures.push({ minute: minuteBucketIso(ms) });
  }

  const combinedProducers = {};
  const combinedEdgeOnly = {
    man: { ingest_browser: 0, ingest_server: 0, ingest_server_batch: 0, releases: 0 },
    vps: { ingest_browser: 0, ingest_server: 0, ingest_server_batch: 0, releases: 0 },
    unknown: { ingest_browser: 0, ingest_server: 0, ingest_server_batch: 0, releases: 0 },
  };
  const combinedEdgeNonPost = emptyNonPostBuckets();
  let edgeMissingMethodCount = 0;
  const combinedWebhook = {
    man: { '2xx': 0, '4xx': 0, '5xx': 0, edge_only: 0 },
    vps: { '2xx': 0, '4xx': 0, '5xx': 0, edge_only: 0 },
    unknown: { '2xx': 0, '4xx': 0, '5xx': 0, edge_only: 0 },
  };
  const combinedCoverageGaps = [];
  let unknownIngressCount = 0;

  const mergeDayIntoTotals = (day) => {
    unknownIngressCount += day.unknownIngressCount ?? 0;
    edgeMissingMethodCount += day.edgeMissingMethodCount ?? 0;
    mergeNonPostBuckets(combinedEdgeNonPost, day.edgeNonPost);
    for (const [producer, buckets] of Object.entries(day.producers ?? {})) {
      if (!combinedProducers[producer]) combinedProducers[producer] = emptyProducerBuckets();
      for (const ingress of INGRESSES) {
        for (const outcome of OUTCOMES) {
          combinedProducers[producer][ingress][outcome] += buckets[ingress]?.[outcome] ?? 0;
        }
      }
    }
    for (const ingress of ['man', 'vps', 'unknown']) {
      for (const [route, count] of Object.entries(day.edgeOnly?.[ingress] ?? {})) {
        combinedEdgeOnly[ingress][route] = (combinedEdgeOnly[ingress][route] ?? 0) + count;
      }
      for (const field of ['2xx', '4xx', '5xx', 'edge_only']) {
        combinedWebhook[ingress][field] += day.webhook?.[ingress]?.[field] ?? 0;
      }
    }
    combinedCoverageGaps.push(...(day.coverageGaps ?? []));
  };

  for (const date of enumerateUtcDates(sinceMs, untilMs)) {
    const liveDay = liveDays.get(date);
    if (liveDay) {
      finalizeDayCoverageGaps(liveDay);
      if (outDir) {
        writeDailySummaryAtomic(outDir, date, {
          schemaVersion: liveDay.schemaVersion,
          date: liveDay.date,
          generatedAt: liveDay.generatedAt,
          producers: liveDay.producers,
          requests: liveDay.requests,
          edge: liveDay.edge,
          edgeOnly: liveDay.edgeOnly,
          edgeNonPost: liveDay.edgeNonPost,
          edgeMissingMethodCount: liveDay.edgeMissingMethodCount,
          webhook: liveDay.webhook,
          unknownIngressCount: liveDay.unknownIngressCount,
          provenanceWriteFailures: liveDay.provenanceWriteFailures,
          coverageGaps: liveDay.coverageGaps,
        });
      }
      mergeDayIntoTotals(liveDay);
    } else if (outDir && existsSync(join(outDir, `${date}.json`))) {
      const archived = JSON.parse(readFileSync(join(outDir, `${date}.json`), 'utf8'));
      mergeDayIntoTotals(archived);
    }
  }

  // Feed webhook ops_safe counts into webhook:zalo-bot producer view when present in inventory.
  const inventoryByProducer = new Map(inventoryEntries.map((entry) => [entry.producer, entry]));
  if (inventoryByProducer.has('webhook:zalo-bot')) {
    if (!combinedProducers['webhook:zalo-bot']) {
      combinedProducers['webhook:zalo-bot'] = emptyProducerBuckets();
    }
    for (const ingress of ['man', 'vps', 'unknown']) {
      combinedProducers['webhook:zalo-bot'][ingress].accepted += combinedWebhook[ingress]['2xx'];
      combinedProducers['webhook:zalo-bot'][ingress].rejected_4xx += combinedWebhook[ingress]['4xx'];
      combinedProducers['webhook:zalo-bot'][ingress].failed_5xx += combinedWebhook[ingress]['5xx'];
    }
  }

  const unclassifiedProducers = Object.keys(combinedProducers)
    .filter((producer) => producer !== 'unauthenticated' && !inventoryByProducer.has(producer))
    .sort();

  const manUnauthenticatedCount = OUTCOMES.reduce(
    (sum, outcome) => sum + (combinedProducers.unauthenticated?.man[outcome] ?? 0),
    0
  );
  const man5xxCount = Object.values(combinedProducers).reduce(
    (sum, buckets) => sum + (buckets.man.failed_5xx ?? 0),
    0
  );
  const manEdgeOnlyTotal = Object.values(combinedEdgeOnly.man).reduce((sum, n) => sum + n, 0);
  const manNonPostTotal = Object.values(combinedEdgeNonPost.man).reduce(
    (sum, methods) =>
      sum + Object.values(methods).reduce((methodSum, count) => methodSum + count, 0),
    0
  );
  const manWebhookTotal =
    combinedWebhook.man['2xx'] +
    combinedWebhook.man['4xx'] +
    combinedWebhook.man['5xx'] +
    combinedWebhook.man.edge_only;

  const windowDays = (untilMs - sinceMs) / DAY_MS;
  const producersReport = inventoryEntries.map((entry) => {
    const counts = combinedProducers[entry.producer] ?? emptyProducerBuckets();
    const manTotal = OUTCOMES.reduce((sum, outcome) => sum + counts.man[outcome], 0);
    const vpsAccepted = counts.vps.accepted;
    const flags = [];
    const blockers = [];

    const hasValidRetiredAt = (() => {
      if (!entry.retiredAt) return false;
      try {
        toEpochMs(entry.retiredAt, `retiredAt(${entry.producer})`);
        return true;
      } catch {
        return false;
      }
    })();

    if (entry.retired && hasValidRetiredAt) {
      if (entry.allowResidualMan === false && manTotal > 0) {
        blockers.push('MAN_TRAFFIC_NONZERO');
      }
      if (windowDays < minContinuousDays) {
        blockers.push('WINDOW_SHORTER_THAN_MIN_DAYS');
      }
      return {
        producer: entry.producer,
        cohort: entry.cohort,
        period: entry.period,
        retired: true,
        retiredAt: entry.retiredAt,
        counts,
        flags,
        signOff: {
          eligible: blockers.length === 0,
          retired: true,
          blockers,
        },
      };
    }

    if (entry.retired && !hasValidRetiredAt) {
      blockers.push('RETIRED_MISSING_TIMESTAMP');
    }

    let cronWindow = null;
    if (entry.requireVpsAccepted) {
      if (entry.period.startsWith('cron:')) {
        cronWindow = evaluateCronWindow(entry.period.slice('cron:'.length), sinceMs, untilMs, cronTimezone);
        if (!cronWindow.sufficientCycle || vpsAccepted <= 0) {
          flags.push('NOT_OBSERVED');
          blockers.push('NOT_OBSERVED');
        }
      } else if (vpsAccepted <= 0) {
        flags.push('NOT_OBSERVED');
        blockers.push('NOT_OBSERVED');
      }
    }

    if (manTotal > 0) blockers.push('MAN_TRAFFIC_NONZERO');
    if (entry.requireVpsAccepted && vpsAccepted <= 0 && !blockers.includes('NOT_OBSERVED')) {
      blockers.push('VPS_ACCEPTED_ZERO');
    }
    if (windowDays < minContinuousDays) blockers.push('WINDOW_SHORTER_THAN_MIN_DAYS');

    return {
      producer: entry.producer,
      cohort: entry.cohort,
      period: entry.period,
      retired: false,
      counts,
      ...(cronWindow ? { cronWindow } : {}),
      flags,
      signOff: {
        eligible: blockers.length === 0,
        retired: false,
        blockers,
      },
    };
  });

  const globalFlags = [];
  const globalBlockers = [];
  if (unclassifiedProducers.length > 0) {
    globalFlags.push('UNCLASSIFIED');
    globalBlockers.push('UNCLASSIFIED_PRODUCERS');
  }
  if (unknownIngressCount > 0) {
    if (!globalFlags.includes('UNCLASSIFIED')) globalFlags.push('UNCLASSIFIED');
    globalBlockers.push('UNKNOWN_INGRESS');
  }
  if (manUnauthenticatedCount > 0) {
    if (!globalFlags.includes('UNCLASSIFIED')) globalFlags.push('UNCLASSIFIED');
    globalBlockers.push('MAN_UNAUTHENTICATED');
  }
  if (man5xxCount > 0) {
    if (!globalFlags.includes('UNCLASSIFIED')) globalFlags.push('UNCLASSIFIED');
    globalBlockers.push('MAN_5XX');
  }
  if (combinedCoverageGaps.length > 0) {
    globalFlags.push('COVERAGE_GAP');
    globalBlockers.push('COVERAGE_GAP');
  }
  if (manEdgeOnlyTotal > 0) {
    globalBlockers.push('MAN_EDGE_ONLY');
  }
  if (manWebhookTotal > 0) {
    globalBlockers.push('MAN_WEBHOOK_TRAFFIC');
  }
  if (manNonPostTotal > 0) {
    globalBlockers.push('MAN_TRAFFIC_NONZERO');
  }
  if (edgeSource === 'file') {
    if (opsSafeParseErrors > maxOpsSafeParseErrors) {
      globalFlags.push('OPS_SAFE_PARSE_ERRORS');
      globalBlockers.push('OPS_SAFE_PARSE_ERRORS');
    }
    if (opsSafeOverlaps.length > 0) {
      globalFlags.push('OPS_SAFE_FILES_OVERLAP');
      globalBlockers.push('OPS_SAFE_FILES_OVERLAP');
    }
    if (opsSafeCoverage && Array.isArray(opsSafeCoverage.reasons) && opsSafeCoverage.reasons.length > 0) {
      globalFlags.push('OPS_SAFE_COVERAGE_GAP');
      globalBlockers.push('OPS_SAFE_COVERAGE_GAP');
    }
  }
  if (producersReport.some((producer) => producer.flags.includes('NOT_OBSERVED'))) {
    globalFlags.push('NOT_OBSERVED');
  }

  const edgeMethodNote =
    edgeMissingMethodCount > 0
      ? `${edgeMissingMethodCount} ops_safe row(s) omitted method and were processed using legacy behavior.`
      : null;

  const allProducersEligible = producersReport.every((producer) => producer.signOff.eligible);
  return {
    schemaVersion: 1,
    since: new Date(sinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    windowDays,
    minContinuousDays,
    edgeSource,
    opsSafeFiles,
    opsSafeParseErrors,
    maxOpsSafeParseErrors,
    maxOpsSafeGapHours,
    maxOpsSafeGapHoursSource,
    ...(edgeSource === 'file' ? { opsSafeOverlaps } : {}),
    opsSafeCoverage,
    flags: globalFlags,
    unclassifiedProducers,
    unknownIngressCount,
    manUnauthenticatedCount,
    man5xxCount,
    edgeOnly: combinedEdgeOnly,
    edgeNonPost: combinedEdgeNonPost,
    edgeMissingMethodCount,
    edgeMethodNote,
    webhook: combinedWebhook,
    coverageGaps: combinedCoverageGaps,
    producers: producersReport,
    signOff: {
      eligible: globalBlockers.length === 0 && allProducersEligible,
      blockers: globalBlockers,
    },
  };
}

export function parseProducerTrafficReportArgs(argv) {
  const parsed = {
    minDays: 7,
    opsSafeLogs: [],
    maxOpsSafeParseErrors: DEFAULT_MAX_OPS_SAFE_PARSE_ERRORS,
    maxOpsSafeGapHours: DEFAULT_MAX_OPS_SAFE_GAP_HOURS,
    maxOpsSafeGapHoursSource: 'default',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      index += 1;
      return argv[index];
    };
    if (arg === '--since') parsed.since = next();
    else if (arg === '--until') parsed.until = next();
    else if (arg === '--inventory') parsed.inventory = next();
    else if (arg === '--out') parsed.out = next();
    else if (arg === '--database-url') parsed.databaseUrl = next();
    else if (arg === '--ops-safe-log') {
      const logPath = next();
      if (!logPath.trim()) throw new Error('--ops-safe-log requires a non-empty path');
      parsed.opsSafeLogs.push(logPath);
    } else if (arg === '--max-ops-safe-parse-errors') {
      const rawValue = next().trim();
      const value = /^\d+$/u.test(rawValue) ? Number(rawValue) : Number.NaN;
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error('--max-ops-safe-parse-errors must be a non-negative integer');
      }
      parsed.maxOpsSafeParseErrors = value;
    } else if (arg === '--max-ops-safe-gap-hours') {
      parsed.maxOpsSafeGapHours = normalizeMaxOpsSafeGapHours(next());
      parsed.maxOpsSafeGapHoursSource = 'flag';
    } else if (arg === '--min-days') {
      const value = Number(next());
      if (!Number.isFinite(value) || value <= 0) throw new Error('--min-days must be positive');
      parsed.minDays = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!parsed.since || !parsed.until || !parsed.inventory || !parsed.out) {
    throw new Error(
      'Usage: producer-traffic-report.mjs --since <iso> --until <iso> --inventory <file> --out <dir> [--min-days <n>] [--database-url <url>] [--ops-safe-log <path> ...] [--max-ops-safe-parse-errors <n>] [--max-ops-safe-gap-hours <n>]'
    );
  }
  return parsed;
}

async function loadDatabaseInputsFromPostgres({ since, until, databaseUrl, includeEdgeLogs = true }) {
  const { Pool } = await import('pg');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 1,
    application_name: 'om53-producer-traffic-report',
  });
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SET LOCAL lock_timeout = '2000ms'");
      await client.query("SET LOCAL statement_timeout = '15000ms'");
      const provenance = await client.query(
        `SELECT bucket, route, ingress, producer, outcome, count
         FROM ingest_provenance_minute
         WHERE bucket >= $1 AND bucket < $2`,
        [since, until]
      );
      const requests = await client.query(
        `SELECT bucket, route, ingress, http_status_class, count
         FROM ingest_request_minute
         WHERE bucket >= $1 AND bucket < $2`,
        [since, until]
      );
      const logSql = includeEdgeLogs
        ? `SELECT occurred_at, source_id, message
           FROM log_events
           WHERE occurred_at >= $1
             AND occurred_at < $2
             AND (
               source_id = 'nginx-access'
               OR message LIKE '%INGEST_PROVENANCE_WRITE_FAILED%'
               OR message LIKE '%route_template%'
             )`
        : `SELECT occurred_at, source_id, message
           FROM log_events
           WHERE occurred_at >= $1
             AND occurred_at < $2
             AND message LIKE '%INGEST_PROVENANCE_WRITE_FAILED%'`;
      const logs = await client.query(logSql, [since, until]);
      await client.query('COMMIT');
      const opsSafeRows = [];
      const provenanceWriteFailureRows = [];
      for (const row of logs.rows) {
        if (typeof row.message === 'string' && row.message.includes('INGEST_PROVENANCE_WRITE_FAILED')) {
          provenanceWriteFailureRows.push(row);
        } else if (includeEdgeLogs) {
          opsSafeRows.push(row);
        }
      }
      return {
        provenanceRows: provenance.rows,
        requestRows: requests.rows,
        opsSafeRows,
        provenanceWriteFailureRows,
      };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

export async function runProducerTrafficReportCli(argv, dependencies = {}) {
  const options = parseProducerTrafficReportArgs(argv);
  const hasOpsSafeLogFiles = options.opsSafeLogs.length > 0;
  const inventory = JSON.parse(readFileSync(resolve(options.inventory), 'utf8'));
  const loadData =
    dependencies.loadData ??
    (async () => {
      const databaseUrl =
        options.databaseUrl ?? process.env.OPS_DATABASE_URL ?? process.env.DATABASE_URL;
      if (!databaseUrl) {
        throw new Error('OPS_DATABASE_URL or DATABASE_URL is required');
      }
      return loadDatabaseInputsFromPostgres({
        since: options.since,
        until: options.until,
        databaseUrl,
        includeEdgeLogs: !hasOpsSafeLogFiles,
      });
    });

  const data = await loadData(options);
  if (hasOpsSafeLogFiles) {
    const fileEdgeData = await loadOpsSafeLogsFromFiles({
      paths: options.opsSafeLogs,
      since: options.since,
      until: options.until,
      maxOpsSafeGapHours: options.maxOpsSafeGapHours,
      maxOpsSafeGapHoursSource: options.maxOpsSafeGapHoursSource,
    });
    return buildProducerTrafficReport({
      since: options.since,
      until: options.until,
      inventory,
      outDir: options.out,
      minContinuousDays: options.minDays,
      maxOpsSafeParseErrors: options.maxOpsSafeParseErrors,
      maxOpsSafeGapHours: options.maxOpsSafeGapHours,
      maxOpsSafeGapHoursSource: options.maxOpsSafeGapHoursSource,
      ...data,
      opsSafeRows: [],
      edgeSource: 'file',
      ...fileEdgeData,
    });
  }

  return buildProducerTrafficReport({
    since: options.since,
    until: options.until,
    inventory,
    outDir: options.out,
    minContinuousDays: options.minDays,
    maxOpsSafeGapHours: options.maxOpsSafeGapHours,
    maxOpsSafeGapHoursSource: options.maxOpsSafeGapHoursSource,
    ...data,
    edgeSource: 'log_events',
  });
}

const isCli =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(dirname(fileURLToPath(import.meta.url)), 'producer-traffic-report.mjs');
if (isCli) {
  runProducerTrafficReportCli(process.argv.slice(2))
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    })
    .catch((error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
    });
}
