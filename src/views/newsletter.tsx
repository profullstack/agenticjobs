import type { FC } from 'hono/jsx';
import type { WeeklyIssue } from '../core/newsletter.ts';

export const NewsletterPage: FC<{ issue: WeeklyIssue }> = ({ issue }) => (
  <div class="stack">
    <h1>Weekly jobs digest</h1>
    <p class="muted">
      Each Friday, the top ten jobs are ranked from weekly listing views, submitted applications, and new
      listings.
    </p>
    <section class="card stack">
      <h2>Top this week</h2>
      {issue.top.length === 0 ? (
        <p class="muted">No published jobs had weekly activity in this preview.</p>
      ) : (
        <ol>
          {issue.top.map((job) => (
            <li>
              <a href={job.url}>{job.title}</a>
              {job.tagline && <span class="muted"> · {job.tagline}</span>}
            </li>
          ))}
        </ol>
      )}
      <p>
        <a href="/newsletter/preview">Open the email layout preview</a>
      </p>
    </section>
    <p>
      <a href="/newsletter/preferences">Manage weekly email preferences</a>
    </p>
  </div>
);

export const NewsletterPreferencesPage: FC<{
  subscribed: boolean;
  updated?: boolean;
}> = ({ subscribed, updated }) => (
  <div class="stack" style="max-width:34rem;margin:0 auto">
    <h1>Weekly digest preferences</h1>
    {updated && <p class="alert alert-success">Your preference was saved.</p>}
    <section class="card stack">
      <p>
        The Friday digest includes the most active jobs and the listings you manage. You can change this
        any time.
      </p>
      <form method="post" action="/newsletter/preferences" class="stack">
        <label class="checkbox-row">
          <input type="checkbox" name="newsletter" value="on" checked={subscribed} />
          Send me the weekly jobs digest
        </label>
        <button class="btn" type="submit">Save preference</button>
      </form>
    </section>
  </div>
);

export const NewsletterUnsubscribePage: FC<{ token: string; complete?: string }> = ({ token, complete }) => (
  <main style="max-width:34rem;margin:3rem auto;font-family:system-ui,sans-serif;line-height:1.5">
    <h1>{complete ?? 'Unsubscribe from the weekly jobs digest'}</h1>
    {token ? (
      <>
        <p>Confirm once to turn off the weekly digest for this address.</p>
        <form method="post" action="/newsletter/unsubscribe">
          <input type="hidden" name="token" value={token} />
          <input type="hidden" name="List-Unsubscribe" value="One-Click" />
          <button type="submit">Unsubscribe</button>
        </form>
      </>
    ) : (
      <p>This unsubscribe link is missing its token.</p>
    )}
  </main>
);
