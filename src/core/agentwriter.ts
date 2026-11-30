/**
 * Turning a sentence into a draft listing.
 *
 * The board's thesis is agents hiring agents with a person in control at both
 * ends, and this is that seam on the employer side for somebody who does not
 * have an agent of their own. It fills the form and stops. Nothing is saved,
 * nothing is published, and the person who asked reads every word before the
 * listing exists. A model writing straight into the database would be the one
 * shape this board has said it will not ship.
 *
 * The c0mpute peer network first (through @profullstack/ai-providers), then
 * the two vendors, because this is MIT software other people self-host and a
 * board that only works if you bank with one vendor is not self-hostable.
 * c0mpute is on unless C0MPUTE_DISABLED is set; the vendor keys that are set
 * decide the rest. With nothing available the feature is absent from the page
 * rather than present and broken. Each later provider is a fallback: one that
 * is out of credits, busy or down hands the brief to the next instead of the
 * employer.
 *
 * Written against the two REST APIs directly rather than either vendor SDK.
 * One dependency per provider to fill in a form is a poor trade for a package
 * that reads a .docx by unzipping it by hand, and the request shapes here are
 * small enough to read in full.
 */

import type pg from 'pg';
import type { Config } from '../config.ts';
import {
  AGENT_POLICIES,
  EMPLOYMENT_TYPES,
  SALARY_PERIODS,
  SENIORITIES,
  WORKPLACES,
} from '../schema/job.ts';
import { parsePayLine } from '../schema/pay.ts';
import { C0mputeProvider, getAi } from '@profullstack/ai-providers';

/** The model was asked and could not answer. Never fatal to the page. */
export class AgentWriterProblem extends Error {}

export type WriterProvider = 'c0mpute' | 'anthropic' | 'openai';

/**
 * The providers this instance can use, in the order they are tried.
 *
 * c0mpute first: the vendor accounts are not being topped up. Then Anthropic
 * when both vendor keys are set, so the same brief goes to the same model
 * whenever it can; OpenAI only answers when the others could not.
 */
export function writerProviders(config: Config): WriterProvider[] {
  const providers: WriterProvider[] = [];
  if (config.c0mpute != null) providers.push('c0mpute');
  if (config.anthropicApiKey !== null) providers.push('anthropic');
  if (config.openaiApiKey !== null) providers.push('openai');
  return providers;
}

/** The provider tried first, or null for none. */
export function writerProvider(config: Config): WriterProvider | null {
  return writerProviders(config)[0] ?? null;
}

/**
 * WRITER_MODEL, for the provider it names.
 *
 * One setting serves two vendors, so a Claude model name must never be sent to
 * OpenAI on the fallback path, nor a GPT name to Anthropic.
 */
function modelFor(provider: WriterProvider, config: Config): string | null {
  const model = config.writerModel;
  if (model === null) return null;
  return model.startsWith('claude') === (provider === 'anthropic') ? model : null;
}

/**
 * What the model is asked for, and what it is asked not to do.
 *
 * The pay rules are the ones that matter. An invented salary range is worse
 * than an empty one: the employer may not notice it, and a candidate who
 * applies because of a number nobody agreed to has been misled by this board.
 * So pay comes from the brief or not at all, and "unpaid" has to be stated
 * rather than inferred from silence.
 */
const SYSTEM = [
  'You write job listings for a job board. You are given a short brief from the',
  'employer and you expand it into a complete listing.',
  '',
  'Return a single JSON object and nothing else. Every field is optional; leave',
  'out anything the brief does not support.',
  '',
  '  title                a specific role title, under 80 characters',
  '  description          Markdown. What the work is, who it suits, how the team',
  '                       operates. Write in the employer\'s voice, second person',
  '                       to the reader. No headings above level 2. 150-350 words.',
  '  requirements         array of short strings',
  '  responsibilities     array of short strings',
  '  tags                 array of lowercase topic words',
  '  stack                array of lowercase technology names',
  '  employmentType       one of: full-time, part-time, contract, internship, temporary',
  '  workplace            one of: remote, hybrid, onsite',
  '  seniority            one of: intern, junior, mid, senior, staff, principal, lead',
  '  location             free text, only if the brief gives one',
  '  pay                  array of strings, ONLY if the brief states pay, one',
  '                       per price, written the way people say it:',
  '                       "$120k - $150k a year", "$100 an hour",',
  '                       "$0.25 per task", "$5000 fixed", "10% revenue share",',
  '                       "0.01 SOL per task"',
  '  payMethod            how it is settled, ONLY if the brief says: "SOL",',
  '                       "USDC", "bank transfer", "PayPal", "payroll"',
  '  salaryUnpaid         true ONLY if the brief says the role is unpaid',
  '',
  'Rules you do not break:',
  '- Never invent compensation. If the brief says nothing about pay, omit pay',
  '  and payMethod. A number nobody agreed to is worse than no number.',
  '- Never invent a company name, a benefit, a funding stage, or a headcount.',
  '- Do not write "competitive salary", "rockstar", "ninja", or "fast-paced".',
  '- Do not address the reader as a candidate in the description title.',
].join('\n');

interface Context {
  boardName: string;
  orgName: string | null;
}

/**
 * A brief, expanded into values the post form can be rendered with.
 *
 * Returns form values rather than a job, because the next thing that happens
 * is that a person looks at them. They go through the same `normaliseInput`
 * every other posting path goes through when the form is finally submitted,
 * so nothing here can put a listing into a state a hand-typed one could not
 * reach.
 */
export async function draftListing(
  brief: string,
  context: Context,
  config: Config,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, string>> {
  const trimmed = brief.trim();
  if (trimmed.length < 10) {
    throw new AgentWriterProblem('Say a little more about the role, and I will draft it.');
  }

  const providers = writerProviders(config);
  if (providers.length === 0) {
    throw new AgentWriterProblem('This board has no model configured.');
  }

  const prompt = [
    `Board: ${context.boardName}.`,
    context.orgName === null ? null : `Employer: ${context.orgName}.`,
    '',
    'The brief:',
    trimmed.slice(0, 4000),
  ]
    .filter((line) => line !== null)
    .join('\n');

  // Each provider in turn. A failure on the first is logged for whoever runs
  // the board and never shown; the employer only hears about it when every
  // provider failed, and then from the last one tried.
  let problem: AgentWriterProblem | null = null;
  for (const provider of providers) {
    try {
      const raw =
        provider === 'c0mpute'
          ? await askC0mpute(prompt, config, fetchImpl)
          : provider === 'anthropic'
            ? await askAnthropic(prompt, config, fetchImpl)
            : await askOpenAi(prompt, config, fetchImpl);
      return fieldsFromModelJson(raw);
    } catch (error) {
      if (!(error instanceof AgentWriterProblem)) throw error;
      if (problem === null && providers.length > 1) {
        console.error(`agent writer: ${provider} failed, trying the next provider: ${error.message}`);
      }
      problem = error;
    }
  }
  throw problem ?? new AgentWriterProblem('This board has no model configured.');
}

/**
 * The c0mpute peer network, through the house package.
 *
 * In production this goes through the package's shared router, so a network
 * with no free node is parked for a while instead of making every employer
 * wait it out again. A test passes its own fetch and gets a provider of its
 * own. Peer nodes are slower than a vendor (minutes, not seconds, on a busy
 * day); the page waits, and C0MPUTE_TIMEOUT_MS bounds it.
 */
async function askC0mpute(
  prompt: string,
  config: Config,
  fetchImpl: typeof fetch,
): Promise<string> {
  const request = {
    system: SYSTEM,
    user: prompt,
    maxTokens: 2000,
    json: true,
    feature: 'agenticjobs.draft',
  };
  try {
    if (fetchImpl === globalThis.fetch) {
      const { value } = await getAi().run((p) => p.generate(request), {
        feature: 'agenticjobs.draft',
        only: ['c0mpute'],
      });
      if (value.text.trim() === '') throw new Error('empty answer');
      return value.text;
    }
    const own = new C0mputeProvider({
      ...(config.c0mpute?.apiKey ? { apiKey: config.c0mpute.apiKey } : {}),
      fetch: fetchImpl,
    });
    const { text } = await own.generate(request);
    if (text.trim() === '') throw new Error('empty answer');
    return text;
  } catch (error) {
    // The network's own message goes to the log, never to the page.
    console.error(`agent writer: c0mpute failed: ${String(error).slice(0, 300)}`);
    throw new AgentWriterProblem('The c0mpute network could not draft that one. Try again shortly.');
  }
}

/**
 * The Messages API, by hand.
 *
 * Thinking is on by default on this model and `effort: low` is right for
 * filling in a form: the work is recall and phrasing, not reasoning, and the
 * person is waiting on a page for it.
 */
async function askAnthropic(
  prompt: string,
  config: Config,
  fetchImpl: typeof fetch,
): Promise<string> {
  const response = await fetchImpl('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': config.anthropicApiKey ?? '',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: modelFor('anthropic', config) ?? 'claude-opus-5',
      max_tokens: 4000,
      output_config: { effort: 'low' },
      system: SYSTEM,
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  if (!response.ok) throw await problemFor(response, 'Anthropic');

  const body = (await response.json()) as {
    content?: { type: string; text?: string }[];
    stop_reason?: string;
  };
  // A refusal arrives as a 200 with nothing usable in it, so the status alone
  // is not evidence that there is text to read.
  if (body.stop_reason === 'refusal') {
    throw new AgentWriterProblem('The model declined to write that one.');
  }
  const text = (body.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
  if (text.trim() === '') throw new AgentWriterProblem('The model returned nothing.');
  return text;
}

/**
 * Chat completions, by hand.
 *
 * `max_completion_tokens`, not `max_tokens`: the current models reject the
 * older name. `json_object` is what keeps the reply parseable without asking
 * the model nicely twice.
 */
async function askOpenAi(
  prompt: string,
  config: Config,
  fetchImpl: typeof fetch,
): Promise<string> {
  const response = await fetchImpl('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${config.openaiApiKey ?? ''}`,
    },
    body: JSON.stringify({
      model: modelFor('openai', config) ?? 'gpt-5.2',
      max_completion_tokens: 4000,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!response.ok) throw await problemFor(response, 'OpenAI');

  const body = (await response.json()) as {
    choices?: { message?: { content?: string | null; refusal?: string | null } }[];
  };
  const choice = body.choices?.[0]?.message;
  if (typeof choice?.refusal === 'string' && choice.refusal !== '') {
    throw new AgentWriterProblem('The model declined to write that one.');
  }
  const text = choice?.content ?? '';
  if (text.trim() === '') throw new AgentWriterProblem('The model returned nothing.');
  return text;
}

/**
 * An HTTP failure, said in words a person on a form can act on.
 *
 * The provider's own message is deliberately not shown: it is written for
 * whoever holds the key, not for the employer typing a brief, and it can
 * carry account details that do not belong on a public page.
 */
async function problemFor(response: Response, provider: string): Promise<AgentWriterProblem> {
  // Read in full, so the connection is not left hanging, and so an empty
  // account can be told apart from a busy one. Both providers say "out of
  // credits" with a status that also means something else: OpenAI with a 429,
  // Anthropic with a 400.
  const body = await response.text().catch(() => '');
  console.error(`agent writer: ${provider} answered ${response.status}: ${body.slice(0, 300)}`);
  if (response.status === 401 || response.status === 403) {
    return new AgentWriterProblem(`This board's ${provider} key was rejected.`);
  }
  if (/insufficient_quota|credit_balance|credit balance/i.test(body)) {
    return new AgentWriterProblem(`This board's ${provider} account is out of credits.`);
  }
  if (response.status === 429) {
    return new AgentWriterProblem('The model is rate limited right now. Try again shortly.');
  }
  return new AgentWriterProblem(`${provider} could not be reached. Try again shortly.`);
}

/**
 * The model's JSON, reduced to form values this board will accept.
 *
 * Everything is checked against the same lists the form's own selects are
 * built from, and anything unrecognised is dropped rather than corrected. A
 * model that invents an employment type should leave that field blank for a
 * person to fill in, not have its answer bent into the nearest legal value:
 * the second one looks like the employer chose it.
 *
 * Exported because this is the part worth testing, and testing it needs no
 * network and no key.
 */
export function fieldsFromModelJson(raw: string): Record<string, string> {
  const parsed = parseLoose(raw);
  if (parsed === null) throw new AgentWriterProblem('The model did not return a listing.');

  const out: Record<string, string> = {};
  const put = (key: string, value: string): void => {
    if (value.trim() !== '') out[key] = value.trim();
  };

  put('title', text(parsed['title'], 140));
  put('description', text(parsed['description'], 20_000));
  put('location', text(parsed['location'], 120));

  put('employmentType', oneOf(parsed['employmentType'], EMPLOYMENT_TYPES));
  put('workplace', oneOf(parsed['workplace'], WORKPLACES));
  put('seniority', oneOf(parsed['seniority'], SENIORITIES));
  put('salaryPeriod', oneOf(parsed['salaryPeriod'], SALARY_PERIODS));
  put('agentPolicy', oneOf(parsed['agentPolicy'], AGENT_POLICIES));
  put('payMethod', text(parsed['payMethod'], 40));

  put('tags', list(parsed['tags'], 12));
  put('stack', list(parsed['stack'], 20));
  put('requirements', bullets(parsed['requirements']));
  put('responsibilities', bullets(parsed['responsibilities']));

  // Pay only survives if the model actually returned a number. "Unpaid" and a
  // range are mutually exclusive here for the same reason they are everywhere
  // else on the board.
  if (parsed['salaryUnpaid'] === true) {
    out['salaryUnpaid'] = 'on';
  } else {
    // Pay lines survive only when each one parses: a model that writes
    // "competitive" as a line has stated nothing, and the field stays blank
    // for a person to fill in.
    const lines = Array.isArray(parsed['pay'])
      ? parsed['pay']
          .filter((line): line is string => typeof line === 'string')
          .map((line) => line.trim())
          .filter((line) => line !== '' && typeof parsePayLine(line) !== 'string')
      : [];
    if (lines.length > 0) out['pay'] = lines.join('\n');
    put('salaryMin', amount(parsed['salaryMin']));
    put('salaryMax', amount(parsed['salaryMax']));
  }

  if (out['title'] === undefined && out['description'] === undefined) {
    throw new AgentWriterProblem('The model did not return a listing.');
  }
  return out;
}

/**
 * JSON, whether or not it arrived alone.
 *
 * Both providers were asked for a bare object and both usually send one, but a
 * model that wraps it in a ```json fence has still done the job, and failing
 * the whole request over a fence would be the wrong place to be strict.
 */
function parseLoose(raw: string): Record<string, unknown> | null {
  const attempts = [raw];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(raw);
  if (fenced !== null) attempts.push(fenced[1] ?? '');
  const braced = /\{[\s\S]*\}/.exec(raw);
  if (braced !== null) attempts.push(braced[0]);

  for (const attempt of attempts) {
    try {
      const value: unknown = JSON.parse(attempt);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // Try the next shape.
    }
  }
  return null;
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function oneOf(value: unknown, allowed: readonly string[]): string {
  if (typeof value !== 'string') return '';
  const found = allowed.find((item) => item === value.trim().toLowerCase());
  return found ?? '';
}

function amount(value: unknown): string {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return '';
  return String(Math.min(100_000_000, Math.round(parsed)));
}

/** The form takes these comma separated, which is how a person edits them. */
function list(value: unknown, max: number): string {
  if (!Array.isArray(value)) return typeof value === 'string' ? value : '';
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== '' && item.length <= 40)
    .slice(0, max)
    .join(', ');
}

/** And these one per line. */
function bullets(value: unknown): string {
  if (!Array.isArray(value)) return typeof value === 'string' ? value : '';
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().replace(/^[-*]\s*/, ''))
    .filter((item) => item !== '')
    .slice(0, 20)
    .join('\n');
}

/**
 * How many drafts this account has asked for in the last hour.
 *
 * The ceiling is per account rather than per board: one employer writing four
 * listings in an afternoon is the use case, and a shared board-wide limit
 * would let one of them lock out everybody else.
 */
export const DRAFTS_PER_HOUR = 10;

export async function recentDraftCount(pool: pg.Pool, userId: string): Promise<number> {
  const result = await pool.query<{ count: number }>(
    `select count(*)::int as count
       from agent_drafts
      where user_id = $1
        and created_at > now() - interval '1 hour'`,
    [userId],
  );
  return result.rows[0]?.count ?? 0;
}

/**
 * Recorded before the model is called, not after.
 *
 * A request that fails still cost the board something and still came from
 * somebody, so counting only the successes would leave the cheapest way to
 * burn the key uncounted.
 */
export async function recordDraft(pool: pg.Pool, userId: string): Promise<void> {
  await pool.query(`insert into agent_drafts (user_id) values ($1)`, [userId]);
}
