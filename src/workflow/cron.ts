/**
 * workflow/cron.ts
 *
 * Zero-dependency 5-field cron expression validator and matcher.
 * Format: "minute hour dayOfMonth month dayOfWeek" (plus @hourly/@daily/@weekly).
 */

const ALIASES: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

function parseField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  const parts = field.split(",");

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`Empty cron segment in '${field}'`);

    const [rangePart, stepStr] = trimmed.split("/");
    const step = stepStr !== undefined ? parseInt(stepStr, 10) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step '${stepStr}' in '${field}'`);
    }

    let start = min;
    let end = max;

    if (rangePart && rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [a, b] = rangePart.split("-");
        start = parseInt(a ?? "", 10);
        end = parseInt(b ?? "", 10);
      } else {
        start = parseInt(rangePart, 10);
        end = stepStr !== undefined ? max : start;
      }
    }

    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > max ||
      start > end
    ) {
      throw new Error(`Invalid cron range '${trimmed}' (${min}-${max})`);
    }

    for (let v = start; v <= end; v += step) {
      values.add(v);
    }
  }

  return values;
}

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
}

export function parseCronExpression(expr: string): ParsedCron {
  const normalized = ALIASES[expr.trim().toLowerCase()] ?? expr.trim();
  const parts = normalized.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Cron expression must have 5 fields, got '${expr}'`);
  }

  return {
    minutes: parseField(parts[0]!, 0, 59),
    hours: parseField(parts[1]!, 0, 23),
    daysOfMonth: parseField(parts[2]!, 1, 31),
    months: parseField(parts[3]!, 1, 12),
    daysOfWeek: parseField(parts[4]!, 0, 6),
  };
}

export function matchesCron(expr: string, date: Date = new Date()): boolean {
  const parsed = parseCronExpression(expr);
  return (
    parsed.minutes.has(date.getUTCMinutes()) &&
    parsed.hours.has(date.getUTCHours()) &&
    parsed.daysOfMonth.has(date.getUTCDate()) &&
    parsed.months.has(date.getUTCMonth() + 1) &&
    parsed.daysOfWeek.has(date.getUTCDay())
  );
}
