/**
 * The weekly job digest. Rankings use the board's published jobs, daily view
 * counts, and submitted applications. The weekly issue is frozen once and
 * personalized with each account's employer listings and unsubscribe token.
 */

import { createHash } from 'node:crypto';
import { promoBlock } from '@profullstack/cross-promo';
import {
  issueKey,
  makeToken,
  rankListings,
  renderDigest,
  sendBatches,
  sendTime,
  unsubscribeHeaders,
  weekWindow,
  type OwnedItem,
  type TopItem,
} from '@profullstack/weekly-digest';
import type pg from 'pg';
import type { Config } from '../config.ts';
import type { Mailer, Message } from './mail.ts';

const SLOT = { weekday: 5, hour: 15 } as const;
const BATCH_SIZE = 50;
const MAX_PER_PASS = 100;
const RETRY_AFTER_MS = 60 * 60 * 1000;
const SITE_ACCENT = '#1f5c45';
const PREFERENCES_PATH = '/newsletter/preferences';

type Promo = { text: string; html: string };
export interface WeeklyIssue {
  week: string;
  since: string;
  until: string;
  top: TopItem[];
  promo: Promo;
}

interface JobSignal {
  id: string;
  slug: string;
  title: string;
  views: number | string;
  applications: number | string;
  is_new: boolean;
}

interface DigestRecipient {
  id: string;
  email: string;
}

const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');
const preferencesUrl = (config: Config): string => `${config.publicUrl}${PREFERENCES_PATH}`;
const unsubscribeUrl = (config: Config, token: string): string =>
  `${config.publicUrl}/newsletter/unsubscribe?token=${encodeURIComponent(token)}`;

function isoWeekDate(date: Date): string {
  return issueKey(date);
}

function dateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function number(value: number | string | null | undefined): number {
  const result = Number(value ?? 0);
  return Number.isFinite(result) && result > 0 ? result : 0;
}

function tagline(row: { views?: number; applications?: number; isNew?: boolean }): string {
  const parts: string[] = [];
  if (row.isNew) parts.push('new listing');
  if (number(row.views)) parts.push(`${number(row.views).toLocaleString('en-US')} views`);
  if (number(row.applications))
    parts.push(`${number(row.applications).toLocaleString('en-US')} applications`);
  return parts.join(' · ');
}

export function rankedJobs(
  rows: Array<{
    id: string;
    slug: string;
    title: string;
    views: number;
    applications: number;
    isNew: boolean;
  }>,
  publicUrl: string,
): TopItem[] {
  return rankListings(rows, { limit: 10 }).map((row) => ({
    rank: row.rank,
    title: row.title,
    url: `${publicUrl}/jobs/${encodeURIComponent(row.slug)}`,
    tagline: tagline(row),
    isNew: row.isNew,
  }));
}

/** Daily views are complete UTC dates. Applications and new listings use exact timestamps. */
export async function gatherWeeklyIssue(
  pool: pg.Pool,
  config: Config,
  until: Date,
  week = isoWeekDate(until),
): Promise<WeeklyIssue> {
  const { since } = weekWindow(until);
  const rows = await pool.query<JobSignal>(
    `select j.id, j.slug, j.title,
            coalesce(v.views, 0)::bigint as views,
            coalesce(a.applications, 0)::bigint as applications,
            (j.published_at >= $1::timestamptz and j.published_at < $2::timestamptz) as is_new
       from jobs j
       join organisations o on o.id = j.org_id
       left join (
         select job_id, sum(views) as views
           from job_views
          where day > $3::date and day <= $4::date
          group by job_id
       ) v on v.job_id = j.id
       left join (
         select job_id, count(*) as applications
           from applications
          where status <> 'draft'
            and coalesce(submitted_at, created_at) >= $1::timestamptz
            and coalesce(submitted_at, created_at) < $2::timestamptz
          group by job_id
       ) a on a.job_id = j.id
      where j.status = 'published'
        and j.published_at is not null
        and j.published_at <= $2::timestamptz
        and (j.expires_at is null or j.expires_at > $2::timestamptz)
      order by j.published_at desc, j.id`,
    [since, until, dateOnly(since), dateOnly(until)],
  );

  const signals = rows.rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    title: row.title,
    views: number(row.views),
    applications: number(row.applications),
    isNew: row.is_new,
  }));
  const top = rankedJobs(signals, config.publicUrl);
  const host = new URL(config.publicUrl).hostname;
  const promo = await promoBlock({
    site: host,
    audience: ['developers', 'freelancers'],
    seed: week,
  }).catch(() => ({ text: '', html: '' }));

  return {
    week,
    since: since.toISOString(),
    until: until.toISOString(),
    top,
    promo: { text: promo.text, html: promo.html },
  };
}

async function ownedJobs(
  pool: pg.Pool,
  userId: string,
  since: Date,
  until: Date,
  publicUrl: string,
): Promise<OwnedItem[]> {
  const rows = await pool.query<{
    slug: string;
    title: string;
    status: string;
    views: number | string;
    applications: number | string;
  }>(
    `select j.slug, j.title, j.status,
            coalesce(v.views, 0)::bigint as views,
            coalesce(a.applications, 0)::bigint as applications
       from memberships m
       join jobs j on j.org_id = m.org_id
       left join (
         select job_id, sum(views) as views
           from job_views
          where day > $2::date and day <= $3::date
          group by job_id
       ) v on v.job_id = j.id
       left join (
         select job_id, count(*) as applications
           from applications
          where status <> 'draft'
            and coalesce(submitted_at, created_at) >= $4::timestamptz
            and coalesce(submitted_at, created_at) < $5::timestamptz
          group by job_id
       ) a on a.job_id = j.id
      where m.user_id = $1
      order by case j.status when 'published' then 0 when 'draft' then 1 else 2 end,
               j.published_at desc nulls last, j.created_at desc
      limit 25`,
    [userId, dateOnly(since), dateOnly(until), since, until],
  );

  return rows.rows.map((row) => {
    const live = row.status === 'published';
    const statusTone: OwnedItem['statusTone'] = live
      ? 'live'
      : row.status === 'draft'
        ? 'review'
        : 'off';
    return {
      title: row.title,
      url: `${publicUrl}/me/jobs/${encodeURIComponent(row.slug)}`,
      statusLabel: live ? 'Live' : row.status === 'draft' ? 'Draft' : 'Closed',
      statusTone,
      views: number(row.views),
      applications: number(row.applications),
      cta: { label: 'Manage job', url: `${publicUrl}/me/jobs/${encodeURIComponent(row.slug)}` },
    };
  });
}

export function renderWeeklyMessage(options: {
  config: Config;
  issue: WeeklyIssue;
  unsubscribe: string;
  owned?: OwnedItem[];
  subject?: string;
}): Message {
  const { config, issue } = options;
  const rendered = renderDigest({
    site: { name: config.boardName, url: config.publicUrl, accent: SITE_ACCENT },
    issue: { key: issue.week, dateLabel: issue.week },
    top: issue.top,
    owned: options.owned ?? [],
    promo: issue.promo,
    links: {
      unsubscribe: options.unsubscribe,
      preferences: preferencesUrl(config),
      browse: `${config.publicUrl}/`,
    },
    intro: 'The jobs getting the most attention this week from new listings, views, and submitted applications.',
    reason: `You receive this weekly digest because you have an account on ${config.boardName}.`,
    ...(options.subject === undefined ? {} : { subject: options.subject }),
  });

  return {
    to: '',
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    headers: /^https:\/\//i.test(options.unsubscribe)
      ? unsubscribeHeaders({ url: options.unsubscribe })
      : {},
  };
}

async function readIssue(pool: pg.Pool, week: string): Promise<WeeklyIssue | null> {
  const result = await pool.query<{ payload: WeeklyIssue | string }>(
    'select payload from weekly_digest_issues where week = $1',
    [week],
  );
  const payload = result.rows[0]?.payload;
  if (payload === undefined) return null;
  return (typeof payload === 'string' ? JSON.parse(payload) : payload) as WeeklyIssue;
}

async function persistIssue(pool: pg.Pool, issue: WeeklyIssue): Promise<void> {
  await pool.query(
    `insert into weekly_digest_issues (week, payload)
     values ($1, $2::jsonb)
     on conflict (week) do nothing`,
    [issue.week, JSON.stringify(issue)],
  );
}

export async function weeklyPreview(
  pool: pg.Pool,
  config: Config,
  now = new Date(),
): Promise<{ issue: WeeklyIssue; message: Message }> {
  const slotAt = sendTime(now, SLOT);
  const until = now.getTime() < slotAt.getTime() ? now : slotAt;
  const week = isoWeekDate(slotAt);
  const issue = await gatherWeeklyIssue(pool, config, until, week);
  const previewUnsubscribe = `${config.publicUrl}/newsletter/preferences`;
  return { issue, message: renderWeeklyMessage({ config, issue, unsubscribe: previewUnsubscribe }) };
}

export async function issueForSend(
  pool: pg.Pool,
  config: Config,
  scheduledAt: Date,
): Promise<WeeklyIssue> {
  const week = isoWeekDate(scheduledAt);
  const existing = await readIssue(pool, week);
  if (existing !== null) return existing;
  const issue = await gatherWeeklyIssue(pool, config, scheduledAt, week);
  await persistIssue(pool, issue);
  return (await readIssue(pool, week)) ?? issue;
}

async function tokenFor(pool: pg.Pool, userId: string | null): Promise<string> {
  const token = makeToken();
  await pool.query(
    'insert into newsletter_unsubscribe_tokens (token_hash, user_id) values ($1, $2)',
    [tokenHash(token), userId],
  );
  return token;
}

async function claim(pool: pg.Pool, week: string, userId: string, now: Date): Promise<boolean> {
  const result = await pool.query(
    `insert into weekly_digest_sends (week, user_id, status, at)
     select $1, id, 'sending', $3 from users where id = $2 and newsletter = true
     on conflict (week, user_id) do update
       set status = 'sending', at = excluded.at, attempts = weekly_digest_sends.attempts + 1, error = null
       where weekly_digest_sends.attempts < 5
         and (weekly_digest_sends.status = 'failed'
          or (weekly_digest_sends.status = 'sending' and weekly_digest_sends.at < $3::timestamptz - interval '1 hour'))
     returning user_id`,
    [week, userId, now],
  );
  return result.rows.length > 0;
}

export async function unsubscribeUser(pool: pg.Pool, token: string): Promise<'invalid' | 'test' | 'unsubscribed'> {
  const hash = tokenHash(token);
  const result = await pool.query<{ user_id: string | null }>(
    'select user_id from newsletter_unsubscribe_tokens where token_hash = $1',
    [hash],
  );
  if (result.rows.length === 0) return 'invalid';
  const userId = result.rows[0]?.user_id;
  if (userId === null || userId === undefined) return 'test';
  await pool.query('update users set newsletter = false where id = $1', [userId]);
  return 'unsubscribed';
}

export async function sendTestDigest(
  pool: pg.Pool,
  config: Config,
  mailer: Mailer,
  recipient = 'riotcoder@profullstack.com',
  now = new Date(),
): Promise<{ sent: boolean; subject: string; topCount: number }> {
  if (recipient.toLowerCase() !== 'riotcoder@profullstack.com') {
    throw new Error('The weekly digest test may only be sent to riotcoder@profullstack.com.');
  }
  const { issue } = await weeklyPreview(pool, config, now);
  const existing = await pool.query<{ id: string }>('select id from users where lower(email) = lower($1)', [recipient]);
  const token = await tokenFor(pool, existing.rows[0]?.id ?? null);
  const owned = existing.rows[0]
    ? await ownedJobs(pool, existing.rows[0].id, new Date(issue.since), new Date(issue.until), config.publicUrl)
    : [];
  const message = renderWeeklyMessage({
    config,
    issue,
    unsubscribe: unsubscribeUrl(config, token),
    owned,
    subject: `[TEST] ${config.boardName}: ${issue.week} weekly digest`,
  });
  const result = await mailer.send({ ...message, to: recipient });
  return { sent: result, subject: message.subject, topCount: issue.top.length };
}

export async function runWeeklyDigest(
  pool: pg.Pool,
  config: Config,
  mailer: Mailer | null,
  now = new Date(),
): Promise<{ sent: number; failed: number; pending: number; skipped: boolean }> {
  if (mailer === null) return { sent: 0, failed: 0, pending: 0, skipped: true };
  const scheduledAt = sendTime(now, SLOT);
  if (now.getTime() < scheduledAt.getTime())
    return { sent: 0, failed: 0, pending: 0, skipped: true };

  const week = isoWeekDate(scheduledAt);
  const existing = await readIssue(pool, week);
  // A first deploy after the weekly send window waits until next Friday so
  // the required self-test is verified before any existing accounts receive mail.
  if (existing === null && now.getTime() - scheduledAt.getTime() > RETRY_AFTER_MS)
    return { sent: 0, failed: 0, pending: 0, skipped: true };

  const issue = existing ?? (await issueForSend(pool, config, scheduledAt));
  const recipients = await pool.query<DigestRecipient>(
    `select u.id, u.email
       from users u
      where u.newsletter = true
        and not exists (
          select 1 from weekly_digest_sends s
           where s.week = $1 and s.user_id = u.id
             and (s.status = 'sent'
               or (s.status = 'sending' and s.at >= $2::timestamptz)
               or (s.status = 'failed' and s.attempts >= 5))
        )
      order by u.created_at, u.id
      limit $3`,
    [week, new Date(now.getTime() - RETRY_AFTER_MS), MAX_PER_PASS],
  );

  const messages: Array<Record<string, unknown>> = [];
  const since = new Date(issue.since);
  const until = new Date(issue.until);
  for (const recipient of recipients.rows) {
    if (!(await claim(pool, week, recipient.id, now))) continue;
    const token = await tokenFor(pool, recipient.id);
    const owned = await ownedJobs(pool, recipient.id, since, until, config.publicUrl);
    messages.push({
      ...renderWeeklyMessage({ config, issue, unsubscribe: unsubscribeUrl(config, token), owned }),
      to: recipient.email,
      userId: recipient.id,
    });
  }

  const results = await sendBatches(messages, {
    batchSize: BATCH_SIZE,
    concurrency: 1,
    pauseMs: 500,
    send: async (message) => {
      const userId = String(message['userId'] ?? '');
      const active = await pool.query<{ newsletter: boolean }>(
        'select newsletter from users where id = $1',
        [userId],
      );
      if (active.rows[0]?.newsletter !== true) return false;
      return mailer.send({
        to: String(message['to']),
        subject: String(message['subject']),
        html: String(message['html']),
        text: String(message['text']),
        headers: message['headers'] as Record<string, string>,
      });
    },
  });

  let sent = 0;
  let failed = 0;
  for (let index = 0; index < results.length; index += 1) {
    const result = results[index]!;
    const recipient = messages[index]!;
    const userId = String(recipient['userId'] ?? '');
    const status = result.error === undefined ? 'sent' : 'failed';
    await pool.query(
      `update weekly_digest_sends set status = $3, at = $4, error = $5
        where week = $1 and user_id = $2`,
      [week, userId, status, now, result.error ?? null],
    );
    if (status === 'sent') sent += 1;
    else failed += 1;
  }

  const unfinished = await pool.query(
    `select 1 from users u
      where u.newsletter = true
        and not exists (
          select 1 from weekly_digest_sends s
           where s.week = $1 and s.user_id = u.id
             and (s.status = 'sent' or (s.status = 'failed' and s.attempts >= 5))
        )
      limit 1`,
    [week],
  );
  if (unfinished.rows.length === 0) {
    await pool.query('update weekly_digest_issues set finished_at = $2 where week = $1', [week, now]);
  }

  const pending = await pool.query<{ count: string }>(
    `select count(*)::text as count
       from users u
      where u.newsletter = true
        and not exists (
          select 1 from weekly_digest_sends s
           where s.week = $1 and s.user_id = u.id
             and (s.status = 'sent' or (s.status = 'failed' and s.attempts >= 5))
        )`,
    [week],
  );
  return { sent, failed, pending: Number(pending.rows[0]?.count ?? 0), skipped: false };
}

export async function ownersForPreview(
  pool: pg.Pool,
  userId: string,
  issue: WeeklyIssue,
  config: Config,
): Promise<OwnedItem[]> {
  return ownedJobs(pool, userId, new Date(issue.since), new Date(issue.until), config.publicUrl);
}

export const weeklyDigestPreferencesPath = PREFERENCES_PATH;
