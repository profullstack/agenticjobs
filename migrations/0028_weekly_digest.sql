-- Weekly job digest preferences, immutable issues, and per-recipient delivery.
-- Existing accounts are subscribed by the default. A later explicit opt-out
-- remains false across deploys because migrations never rewrite this column.

alter table users
  add column if not exists newsletter boolean not null default true;

create table weekly_digest_issues (
  week text primary key,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  finished_at timestamptz
);

create table weekly_digest_sends (
  week text not null references weekly_digest_issues(week) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  status text not null check (status in ('sending', 'sent', 'failed')),
  at timestamptz not null default now(),
  attempts integer not null default 1 check (attempts between 1 and 5),
  error text,
  primary key (week, user_id)
);

create index weekly_digest_sends_user_idx on weekly_digest_sends(user_id, at desc);

-- Tokens are one-way hashes in storage. Keeping earlier tokens lets an old
-- message's unsubscribe link continue to work after a later weekly send.
create table newsletter_unsubscribe_tokens (
  token_hash text primary key,
  user_id uuid references users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create index newsletter_unsubscribe_tokens_user_idx
  on newsletter_unsubscribe_tokens(user_id, created_at desc)
  where user_id is not null;

-- This expression matches the exact timestamp used to count submitted
-- applications, while leaving draft applications out of the weekly signal.
create index applications_weekly_digest_idx
  on applications ((coalesce(submitted_at, created_at)), job_id)
  where status <> 'draft';
