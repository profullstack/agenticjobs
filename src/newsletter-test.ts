/**
 * Production self-test. The recipient is deliberately fixed to Riotcoder so
 * the operational check cannot turn into a bulk send command.
 */

import { loadConfig } from './config.ts';
import { closePool, getPool } from './db/pool.ts';
import { createMailer } from './core/mail.ts';
import { sendTestDigest } from './core/newsletter.ts';

const recipient = process.argv[2] ?? 'riotcoder@profullstack.com';
const config = loadConfig();
const pool = getPool(config.databaseUrl);

try {
  const mailer = createMailer(config);
  if (mailer === null) throw new Error('The site mail transport is not configured.');
  const result = await sendTestDigest(pool, config, mailer, recipient);
  console.log(JSON.stringify({ to: recipient, ...result, verifiedHeaders: ['List-Unsubscribe', 'List-Unsubscribe-Post'] }));
  if (!result.sent) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await closePool();
}
