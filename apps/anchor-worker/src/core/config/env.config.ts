import { z } from 'zod';
import { LOG_LEVELS } from '../logging/log-level.constant.js';

// The only role the worker may use. It reads the journal of every tenant and can
// add anchors, and nothing else. Another role would give it more access than its
// job needs, or none of the cross-tenant reads.
export const ANCHOR_ROLE = 'ledger_anchor';

const path = z.string().trim().min(1, { error: 'must be a file path' });

/**
 * Environment variables that anchor-worker needs.
 *
 * ConfigModule checks them once at startup. If one is missing or wrong,
 * the app stops with a clear message instead of failing later.
 */
export const envSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65535).default(3003),

    // Fast check on the role name in the URL. It catches the likely mistake of
    // using another role's URL. The message must never contain the URL (it has the password).
    // The driver lets `?user=` override the username, so a user in the query string is rejected too.
    LEDGER_ANCHOR_DATABASE_URL: z
      .url({ protocol: /^postgres(ql)?$/ })
      .refine((value) => !URL.canParse(value) || new URL(value).username === ANCHOR_ROLE, {
        error: `must connect as the ${ANCHOR_ROLE} role`,
      })
      .refine((value) => !URL.canParse(value) || !new URL(value).searchParams.has('user'), {
        error: 'must not set the user in the query string',
      }),

    // The origin of the anchor signer. Only HTTPS: the link is mutual TLS.
    ANCHOR_SIGNER_URL: z.url({ protocol: /^https$/ }).refine(
      (value) => {
        if (!URL.canParse(value)) {
          return true; // reported by the URL check
        }
        const url = new URL(value);
        return url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
      },
      { error: 'must be an origin only, like https://anchor-signer:3002' },
    ),
    // One request to the signer, from connect to the last byte of the answer.
    ANCHOR_SIGNER_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(10_000),
    // The worker's own certificate and key, and the authority that signed the signer's certificate.
    ANCHOR_WORKER_TLS_CERT_FILE: path,
    ANCHOR_WORKER_TLS_KEY_FILE: path,
    ANCHOR_WORKER_TLS_CA_FILE: path,
    // The public keys the worker trusts. It never stores a signature it cannot verify with them.
    ANCHOR_PINNED_KEYS_FILE: path,

    // A ledger is anchored when this many entries wait, or when the oldest one has waited
    // ANCHOR_MAX_DELAY_MS, whichever comes first. It is also the most entries of one anchor.
    // Entries are not protected until they are anchored, so a shorter delay protects sooner
    // and a longer one makes fewer signatures.
    ANCHOR_BATCH_SIZE: z.coerce.number().int().min(1).max(10_000).default(1_000),
    ANCHOR_MAX_DELAY_MS: z.coerce.number().int().min(0).max(3_600_000).default(10_000),
    // The pause between two looks over all ledgers, when the last one left no full batch behind.
    ANCHOR_POLL_INTERVAL_MS: z.coerce.number().int().min(10).max(60_000).default(1_000),
    // How many ledgers are anchored at the same time. Each ledger has its own chain, so they are
    // independent. Each one uses a database connection while it reads or writes.
    ANCHOR_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),

    // A ledger that failed is left alone for a while: the base, doubled after each failure up to
    // the max (then jitter moves it down by up to half). A blocked ledger needs a person, so a
    // long max keeps it from filling the log.
    ANCHOR_RETRY_BASE_DELAY_MS: z.coerce.number().int().min(10).max(3_600_000).default(1_000),
    ANCHOR_RETRY_MAX_DELAY_MS: z.coerce.number().int().min(10).max(3_600_000).default(300_000),

    // On shutdown, how long the ledgers in progress may finish before their calls to the signer
    // are aborted. Keep it under the time the orchestrator gives a process before it kills it.
    ANCHOR_SHUTDOWN_GRACE_MS: z.coerce.number().int().min(100).max(120_000).default(10_000),

    // Only one worker may anchor at a time, or two would ask for signatures over the same entries
    // and one of them would be thrown away. See the relay for how the leader lock behaves.
    ANCHOR_LEADER_HEARTBEAT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
    ANCHOR_LEADER_RETRY_MS: z.coerce.number().int().min(100).max(300_000).default(5_000),

    LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
    LOG_PRETTY: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
  })
  .refine((env) => env.ANCHOR_RETRY_BASE_DELAY_MS <= env.ANCHOR_RETRY_MAX_DELAY_MS, {
    error: 'ANCHOR_RETRY_BASE_DELAY_MS must not be above ANCHOR_RETRY_MAX_DELAY_MS',
    path: ['ANCHOR_RETRY_BASE_DELAY_MS'],
  });

/** Validated shape of the environment, for `ConfigService<Env, true>`. */
export type Env = z.infer<typeof envSchema>;
