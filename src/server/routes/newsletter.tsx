import { Hono } from 'hono';
import type { AppEnv } from '../deps.ts';
import { requireViewer, shell } from './pages.tsx';
import { Layout } from '../../views/layout.tsx';
import {
  unsubscribeUser,
  weeklyPreview,
} from '../../core/newsletter.ts';
import {
  NewsletterPage,
  NewsletterPreferencesPage,
  NewsletterUnsubscribePage,
} from '../../views/newsletter.tsx';

export function newsletterRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/newsletter', async (c) => {
    const { pool, config } = c.get('deps');
    const { issue } = await weeklyPreview(pool, config);
    return c.html(
      <Layout {...shell(c)} title="Weekly jobs digest" description="A weekly digest of active jobs." noindex>
        <NewsletterPage issue={issue} />
      </Layout>,
    );
  });

  routes.get('/newsletter/preview', async (c) => {
    const { pool, config } = c.get('deps');
    const { message } = await weeklyPreview(pool, config);
    c.header('Cache-Control', 'no-store');
    return c.html(message.html);
  });

  routes.get('/api/v1/newsletter/preview', async (c) => {
    const { pool, config } = c.get('deps');
    const { issue, message } = await weeklyPreview(pool, config);
    c.header('Cache-Control', 'no-store');
    return c.json({ week: issue.week, top: issue.top, subject: message.subject, text: message.text, html: message.html });
  });

  routes.get('/newsletter/preferences', async (c) => {
    const { pool } = c.get('deps');
    const viewer = requireViewer(c);
    if (viewer instanceof Response) return viewer;
    const result = await pool.query<{ newsletter: boolean }>(
      'select newsletter from users where id = $1',
      [viewer.id],
    );
    return c.html(
      <Layout {...shell(c)} title="Weekly digest preferences" noindex>
        <NewsletterPreferencesPage
          subscribed={result.rows[0]?.newsletter ?? true}
          updated={new URL(c.req.url).searchParams.get('updated') === '1'}
        />
      </Layout>,
    );
  });

  routes.post('/newsletter/preferences', async (c) => {
    const { pool } = c.get('deps');
    const viewer = requireViewer(c);
    if (viewer instanceof Response) return viewer;
    const body = await c.req.parseBody().catch(() => ({} as Record<string, string | File>));
    const subscribed = body['newsletter'] === 'on';
    await pool.query('update users set newsletter = $2 where id = $1', [viewer.id, subscribed]);
    return c.redirect('/newsletter/preferences?updated=1', 303);
  });

  routes.get('/newsletter/unsubscribe', (c) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    const token = new URL(c.req.url).searchParams.get('token') ?? '';
    return c.html(<NewsletterUnsubscribePage token={token} />);
  });

  routes.post('/newsletter/unsubscribe', async (c) => {
    const { pool } = c.get('deps');
    const body = await c.req.parseBody().catch(() => ({} as Record<string, string | File>));
    const bodyToken = typeof body['token'] === 'string' ? body['token'] : '';
    const token = new URL(c.req.url).searchParams.get('token') ?? bodyToken;
    const oneClick = body['List-Unsubscribe'] === 'One-Click';
    if (!oneClick || token === '') return c.text('Invalid unsubscribe request.', 400);

    const result = await unsubscribeUser(pool, token);
    if (result === 'invalid') return c.text('This unsubscribe link is invalid.', 404);
    c.header('Cache-Control', 'no-store');
    if (result === 'test') return c.text('Test unsubscribe link verified. No account preference changed.');
    return c.text('You are unsubscribed from the weekly jobs digest.');
  });

  return routes;
}
