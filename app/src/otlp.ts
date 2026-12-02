// Claude Code's OpenTelemetry metrics, received over OTLP/HTTP JSON
// (OTEL_EXPORTER_OTLP_PROTOCOL=http/json). Only `claude_code.cost.usage` is
// read: Claude Code's own USD cost, one point per session and model per export
// interval. Everything else in the payload (other metrics, account ids, email)
// is ignored and never stored.
//
// Points are summed per (linux user, session) so one export becomes one
// interactive usage event per session. The linux user comes from a resource
// attribute each machine sets in its settings env,
// OTEL_RESOURCE_ATTRIBUTES=pinboard.linux_user=<user>, or failing that from the
// endpoint path (/otlp/<user>/v1/metrics). The fallback exists because a
// client may start Claude Code with its own OTEL_RESOURCE_ATTRIBUTES, which
// then wins over the one in settings.

export const COST_METRIC = "claude_code.cost.usage";
export const LINUX_USER_ATTRIBUTE = "pinboard.linux_user";
export const SESSION_ATTRIBUTE = "session.id";

// OTLP AggregationTemporality. Only delta (Claude Code's default) is accepted:
// a cumulative point would need per-session state that a pinboard restart loses,
// which turns into a double-counted session.
const DELTA = 1;

export interface CostGroup {
  linuxUser: string;
  sessionId: string;
  costUsd: number;
  occurredAt: Date;
  // data points summed into this group, so a group dropped later (no
  // license for the user) is reported as that many rejected points
  points: number;
}

// A point's own time is kept only when it is within this much of the
// server's clock; a skewed client or a stale export is filed at "now" so it
// lands in the right day and reset window, like POST /usage.
export const MAX_CLOCK_SKEW_MS = 10 * 60_000;

export interface CostExtraction {
  groups: CostGroup[];
  rejectedDataPoints: number;
  reasons: string[];
  // For the request log, so a dropped export can be diagnosed: names only,
  // never attribute values (they include account ids and email).
  diagnostics: {
    metricNames: string[];
    costPoints: number;
    costTemporalities: string[];
    rejectedAttributeKeys: string[];
  };
}

interface AnyValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
}
interface KeyValue {
  key?: string;
  value?: AnyValue;
}

function attributeMap(list: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(list)) return out;
  for (const kv of list as KeyValue[]) {
    const v = kv?.value;
    if (typeof kv?.key !== "string" || !v) continue;
    const s = v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue;
    if (s !== undefined) out.set(kv.key, String(s));
  }
  return out;
}

function pointValue(point: { asDouble?: unknown; asInt?: unknown }): number {
  // OTLP JSON encodes int64 as a string.
  const raw = point.asDouble ?? point.asInt;
  const n = typeof raw === "string" ? Number(raw) : raw;
  return typeof n === "number" && Number.isFinite(n) ? n : NaN;
}

function pointTime(timeUnixNano: unknown, now: Date): Date {
  if (typeof timeUnixNano !== "string" && typeof timeUnixNano !== "number") return now;
  try {
    const ms = Number(BigInt(timeUnixNano) / 1_000_000n);
    return Math.abs(ms - now.getTime()) <= MAX_CLOCK_SKEW_MS ? new Date(ms) : now;
  } catch {
    return now;
  }
}

// Diagnostics come from the payload, so a malformed export must not be able
// to blow up the log line: at most 20 entries of at most 64 characters.
const MAX_DIAGNOSTIC_ENTRIES = 20;
const MAX_DIAGNOSTIC_LENGTH = 64;
function capped(values: Iterable<string>): string[] {
  const all = [...values];
  const kept = all.slice(0, MAX_DIAGNOSTIC_ENTRIES).map((v) => v.slice(0, MAX_DIAGNOSTIC_LENGTH));
  return all.length > kept.length ? [...kept, `+${all.length - kept.length} more`] : kept;
}

function temporalityName(value: unknown): string {
  return value === 1 ? "delta" : value === 2 ? "cumulative" : "other";
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function extractCostGroups(
  body: unknown,
  now: Date = new Date(),
  fallbackLinuxUser?: string,
): CostExtraction {
  const groups = new Map<string, CostGroup>();
  const reasons = new Set<string>();
  const metricNames = new Set<string>();
  const costTemporalities = new Set<string>();
  const rejectedAttributeKeys = new Set<string>();
  let costPoints = 0;
  let rejected = 0;
  const reject = (reason: string, attrs?: Map<string, string>) => {
    rejected++;
    reasons.add(reason);
    for (const key of attrs?.keys() ?? []) rejectedAttributeKeys.add(key);
  };

  for (const rm of asArray((body as { resourceMetrics?: unknown })?.resourceMetrics)) {
    const resource = attributeMap((rm as { resource?: { attributes?: unknown } })?.resource?.attributes);
    for (const sm of asArray((rm as { scopeMetrics?: unknown })?.scopeMetrics)) {
      for (const metric of asArray((sm as { metrics?: unknown })?.metrics)) {
        const m = metric as { name?: unknown; sum?: { aggregationTemporality?: unknown; dataPoints?: unknown } };
        if (typeof m?.name === "string") metricNames.add(m.name);
        if (m?.name !== COST_METRIC) continue;
        const points = asArray(m.sum?.dataPoints);
        costPoints += points.length;
        costTemporalities.add(temporalityName(m.sum?.aggregationTemporality));
        if (m.sum?.aggregationTemporality !== DELTA) {
          for (let i = 0; i < points.length; i++) reject("only delta temporality (1) is accepted");
          continue;
        }
        for (const p of points) {
          const point = p as { attributes?: unknown; asDouble?: unknown; asInt?: unknown; timeUnixNano?: unknown };
          const attrs = new Map([...resource, ...attributeMap(point.attributes)]);
          const linuxUser = attrs.get(LINUX_USER_ATTRIBUTE) || fallbackLinuxUser;
          const sessionId = attrs.get(SESSION_ATTRIBUTE);
          const value = pointValue(point);
          if (!linuxUser) {
            reject(`missing ${LINUX_USER_ATTRIBUTE} resource attribute and no linux user in the endpoint path`, attrs);
            continue;
          }
          if (!sessionId) {
            reject(`missing ${SESSION_ATTRIBUTE} attribute`, attrs);
            continue;
          }
          if (!(value >= 0)) {
            reject("cost is not a non-negative number");
            continue;
          }
          if (value === 0) continue;
          const at = pointTime(point.timeUnixNano, now);
          const key = `${linuxUser}\u0000${sessionId}`;
          const group = groups.get(key);
          if (group) {
            group.costUsd += value;
            group.points++;
            if (at > group.occurredAt) group.occurredAt = at;
          } else {
            groups.set(key, { linuxUser, sessionId, costUsd: value, occurredAt: at, points: 1 });
          }
        }
      }
    }
  }

  return {
    groups: [...groups.values()],
    rejectedDataPoints: rejected,
    reasons: [...reasons],
    diagnostics: {
      metricNames: capped(metricNames),
      costPoints,
      costTemporalities: capped(costTemporalities),
      rejectedAttributeKeys: capped([...rejectedAttributeKeys].sort()),
    },
  };
}

// The ExportMetricsServiceResponse body: empty on full success, partialSuccess
// when some points were dropped (the exporter logs it and does not retry).
export function otlpResponse(rejectedDataPoints: number, reasons: string[]): Record<string, unknown> {
  if (rejectedDataPoints === 0) return {};
  return { partialSuccess: { rejectedDataPoints, errorMessage: reasons.join("; ") } };
}
