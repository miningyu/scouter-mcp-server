import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { client, jsonStringify, catchWarn } from "../client/index.js";
import { todayYmd, parseTimeToMillis, minutesAgo, now, millisToYmdHms } from "../time-utils.js";
import { resolveHashes, resolveOrHash, compactXLog, isMaskPiiEnabled } from "./shared-utils.js";

// Collector-side cap: TRANX_LOAD_TIME_GROUP is sent with max 500, and SEARCH_XLOG_LIST
// stops at the collector's req_search_xlog_max_count (default 500). Both read in time order.
const COLLECTOR_READ_CAP = 500;

export const params = {
  date: z.string().optional().describe("Date in YYYYMMDD format. Defaults to today."),
  start_time: z.string().optional().describe("Start time (ISO, HHmmss, or epoch ms). Defaults to 10 minutes ago."),
  end_time: z.string().optional().describe("End time. Defaults to now."),
  service: z.string().optional().describe("Service name filter. Partial match by default; use '*' wildcards (e.g. '/api/*/orders') for explicit patterns."),
  ip: z.string().optional().describe("Client IP filter"),
  login: z.string().optional().describe("Login ID filter"),
  obj_type: z.string().optional().describe("Object type (e.g. 'tomcat'). Limits the search to objects of this type; combined with obj_hashes as an intersection."),
  obj_hashes: z.string().optional().describe("Comma-separated object hashes"),
  min_elapsed_ms: z.number().optional().describe("Only transactions slower than this (ms). Without service/ip/login it is applied by the collector before the 500-record cap, so it finds slow transactions across the whole range."),
  from_end: z.boolean().optional().describe("Read the range from its end (latest first). Only affects which records are read when the 500-record cap is hit; ignored with service/ip/login."),
  max_count: z.number().optional().default(50).describe("Max transactions to return (max 500)"),
};

export function register(server: McpServer) {
  server.registerTool("search_transactions", {
    title: "Search Transactions",
    description: "Search for transactions (XLogs) within a time range. Find slow transactions, error transactions, or filter by service name/IP/login/object type. Returns list sorted by elapsed time descending with summary statistics. The collector reads at most 500 records in time order, so a busy range is cut (truncated: true); to find slow transactions use min_elapsed_ms (with obj_type or obj_hashes) or narrow the range. Primary tool for 'why is it slow?' investigations.",
    inputSchema: params,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }, handler);
}

interface XLogEntry {
  elapsed: number;
  error?: string;
  sqlCount?: number;
  sqlTime?: number;
  objHash?: number;
  [key: string]: unknown;
}

// Scouter's StrMatch compares exactly unless the pattern contains '*'.
export function toServicePattern(service: string): string {
  return service.includes("*") ? service : `*${service}*`;
}

async function handler(args: {
  date?: string; start_time?: string; end_time?: string;
  service?: string; ip?: string; login?: string;
  obj_type?: string; obj_hashes?: string; min_elapsed_ms?: number; from_end?: boolean;
  max_count?: number;
}) {
  const warnings: string[] = [];
  const date = args.date || todayYmd();
  const startMillis = parseTimeToMillis(args.start_time, minutesAgo(10), date);
  const endMillis = parseTimeToMillis(args.end_time, now(), date);
  const limit = Math.min(args.max_count ?? 50, 500);
  const minElapsed = args.min_elapsed_ms && args.min_elapsed_ms > 0 ? args.min_elapsed_ms : 0;

  // Target objects: explicit hashes, an object type, or every (alive, if today) object.
  const explicit = args.obj_hashes
    ? args.obj_hashes.split(",").map(s => s.trim()).filter(Boolean).map(Number).filter(n => !Number.isNaN(n))
    : null;
  let targetHashes: number[];
  if (args.obj_type) {
    const objects = await client.getObjects();
    const isToday = date === todayYmd();
    const ofType = objects.filter(o => o.objType === args.obj_type && (!isToday || o.alive)).map(o => o.objHash);
    targetHashes = explicit ? ofType.filter(h => explicit.includes(h)) : ofType;
    if (targetHashes.length === 0) warnings.push(`No ${isToday ? "alive " : ""}objects of type '${args.obj_type}'${explicit ? " among obj_hashes" : ""}`);
  } else if (explicit) {
    targetHashes = explicit;
  } else {
    const objects = await client.getObjects();
    const isToday = date === todayYmd();
    targetHashes = (isToday ? objects.filter(o => o.alive) : objects).map(o => o.objHash);
  }
  const restrictTargets = Boolean(args.obj_type || explicit);

  let transactions: XLogEntry[] = [];
  let readCount = 0;

  if (targetHashes.length === 0) {
    // nothing to search
  } else if (args.service || args.ip || args.login) {
    const searchParams: Record<string, string> = {
      startTimeMillis: String(startMillis),
      endTimeMillis: String(endMillis),
    };
    if (args.service) searchParams.service = toServicePattern(args.service);
    if (args.ip) searchParams.ip = args.ip;
    if (args.login) searchParams.login = args.login;
    // The collector accepts a single objHash only; filter multiple targets here.
    if (restrictTargets && targetHashes.length === 1) searchParams.objHash = String(targetHashes[0]);
    const found = await catchWarn(
      client.searchXLogData(date, searchParams) as Promise<XLogEntry[]>,
      [], warnings, "searchXLog"
    );
    readCount = found.length;
    const targetSet = new Set(targetHashes);
    transactions = found.filter(t =>
      (!restrictTargets || targetSet.has(Number(t.objHash))) && Number(t.elapsed) > minElapsed);
    if (minElapsed > 0) warnings.push("min_elapsed_ms is applied after the collector's 500-record cap when service/ip/login is given");
  } else {
    transactions = await catchWarn(
      client.getXLogData(date, startMillis, endMillis, targetHashes.join(","), {
        minElapsedMs: minElapsed || undefined,
        reverse: args.from_end || undefined,
      }) as Promise<XLogEntry[]>,
      [], warnings, "getXLog"
    );
    readCount = transactions.length;
    // The collector already applied `limit`; this also covers clients that ignore it (HTTP).
    if (minElapsed > 0) transactions = transactions.filter(t => Number(t.elapsed) > minElapsed);
  }

  const truncated = readCount >= COLLECTOR_READ_CAP;
  if (truncated) {
    warnings.push(`The collector stopped after ${COLLECTOR_READ_CAP} records read in time order${args.from_end ? " (from the end)" : ""}; transactions elsewhere in the range are missing. Use min_elapsed_ms or narrow the range.`);
  }

  const sorted = transactions
    .sort((a, b) => Number(b.elapsed) - Number(a.elapsed))
    .slice(0, limit);

  const serviceHashes = sorted.map(t => Number(t.service) || 0).filter(h => h !== 0);
  const errorHashes = sorted.map(t => Number(t.error) || 0).filter(h => h !== 0);
  const [serviceMap, errorMap] = await Promise.all([
    resolveHashes(serviceHashes, "service", date),
    resolveHashes(errorHashes, "error", date),
  ]);
  const resolved = sorted.map(t => compactXLog({
    ...t,
    serviceName: resolveOrHash(Number(t.service) || 0, serviceMap),
    errorMessage: Number(t.error) ? resolveOrHash(Number(t.error), errorMap) : undefined,
  }));

  const elapsedValues = sorted.map(t => Number(t.elapsed) || 0).sort((a, b) => a - b);
  const errorCount = sorted.filter(t => t.error).length;

  const output: Record<string, unknown> = {
    searchRange: {
      date,
      startTime: millisToYmdHms(startMillis),
      endTime: millisToYmdHms(endMillis),
    },
    totalFound: transactions.length,
    returned: sorted.length,
    truncated,
    transactions: resolved,
    statistics: {
      totalCount: transactions.length,
      errorCount,
      avgElapsed: elapsedValues.length > 0 ? Math.round(elapsedValues.reduce((a, b) => a + b, 0) / elapsedValues.length) : 0,
      maxElapsed: elapsedValues[elapsedValues.length - 1] ?? 0,
      p90Elapsed: elapsedValues.length > 0 ? elapsedValues[Math.floor(elapsedValues.length * 0.9)] : 0,
      avgSqlCount: sorted.length > 0 ? +(sorted.reduce((a, t) => a + (t.sqlCount ?? 0), 0) / sorted.length).toFixed(1) : 0,
      avgSqlTime: sorted.length > 0 ? Math.round(sorted.reduce((a, t) => a + (t.sqlTime ?? 0), 0) / sorted.length) : 0,
    },
  };
  if (warnings.length > 0) output.warnings = warnings;
  if (isMaskPiiEnabled()) output.piiMasked = "Fields marked [masked] contain data that is hidden by SCOUTER_MASK_PII. Disable this env var to see actual values.";

  return { content: [{ type: "text" as const, text: jsonStringify(output) }] };
}
