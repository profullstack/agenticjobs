import assert from 'node:assert/strict';
import test from 'node:test';
import { rankedJobs, renderWeeklyMessage, type WeeklyIssue } from '../src/core/newsletter.ts';
import type { Config } from '../src/config.ts';

const config = {
  boardName: 'Agentic Jobs',
  publicUrl: 'https://agenticjobs.work',
} as Config;

test('weekly jobs rank from real view, application, and new-listing signals, capped at ten', () => {
  const ranked = rankedJobs(
    [
      { id: 'views', slug: 'views', title: 'Views', views: 100, applications: 0, isNew: false },
      { id: 'applications', slug: 'applications', title: 'Applications', views: 0, applications: 10, isNew: false },
      { id: 'new', slug: 'new', title: 'New listing', views: 0, applications: 0, isNew: true },
      ...Array.from({ length: 9 }, (_, index) => ({
        id: `job-${index}`,
        slug: `job-${index}`,
        title: `Job ${index}`,
        views: 1,
        applications: 0,
        isNew: false,
      })),
    ],
    config.publicUrl,
  );

  assert.equal(ranked.length, 10);
  assert.equal(ranked[0]?.title, 'Applications');
  assert.ok(ranked.some((item) => item.title === 'New listing'));
  assert.equal(ranked[0]?.url, 'https://agenticjobs.work/jobs/applications');
});

test('weekly email includes the owner block, cross-promo, preferences, and RFC 8058 headers', () => {
  const issue: WeeklyIssue = {
    week: '2026-W49',
    since: '2026-11-27T15:00:00.000Z',
    until: '2026-12-04T15:00:00.000Z',
    top: [
      {
        rank: 1,
        title: 'Senior agent engineer',
        url: 'https://agenticjobs.work/jobs/senior-agent-engineer',
        tagline: '1,250 views · 3 applications',
      },
    ],
    promo: { text: 'More from the network: developer tools', html: '<p>More from the network</p>' },
  };

  const message = renderWeeklyMessage({
    config,
    issue,
    unsubscribe: 'https://agenticjobs.work/newsletter/unsubscribe?token=opaque',
    owned: [
      {
        title: 'Senior agent engineer',
        url: 'https://agenticjobs.work/me/jobs/senior-agent-engineer',
        statusLabel: 'Live',
        statusTone: 'live',
        views: 1250,
        applications: 3,
        cta: { label: 'Manage job', url: 'https://agenticjobs.work/me/jobs/senior-agent-engineer' },
      },
    ],
  });

  assert.equal(message.headers?.['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  assert.match(message.headers?.['List-Unsubscribe'] ?? '', /https:\/\/agenticjobs\.work\/newsletter\/unsubscribe/);
  assert.match(message.text, /TOP 1 THIS WEEK/);
  assert.match(message.text, /Your listing/);
  assert.match(message.text, /3 applications/);
  assert.match(message.text, /More from the network/);
  assert.match(message.text, /newsletter\/preferences/);
});
