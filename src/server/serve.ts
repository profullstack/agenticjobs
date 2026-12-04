/**
 * Bringing the board up.
 *
 * Migrate, listen, and - only if asked - start announcing to a directory.
 */

import { serve } from '@hono/node-server';
import { loadConfig, sameOrigin, type Config } from '../config.ts';
import { getPool } from '../db/pool.ts';
import { migrate } from '../db/migrate.ts';
import { startAnnouncing, type Announcer } from '../directory/announce.ts';
import { createCoinPay, sweepLegacyTokens } from '../core/coinpay.ts';
import { sweep } from '../directory/registry.ts';
import { createApp } from './app.tsx';
import { createMailer } from '../core/mail.ts';
import { runWeeklyDigest } from '../core/newsletter.ts';

export interface Running {
  config: Config;
  stop: () => Promise<void>;
}

/** Never print a password into a log that gets shipped somewhere. */
function redact(databaseUrl: string): string {
  try {
    const url = new URL(databaseUrl);
    return `${url.protocol}//${url.hostname}:${url.port || '5432'}${url.pathname}`;
  } catch {
    return 'the database';
  }
}

export async function startServer(overrides: Partial<Config> = {}): Promise<Running> {
  const config = { ...loadConfig(), ...overrides };
  const pool = getPool(config.databaseUrl);

  // Said before the work starts, not after. Migrating against a cold database
  // can take a few seconds, and a container that prints nothing at all in that
  // window looks hung rather than busy.
  console.log(`${config.boardName} starting: migrating ${redact(config.databaseUrl)}`);

  const migrated = await migrate(pool);
  if (migrated.applied.length > 0) {
    console.log(`migrated: ${migrated.applied.join(', ')}`);
  }

  const mailer = createMailer(config);
  const app = createApp(pool, config, mailer);
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host });

  console.log(`${config.boardName} on http://localhost:${config.port} (bound ${config.host})`);
  console.log(`  public url  ${config.publicUrl}`);

  // Whether sign-in links can actually leave this process is the kind of
  // thing that should be visible at boot, not discovered by a person who
  // never got their email.
  console.log(
    config.resendApiKey === null
      ? '  mail        off - sign-in links go to this log'
      : `  mail        ${config.mailFrom}`,
  );

  let announcer: Announcer | null = null;
  if (config.announce && config.directoryUrl !== null) {
    if (sameOrigin(config.directoryUrl, config.publicUrl)) {
      // The flagship is its own directory, so it names itself in
      // DIRECTORY_URL. Announcing there would list this board among the
      // boards it lists. Said out loud rather than skipped quietly, because a
      // deploy that meant to announce elsewhere has a typo to find.
      console.log('  announcing  off (DIRECTORY_URL is this board)');
    } else {
      announcer = startAnnouncing({
        directoryUrl: config.directoryUrl,
        publicUrl: config.publicUrl,
      });
      console.log(`  announcing  ${config.directoryUrl}`);
    }
  }

  // Plaintext CoinPay tokens from before 0026: converted to stored wallets and
  // deleted. Runs at boot and then every six hours until none are left; a
  // CoinPay outage only defers a row, it never loses one.
  let tokenSweeper: NodeJS.Timeout | null = null;
  {
    const coinpay = config.coinpay === null ? null : createCoinPay(config.coinpay);
    const legacy = config.legacyKeyMigration !== false;
    const runTokens = (): void => {
      void sweepLegacyTokens(pool, coinpay, { legacy })
        .then((r) => {
          if (r.migrated + r.refused + r.dropped + r.deferred > 0 || r.remaining > 0) {
            console.log(
              `coinpay tokens: ${r.migrated} migrated, ${r.refused} refused, ${r.dropped} dropped, ${r.deferred} deferred, ${r.remaining} remaining`,
            );
          }
          if (r.remaining === 0 && tokenSweeper !== null) {
            clearInterval(tokenSweeper);
            tokenSweeper = null;
          }
        })
        .catch((error: unknown) => console.error('coinpay token sweep failed', error));
    };
    tokenSweeper = setInterval(runTokens, 6 * 60 * 60 * 1000);
    tokenSweeper.unref?.();
    setTimeout(runTokens, 15_000).unref?.();
  }

  let newsletterSweeper: NodeJS.Timeout | null = null;
  if (mailer !== null) {
    const runNewsletter = (): void => {
      void runWeeklyDigest(pool, config, mailer)
        .then((result) => {
          if (result.sent > 0 || result.failed > 0 || result.pending > 0) {
            console.log(`weekly digest ${JSON.stringify(result)}`);
          }
        })
        .catch((error: unknown) => console.error('weekly digest failed', error));
    };
    newsletterSweeper = setInterval(runNewsletter, 10 * 60 * 1000);
    newsletterSweeper.unref?.();
    // The weekly runner skips a missed first slot so this rollout can complete
    // its self-test before the first subscriber batch next Friday.
    setTimeout(runNewsletter, 60_000).unref?.();
  }

  let sweeper: NodeJS.Timeout | null = null;
  if (config.isDirectory) {
    console.log('  directory   on');
    const run = (): void => {
      void sweep(pool, { self: config.publicUrl })
        .then((result) => {
          if (result.failed > 0 || result.dropped > 0) {
            console.log(
              `directory sweep: ${result.ok} ok, ${result.failed} failed, ${result.dropped} dropped`,
            );
          }
        })
        .catch((error: unknown) => console.error('directory sweep failed', error));
    };
    // The first sweep waits a minute so a cold start serves requests before it
    // spends its connections re-reading forty other boards.
    sweeper = setInterval(run, 10 * 60 * 1000);
    sweeper.unref?.();
    setTimeout(run, 60_000).unref?.();
  }

  return {
    config,
    stop: async () => {
      announcer?.stop();
      if (sweeper !== null) clearInterval(sweeper);
      if (newsletterSweeper !== null) clearInterval(newsletterSweeper);
      if (tokenSweeper !== null) clearInterval(tokenSweeper);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
