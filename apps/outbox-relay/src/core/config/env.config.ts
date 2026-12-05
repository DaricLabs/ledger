import { z } from 'zod';
import { LOG_LEVELS } from '../logging/log-level.constant.js';

// The only role the relay may use. `ledger_runtime` and `ledger_migrator` can touch
// other tables, and the migrator also skips row-level security, so using one of them
// would silently give the relay more access than its job needs.
const RELAY_ROLE = 'ledger_relay';

/**
 * Environment variables that outbox-relay needs.
 *
 * ConfigModule checks them once at startup. If one is missing or wrong,
 * the app stops with a clear message instead of failing later.
 */
export const envSchema = z.object({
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

  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),
  LOG_PRETTY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

/** Validated shape of the environment, for `ConfigService<Env, true>`. */
export type Env = z.infer<typeof envSchema>;
