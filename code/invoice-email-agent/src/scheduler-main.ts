import { setTimeout as delay } from "node:timers/promises";

import { connectTemporalClient } from "@cirqle/orchestration";

import {
  InvoiceEmailConfigurationError,
  readInvoiceEmailConfiguration,
} from "./config.js";
import { GmailAdapter } from "./gmail-adapter.js";
import { startHealthFile } from "./health-file.js";
import { stableIdentifier } from "./identifiers.js";
import { InvoiceOutboxDispatcher } from "./outbox-dispatcher.js";
import { getSafeErrorName } from "./safe-error-name.js";
import { GBrainInvoiceClient } from "./service-clients.js";
import { TelegramAdapter } from "./telegram-adapter.js";
import { InvoiceEmailTemporalClient } from "./temporal/client.js";

const GMAIL_POLL_INTERVAL_MS = 60_000;
const GMAIL_WATCH_RENEWAL_INTERVAL_MS = 6 * 60 * 60 * 1_000;
const GMAIL_WATCH_RETRY_INTERVAL_MS = 5 * 60 * 1_000;

function localHour(at: Date, timeZone: string): {
  date: string;
  hour: number;
  minute: number;
  weekday: string;
} {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(at);
  const read = (type: string): string => parts.find(part => part.type === type)?.value ?? "";
  return {
    date: `${read("year")}-${read("month")}-${read("day")}`,
    hour: Number(read("hour")),
    minute: Number(read("minute")),
    weekday: read("weekday"),
  };
}

function nextLocalHour(
  now: Date,
  timeZone: string,
  hour: number,
  holidays: ReadonlySet<string>,
): Date {
  const current = localHour(now, timeZone);
  for (let minutes = 1; minutes <= 14 * 24 * 60; minutes += 1) {
    const candidate = new Date(now.getTime() + minutes * 60_000);
    const local = localHour(candidate, timeZone);
    if (
      local.hour === hour
      && local.minute === 0
      && (local.date !== current.date || current.hour < hour)
      && local.weekday !== "Sat"
      && local.weekday !== "Sun"
      && !holidays.has(local.date)
    ) {
      candidate.setUTCSeconds(0, 0);
      return candidate;
    }
  }
  throw new Error("Could not calculate the next digest occurrence.");
}

async function ensureDailyDigest(
  configuration: ReturnType<typeof readInvoiceEmailConfiguration>,
  gbrain: GBrainInvoiceClient,
  from = new Date(),
): Promise<void> {
  const due = nextLocalHour(
    from,
    configuration.business.timeZone,
    configuration.schedules.dailyDigestHour,
    configuration.business.holidays,
  );
  await gbrain.createSchedule({
    occurrenceId: stableIdentifier("daily_digest", due.toISOString()),
    idempotencyKey: stableIdentifier("schedule", "daily_digest", due.toISOString()),
    kind: "daily_open_request_digest",
    dueAt: due.toISOString(),
    businessCalendarKey: stableIdentifier("calendar", configuration.business.timeZone),
    payload: { dueAt: due.toISOString() },
  });
}

async function dispatchSchedules(options: {
  configuration: ReturnType<typeof readInvoiceEmailConfiguration>;
  gbrain: GBrainInvoiceClient;
  telegram: TelegramAdapter;
}): Promise<void> {
  if (!options.configuration.features.outbound) return;
  const claimed = await options.gbrain.claimSchedules();
  if (claimed.occurrences.length === 0) return;
  const daily = claimed.occurrences.filter(item => item.kind === "daily_open_request_digest");
  const weekly = claimed.occurrences.filter(item => item.kind === "weekly_non_payment_summary");
  try {
    if (daily.length > 0) {
      const requests = await options.gbrain.listPaymentRequests({ openOnly: true, limit: 50 });
      const lines = requests.length === 0
        ? ["No open payment requests."]
        : requests.map(request => `${request.requestId} — ${request.state}`);
      await options.telegram.sendMessage(
        options.configuration.telegram.financeChatId,
        ["Daily open payment requests", ...lines].join("\n"),
      );
    }
    if (weekly.length > 0) {
      const domains = new Map<string, number>();
      for (const occurrence of weekly) {
        const domain = typeof occurrence.payload.senderDomain === "string"
          ? occurrence.payload.senderDomain
          : "unknown";
        domains.set(domain, (domains.get(domain) ?? 0) + 1);
      }
      const lines = [...domains.entries()].map(([domain, count]) => `${domain}: ${count}`);
      await options.telegram.sendMessage(
        options.configuration.telegram.financeChatId,
        ["Weekly non-payment email summary", ...lines].join("\n"),
      );
    }
    for (const occurrence of claimed.occurrences) {
      await options.gbrain.settleSchedule({
        occurrenceId: occurrence.occurrenceId,
        reservationToken: claimed.reservationToken,
        outcome: "completed",
      });
    }
    if (daily.length > 0) {
      await ensureDailyDigest(options.configuration, options.gbrain, new Date());
    }
  } catch {
    for (const occurrence of claimed.occurrences) {
      await options.gbrain.settleSchedule({
        occurrenceId: occurrence.occurrenceId,
        reservationToken: claimed.reservationToken,
        outcome: "ambiguous",
      }).catch(() => undefined);
    }
  }
}

async function run(): Promise<void> {
  const configuration = readInvoiceEmailConfiguration();
  const gbrain = new GBrainInvoiceClient(configuration.gbrain);
  const gmail = new GmailAdapter(configuration.gmail);
  const telegram = new TelegramAdapter(configuration.telegram);
  await Promise.all([gbrain.preflight(), gmail.preflight(), telegram.preflight()]);
  await ensureDailyDigest(configuration, gbrain);
  const dispatcher = new InvoiceOutboxDispatcher({
    configuration,
    gbrain,
    gmail,
    telegram,
  });
  const temporal = configuration.gmail.intake.mode === "poll"
    ? await connectTemporalClient(configuration.temporal)
    : undefined;
  const commands = temporal ? new InvoiceEmailTemporalClient(temporal.client, configuration) : undefined;
  const healthTimer = startHealthFile(configuration.schedulerHealthFile);
  const controller = new AbortController();
  let nextGmailCheckAt = Date.now();
  const shutdown = (signal: NodeJS.Signals): void => {
    console.info("invoice_email_scheduler_stopping", { signal });
    controller.abort();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  console.info("invoice_email_scheduler_started");
  try {
    while (!controller.signal.aborted) {
      if (
        configuration.features.ingress
        && Date.now() >= nextGmailCheckAt
      ) {
        try {
          if (commands) {
            await commands.startGmailPoll();
            nextGmailCheckAt = Date.now() + GMAIL_POLL_INTERVAL_MS;
          } else {
            await gmail.ensureWatch();
            nextGmailCheckAt = Date.now() + GMAIL_WATCH_RENEWAL_INTERVAL_MS;
          }
        } catch (error) {
          console.error("gmail_intake_schedule_failed", { errorName: getSafeErrorName(error) });
          nextGmailCheckAt = Date.now() + (commands ? GMAIL_POLL_INTERVAL_MS : GMAIL_WATCH_RETRY_INTERVAL_MS);
        }
      }
      await dispatcher.dispatchOnce();
      await dispatchSchedules({ configuration, gbrain, telegram });
      await delay(5_000, undefined, { signal: controller.signal }).catch(() => undefined);
    }
  } finally {
    if (healthTimer) clearInterval(healthTimer);
    await Promise.allSettled([gmail.close(), telegram.close(), temporal?.close() ?? Promise.resolve()]);
  }
}

try {
  await run();
} catch (error) {
  console.error(
    error instanceof InvoiceEmailConfigurationError
      ? error.message
      : "Invoice Email Scheduler stopped unexpectedly.",
    error instanceof InvoiceEmailConfigurationError
      ? undefined
      : { errorName: getSafeErrorName(error) },
  );
  process.exitCode = 1;
}
