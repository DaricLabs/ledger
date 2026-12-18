import { z } from 'zod';
import { LOG_LEVELS } from '../logging/log-level.constant.js';

// The only role the relay may use. `ledger_runtime` and `ledger_migrator` can touch
// other tables, and the migrator also skips row-level security, so using one of them
// would silently give the relay more access than its job needs.
export const RELAY_ROLE = 'ledger_relay';

/**
 * Environment variables that outbox-relay needs.
 *
 * ConfigModule checks them once at startup. If one is missing or wrong,
 * the app stops with a clear message instead of failing later.
 */
export const envSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(3001),

    // Fast check on the role name in the URL. It catches the likely mistake of
    // using another role's URL. The message must never contain the URL (it has the password).
    // The driver lets `?user=` override the username, so a user in the query string is rejected too.
    LEDGER_RELAY_DATABASE_URL: z
      .url({ protocol: /^postgres(ql)?$/ })
      .refine((value) => !URL.canParse(value) || new URL(value).username === RELAY_ROLE, {
        error: `must connect as the ${RELAY_ROLE} role`,
      })
      .refine((value) => !URL.canParse(value) || !new URL(value).searchParams.has('user'), {
        error: 'must not set the user in the query string',
      }),

    // Starting guesses, to be tuned with real load. A bigger batch means fewer round trips, but a
    // bigger batch to send again after a failure. The upper limits keep one run bounded.
    RELAY_POLL_INTERVAL_MS: z.coerce.number().int().min(10).max(60_000).default(1_000),
    RELAY_BATCH_SIZE: z.coerce.number().int().min(1).max(1_000).default(100),
    // A publish that takes longer is aborted and counts as failed, so a stuck broker cannot stop the relay.
    RELAY_PUBLISH_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(300_000).default(30_000),
    // The wait before an event is tried again after a failure: it starts at the base, doubles with each
    // failure, and stops at the max (then jitter moves it down by up to half). A smaller max means a
    // faster recovery after an outage, because every failed event waits up to that long once the broker is back.
    RELAY_RETRY_BASE_DELAY_MS: z.coerce.number().int().min(10).max(3_600_000).default(1_000),
    RELAY_RETRY_MAX_DELAY_MS: z.coerce.number().int().min(10).max(3_600_000).default(30_000),
    // On shutdown, how long the run in progress may finish before its publish is aborted.
    // Keep it under the time the orchestrator gives a process before it kills it (30 s on Kubernetes).
    RELAY_SHUTDOWN_GRACE_MS: z.coerce.number().int().min(100).max(120_000).default(10_000),

    // Only one relay may publish at a time, or the events of a ledger could leave out of order. The
    // instance that holds the leader lock publishes; the others wait and try to take the lock over.
    // The heartbeat checks that the lock connection still works: after a failed check, the leader stops
    // at once (a check can take up to one heartbeat to fail, and the next one waits one more).
    // The retry is how often a waiting instance tries for the lock, so a failover takes about that long
    // once the old leader's connection is gone.
    RELAY_LEADER_HEARTBEAT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    RELAY_LEADER_RETRY_MS: z.coerce.number().int().min(100).max(300_000).default(5_000),

    // A published event is needed only until the broker has it, so the leader deletes the published
    // ones that are older than this. The days are the window in which events can be read again from
    // the outbox (the broker keeps its own copy for its own retention). `0` deletes them at once.
    RELAY_RETENTION_DAYS: z.coerce.number().int().min(0).max(3_650).default(7),
    // How often the leader deletes. A pass deletes in small batches and goes on at once while there is
    // more to delete, so this only sets the pace when nothing is left.
    RELAY_PRUNE_INTERVAL_MS: z.coerce.number().int().min(1_000).max(86_400_000).default(60_000),

    // Comma-separated `host:port` list. The client needs one broker that answers; it finds the others itself.
    KAFKA_BROKERS: z
      .string()
      .default('localhost:9092')
      .transform((value) =>
        value
          .split(',')
          .map((broker) => broker.trim())
          .filter((broker) => broker !== ''),
      )
      .pipe(z.array(z.string().regex(/^[^\s:,]+:\d{1,5}$/, { error: 'must be host:port' })).min(1)),
    // Shows in the broker logs and quotas. Kafka allows no spaces here.
    KAFKA_CLIENT_ID: z
      .string()
      .regex(/^\S+$/, { error: 'must not contain spaces' })
      .default('ledger-outbox-relay'),
    // Created by the platform, not by the relay (see compose.yaml). One topic for every event, keyed by
    // ledger. Kafka allows only these characters, at most 249 of them, and not `.` or `..`.
    KAFKA_TOPIC: z
      .string()
      .regex(/^[a-zA-Z0-9._-]{1,249}$/, {
        error: 'must use letters, digits, ".", "_" and "-" only',
      })
      .refine((value) => value !== '.' && value !== '..', { error: 'must not be "." or ".."' })
      .default('ledger.events'),
    // The most bytes (key, value, headers) the relay puts in one send; a bigger batch goes out in
    // several sends, one after the other. The broker refuses a record batch above its
    // `message.max.bytes` (1 MiB by default, counted per partition) and the client does not split one,
    // so keep this under that limit, with room for the record framing. The default is above the
    // biggest event ledger-api can write (64 KiB of metadata, which JSON can grow up to six times,
    // plus 100 postings: under 500 KB), so a legal event never has to go alone. An event above the
    // number is still sent, alone: the broker decides.
    KAFKA_MAX_BATCH_BYTES: z.coerce.number().int().min(1_024).max(104_857_600).default(786_432),

    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    LOG_PRETTY: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
  })
  .refine((env) => env.RELAY_RETRY_BASE_DELAY_MS <= env.RELAY_RETRY_MAX_DELAY_MS, {
    error: 'RELAY_RETRY_BASE_DELAY_MS must not be above RELAY_RETRY_MAX_DELAY_MS',
    path: ['RELAY_RETRY_BASE_DELAY_MS'],
  });

/** Validated shape of the environment, for `ConfigService<Env, true>`. */
export type Env = z.infer<typeof envSchema>;
