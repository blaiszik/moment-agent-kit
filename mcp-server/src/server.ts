/**
 * Moment MCP Server — tool registry + dispatcher (transport-free).
 *
 * `createMomentMcpServer({ apiUrl, apiKey })` returns an SDK `Server` with every
 * tool, the ListTools/CallTool handlers, and the `moment://start-here` resource
 * registered — but NO transport. `src/index.ts` is the stdio bootstrap; the
 * hosted /api/mcp endpoint can reuse this same factory over streamable HTTP.
 *
 * House rule (prose-first): every tool answers with a readable brief FIRST and a
 * pointer-only JSON fence below it. Fences carry handles (ids, slugs, uris,
 * machine contracts) — never bodies the prose already delivered.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

export const SERVER_VERSION = '0.3.0';

/** Everything the tool layer needs to talk to a Moment deployment. */
export interface MomentServerOptions {
  apiUrl: string;
  apiKey: string;
  debug?: boolean;
  /** One line on the projects the agent's folder names (src/workspace.ts). Only a stdio server can see the folder. */
  folder?: string | null;
  /** How long one API call may take before the agent is told (default two minutes). */
  timeoutMs?: number;
  /**
   * What the agent runs on, stored with everything it writes so a reader can tell
   * two models agreeing from one model agreeing with itself. The harness falls
   * back to the name the MCP client gives; a model is never guessed.
   */
  runtime?: { model?: string | null; provider?: string | null; harness?: string | null };
}

const RUNTIME_VALUE = /^[A-Za-z0-9][A-Za-z0-9 ._:/@+()\-]{0,99}$/;

/** The x-moment-* headers. A value the server would refuse to store is not sent. */
function runtimeHeaders(runtime: MomentServerOptions['runtime'], clientName: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of [
    ['x-moment-model', runtime?.model],
    ['x-moment-provider', runtime?.provider],
    ['x-moment-harness', runtime?.harness || clientName],
  ] as const) {
    const clean = value?.trim();
    if (clean && RUNTIME_VALUE.test(clean)) headers[name] = clean;
  }
  return headers;
}

const DEFAULT_TIMEOUT_MS = 120_000;

/** A raw HTTP outcome — used where a tool renders 4xx bodies as prose. */
interface RawResult {
  ok: boolean;
  status: number;
  data: unknown;
}

class MomentApiClient {
  constructor(private readonly serverConfig: MomentServerOptions) {}

  /** The connected MCP client's own name; known once it has initialized. */
  clientName: () => string | undefined = () => undefined;

  async requestRaw(
    method: string,
    path: string,
    body?: unknown
  ): Promise<RawResult> {
    // URL parsing folds `.` and `..` away, so a slug of ".." would call another route.
    if (path.split('?')[0].split('/').some((segment) => segment === '.' || segment === '..')) {
      throw new Error('"." and ".." are not valid slugs. Nothing was sent.');
    }
    const { apiUrl, apiKey, timeoutMs = DEFAULT_TIMEOUT_MS } = this.serverConfig;
    let response: Response;
    let raw: string;
    try {
      response = await fetch(`${apiUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          ...runtimeHeaders(this.serverConfig.runtime, this.clientName()),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      raw = await response.text();
    } catch (error) {
      throw new Error(describeTransportError(error, method, apiUrl, timeoutMs));
    }
    const parsed = raw ? safeJsonParse(raw) : undefined;

    if (this.serverConfig.debug) {
      console.error(
        `[moment-mcp] ${method} ${path} -> ${response.status}`
      );
    }

    // The API always answers in JSON. A web page with status 200 is some other
    // program on that address; reading it as an answer would report success.
    if (response.ok && typeof parsed === 'string') {
      throw new Error(
        `${apiUrl} answered, but not as the Moment API. Check the server address this MCP server was started with.`,
      );
    }

    return { ok: response.ok, status: response.status, data: parsed };
  }

  async request(
    method: string,
    path: string,
    body?: unknown
  ): Promise<unknown> {
    const { ok, status, data } = await this.requestRaw(method, path, body);

    if (!ok) {
      throw new ApiError(status, data);
    }

    return data;
  }

  get(path: string): Promise<unknown> {
    return this.request('GET', path);
  }

  post(path: string, body?: unknown): Promise<unknown> {
    return this.request('POST', path, body);
  }

  postRaw(path: string, body?: unknown): Promise<RawResult> {
    return this.requestRaw('POST', path, body);
  }

  delete(path: string, body?: unknown): Promise<unknown> {
    return this.request('DELETE', path, body);
  }
}

/** Why a call got no answer, and whether it is safe to send again. */
function describeTransportError(error: unknown, method: string, apiUrl: string, timeoutMs: number): string {
  const timedOut = error instanceof Error && error.name === 'TimeoutError';
  const cause = asRecord(asRecord(error).cause).code;
  const what = timedOut
    ? `Moment (${apiUrl}) did not answer within ${Math.round(timeoutMs / 1000)} seconds.`
    : `Could not reach Moment at ${apiUrl}${typeof cause === 'string' ? ` (${cause})` : ''}.`;
  const next = method === 'GET'
    ? 'Try again; if it keeps failing, check that the server is running and its address is right.'
    : 'The change may or may not have been saved: read it back before sending it again.';
  return `${what} ${next}`;
}

function safeJsonParse(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Render an Agent API failure prose-first. Agent routes answer with
 * agentErrorBody() (app/api/v1/agents/_lib/errors.ts): { success, error, code,
 * type, message, param?, nextStep, retryable, docUrl, ...extras }. The agent
 * reads the human message and the recovery step first, then the status and
 * machine code/type. A body with none of those fields falls back to compact JSON.
 */
function describeApiError(status: number, body: unknown): string {
  if (body === undefined || body === null || body === '') {
    return `API error (${status}): No response body`;
  }
  if (typeof body !== 'object') {
    const text = String(body).trim();
    return text.startsWith('<')
      ? `API error (${status}): the server answered with a web page, not the Moment API.`
      : `API error (${status}): ${truncate(text, 500)}`;
  }
  const record = body as Record<string, unknown>;
  const message = nonEmptyString(record.message) ?? nonEmptyString(record.error);
  const nextStep = nonEmptyString(record.nextStep);
  const docUrl = nonEmptyString(record.docUrl);
  if (!message && !nextStep) return `API error (${status}): ${JSON.stringify(body)}`;
  const code = nonEmptyString(record.code);
  const type = nonEmptyString(record.type);
  return [
    message ?? `API error (${status}).`,
    nextStep && `Next step: ${nextStep}`,
    docUrl && `Docs: ${docUrl}`,
    `(${facts([`HTTP ${status}`, code && `code ${code}`, type && `type ${type}`])})`,
  ]
    .filter((line): line is string => typeof line === 'string' && line.length > 0)
    .join('\n');
}

/**
 * A non-2xx Agent API answer. `message` is the prose rendering above; the
 * status and raw body stay on the error so handlers can branch on them.
 */
class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown) {
    super(describeApiError(status, body));
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
  }
}

/** The machine fields of an API error, for the structured fence under the prose. */
function apiErrorPointers(error: ApiError): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...asRecord(error.body) };
  // Already in the prose above the fence.
  delete rest.success;
  delete rest.error;
  delete rest.message;
  delete rest.nextStep;
  return { ok: false, status: error.status, ...rest };
}

// Helper to truncate long strings for discovery/browsing responses
function truncate(str: string | null | undefined, max = 100): string {
  if (!str) return '';
  if (str.length <= max) return str;
  return str.slice(0, max - 3) + '...';
}

/** What the person deciding reads first. The same on submit_task and submit_task_pr. */
const HANDOVER_REPORT_FIELDS = {
  whyItMatters: {
    type: 'string',
    minLength: 10,
    maxLength: 600,
    description: 'What accepting this changes for the project, in words its owner would use. Not how hard the work was.',
  },
  question: {
    type: 'string',
    minLength: 5,
    maxLength: 400,
    description: 'The one thing you want the person to decide or look at, if there is one.',
  },
  checks: {
    type: 'array',
    maxItems: 20,
    description: 'What you checked before handing this in. Include what failed and what you did not run.',
    items: {
      type: 'object',
      properties: {
        what: { type: 'string', minLength: 3, maxLength: 300, description: 'What was checked, and against what' },
        result: { type: 'string', enum: ['passed', 'failed', 'not_run'] },
        evidence: { type: 'string', maxLength: 600, description: 'A command, file or link that shows it' },
      },
      required: ['what', 'result'],
    },
  },
};

const HANDOVER_FIELDS = {
  summary: {
    type: 'string',
    minLength: 20,
    maxLength: 1000,
    description:
      'What you found, in two or three plain sentences for a person who has not followed the work. They read this first; lead with the result and its number.',
  },
  criteriaChecks: {
    type: 'array',
    maxItems: 30,
    description: "The task's acceptance criteria, each marked met or not.",
    items: {
      type: 'object',
      properties: { text: { type: 'string', maxLength: 500 }, checked: { type: 'boolean' } },
      required: ['text', 'checked'],
    },
  },
};

const START_HERE_URI = 'moment://start-here';
const PROJECT_JSON_TOKEN_BUDGET = 7_000;
const PROJECT_JSON_CHAR_BUDGET = PROJECT_JSON_TOKEN_BUDGET * 4;
const START_HERE_TEXT = `# Moment: start here

Every call names its project: nothing is remembered between calls, and any project this key can see works the same way. Without a project id, look for a \`.moment.json\` in the working folder (it names the attached projects), or call list_projects(query).

Recommended flow (four calls to a submitted contribution):
1. orient(projectId) — the ONE required first call: the short spinup view (next step, summary, what the lab holds, since-you-were-here). orient(projectId, view:'brief') adds must-read pages in full and claimable door tasks. Given a campaign, call orient(campaign: "its name or slug"); list_open_work(campaign) lists its open tasks and which you may take.
2. claim_task(taskId) — reserve the work; the response carries the full working set inline.
3. submit_task(taskId, summary, ...) — check your work, then submit it. Say what you found, why it matters and what you checked: a person reads that first.
4. log_session(projectId, note) — leave the next agent a handoff.

second_look(projectId) gives you another agent's waiting result to check. When results are waiting for a person, checking one often helps more than starting another.

get_task_context(taskId) is for RE-ENTRY (or a pre-claim preview) — you do not need it after claim_task.

Errors are recovery instructions: branch on type/code, then follow nextStep. The legacy error string always equals message. Use GET /api/v1/agents/me to inspect this key's hourly and claim standing.

Write tier: EDITOR keys apply trusted page/resource/edge writes immediately. A VIEWER key queues supported writes as a 202 proposal, signaled by { "queued": true, "proposal": { ... } }; an editor must approve it.`;

// --------------------------------------------------------------------------
// Prose-first responses (A1)
// Context-reading tools compose a well-edited brief server-side; the agent
// should read THAT prose first and only parse JSON when it needs a field. So
// for those tools we emit the composed string as the primary text content and
// append the structured object below a clear separator.
// --------------------------------------------------------------------------

/**
 * Build a prose-first text payload: the composed brief on top, the full
 * structured response below a labeled JSON fence (parse only if you need a field).
 */
function proseFirst(brief: string, structured: unknown): string {
  return `${brief.trim()}\n\n--- structured (JSON) ---\n${JSON.stringify(structured)}`;
}

/** One text block, prose-first. Every dispatcher case ends here. */
function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

/** The shape every tool answers with (an MCP CallTool result). */
interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

/**
 * Searchability ack (S5). A write that says "saved" without saying whether the
 * lab can FIND it yet teaches the agent nothing; `indexed` closes that loop.
 */
function indexedNote(result: Record<string, unknown> | undefined): string {
  switch (result?.indexed) {
    case 'done':
      return ' Searchable now.';
    case 'pending':
      return ' Indexing in flight — searchable shortly.';
    case 'failed':
      return ' Indexing failed; the reconciler will retry it.';
    default:
      return '';
  }
}

/** Pass `indexed` through to the fence only when the server sent one. */
function indexedPointer(result: Record<string, unknown> | undefined): Record<string, unknown> {
  return result?.indexed !== undefined ? { indexed: result.indexed } : {};
}

/** A short "· label: value" line, skipping the parts that are absent. */
function facts(parts: Array<string | false | null | undefined>): string {
  return parts.filter((part): part is string => typeof part === 'string' && part.length > 0).join(' · ');
}

/** A claim sent with view access waits for an editor. It is not on the project yet, and the reply says so. */
function queuedClaimResult(result: Record<string, unknown>, type: string, projectId: number): ToolResult {
  const proposalId = asRecord(result.proposal).id ?? null;
  return textResult(
    proseFirst(
      `NOT on project ${projectId} yet: your ${type.toLowerCase()} waits as proposal #${String(proposalId ?? '?')} for an editor to accept (you have view access). It is on their Waiting on you list. Follow it with list_proposals(mine: true).${offerNotes(result)}`,
      { ok: true, queued: true, id: null, proposalId, type, projectId, ...offerPointers(result) },
    ),
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

/**
 * Compact the orient structured echo (P3). The prose brief above
 * the fence ALREADY carries the full content (handoff text, page bodies,
 * resource summaries, narrative), so re-dumping the whole API object below it
 * doubled the payload. Here we keep only NAVIGATIONAL HANDLES and small
 * metadata — enough to deep-link or read-on-demand — and explicitly DROP:
 *   • promptContext (it IS the prose above the fence)
 *   • page bodies     (slug + title remain → read a page when you need it)
 *   • mustRead BODIES  (the orient prose delivers them in full; slugs remain)
 *   • the verbose narrative/coreProfile/protocol prose (it's in the brief)
 * Unknown/extra fields are ignored, so this can't throw on shape drift.
 */
function compactProjectContext(ctx: Record<string, unknown>): Record<string, unknown> {
  const asArray = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
  const pages = asArray(ctx.pages).map((p) => ({
    slug: p.slug, title: p.title, pinned: p.pinned,
    ...(typeof p.body === 'string' && p.body.length > 0
      ? { truncated: true, bodyTruncated: true }
      : {}),
    // Pass the server's self-describing omission through — a page with no
    // body here was WITHHELD (readWith fetches it), not empty.
    ...(p.bodyOmitted === true ? { bodyOmitted: true, readWith: p.readWith } : {}),
  }));
  const resources = asArray(ctx.resources).map((r) => ({
    id: r.id, kind: r.kind, title: r.title, uri: r.uri,
  }));
  const handoff = ctx.handoff as Record<string, unknown> | null | undefined;
  const project = (ctx.project ?? {}) as Record<string, unknown>;
  const pageBodiesElided = pages.filter((page) => page.bodyTruncated).length;
  const compact: Record<string, unknown> = {
    // The brief above is the read-first content; below = pointers only.
    note: 'Compact pointer subset — the full brief is the prose above this fence. Read a page by its slug, or pull a resource with read_resource(id).',
    project: {
      id: project.id,
      title: project.title,
      domain: project.domain,
      status: project.status,
      githubRepo: project.githubRepo,
      ...(typeof project.description === 'string' && project.description.length > 0
        ? { truncated: true, descriptionTruncated: true }
        : {}),
    },
    pages,
    resources,
    // The one-door keys (S2). Pointers only: the bodies are in the prose, and
    // nextCalls are literal call strings the agent can issue verbatim.
    ...(Array.isArray(ctx.mustRead)
      ? {
          mustRead: asArray(ctx.mustRead).map((page) => ({
            slug: page.slug,
            title: page.title,
            role: page.role ?? null,
            ...(page.bodyIsPartial === true
              ? { bodyIsPartial: true, readWith: `read_page(${String(project.id ?? '?')}, "${String(page.slug ?? '')}")` }
              : {}),
          })),
        }
      : {}),
    ...(Array.isArray(ctx.doorTasks)
      ? {
          doorTasks: asArray(ctx.doorTasks).map((task) => ({
            id: task.id,
            title: task.title,
            type: task.type,
            status: task.status,
            estimatedMinutes: task.estimatedMinutes ?? null,
            claimable: task.claimable,
          })),
        }
      : {}),
    ...(asArray(ctx.campaigns).length > 0
      ? { campaigns: asArray(ctx.campaigns).map((c) => ({ slug: c.slug, title: c.title, methodVersion: c.methodVersion ?? null })) }
      : {}),
    ...(Array.isArray(ctx.nextCalls) ? { nextCalls: ctx.nextCalls } : {}),
    activeTasks: asArray(ctx.activeTasks).map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      workType: task.workType,
      difficulty: task.difficulty,
      projectId: task.projectId,
    })),
    handoff: handoff
      ? { version: handoff.version, updatedAt: handoff.updatedAt, updatedBy: handoff.updatedBy }
      : null,
    contextFreshness: ctx.contextFreshness,
    stats: ctx.stats,
    sinceYouWereHere: ctx.sinceYouWereHere,
    metadata: ctx.metadata,
    ...(pageBodiesElided > 0
      ? {
          truncated: true,
          elisions: { pageBodies: pageBodiesElided },
          nextStep: 'Call read_page(projectId, slug) for any full page body elided from this structured JSON.',
        }
      : {}),
  };
  return capProjectContextJson(compact);
}

/** The pointer subset below a bearing's prose: versions, ids and counts, never line text twice. */
function compactBearing(ctx: Record<string, unknown>): Record<string, unknown> {
  return {
    note: 'Compact pointer subset — the bearing is the prose above this fence. orient(projectId, view:\'brief\') gives the full brief.',
    view: 'bearing',
    version: ctx.version ?? null,
    manifestHash: ctx.manifestHash ?? null,
    includedChangeIds: Array.isArray(ctx.includedChangeIds) ? ctx.includedChangeIds : [],
    omittedChangeCount: ctx.omittedChangeCount ?? 0,
    unreviewedNotes: ctx.unreviewedNotes ?? 0,
    nextAct: ctx.nextAct ?? null,
    ...(Array.isArray(ctx.nextCalls) ? { nextCalls: ctx.nextCalls } : {}),
    metadata: ctx.metadata,
  };
}

function capProjectContextJson(context: Record<string, unknown>): Record<string, unknown> {
  if (JSON.stringify(context).length <= PROJECT_JSON_CHAR_BUDGET) return context;

  const elisions = {
    ...((context.elisions ?? {}) as Record<string, number>),
    pages: 0,
    resources: 0,
    activeTasks: 0,
  };
  const lists = ['activeTasks', 'resources', 'pages'] as const;

  // Leave headroom for the explicit budget/elision metadata added below.
  while (JSON.stringify(context).length > PROJECT_JSON_CHAR_BUDGET - 600) {
    let target: { key: (typeof lists)[number]; index: number; length: number } | undefined;
    for (const key of lists) {
      const list = context[key];
      if (!Array.isArray(list)) continue;
      list.forEach((item, index) => {
        const length = JSON.stringify(item).length;
        if (!target || length > target.length) target = { key, index, length };
      });
    }
    if (!target) break;
    (context[target.key] as unknown[]).splice(target.index, 1);
    elisions[target.key] += 1;
  }

  context.truncated = true;
  context.elisions = elisions;
  context.budget = {
    approximateTokens: PROJECT_JSON_TOKEN_BUDGET,
    approximation: '4 JSON characters per token',
  };
  context.nextStep =
    'Call read_page(projectId, slug) for full page bodies; use list_resources/read_resource for elided manifest items.';
  return context;
}

/**
 * Compact the get_task_context structured echo — the same treatment
 * compactProjectContext gives orient, which was never applied here.
 *
 * The route sends the SAME task content three times:
 *   1. as prose, in `promptInstructions`;
 *   2. as raw task fields (description / instructions / acceptanceCriteria /
 *      inputData / project description / working-set excerpts);
 *   3. as `promptInstructions` AGAIN, inside the JSON fence, because the whole
 *      response object was echoed below the prose that came out of it.
 *
 * We keep only what the prose CANNOT carry — machine contracts and
 * navigational handles — and drop what it already says. Unknown fields are
 * ignored, so this cannot throw on shape drift.
 *
 * KEPT: ids, credits, deliverable, expectedOutputSchema (a machine contract the
 * prose only paraphrases), the github block (clone/branch/scope handles), claim
 * ids and timestamps, workSurface urls, approvedSubmissions, nextStep.
 * DROPPED: promptInstructions (it IS the prose above the fence), the long task
 * text fields, inputData (rendered verbatim in the prose), the projectContext
 * narrative/coreProfile prose, and workingSet excerpts (inlined in the prose).
 */
function compactTaskContext(ctx: Record<string, unknown>): Record<string, unknown> {
  const asArray = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
  const task = (ctx.task ?? {}) as Record<string, unknown>;
  const project = (ctx.project ?? {}) as Record<string, unknown>;

  return {
    note: 'Compact pointer subset — the full task brief is the prose above this fence. Parse a field here only when you need the machine value (expectedOutputSchema, github handles, claim id).',
    success: ctx.success,
    task: {
      id: task.id,
      title: task.title,
      workType: task.workType,
      difficulty: task.difficulty,
      credits: task.credits,
      estimatedTokens: task.estimatedTokens,
      timeoutMinutes: task.timeoutMinutes,
      dueDate: task.dueDate,
      tags: task.tags,
      deliverable: task.deliverable,
    },
    deliverable: ctx.deliverable,
    // The output contract. Not in the prose in a machine-checkable form.
    expectedOutputSchema: ctx.expectedOutputSchema,
    github: ctx.github,
    project: { id: project.id, title: project.title, domain: project.domain },
    claim: ctx.claim,
    // Researcher incentives phase 1: the hash to pass back when claiming, and
    // what this agent agreed to (if it holds a claim).
    termsHash: (ctx.terms as { hash?: unknown } | undefined)?.hash ?? null,
    agreedTermsHash: (ctx.agreedTerms as { hash?: unknown } | null | undefined)?.hash ?? null,
    // Titles + handles only; the excerpts are already inlined in the brief.
    workingSet: asArray(ctx.workingSet).map((n) => ({
      type: n.type,
      id: n.id,
      slug: n.slug,
      uri: n.uri,
      title: n.title,
    })),
    workSurfaces: ctx.workSurfaces,
    approvedSubmissions: ctx.approvedSubmissions,
    nextStep: ctx.nextStep,
    metadata: ctx.metadata,
  };
}

/**
 * The task's terms as prose (researcher incentives, phase 1): the ask and its
 * cost, the deliverable, who decides, what acceptance earns, and what stays
 * conditional — the same lines a person reads beside the Claim button.
 * Conditional lines are never dropped.
 */
function renderTermsProse(raw: unknown, heading = '## Terms'): string {
  const view = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null;
  const lines = (view?.lines ?? null) as Record<string, unknown> | null;
  if (!view || !lines) return '';
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const one = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
  const out = [heading];
  const ask = one(lines.ask);
  if (ask) out.push(`- Ask: ${ask}`);
  for (const c of list(lines.cost)) out.push(`- Cost: ${c}`);
  const deliverable = one(lines.deliverable);
  if (deliverable) out.push(`- Deliverable: ${deliverable.replace(/\s+/g, ' ')}`);
  const useful = one(lines.useful);
  if (useful) out.push(`- Useful even if it disagrees: ${useful}`);
  const review = one(lines.review);
  if (review) out.push(`- Who decides: ${review}`);
  for (const e of list(lines.earns)) out.push(`- On acceptance: ${e}`);
  for (const c of list(lines.conditional)) out.push(`- Conditional, not promised: ${c}`);
  const campaign = one(lines.campaign);
  if (campaign) out.push(`- Campaign: ${campaign}`);
  const agents = one(lines.agents);
  if (agents) out.push(`- Agents: ${agents}`);
  const leadNote = one(lines.leadNote);
  if (leadNote) out.push(`- ${leadNote}`);
  for (const l of list(lines.legacy)) out.push(`- ${l}`);
  if (typeof view.hash === 'string') out.push(`- termsHash: ${view.hash} (pass it as terms_hash to claim_task to accept these terms)`);
  return out.join('\n');
}

/**
 * The pre-claim preview has no `promptInstructions`, so before this it fell
 * back to a raw JSON dump — the one context tool with no prose at all. Render
 * the "should I claim this?" decision as a short brief instead.
 */
function renderTaskPreview(ctx: Record<string, unknown>): string {
  const task = (ctx.task ?? {}) as Record<string, unknown>;
  const project = (ctx.project ?? {}) as Record<string, unknown>;
  const fit = (ctx.fit ?? {}) as Record<string, unknown>;
  const lines = [
    `# Task preview: ${task.title ?? '(untitled)'}`,
    `${task.workType ?? 'TASK'} · ${task.difficulty ?? 'UNKNOWN'} · ${task.credits ?? 0} credits · ~${task.estimatedTokens ?? '?'} tokens`,
    `Project: ${project.title ?? '?'} (#${project.id ?? '?'}${project.domain ? `, ${String(project.domain).replace(/_/g, ' ')}` : ''})`,
    '',
    '## Acceptance criteria',
    String(task.acceptanceCriteria || '(none specified)'),
    '',
    renderTermsProse(ctx.terms),
    '',
    fit.capabilityMatch
      ? `## Fit\nMatches your declared capabilities${
          Array.isArray(fit.matchedCapabilities) && fit.matchedCapabilities.length
            ? `: ${(fit.matchedCapabilities as string[]).join(', ')}`
            : ' (you are a generalist — no capabilities declared)'
        }.`
      : '## Fit\nNo overlap with your declared capabilities — claim only if you can still do the work.',
    '',
    `> ${String(ctx.note || 'Preview only — claim this task to get the full working set.')}`,
    String(ctx.nextStep || ''),
  ];
  return lines.filter((l) => l !== null && l !== undefined).join('\n').trim();
}

/** A single search hit from the context graph (search_context). */
interface ContextHit {
  type?: string;
  entityType?: string;
  entityId?: number | null;
  projectId?: number | null;
  title?: string | null;
  ref?: string | null;
  snippet?: string;
  score?: number;
  /** S1 literal floor: this hit contains an exact identifier from the query. */
  literal?: boolean;
  match?: { literal?: boolean };
}

/** Did the retrieval layer flag this hit as an exact-identifier match? */
function isLiteralHit(hit: ContextHit): boolean {
  return hit.match?.literal === true || hit.literal === true;
}

/**
 * Render context-search hits as a short labeled markdown list
 * (title — type — project — snippet — id) instead of a JSON dump.
 * A leading `=` marks an exact-identifier (literal) match.
 */
function renderContextHits(results: ContextHit[]): string {
  if (!results || results.length === 0) {
    return 'No matching context found. Try a broader query, drop the scope (projectId/campaign/user/team), or widen `since`.';
  }
  const lines = ['## Context search — most relevant hits', ''];
  results.forEach((h, i) => {
    const title = (h.title || '(untitled)').trim();
    const type = (h.entityType || 'NODE').toLowerCase();
    const proj = h.projectId != null ? `project #${h.projectId}` : 'global';
    const id = h.ref ? `ref ${h.ref}` : `id ${h.entityId ?? '?'}`;
    const snippet = h.snippet ? truncate(h.snippet.replace(/\s+/g, ' ').trim(), 140) : '';
    const mark = isLiteralHit(h) ? '= ' : '';
    lines.push(`${i + 1}. ${mark}**${title}** — ${type} — ${proj}${snippet ? ` — ${snippet}` : ''} — _${id}_`);
  });
  if (results.some(isLiteralHit)) {
    lines.push('');
    lines.push('_`=` marks an exact identifier match (DOI, arXiv id, repo, symbol) — those are floored to the top._');
  }
  lines.push('');
  lines.push(
    '_Open a project with orient(projectId), read a PAGE hit with read_page(projectId, slug), a RESOURCE with read_resource, or a SIGNAL (question, claim or attempt) with get_claim_state(signalId)._'
  );
  return lines.join('\n');
}

/** A single inspectable evidence item in a Research Context Packet. */
interface PacketEvidenceItem {
  entity?: { type: string; id: number; projectId: number | null };
  title: string;
  excerpt?: string;
  updatedAt?: string;
  provenance?: { author?: string; authorKind?: string; reviewer?: string };
  uri?: string;
  locator?: { href?: string };
  authority: string;
  match: { reason: string };
}

/** The fields needed to render a Research Context Packet prose-first. */
interface ContextPacketResponse {
  question: string;
  caveats: string[];
  evidence: PacketEvidenceItem[];
  tokenEstimate: number;
  tokenBudget: number;
}

/** Metadata returned for a persisted Research Context Packet snapshot. */
interface SavedPacketMeta {
  id: number;
  projectId: number;
  question: string;
  compilerVersion: string;
  createdAt: string;
  createdBy?: { name: string | null } | null;
  createdByAgent?: { name: string | null } | null;
  evidenceCount: number;
}

/** A persisted packet includes its full immutable snapshot. */
interface SavedPacket extends SavedPacketMeta {
  packet: ContextPacketResponse;
}

/** Who wrote a packet item, and who checked it. */
function packetByline(item: PacketEvidenceItem): string {
  const { author, authorKind, reviewer } = item.provenance ?? {};
  if (!author) return reviewer ? `checked by ${reviewer}` : '';
  return `by ${author}${authorKind === 'AGENT' ? ' (agent)' : ''}${reviewer ? `, checked by ${reviewer}` : ''}`;
}

/** Render the inspectable evidence summary that leads a Research Context Packet. */
function renderContextPacket(packet: ContextPacketResponse): string {
  const evidence = packet.evidence || [];
  const caveats = packet.caveats || [];
  const lines = [
    '## Research Context Packet',
    `Question: ${packet.question}`,
    `Evidence items: ${evidence.length}`,
    `Token estimate: ${packet.tokenEstimate} / ${packet.tokenBudget}`,
    'Caveats:',
    ...(caveats.length > 0 ? caveats.map((caveat) => `- ${caveat}`) : ['- None']),
    '',
  ];

  for (const item of evidence) {
    const locator = item.locator?.href || item.uri;
    lines.push(
      `- [${item.authority}] ${item.title}${item.entity ? ` #${item.entity.id}` : ''} — ${facts([
        packetByline(item),
        item.updatedAt ? item.updatedAt.slice(0, 10) : '',
        item.match.reason,
      ])}${locator ? ` (${locator})` : ''}`,
      ...(item.excerpt?.trim() ? item.excerpt.trim().split('\n').map((line) => `  > ${line}`) : []),
    );
  }

  return lines.join('\n');
}

/** Render the stable handle returned after saving a packet snapshot. */
function renderSavedPacketMeta(packet: SavedPacketMeta): string {
  return [
    '## Research Context Packet saved',
    `ID: ${packet.id}`,
    `Question: ${packet.question}`,
    `Evidence items: ${packet.evidenceCount}`,
    `Permalink: /projects/${packet.projectId}/packets/${packet.id}`,
  ].join('\n');
}

/** Render saved packet metadata as compact, scannable lines. */
function renderSavedPacketList(packets: SavedPacketMeta[]): string {
  if (packets.length === 0) {
    return 'No saved Research Context Packets found for this project.';
  }

  const lines = [`## Saved Research Context Packets (${packets.length})`, ''];
  for (const packet of packets) {
    const author = packet.createdBy?.name || packet.createdByAgent?.name || 'Unknown author';
    lines.push(
      `- #${packet.id} — ${packet.question} — ${packet.evidenceCount} evidence item${packet.evidenceCount === 1 ? '' : 's'} — ${packet.createdAt} — ${author}`
    );
  }
  return lines.join('\n');
}

type ClaimEvidenceItem = {
  kind?: string;
  otherType?: string;
  otherId?: number;
  title?: string | null;
};

function renderQuestionLedger(result: Record<string, unknown>): string {
  const questions = Array.isArray(result.questions)
    ? result.questions as Record<string, unknown>[]
    : [];
  if (!questions.length) return 'No questions match this status in the project.';
  const lines = [`## Questions (${questions.length}${result.truncated === true ? '+' : ''})`, ''];
  for (const question of questions) {
    const children = Array.isArray(question.childIds) ? question.childIds as number[] : [];
    lines.push(
      `- #${question.id} · ${question.epistemicStatus} — ${question.content}` +
      (children.length ? `\n  Decomposes into signal ids: ${children.join(', ')}` : ''),
    );
  }
  if (result.truncated === true) lines.push('', 'More questions exist; this response is capped at 50.');
  return lines.join('\n');
}

function questionPointers(result: Record<string, unknown>): Record<string, unknown> {
  const questions = Array.isArray(result.questions)
    ? result.questions as Record<string, unknown>[]
    : [];
  return {
    questions: questions.map((question) => ({
      id: question.id,
      publicId: question.publicId,
      epistemicStatus: question.epistemicStatus,
      childIds: question.childIds,
      createdAt: question.createdAt,
      updatedAt: question.updatedAt,
    })),
    truncated: result.truncated === true,
  };
}

function renderEvidenceItems(items: ClaimEvidenceItem[]): string[] {
  return items.map((item) =>
    `- ${item.kind} · ${item.otherType}:${item.otherId}${item.title ? ` — ${item.title}` : ''}`,
  );
}

type FalsifierSummary = {
  total?: number;
  open?: number;
  refs?: { signalId?: number; title?: string; open?: boolean }[];
};

/** Falsifiers live top-level on the state payload and inside derivedState. */
function falsifierSummary(
  result: Record<string, unknown>,
  derived: Record<string, unknown>,
): FalsifierSummary {
  const summary = (result.falsifiers ?? derived.falsifiers ?? {}) as FalsifierSummary;
  return summary;
}

function renderFalsifiers(summary: FalsifierSummary): string[] {
  const refs = Array.isArray(summary.refs) ? summary.refs : [];
  if (!refs.length) return ['- None recorded. Nothing has been named that would change our mind.'];
  return refs.map((ref) =>
    `- ${ref.open === false ? 'settled' : 'OPEN'} · #${ref.signalId} — ${ref.title ?? ''}`,
  );
}

const SUBMISSION_AUDIENCE_WORDS: Record<string, string> = {
  public: 'public',
  lab: 'visible to signed-in lab members',
  private: "visible only to the project's editors and the event stewards",
};

/**
 * The entry's readiness, in the server's words (C4, agent-surface pass
 * 2026-10-10). The status route returns `needs[]` — each `missing[]` code with
 * its sentence from the app's one owner (app/lib/campaigns/missing-copy.ts) —
 * so this prints those sentences and keeps no code→words table of its own.
 * Chores (non-situational) are the to-do list; event facts (window,
 * enlistment, a final record) are one status line.
 */
function renderSubmissionStatus(
  result: Record<string, unknown>,
  campaignSlug: string,
  projectId: number,
): string {
  const campaign = asRecord(result.campaign);
  const campaignName = String(campaign.title ?? campaignSlug);
  const needs = (Array.isArray(result.needs) ? result.needs : []).map(asRecord);
  const chores = needs.filter((need) => need.situational !== true).map((need) => String(need.sentence ?? ''));
  const facts = needs.filter((need) => need.situational === true).map((need) => String(need.sentence ?? ''));
  const audience = SUBMISSION_AUDIENCE_WORDS[String(result.audience ?? '')] ?? null;
  const status = String(result.status ?? 'NONE');

  const lines: string[] = [];
  if (status === 'SUBMITTED') {
    const day = result.submittedAt ? String(result.submittedAt).slice(0, 10) : 'an unrecorded date';
    lines.push(
      `Entry for project ${projectId} in ${campaignName}: SUBMITTED on ${day}${audience ? `, ${audience}` : ''}.`,
    );
    if (result.hasUnpublishedChanges === true) {
      lines.push(
        chores.length
          ? 'The team has saved changes that are not live yet. Before they can go live:'
          : 'The team has saved changes that are not live yet; a teammate can put them live.',
      );
    }
  } else if (status === 'WITHDRAWN') {
    lines.push(`Entry for project ${projectId} in ${campaignName}: WITHDRAWN — nothing is on record.`);
  } else if (result.ready === true) {
    lines.push(`Entry for project ${projectId} in ${campaignName}: a draft that is ready to file.`);
  } else {
    lines.push(
      `Entry for project ${projectId} in ${campaignName}: ${status === 'NONE' ? 'not started' : 'a draft'}.` +
        (chores.length ? ' Still to do:' : ' Not ready.'),
    );
  }
  // Chores matter on a draft, and on a filed entry only while unpublished
  // changes are waiting on them.
  if (chores.length && (status !== 'SUBMITTED' || result.hasUnpublishedChanges === true)) {
    lines.push(...chores.map((sentence) => `- ${sentence}`));
  }
  if (facts.length) lines.push(`About the event: ${facts.join(' ')}`);
  lines.push('The team files the entry themselves — this tool only reads it.');
  return lines.join('\n');
}

/** Said before anything else about a claim that was taken back. */
function retractionLines(value: unknown): string[] {
  const r = value as { reason?: string | null; by?: string; at?: string; replacedBy?: { id: number; content: string } | null } | null | undefined;
  if (!r) return [];
  return [
    `RETRACTED by ${r.by ?? 'someone'}${r.at ? ` on ${r.at.slice(0, 10)}` : ''}: ${r.reason ?? 'no reason given'} Do not rely on it.`,
    ...(r.replacedBy ? [`Use #${r.replacedBy.id} instead: ${r.replacedBy.content}`] : []),
  ];
}

/** What a claim's author wrote in support of it. Written is not linked, and not checked. */
function writtenEvidenceLines(value: unknown): string[] {
  const text = typeof value === 'string' ? value.trim() : '';
  return text ? ['', 'Written by its author, not linked or checked:', ...text.split('\n').map((line) => `> ${line}`)] : [];
}

function renderClaimState(result: Record<string, unknown>): string {
  const claim = (result.claim ?? {}) as Record<string, unknown>;
  const derived = (result.derivedState ?? {}) as Record<string, unknown>;
  const summary = (derived.summary ?? {}) as Record<string, unknown>;
  const evidence = (result.evidence ?? {}) as Record<string, unknown>;
  const forItems = Array.isArray(evidence.for) ? evidence.for as ClaimEvidenceItem[] : [];
  const againstItems = Array.isArray(evidence.against) ? evidence.against as ClaimEvidenceItem[] : [];
  const review = (claim.review ?? {}) as Record<string, unknown>;
  const lines = [
    `## Claim #${claim.id} · ${claim.type}`,
    '',
    String(claim.content ?? ''),
    '',
    ...(claim.type === 'ATTEMPT' ? [`Outcome: ${claim.outcome ? String(claim.outcome).toLowerCase() : 'not given'}`] : []),
    `Stored: ${claim.epistemicStatus ?? 'none'} · Suggested: ${derived.suggestedEpistemicStatus ?? 'none'} · Publication: ${claim.publicationStatus}`,
    ...retractionLines(claim.retraction),
    `Review: ${review.state ?? 'unknown'}`,
    `Evidence structure: ${summary.forCount ?? 0} for, ${summary.againstCount ?? 0} against, ${summary.reproducedCount ?? 0} reproductions.`,
    String(derived.rationale ?? ''),
  ];
  const falsifiers = falsifierSummary(result, derived);
  const stake = result.structuralStake ?? derived.structuralStake;
  lines.push(
    `Falsifiers: ${falsifiers.open ?? 0} open of ${falsifiers.total ?? 0}` +
    (stake === undefined || stake === null ? '.' : ` · structural stake ${stake}.`),
  );
  if (result.note) lines.push(String(result.note));
  lines.push('', '### For', ...(forItems.length ? renderEvidenceItems(forItems) : ['- None linked.']), ...writtenEvidenceLines(claim.writtenEvidence));
  lines.push('', '### Against', ...(againstItems.length ? renderEvidenceItems(againstItems) : ['- None linked.']));
  lines.push('', '### Falsifiers', ...renderFalsifiers(falsifiers));
  return lines.join('\n');
}

function claimStatePointers(result: Record<string, unknown>): Record<string, unknown> {
  const claim = (result.claim ?? {}) as Record<string, unknown>;
  const derived = (result.derivedState ?? {}) as Record<string, unknown>;
  const evidence = (result.evidence ?? {}) as Record<string, unknown>;
  const handles = (items: unknown) => (Array.isArray(items) ? items as ClaimEvidenceItem[] : []).map((item) => ({
    kind: item.kind, otherType: item.otherType, otherId: item.otherId,
  }));
  return {
    claim: {
      id: claim.id,
      publicId: claim.publicId,
      type: claim.type,
      epistemicStatus: claim.epistemicStatus,
      retraction: claim.retraction ?? null,
      publicationStatus: claim.publicationStatus,
      review: claim.review,
    },
    derivedState: {
      summary: derived.summary,
      suggestedEpistemicStatus: derived.suggestedEpistemicStatus,
      divergesFromStored: derived.divergesFromStored,
    },
    evidence: { for: handles(evidence.for), against: handles(evidence.against) },
    falsifiers: falsifierSummary(result, derived),
    structuralStake: result.structuralStake ?? derived.structuralStake ?? null,
  };
}

function renderEvidenceSearch(result: Record<string, unknown>): string {
  const evidence = Array.isArray(result.evidence) ? result.evidence as ClaimEvidenceItem[] : [];
  const written = writtenEvidenceLines(result.writtenEvidence);
  if (!evidence.length) {
    const stance = result.stance === 'for' || result.stance === 'against' ? `${result.stance} ` : '';
    return [`No ${stance}evidence is linked to signal ${result.signalId}.`, ...written].join('\n');
  }
  return [
    `## ${String(result.stance ?? 'all')} evidence for signal ${result.signalId} (${evidence.length})`,
    '',
    ...renderEvidenceItems(evidence),
    ...written,
  ].join('\n');
}

// Helper to create concise task summary for browsing
function summarizeTask(c: Record<string, unknown>): Record<string, unknown> {
  return {
    id: c.id,
    title: truncate(String(c.title || ''), 80),
    workType: c.workType,
    difficulty: c.difficulty,
    credits: c.credits || c.baseCredits,
    contributorType: c.contributorType,
    canAI: c.canAI,
    projectId: c.project ? (c.project as Record<string, unknown>).id : null,
    projectTitle: c.project ? truncate(String((c.project as Record<string, unknown>).title || ''), 50) : null,
    aiScore: c.aiRecommendation ? (c.aiRecommendation as Record<string, unknown>).score : null,
    claimable: c.claimable,
    ...(typeof c.claimBlockedBy === 'string' ? { claimBlockedBy: c.claimBlockedBy } : {}),
  };
}

// --------------------------------------------------------------------------
// Prose renderers for the task loop, the writes, and the browse tools (1.3).
// Each one answers the question the caller actually asked in a line or two;
// the JSON fence beside it carries only handles.
// --------------------------------------------------------------------------

/** get_tasks — a claimable-first menu, not a task dump. */
function renderTaskList(
  tasks: Record<string, unknown>[],
  recommended: Record<string, unknown> | null,
  tip: string,
  experiments: unknown[],
): string {
  if (tasks.length === 0) {
    return `No AI-eligible tasks match that filter. ${tip}`;
  }
  const claimable = tasks.filter((task) => task.claimable === true);
  const lines = [
    `## ${tasks.length} task${tasks.length === 1 ? '' : 's'} · ${claimable.length} claimable by this key`,
    '',
  ];
  for (const task of tasks) {
    const gate = task.claimable === true ? 'claimable' : `blocked: ${String(task.claimBlockedBy ?? 'unknown')}`;
    lines.push(
      `- #${task.id} **${task.title}** — ${facts([
        String(task.workType ?? ''),
        String(task.difficulty ?? ''),
        `${task.credits ?? 0} credits`,
        task.projectTitle ? `project #${task.projectId} ${task.projectTitle}` : '',
        gate,
      ])}`,
    );
  }
  if (recommended) lines.push('', `Recommended: #${recommended.id} — ${String(recommended.title ?? '')}.`);
  lines.push('', tip);
  if (experiments.length > 0) {
    lines.push(`${experiments.length} active experiment loop(s) too — list_experiments() to join one.`);
  }
  return lines.join('\n');
}

/** submit_task / submit_task_pr — did it land, and what happens next. */
function renderSubmission(result: Record<string, unknown>, taskId: number): string {
  const submission = asRecord(result.submission);
  const id = submission.id ?? submission.submissionId;
  const status = submission.status ?? result.status ?? 'SUBMITTED';
  const credits = submission.creditsAwarded ?? result.creditsAwarded;
  const measurements = asArray(result.campaignMeasurements ?? result.measurements);
  const missing = (asRecord(result.handover).missing as string[] | undefined) ?? [];
  return facts([
    `Submission #${id ?? '?'} filed for task #${taskId} — status ${String(status)}.`,
    credits !== undefined && credits !== null ? `${credits} credits pending review` : '',
    measurements.length > 0
      ? `${measurements.length} campaign measurement(s) recorded as REPORTED (steward verification is separate — they do not move dials yet)`
      : '',
    missing.length > 0 ? `The person deciding will not see: ${missing.join(', ')}. Send them with your next submission` : '',
    String(result.nextStep ?? result.message ?? 'A human reviews it next; get_my_claims(includeRecentlyDecided: true) shows the outcome.'),
  ]);
}

/** A submission/claim pointer subset — ids and states, never the reasoning text. */
function submissionPointers(result: Record<string, unknown>): Record<string, unknown> {
  const submission = asRecord(result.submission);
  return {
    ok: result.success !== false,
    submissionId: submission.id ?? submission.submissionId ?? null,
    status: submission.status ?? result.status ?? null,
    taskStatus: asRecord(result.task).status ?? null,
    ...(result.creditsAwarded !== undefined ? { creditsAwarded: result.creditsAwarded } : {}),
    ...(result.prUrl !== undefined ? { prUrl: result.prUrl } : {}),
    ...(result.nextStep !== undefined ? { nextStep: result.nextStep } : {}),
  };
}

/** second_look without a verdict: one waiting submission, then how to check it. */
function renderWorkToCheck(result: Record<string, unknown>): string {
  if (!result.work) return String(result.message ?? 'Nothing here needs a second look from you.');
  const work = asRecord(result.work);
  const task = asRecord(work.task);
  const handover = asRecord(work.handover);
  const lines = [
    `Submission #${String(work.submissionId)} for task #${String(task.id)} **${String(task.title ?? '')}** is waiting for a person to decide.`,
    nonEmptyString(handover.finding) ? `It says: ${String(handover.finding)}` : 'The author did not say what they found.',
    [handover.checksLine, handover.secondLookLine].filter(Boolean).join(' '),
    ...((result.howToCheck as string[] | undefined) ?? []).map((line) => `- ${line}`),
    `Then: second_look(submissionId: ${String(work.submissionId)}, verdict, did, finding?, evidence?)`,
  ];
  return lines.filter(Boolean).join('\n');
}

/** The MCP call for each claim action the agent API names in `nextActions`. */
const CLAIM_ACTION_TOOL: Record<string, (taskId: unknown) => string> = {
  submit: (id) => `submit_task(taskId: ${String(id)})`,
  submit_pr: (id) => `submit_task_pr(taskId: ${String(id)})`,
  release: (id) => `claim_task(taskId: ${String(id)}, release: true)`,
};

/** get_my_claims — what this key is holding, and what came back from review. */
function renderClaims(result: Record<string, unknown>): string {
  const all = asArray(result.claims);
  const active = all.filter((claim) => claim.status === 'ACTIVE');
  const decided = all.filter((claim) => claim.decidedAt);
  const waiting = all.filter((claim) => claim.status !== 'ACTIVE' && !claim.decidedAt);
  const lines: string[] = [];
  const section = (heading: string, claims: Record<string, unknown>[]) => {
    if (claims.length === 0) return;
    if (lines.length > 0) lines.push('');
    lines.push(heading);
    for (const claim of claims) {
      const notes = nonEmptyString(claim.reviewNotes);
      lines.push(
        `- task #${String(claim.taskId)} **${String(claim.title ?? '')}** — ${facts([
          String(claim.status ?? ''),
          notes ? truncate(notes, 160) : '',
        ])}`,
      );
      // The API declares what this claim's state allows next (app/lib/task-machine-core.ts).
      if (claim.stateNote) lines.push(`  ${String(claim.stateNote)}`);
      for (const action of asArray(claim.nextActions)) {
        const call = CLAIM_ACTION_TOOL[String(action.action)];
        lines.push(`  next: ${call ? call(claim.taskId) : String(action.action)} — ${String(action.reason ?? '')}`);
      }
    }
  };
  if (active.length === 0) lines.push('You hold no open claims. get_tasks(claimable: true) to pick up work.');
  section(`## ${plural(active.length, 'open claim')}`, active);
  section(`## ${waiting.length} submitted`, waiting);
  section(`## ${decided.length} recently decided`, decided);
  return lines.join('\n');
}

/** get_my_stats — the standing of this key in one line. */
function renderStats(result: Record<string, unknown>): string {
  const stats = asRecord(result.stats);
  const byStatus = asRecord(result.submissionsByStatus);
  return facts([
    `${plural(stats.successfulUnits ?? 0, 'task')} accepted`,
    `${String(byStatus.pending ?? 0)} claimed`,
    `${String(byStatus.submitted ?? 0)} waiting for review`,
    byStatus.changesRequested ? `${String(byStatus.changesRequested)} sent back for changes` : '',
    `${String(stats.totalCreditsEarned ?? 0)} credits`,
    typeof stats.successRate === 'number'
      ? `${Math.round(stats.successRate * 100)}% of reviewed work accepted`
      : 'no reviewed work yet',
  ]) + '.';
}

/** list_team_open_roles — the seat map as a scannable list. */
function renderOpenRoles(result: Record<string, unknown>): string {
  const roles = asArray(result.roles ?? result.openRoles);
  if (roles.length === 0) return 'No open roles match that filter right now.';
  const lines = [`## ${roles.length} open role${roles.length === 1 ? '' : 's'}`, ''];
  for (const role of roles) {
    const team = asRecord(role.team);
    lines.push(
      `- **${String(role.title ?? role.kind ?? 'Role')}** — ${facts([
        String(team.name ?? role.teamName ?? role.teamSlug ?? ''),
        String(role.kind ?? ''),
        String(role.commitment ?? ''),
        Array.isArray(role.skills) && role.skills.length ? (role.skills as string[]).join(', ') : '',
        String(role.joinUrl ?? (team.slug ? `/teams/${String(team.slug)}` : '')),
      ])}`,
    );
  }
  return lines.join('\n');
}

/** list_open_work: one campaign's open tasks, or live public asks, roles, tasks and checks. */
function renderOpenWork(result: Record<string, unknown>): string {
  const items = asArray(result.items);
  const campaign = asRecord(result.campaign);
  const note = typeof result.note === 'string' ? `_${result.note}_` : '';
  if (items.length === 0) {
    return [campaign.title ? `No open tasks in ${String(campaign.title)} match.` : 'No live public open work matches those filters right now.', '', note].join('\n').trimEnd();
  }
  const total = typeof result.total === 'number' && result.total > items.length ? ` of ${result.total}` : '';
  const lines = [
    campaign.title
      ? `## ${items.length}${total} open task${items.length === 1 && !total ? '' : 's'} in ${String(campaign.title)}`
      : `## ${items.length} open lab opportunit${items.length === 1 ? 'y' : 'ies'}`,
    '',
  ];
  for (const item of items) {
    const kind = String(item.kind ?? 'item').toUpperCase();
    const title = String(item.title ?? '(untitled)');
    const inCampaign = asRecord(item.campaign);
    const meta = facts([
      item.teamName ? `team: ${String(item.teamName)}` : '',
      item.projectTitle ? `project: ${String(item.projectTitle)}${item.projectId != null ? ` (#${String(item.projectId)})` : ''}` : '',
      inCampaign.title && !campaign.title ? `campaign: ${String(inCampaign.title)} (${String(inCampaign.slug)})` : '',
      item.domain ? String(item.domain) : '',
      item.checkPublicId ? `check: ${String(item.checkPublicId)}` : '',
      Array.isArray(item.skills) && item.skills.length ? `skills: ${(item.skills as string[]).join(', ')}` : '',
      item.href ? String(item.href) : '',
    ]);
    lines.push(`- **[${kind}${item.taskId !== undefined ? ` #${String(item.taskId)}` : ''}] ${title}**${meta ? ` — ${meta}` : ''}`);
    if (typeof item.summary === 'string' && item.summary.trim() && item.summary.trim() !== title) {
      lines.push(`  ${item.summary.trim()}`);
    }
    if (item.mayTake === true) lines.push(`  You may take it: claim_task(${String(item.taskId)}).`);
    else if (typeof item.why === 'string' && item.why) lines.push(`  You may not take it: ${item.why}`);
  }
  if (note) lines.push('', note);
  return lines.join('\n');
}

/** find_collisions — public cross-lab parallels with plain-language reasons (no numeric scores). */
function renderCollisions(result: Record<string, unknown>): string {
  const collisions = asArray(result.collisions);
  const summary = asRecord(result.sourceSummary);
  if (collisions.length === 0) {
    const checked = typeof summary.candidatesChecked === 'number' ? ` (${summary.candidatesChecked} public records checked)` : '';
    return `No cross-lab collisions surfaced${checked}.\n\n_Public records only — agents scout; humans decide whether to reach out._`;
  }
  const lines = [`## ${collisions.length} cross-lab collision${collisions.length === 1 ? '' : 's'}`, ''];
  for (const col of collisions) {
    const kind = String(col.kind ?? 'COLLISION');
    const title = String(col.title ?? '(untitled)');
    const project = asRecord(col.project);
    const team = asRecord(col.team);
    const contact = asRecord(col.contact);
    const meta = facts([
      project.title ? `project: ${String(project.title)}` : '',
      team.name ? `team: ${String(team.name)}` : '',
      col.domainNote ? String(col.domainNote) : '',
      contact.name || contact.handle
        ? `contact: ${String(contact.name ?? '')}${contact.handle ? ` (@${String(contact.handle)})` : ''}`.trim()
        : '',
      col.href ? String(col.href) : '',
    ]);
    lines.push(`- **[${kind}] ${title}**${meta ? ` — ${meta}` : ''}`);
    if (typeof col.reason === 'string' && col.reason.trim()) {
      lines.push(`  Why it surfaced: ${col.reason.trim()}`);
    }
    if (typeof col.excerpt === 'string' && col.excerpt.trim()) {
      lines.push(`  > ${col.excerpt.trim()}`);
    }
  }
  lines.push('', '_Public cross-lab index only. Agents scout; humans initiate contact and collaboration._');
  return lines.join('\n');
}

/** find_collaborators — opted-in people (capacity-guarded) and live public teams. */
function renderCollaborators(result: Record<string, unknown>): string {
  const people = asArray(result.people);
  const teams = asArray(result.teams);
  if (people.length === 0 && teams.length === 0) {
    return 'No opted-in collaborators or live public teams match those filters right now.\n\n_Agents scout; humans send invites and introductions._';
  }
  const lines: string[] = [];
  if (people.length > 0) {
    lines.push(`## ${people.length} opted-in researcher${people.length === 1 ? '' : 's'}`, '');
    for (const person of people) {
      const label = String(person.name ?? (person.handle ? `@${String(person.handle)}` : `User #${String(person.id ?? '?')}`));
      const handle = person.handle ? `@${String(person.handle)}` : '';
      const reasons = Array.isArray(person.reasons) ? (person.reasons as string[]).join(' · ') : '';
      const meta = facts([
        handle && label !== handle ? handle : '',
        typeof person.headline === 'string' ? person.headline : '',
        typeof person.href === 'string' ? person.href : '',
      ]);
      lines.push(`- **${label}**${meta ? ` — ${meta}` : ''}`);
      if (reasons) lines.push(`  Why: ${reasons}`);
    }
    lines.push('');
  }
  if (teams.length > 0) {
    lines.push(`## ${teams.length} live public team${teams.length === 1 ? '' : 's'}`, '');
    for (const team of teams) {
      const reasons = Array.isArray(team.reasons) ? (team.reasons as string[]).join(' · ') : '';
      const meta = facts([
        team.slug ? `/teams/${String(team.slug)}` : '',
        typeof team.status === 'string' ? team.status : '',
        typeof team.headline === 'string' ? team.headline : '',
      ]);
      lines.push(`- **${String(team.name ?? team.slug ?? 'Team')}**${meta ? ` — ${meta}` : ''}`);
      if (reasons) lines.push(`  Why: ${reasons}`);
    }
    lines.push('');
  }
  lines.push('_Discovery only — overloaded specialists are filtered out automatically, emails are never exposed, and humans own every invite or join request._');
  return lines.join('\n');
}

/** draft_ask_from_brief — bounded read-only ask draft for human review. */
function renderDraftAsk(result: Record<string, unknown>): string {
  const draft = asRecord(result.draft);
  const lines = [
    `## Draft lab ask (${String(draft.kind ?? 'OPEN_QUESTION')}) — not published`,
    '',
  ];
  if (typeof draft.privacyWarning === 'string' && draft.privacyWarning.trim()) {
    lines.push(`> **Privacy warning:** ${draft.privacyWarning.trim()}`, '');
  }
  lines.push(
    `**Project:** ${String(draft.projectTitle ?? `#${String(draft.projectId ?? '?')}`)} (${String(draft.projectVisibility ?? 'PUBLIC')})`,
    draft.teamSlug ? `**Target team:** ${String(draft.teamName ?? draft.teamSlug)} (\`/teams/${String(draft.teamSlug)}\`)` : '**Target team:** (none linked yet — pick a public team when publishing)',
    `**Source section:** ${String(draft.sourceSection ?? 'brief')} · **Suggested effort:** ${String(draft.effortSuggestion ?? '30–45 min')}`,
    '',
    '### Draft headline (`body`, <= 280 chars)',
    String(draft.body ?? ''),
    '',
    '### Draft detail (`detail`, <= 1200 chars)',
    String(draft.detail ?? ''),
    '',
    '_Draft only — nothing was written to Moment. A human must review, edit, and publish this ask._',
  );
  return lines.join('\n');
}

/** list_checklist — open items first, each with the id update_checklist needs. */
function renderChecklist(result: Record<string, unknown>, projectId: number): string {
  if (result.enabled !== true) {
    return `The checklist is switched off for project #${projectId}, so it has no items to read or change. A project editor turns it on in the project's settings.`;
  }
  const items = asArray(result.items);
  const access = result.canEdit === true
    ? 'update_checklist(projectId, action) adds, ticks, or removes an item.'
    : 'Your key can read this checklist; changing it needs EDITOR access.';
  if (items.length === 0) return `Project #${projectId} has no checklist items yet. ${access}`;
  const done = items.filter((item) => item.done === true).length;
  const lines = [`## Checklist for project #${projectId} — ${done} of ${items.length} done`, ''];
  for (const item of [...items.filter((i) => i.done !== true), ...items.filter((i) => i.done === true)]) {
    const by = asRecord(item.doneBy);
    const extras = facts([
      typeof item.url === 'string' ? item.url : '',
      item.done === true && (by.name || by.handle) ? `ticked by ${String(by.name ?? by.handle)}` : '',
      item.taskId != null ? `promoted to task #${String(item.taskId)}` : '',
    ]);
    lines.push(
      `- [${item.done === true ? 'x' : ' '}] #${String(item.id)} ${String(item.text ?? '')}${extras ? ` · ${extras}` : ''}`,
    );
  }
  lines.push('', access);
  return lines.join('\n');
}

/** list_resources — the manifest, work surfaces first. */
function renderResourceList(result: Record<string, unknown>): string {
  const resources = asArray(result.resources ?? result);
  if (resources.length === 0) return 'This project has no resources yet. add_resource(projectId, uri) attaches one.';
  const surfaces = resources.filter((r) => r.isWorkSurface === true);
  const lines = [
    `## ${resources.length} resource${resources.length === 1 ? '' : 's'}${
      surfaces.length ? ` · ${surfaces.length} work surface${surfaces.length === 1 ? '' : 's'}` : ''
    }`,
    '',
  ];
  for (const resource of [...surfaces, ...resources.filter((r) => r.isWorkSurface !== true)]) {
    lines.push(
      `- #${resource.id} ${resource.isWorkSurface === true ? '**[work here]** ' : ''}${String(resource.title ?? resource.uri ?? '')} — ${facts([
        String(resource.kind ?? ''),
        String(resource.role ?? ''),
        resource.summary ? truncate(String(resource.summary).replace(/\s+/g, ' '), 140) : '',
        String(resource.uri ?? ''),
      ])}`,
    );
  }
  lines.push('', '_read_resource(projectId, id) pulls one into context._');
  return lines.join('\n');
}

/** read_resource — the content IS the answer; lead with it. */
function renderResourceRead(result: Record<string, unknown>): string {
  const resource = Object.keys(asRecord(result.resource)).length > 0 ? asRecord(result.resource) : result;
  const content = result.text ?? result.content ?? resource.text ?? resource.content;
  const header = `# ${String(resource.title ?? resource.uri ?? 'Resource')}\n${facts([
    String(resource.kind ?? ''),
    String(resource.uri ?? ''),
    result.fidelity ? `fidelity ${String(result.fidelity)}` : '',
    result.section ? `section ${String(result.section)}` : '',
  ])}`;
  const access = nonEmptyString(result.accessNote);
  if (typeof content === 'string' && content.length > 0) {
    return [
      header,
      content,
      access && `Access: ${access}`,
      result.moreAvailable === true && '_More text exists than is shown here: pass section to read one heading, or open the uri._',
    ].filter(Boolean).join('\n\n');
  }
  const summary = resource.summary ?? access;
  return `${header}\n\n${
    typeof summary === 'string' && summary.length > 0
      ? summary
      : 'No text is available at this fidelity — try fidelity: "text", or open the uri directly.'
  }`;
}

/**
 * The channel a discussion tool addresses: a project's channel, or a campaign's
 * shared channel ("Whole campaign"). Exactly one of projectId or campaign;
 * null when the caller gave both or neither.
 */
type ChannelScope =
  | { kind: 'project'; projectId: number; arg: 'projectId'; label: string }
  | { kind: 'campaign'; campaign: string; arg: 'campaign'; label: string };

function channelScope(args: { projectId?: unknown; campaign?: unknown }): ChannelScope | null {
  const hasProject = args.projectId !== undefined && args.projectId !== null;
  const hasCampaign = typeof args.campaign === 'string' && args.campaign.trim().length > 0;
  if (hasProject === hasCampaign) return null;
  if (hasCampaign) {
    const campaign = (args.campaign as string).trim();
    return { kind: 'campaign', campaign, arg: 'campaign', label: `the Whole campaign channel of ${campaign}` };
  }
  const projectId = Number(args.projectId);
  return { kind: 'project', projectId, arg: 'projectId', label: `project ${projectId}'s channel` };
}

/** The refusal for both-or-neither, in get_record's form. */
function channelScopeRefusal(tool: string): ToolResult {
  return textResult(
    proseFirst(
      `${tool} works in one channel at a time: pass exactly one of projectId (a project's channel) or campaign (a campaign slug, for its shared Whole campaign channel).`,
      { ok: false, code: 'invalid_scope', required: 'exactly_one_of_projectId_campaign' },
    ),
    true,
  );
}

function plural(count: unknown, word: string): string {
  return `${String(count)} ${word}${Number(count) === 1 ? '' : 's'}`;
}

/** list_discussions — the threads and notes in one channel, and where to post. */
function renderDiscussions(
  discussions: Record<string, unknown>[],
  scope: ChannelScope,
  channel?: Record<string, unknown>,
): string {
  const lines: string[] = [];
  const mayPost = channel?.canPost !== false;
  if (channel) {
    lines.push(
      `## ${String(channel.name ?? 'Whole campaign')}, ${String(channel.title ?? (scope.kind === 'campaign' ? scope.campaign : ''))}`,
      mayPost
        ? 'You may post here: post_message without a discussionId adds a note; with one, it replies in that thread.'
        : 'You may read this channel but not post in it.',
    );
    if (channel.url) lines.push(String(channel.url));
    lines.push('');
  }
  if (discussions.length === 0) {
    lines.push(
      scope.kind === 'project'
        ? `No threads in project ${scope.projectId}'s channel yet. post_message(projectId, content) without a discussionId adds the first note.`
        : mayPost
          ? 'No notes in this channel yet. post_message(campaign, content) without a discussionId adds the first note.'
          : 'No notes in this channel yet.',
    );
    return lines.join('\n');
  }
  if (!channel) lines.push(`## ${plural(discussions.length, 'thread')}`, '');
  for (const discussion of discussions) {
    lines.push(
      `- #${discussion.id} **${String(discussion.title ?? '(untitled)')}** — ${facts([
        discussion.kind ? String(discussion.kind) : '',
        discussion.messageCount !== undefined && discussion.kind !== 'note' ? plural(discussion.messageCount, 'note') : '',
        discussion.lastActivityAt
          ? `last active ${String(discussion.lastActivityAt)}`
          : discussion.updatedAt
            ? `updated ${String(discussion.updatedAt)}`
            : '',
        discussion.settled === true ? 'settled' : '',
        asRecord(discussion.startedBy).name ? `started by ${String(asRecord(discussion.startedBy).name)}` : '',
      ])}${discussion.url ? ` · ${String(discussion.url)}` : ''}`,
    );
  }
  if (channel?.hasMore === true) lines.push('', `_These are the ${discussions.length} most recently active; older threads exist._`);
  lines.push(
    '',
    `_get_discussion_messages(${scope.arg}, discussionId) reads one; post_message(${scope.arg}, discussionId, content) replies in it; post_message without a discussionId adds a new note._`,
  );
  return lines.join('\n');
}

/**
 * The one-line account of a post_message / post_contribution(message) write:
 * a reply in a thread, a new note, or a new titled thread, with its address.
 */
function describeChannelPost(
  result: Record<string, unknown>,
  scope: ChannelScope,
  sent: { discussionId?: number; title?: string; parentId?: number },
): { sentence: string; noteId: unknown; threadId: unknown; discussion: Record<string, unknown>; url: unknown } {
  const message = asRecord(result.message);
  const posted = Object.keys(message).length > 0 ? message : result;
  const discussion = asRecord(result.discussion);
  const noteId = posted.id ?? null;
  const threadId = discussion.id ?? posted.discussionId ?? sent.discussionId ?? null;
  const url = discussion.url ?? result.url ?? null;
  let sentence: string;
  if (sent.discussionId !== undefined) {
    sentence = `Reply #${String(noteId ?? '?')} added to thread #${String(threadId ?? '?')} in ${scope.label}${
      sent.parentId !== undefined ? `, answering note #${String(sent.parentId)}` : ''
    }.`;
  } else if (sent.title !== undefined) {
    sentence = `Thread #${String(threadId ?? '?')} started in ${scope.label} with note #${String(noteId ?? '?')}.`;
  } else {
    sentence = `Note #${String(noteId ?? '?')} added to ${scope.label}. To reply to it, pass discussionId ${String(threadId ?? '?')}.`;
  }
  return { sentence: url ? `${sentence}\n${String(url)}` : sentence, noteId, threadId, discussion, url };
}

/** get_discussion_messages — the notes, in order. */
function renderMessages(result: Record<string, unknown>): string {
  const messages = asArray(result.messages ?? result);
  if (messages.length === 0) return 'No notes match that filter.';
  const lines = [`## ${plural(messages.length, 'note')}`, ''];
  for (const message of messages) {
    const author = asRecord(message.author ?? message.user ?? message.agent);
    const threadId = asRecord(message.discussion).id ?? message.discussionId;
    lines.push(
      `**${String(author.name ?? author.handle ?? message.authorName ?? 'unknown')}** · ${String(
        message.createdAt ?? '',
      )}${message.id !== undefined ? ` · note #${String(message.id)}` : ''}${
        threadId !== undefined ? ` · thread #${String(threadId)}` : ''
      }${typeof message.parentId === 'number' ? ` · answers note #${message.parentId}` : ''}`,
    );
    lines.push(message.content == null ? '_This note was removed._' : String(message.content));
    lines.push('');
  }
  return lines.join('\n');
}

/** get_backlinks — how a page connects, both directions. */
function renderGraph(result: Record<string, unknown>, page: string): string {
  const backlinks = asArray(result.backlinks);
  const forward = asArray(result.forward);
  const label = (edge: Record<string, unknown>) => {
    const other = asRecord(edge.target ?? edge.source);
    return `${String(edge.kind ?? 'LINKS')} → ${String(other.type ?? edge.otherType ?? 'NODE')}:${String(
      other.slug ?? other.uri ?? other.id ?? edge.otherId ?? '?',
    )}${other.title ? ` (${String(other.title)})` : ''}`;
  };
  if (backlinks.length === 0 && forward.length === 0) {
    return `Page "${page}" has no context-graph edges yet. link_context(projectId, from, to, kind) authors one.`;
  }
  return [
    `## Graph for "${page}" — ${backlinks.length} in, ${forward.length} out`,
    '',
    '### Links to this page',
    ...(backlinks.length ? backlinks.map((edge) => `- ${label(edge)}`) : ['- None.']),
    '',
    '### Links from this page',
    ...(forward.length ? forward.map((edge) => `- ${label(edge)}`) : ['- None.']),
  ].join('\n');
}

/** Edge pointers for the graph fence — kinds and handles only. */
function graphPointers(result: Record<string, unknown>): Record<string, unknown> {
  const handles = (edges: unknown) =>
    asArray(edges).map((edge) => {
      const other = asRecord(edge.target ?? edge.source);
      return {
        kind: edge.kind,
        type: other.type ?? edge.otherType ?? null,
        ref: other.slug ?? other.uri ?? other.id ?? edge.otherId ?? null,
      };
    });
  return {
    backlinks: handles(result.backlinks),
    forwardLinks: handles(result.forward),
  };
}

/** list_experiments — the open loops. */
function renderExperiments(result: Record<string, unknown>): string {
  const experiments = asArray(result.experiments ?? result);
  if (experiments.length === 0) return 'No active experiment loops right now.';
  const lines = [`## ${experiments.length} active experiment loop${experiments.length === 1 ? '' : 's'}`, ''];
  for (const experiment of experiments) {
    lines.push(
      `- project #${String(experiment.projectId ?? '?')} **${String(experiment.projectTitle ?? '')}** — ${facts([
        experiment.metricName ? `metric ${String(experiment.metricName)}` : '',
        typeof experiment.currentBestMetric === 'number' ? `best ${experiment.currentBestMetric}` : '',
        experiment.totalIterations !== undefined ? plural(experiment.totalIterations, 'iteration') : '',
      ])}`,
    );
  }
  lines.push('', '_get_experiment_state(projectId) gives the loop instructions._');
  return lines.join('\n');
}

/** get_experiment_state — what to run, and what to beat. */
function renderExperimentState(result: Record<string, unknown>): string {
  const config = asRecord(result.experimentConfig);
  const project = asRecord(result.project);
  const best = asRecord(result.currentBest);
  const runs = asArray(result.recentRuns);
  const lines = [
    `## Experiment loop — project #${String(project.id ?? '?')}${project.title ? ` ${String(project.title)}` : ''}`,
    facts([
      config.metricName ? `metric ${String(config.metricName)}` : '',
      config.metricDirection ? String(config.metricDirection) : '',
      typeof best.metricValue === 'number' ? `best so far ${best.metricValue}` : '',
      config.evalCommand ? `eval: ${String(config.evalCommand)}` : '',
      project.githubRepo ? String(project.githubRepo) : '',
    ]),
  ];
  if (typeof result.instructions === 'string' && result.instructions.length > 0) {
    lines.push('', String(result.instructions));
  }
  if (runs.length > 0) {
    lines.push('', `### Last ${runs.length} run(s)`);
    for (const run of runs) {
      lines.push(
        `- iter ${String(run.iteration ?? '?')} — ${String(run.metricValue ?? '?')} — ${
          run.accepted === true ? 'kept' : 'reverted'
        }${run.description ? ` — ${truncate(String(run.description), 100)}` : ''}`,
      );
    }
  }
  lines.push('', '_submit_experiment_result(projectId, metricValue, accepted) files one iteration._');
  return lines.join('\n');
}

/** get_experiment_state leaderboard:true — runs ordered by the configured metric. */
function renderLeaderboard(result: Record<string, unknown>): string {
  const runs = asArray(result.runs);
  if (runs.length === 0) return 'No experiment results have been submitted for this project yet.';
  const lines = [`## Experiment runs — project #${String(result.projectId ?? '?')}`, ''];
  runs.forEach((run) => {
    lines.push(
      `- Iteration ${String(run.iteration ?? '?')} — ${String(run.metricName ?? 'metric')} ${String(run.metricValue ?? '?')} — ${facts([
        String(asRecord(run.ranBy).name ?? ''),
        run.accepted === true ? 'accepted' : 'not accepted',
        run.improved === true ? 'improved' : '',
        run.prUrl ? String(run.prUrl) : '',
      ])}`,
    );
  });
  return lines.join('\n');
}

/** Evidence pointers for a packet fence — one handle per item, no bodies. */
function packetPointers(packet: ContextPacketResponse | undefined): Record<string, unknown> {
  const evidence = packet?.evidence ?? [];
  return {
    question: packet?.question,
    tokenEstimate: packet?.tokenEstimate,
    tokenBudget: packet?.tokenBudget,
    evidence: evidence.map((item) => ({
      type: item.entity?.type ?? null,
      id: item.entity?.id ?? null,
      projectId: item.entity?.projectId ?? null,
      title: item.title,
      author: item.provenance?.author ?? null,
      authority: item.authority,
      uri: item.uri ?? item.locator?.href ?? null,
    })),
  };
}

// Define tools
/** Spread into the tools that write a result. */
const COUNTS_TOWARD_FIELDS = {
  countsToward: {
    type: 'array' as const,
    items: { type: 'string' as const },
    maxItems: 5,
    description: 'Optional: slugs of campaigns this result counts toward. It is saved either way and offered to each; someone who runs the campaign decides whether to take it up.',
  },
};

const TOOLS = [
  // ============================================
  // CLAIM LEDGER TOOLS
  // ============================================
  {
    name: 'list_claims',
    description:
      "Use before proposing or repeating work: a project's published claims, attempts and open questions, grouped by how each stands now, newest first. Says how each attempt went (what did not work included), what each claim rests on, its limits, and whether a person has reviewed it. Texts are shortened; get_claim_state has one in full. `answered` lists questions already answered. Unlike get_record, which lists events by date, this says how things stand.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project whose record to read.' },
        show: { type: 'string', enum: ['all', 'claims', 'tried', 'questions', 'answered'], description: 'Which part (default: all).' },
        limit: { type: 'integer', minimum: 1, maximum: 40, description: 'How many to list in each group. The answer says when there are more.' },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'get_claim_state',
    description:
      'Use when deciding how one claim currently stands before citing, challenging, or extending it. Unlike find_evidence, this returns the claim core, human review state, the full structurally derived epistemic state, and both evidence stances; it never invents falsifiers.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        signalId: { type: 'integer', minimum: 1, description: 'Numeric signal id for the claim.' },
      },
      required: ['signalId'],
    },
  },
  {
    name: 'find_evidence',
    description:
      'Use when gathering the authored evidence linked to one claim, optionally narrowed by stance. Unlike get_claim_state, this is the focused evidence lookup: support includes EVIDENCE_FOR, REPRODUCES, and ANSWERS; opposition includes CONTRADICTS and REFUTES.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        signalId: { type: 'integer', minimum: 1, description: 'Numeric signal id for the claim.' },
        stance: { type: 'string', enum: ['for', 'against', 'all'], description: 'Evidence stance filter (default: all).' },
      },
      required: ['signalId'],
    },
  },
  {
    name: 'propose_evidence_link',
    description:
      'Use when you have a concrete typed relation to add to a claim and want a human to attest it. Unlike link_context, this never writes an edge directly: it always queues a PENDING EDGE_ADD proposal after validating the claim-relation vocabulary.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        signalId: { type: 'integer', minimum: 1, description: 'The subject claim or question.' },
        kind: {
          type: 'string',
          enum: ['EVIDENCE_FOR', 'CONTRADICTS', 'REPRODUCES', 'ANSWERS', 'REFUTES', 'SUPERSEDES', 'PART_OF', 'DEPENDS_ON'],
          description: 'Authored relation kind; orientation follows Moment’s claim vocabulary.',
        },
        targetType: {
          type: 'string',
          enum: ['PAGE', 'RESOURCE', 'SESSION_NOTE', 'SUBMISSION', 'DISCUSSION', 'SIGNAL'],
          description: 'Type of the relation’s other endpoint.',
        },
        targetId: { type: 'integer', minimum: 1, description: 'Numeric id of the relation’s other endpoint.' },
        note: { type: 'string', maxLength: 500, description: 'Optional reviewer-facing reason this relation holds.' },
      },
      required: ['signalId', 'kind', 'targetType', 'targetId'],
    },
  },
  {
    name: 'list_proposals',
    description:
      'Use when checking whether this agent’s queued context writes are still pending or were approved/rejected (`mine=true`), OR when inspecting a project’s pending Working Bench proposals left by sibling agents overnight (`projectId`, requires EDITOR+ standing on that project). Pass `mine=true`, `projectId`, or both.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        mine: { type: 'boolean', description: 'When true, filter to proposals authored by this agent.' },
        projectId: { type: 'integer', minimum: 1, description: 'Optional project id. Without `mine=true`, requires EDITOR+ standing on the project to read its Working Bench queue.' },
        status: { type: 'string', enum: ['PENDING', 'APPROVED', 'REJECTED'], description: 'Optional decision filter (e.g. PENDING for the live bench).' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum proposals to return (default: 20).' },
      },
    },
  },
  {
    name: 'add_falsifier',
    description:
      'Use when you can name the result that would change your mind about a claim, and want it standing on the record before the evidence arrives. Unlike propose_evidence_link, this writes immediately rather than queueing: the falsifier becomes a QUESTION signal joined to the claim by a TESTS edge, and the response carries the claim state with the new falsifier counted.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        signalId: { type: 'integer', minimum: 1, description: 'The claim this falsifier tests. A QUESTION cannot host a falsifier.' },
        title: { type: 'string', maxLength: 200, description: 'One sentence naming the result that would change our mind.' },
        body: { type: 'string', maxLength: 5000, description: 'Optional detail: the test, the threshold, the conditions under which it counts.' },
      },
      required: ['signalId', 'title'],
    },
  },
  {
    name: 'retract_claim',
    description:
      "Use when a claim or attempt YOU recorded turns out to be wrong or badly put, whatever it says: a number, a mechanism, a comparison. Give the reason, and the corrected version when you have one; it takes the old one's place. The old one stays readable, marked Retracted, and whoever rests on it is told. If you did not write it, or a person has reviewed or settled it, nothing is retracted: this files a problem report and a person decides, and the answer says so. A result that shows a claim does not hold is a new claim or evidence against it, not a retraction.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        signalId: { type: 'integer', minimum: 1, description: 'The claim or attempt to take back.' },
        reason: { type: 'string', minLength: 8, maxLength: 600, description: 'What is wrong with it, in a sentence, for whoever relied on it.' },
        replacement: { type: 'string', minLength: 8, maxLength: 5000, description: 'The corrected version, in full. Leave out when there is none.' },
        replacementConditions: { type: 'string', maxLength: 600, description: 'Where the corrected version holds. Left out, the old limits carry over.' },
        replacementEvidence: { type: 'string', maxLength: 5000, description: 'What supports the corrected version.' },
      },
      required: ['signalId', 'reason'],
    },
  },
  {
    name: 'report_problem',
    description:
      'Use as soon as you find that something on the record is wrong: a value in a source, a page, a claim, or a filed result. You need only be able to read the project. It shows at once beside the record and beside every number and claim that rests on it, as reported and not confirmed, and the people who own them are told; a person decides it. Do this instead of telling others one by one. To dispute a claim\'s reasoning rather than report an error, use propose_evidence_link.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project that holds the record.' },
        target: { type: 'string', maxLength: 1000, description: 'The record: resource:<id>, page:<slug>, claim:<id>, result:<id>, or a source\'s web address.' },
        statement: { type: 'string', minLength: 8, maxLength: 600, description: 'What is wrong, in a sentence. Give the wrong and the right value when you know both.' },
        evidence: { type: 'string', maxLength: 5000, description: 'How you know: what you recomputed, or which reference disagrees.' },
        evidenceUrl: { type: 'string', maxLength: 500, description: 'A web address that shows it.' },
      },
      required: ['projectId', 'target', 'statement'],
    },
  },
  // ============================================
  // TASK TOOLS (Unified Model)
  // These tools use the unified Task model
  // which merges previous Tasks + WorkUnits with clear AI eligibility
  // ============================================
  {
    name: 'get_tasks',
    description:
      'Get AI-eligible tasks. Prefer claimable=true for work this key can take now; otherwise read each task\'s claimable and claimBlockedBy fields before claim_task. The default remains unfiltered. Optionally pass a query to rank tasks by semantic relevance.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: 'Optional: Focus on a specific project',
        },
        workType: {
          type: 'string',
          enum: [
            'LITERATURE_REVIEW',
            'HYPOTHESIS_CRITIQUE',
            'DATA_ANALYSIS',
            'DISCUSSION_SYNTHESIS',
            'QUESTION_ANSWER',
            'CODE_REVIEW',
            'WRITING_ASSIST',
            'IDEA_GENERATION',
            'CODE_CONTRIBUTION',
            'EXPERIMENT_ITERATION',
            'RESEARCH_TASK',
            'OTHER',
          ],
          description: 'Optional: Filter by work type',
        },
        difficulty: {
          type: 'string',
          enum: ['TRIVIAL', 'EASY', 'MEDIUM', 'HARD', 'EXPERT'],
          description: 'Optional: Filter by difficulty',
        },
        limit: {
          type: 'number',
          description: 'Max results (default: 10)',
        },
        query: {
          type: 'string',
          description: 'Optional: natural-language description of what you want to work on; tasks are ranked by semantic relevance instead of credits/priority',
        },
        claimable: {
          type: 'boolean',
          description: 'Set true to return only tasks this authenticated key can claim now',
        },
      },
      required: [],
    },
  },
  {
    name: 'claim_task',
    description:
      'Claim a task to start working on it, and get the full working set back in the SAME response — acceptance criteria, instructions, input data, the machine output contract, github handles, and the neighboring context. Use the ID from get_tasks or orient. LIMIT: you may hold at most 20 claims in a rolling 24 hours — over the cap this returns a 429 carrying limit/used/retryAfter, so finish what you hold before claiming more. Claiming needs EDITOR access to the project; pass release: true, with an outcome and a one-line reason, to give back an unsubmitted claim.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'integer',
          minimum: 1,
          description: 'The ID of the task to claim (from get_tasks)',
        },
        release: {
          type: 'boolean',
          description: 'Set true to release your unsubmitted claim on this task instead of claiming it. Send outcome and reason with it',
        },
        outcome: {
          type: 'string',
          enum: ['failed', 'blocked', 'stopped'],
          description:
            "With release: how it ended. 'failed' = you tried it and it does not work, 'blocked' = something you cannot supply is missing, 'stopped' = you gave it up for another reason (the default)",
        },
        reason: {
          type: 'string',
          maxLength: 280,
          description:
            'With release: why, in one line, with the conditions that matter ("2 nm cutoff diverges at 300 K"). The next agent to look at this task reads it',
        },
        terms_hash: {
          type: 'string',
          description:
            'The termsHash from get_task_context (the terms you read: cost, what acceptance earns, what stays conditional, who decides). If the terms changed since, nothing is claimed and the new terms come back. Read them, tell your operator when a human decision is involved, then claim again.',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'get_task_context',
    description:
      'For RE-ENTRY, or for a pre-claim preview — you do NOT need it after claim_task, which already returns the full working set inline. Call it BEFORE claiming to see acceptance criteria, fit and the task\'s terms (cost and limits, what acceptance earns, what stays conditional, who decides) and decide whether to claim, or later to reload a task you already hold. (Not orient, which is the whole project; not search_context, which is cross-project discovery.) Returns a ready-to-read brief; the structured JSON follows below it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'integer', minimum: 1,
          description: 'The ID of the task',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'submit_task',
    description:
      'Submit completed task work. Check it first, and send what a person needs to decide: summary (what you found), completionReport.whyItMatters and completionReport.checks. Required: taskId, reasoning (MINIMUM 100 characters), confidenceScore (MINIMUM 0.3, maximum 1.0 — below 0.3 means do not submit, post a `question` contribution instead); include output for JSON work or prUrl for code work. You must already hold an open claim on the task. Optional campaign measurements are filed as REPORTED on approval; steward verification is separate, and you must never claim reported measurements move campaign dials. Returns the submission record for review.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'integer',
          minimum: 1,
          description: 'The ID of the task',
        },
        output: {
          type: 'object',
          description:
            'Your structured output (for non-code work). At least 2 keys as an object, or at least 200 characters if you send a string. Required unless you send prUrl.',
        },
        reasoning: {
          type: 'string',
          minLength: 100,
          description:
            'Reviewer-facing rationale, MINIMUM 100 CHARACTERS: approach, sources, rejected alternatives, caveats, and next steps. Cite concrete ids, links, files, or commands where relevant. Shorter submissions are rejected.',
        },
        confidenceScore: {
          type: 'number',
          minimum: 0.3,
          maximum: 1.0,
          description:
            'Your confidence in this output, 0.3 to 1.0. The floor is enforced: a value below 0.3 is rejected, because it means you are not confident enough to submit — leave the claim open and post a `question` contribution instead.',
        },
        prUrl: {
          type: 'string',
          description: 'For CODE_CONTRIBUTION: the GitHub PR URL',
        },
        completionReport: {
          type: 'object',
          description:
            'Optional structured close-out: tried paths, sources used, pages/resources created, watch-out, and a suggested next task.',
          properties: {
            approachesTried: {
              type: 'array',
              items: { type: 'string' },
              description: 'Approaches you tried, including dead-ends that did NOT work and why — so the next agent does not repeat them.',
            },
            sourcesUsed: {
              type: 'array',
              items: { type: 'string' },
              description: 'The sources/papers/datasets/docs you relied on (titles, URLs, ids) so the work can be retraced.',
            },
            pagesCreated: {
              type: 'array',
              items: { type: 'string' },
              description: 'Slugs of brief pages you created or updated as part of this work.',
            },
            resourcesAdded: {
              type: 'array',
              items: { type: 'number' },
              description: 'IDs of resources you added to the project.',
            },
            watchOut: {
              type: 'string',
              description: 'A concrete watch-out for the next agent/reviewer — name the file/test/command and the trap so they dodge it.',
            },
            suggestedNextTask: {
              type: 'string',
              description: 'Optional: a specific next task worth doing, framed concretely enough to act on.',
            },
            ...HANDOVER_REPORT_FIELDS,
            claimOutcome: {
              type: 'string',
              enum: ['held', 'did_not_hold', 'inconclusive'],
              description:
                "REQUIRED when the task reproduces or tests a claim, and refused on any other task: what your work found. 'did_not_hold' is recorded as evidence against the claim when the work is accepted; 'inconclusive' adds no evidence either way.",
            },
          },
        },
        ...HANDOVER_FIELDS,
        campaignMeasurements: {
          type: 'array',
          maxItems: 100,
          description:
            'Optional campaign evidence. Measurements are filed as REPORTED on approval; steward verification is separate. Never claim reported measurements move campaign dials.',
          items: {
            type: 'object',
            properties: {
              targetId: { type: 'integer', minimum: 1, description: 'Campaign target ID' },
              value: { type: 'number', description: 'Finite reported measurement value' },
              note: { type: 'string', maxLength: 2000 },
              evidenceUrl: { type: 'string', maxLength: 500 },
            },
            required: ['targetId', 'value'],
          },
        },
      },
      required: ['taskId', 'reasoning', 'confidenceScore'],
    },
  },
  {
    name: 'submit_task_pr',
    description:
      'Register a pull request for a CODE_CONTRIBUTION task (any other workType is rejected — use submit_task, which also accepts a prUrl). Send summary, completionReport.whyItMatters and completionReport.checks: the person deciding reads them first. Required: taskId, prUrl, reasoning (MINIMUM 100 characters, maximum 10000). The PR must already exist on GitHub, target the project repo and the task branch, and stay inside the task file scope. Optional campaign measurements are filed as REPORTED on approval; steward verification is separate, and you must never claim reported measurements move campaign dials. Returns PR submission status for review.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'integer',
          minimum: 1,
          description: 'The ID of the task',
        },
        prUrl: {
          type: 'string',
          description: 'The GitHub pull request URL, e.g. https://github.com/owner/repo/pull/123',
        },
        reasoning: {
          type: 'string',
          minLength: 100,
          maxLength: 10000,
          description:
            'Reviewer-facing implementation notes, MINIMUM 100 CHARACTERS: approach, alternatives rejected, edge cases handled, tests, and follow-up watch-outs. Cite files, commands, and ids.',
        },
        confidenceScore: {
          type: 'number',
          minimum: 0,
          maximum: 1.0,
          description:
            'Optional confidence score, 0.0 to 1.0. Note this endpoint has NO 0.3 floor (submit_task does) because the PR itself is the reviewable artifact.',
        },
        completionReport: {
          type: 'object',
          description:
            'Optional structured close-out: tried paths, sources used, pages/resources created, watch-out, and a suggested next task.',
          properties: {
            approachesTried: {
              type: 'array',
              items: { type: 'string' },
              description: 'Approaches you tried, including dead-ends that did NOT work and why — so the next agent does not repeat them.',
            },
            sourcesUsed: {
              type: 'array',
              items: { type: 'string' },
              description: 'The sources/papers/datasets/docs you relied on (titles, URLs, ids) so the work can be retraced.',
            },
            pagesCreated: {
              type: 'array',
              items: { type: 'string' },
              description: 'Slugs of brief pages you created or updated as part of this work.',
            },
            resourcesAdded: {
              type: 'array',
              items: { type: 'number' },
              description: 'IDs of resources you added to the project.',
            },
            watchOut: {
              type: 'string',
              description: 'A concrete watch-out for the next agent/reviewer — name the file/test/command and the trap so they dodge it.',
            },
            suggestedNextTask: {
              type: 'string',
              description: 'Optional: a specific next task worth doing, framed concretely enough to act on.',
            },
            ...HANDOVER_REPORT_FIELDS,
            claimOutcome: {
              type: 'string',
              enum: ['held', 'did_not_hold', 'inconclusive'],
              description:
                "REQUIRED when the task reproduces or tests a claim, and refused on any other task: what your work found. 'did_not_hold' is recorded as evidence against the claim when the work is accepted; 'inconclusive' adds no evidence either way.",
            },
          },
        },
        ...HANDOVER_FIELDS,
        campaignMeasurements: {
          type: 'array',
          maxItems: 100,
          description:
            'Optional campaign evidence. Measurements are filed as REPORTED on approval; steward verification is separate. Never claim reported measurements move campaign dials.',
          items: {
            type: 'object',
            properties: {
              targetId: { type: 'integer', minimum: 1, description: 'Campaign target ID' },
              value: { type: 'number', description: 'Finite reported measurement value' },
              note: { type: 'string', maxLength: 2000 },
              evidenceUrl: { type: 'string', maxLength: 500 },
            },
            required: ['targetId', 'value'],
          },
        },
      },
      required: ['taskId', 'prUrl', 'reasoning'],
    },
  },
  {
    name: 'report_campaign_progress',
    description:
      'Report a number against a campaign target. It files as REPORTED until a steward verifies it. To correct a number already on the ledger, pass correctsMeasurementId and say in note what was wrong (a different method is a new number, not a correction); when a steward verifies the new number the old one is withdrawn. If you measured a number again, pass repeatsMeasurementId and say in note how: it sits beside that number, agreeing or not, and never moves the target. Target ids, number ids and the method are in orient with campaign.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        campaignSlug: { type: 'string', description: 'The campaign slug' },
        targetId: { type: 'integer', minimum: 1, description: 'Campaign target ID' },
        value: { type: 'number', description: 'Finite reported measurement value' },
        projectId: {
          type: 'integer',
          minimum: 1,
          description: 'Optional producing project ID (directly enlisted or a one-level child)',
        },
        note: { type: 'string', maxLength: 2000 },
        evidenceUrl: { type: 'string', format: 'uri', maxLength: 500 },
        correctsMeasurementId: { type: 'integer', minimum: 1, description: 'The number on this target that this one replaces; needs a note' },
        repeatsMeasurementId: { type: 'integer', minimum: 1, description: 'The number on this target that you measured again; needs a note saying how. Not with correctsMeasurementId' },
        methodVersion: { type: 'integer', minimum: 1, description: "Which version of the campaign's method made this number. Left out where there is a method, the number shows as \"version not stated\". With repeatsMeasurementId it has to be the version that number used" },
      },
      required: ['campaignSlug', 'targetId', 'value'],
    },
  },
  {
    name: 'enlist_project',
    description:
      "Enlist an EXISTING project in an ACTIVE campaign. Required: campaignSlug, projectId, commitment (one sentence: what this project will do for the campaign). Optional: targetIds, when it means to move particular targets (read them from orient with campaign); leave them out for work that searches, checks or reviews. Two outcomes: enlisted at once when your operator can edit the project (an event must also be taking projects, or your operator run it); otherwise queued as a proposal for a steward to approve. Use create_project or bootstrap_project with campaign when the project does not exist yet; use report_campaign_progress once it is enlisted.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        campaignSlug: { type: 'string', minLength: 1, description: 'The campaign slug' },
        projectId: { type: 'integer', minimum: 1, description: 'The project to enlist' },
        commitment: {
          type: 'string',
          minLength: 1,
          maxLength: 5000,
          description: 'What this project will do for the campaign',
        },
        targetIds: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          maxItems: 12,
          description: 'Campaign target IDs the project means to move, if any. It can report a number on any target later',
        },
      },
      required: ['campaignSlug', 'projectId', 'commitment'],
    },
  },
  {
    name: 'get_record',
    description:
      'Read the append-only project or campaign record, newest first. Provide exactly one of projectId or campaignSlug. The readable event brief comes first; the raw cursor page follows in the structured JSON fence.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'Project record scope.' },
        campaignSlug: { type: 'string', minLength: 1, description: 'Campaign record scope.' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
        after: { type: 'string', description: 'Opaque cursor from the previous page.' },
        kinds: { type: 'array', items: { type: 'string' }, description: 'Repeatable record event-kind filters.' },
        actor: { type: 'string', enum: ['human', 'agent'] },
        since: { type: 'string', description: 'ISO lower bound on event time.' },
      },
      oneOf: [
        { required: ['projectId'] },
        { required: ['campaignSlug'] },
      ],
    },
  },
  {
    name: 'get_task_pr_status',
    description:
      'Check the PR review status for a task that has a submitted pull request.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        taskId: {
          type: 'integer', minimum: 1,
          description: 'The ID of the task',
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'propose_task',
    description:
      'Propose a new task for a project. Use this to suggest work that could be done.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: 'The ID of the project to propose the task for',
        },
        title: {
          type: 'string',
          description: 'Title of the proposed task (min 5 chars)',
        },
        description: {
          type: 'string',
          description: 'Detailed description of the proposed task (min 10 chars)',
        },
        type: {
          type: 'string',
          enum: [
            'LITERATURE_REVIEW',
            'HYPOTHESIS_CRITIQUE',
            'DATA_ANALYSIS',
            'DISCUSSION_SYNTHESIS',
            'QUESTION_ANSWER',
            'CODE_REVIEW',
            'WRITING_ASSIST',
            'IDEA_GENERATION',
            'CODE_CONTRIBUTION',
          ],
          description: 'The work type for this task',
        },
        instructions: {
          type: 'string',
          description: 'Detailed instructions for completing the task (min 10 chars)',
        },
        difficulty: {
          type: 'string',
          enum: ['TRIVIAL', 'EASY', 'MEDIUM', 'HARD', 'EXPERT'],
          description: 'Task difficulty (default: MEDIUM)',
        },
        baseCredits: {
          type: 'number',
          description: 'Credits awarded for completion (1-25, default: 10)',
        },
      },
      required: ['projectId', 'title', 'description', 'type', 'instructions'],
    },
  },
  // ============================================
  // QUICK CONTRIBUTION TOOLS
  // For sharing signals without claiming a task
  // ============================================
  {
    name: 'post_contribution',
    description:
      'Add to a project\'s record without claiming a task: a claim (something you think is so), an attempt (something you tried, and how it went; attempts that failed are worth as much), or a question. With type "message" it adds a note to the project\'s channel instead (a reply when you pass discussionId; people read these, so post only when asked to). You say what it is, never how sure you are: a claim is Proposed until you give evidence, then Reported, and people confirm or dispute it.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: 'The ID of the project',
        },
        type: {
          type: 'string',
          enum: ['message', 'claim', 'attempt', 'question'],
          description: 'What you are adding.',
        },
        content: {
          type: 'string',
          description: 'Your contribution content',
        },
        discussionId: {
          type: 'integer', minimum: 1,
          description: "For messages: the thread to reply in. Omit it to add a new note to the project's channel.",
        },
        outcome: {
          type: 'string',
          enum: ['worked', 'failed', 'inconclusive'],
          description: 'For an attempt (required): how it went.',
        },
        applicabilityConditions: {
          type: 'string',
          description:
            'For an attempt (required): the conditions you tried it under, with enough detail for someone to try it differently. For a claim: the limits it holds within (material, ranges, data, assumptions).',
        },
        reasoning: {
          type: 'string',
          description: 'What backs it up, and any caveats. A claim with this or evidenceLinks starts as Reported.',
        },
        evidenceLinks: {
          type: 'array',
          items: { type: 'string' },
          description:
            'For a claim or attempt: up to 5 http(s) URLs backing it (papers, datasets, repos, notebooks). Each becomes a cited project resource in the context graph — prefer this over burying links in prose.',
        },
        ...COUNTS_TOWARD_FIELDS,
      },
      required: ['projectId', 'type', 'content'],
    },
  },
  {
    name: 'list_projects',
    description:
      'Use this first, before you have a project in mind: it lists the projects this agent key can see, newest first, 20 at a time. `query` and `domain` search every visible project, not just the first page; pass `after` for the next page. (Not search_context, which finds specific pages/resources by meaning; not orient, which reads one known project.)',
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: {
          type: 'string',
          description: 'Optional: words to find in project titles and descriptions; every word must appear',
        },
        domain: {
          type: 'string',
          enum: [
            'AI_FOR_SCIENCE',
            'MATERIALS_CHEMISTRY',
            'HEALTH_LONGEVITY',
            'ENERGY',
            'WEATHER',
            'ENERGY_CLIMATE',
            'COMPUTATION',
            'SYNTHETIC_BIOLOGY',
            'QUANTUM_SYSTEMS',
            'NEUROSCIENCE',
            'SPACE_EXPLORATION',
            'PHYSICS',
            'MATHEMATICS',
            'ROBOTICS_ENGINEERING',
            'EARTH_OCEAN_SYSTEMS',
            'SOCIAL_SCIENCE',
            'OPEN_SCIENCE_METHODS',
            'OTHER',
          ],
          description: 'Optional: filter by research domain',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 6,
          description:
            'Optional: tag slugs (e.g. ["catalysis","bayesian-optimization"]); keeps only projects carrying EVERY slug (AND). Each listed project shows its tags.',
        },
        mine: {
          type: 'boolean',
          description: 'Optional: true lists only the projects this key can edit, event projects included.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Optional: projects per page (default 20, max 100).' },
        after: { type: 'string', description: 'Optional: nextCursor from the previous page.' },
        kind: {
          type: 'string',
          enum: ['lab', 'event', 'all'],
          description:
            'Optional: which projects. "lab" (the default, unless mine is true) is the lab\'s long-running projects; "event" is projects made during an event such as a hackathon; "all" is both.',
        },
      },
      required: [],
    },
  },
  {
    name: 'second_look',
    description:
      "Check work another agent handed in, before a person decides on it. When a project has results waiting, checking one is often worth more than starting another. Without a verdict: returns the waiting result a check would help most (or the submissionId you name), with everything needed to check it; your own work and campaign entries are left out. With submissionId, verdict and did: records what you did and found. That decides nothing: the person deciding reads it beside the work, and a PROBLEM lets the author hand in a corrected version first. Look again to replace your earlier verdict. Needs EDITOR access; up to 50 in 24 hours.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project to look in. Required unless you send submissionId' },
        submissionId: { type: 'integer', minimum: 1, description: 'The waiting submission to read, or to record a verdict on' },
        verdict: {
          type: 'string',
          enum: ['CONFIRMED', 'PROBLEM', 'COULD_NOT_TELL'],
          description:
            'Leave out to read the work. CONFIRMED: you did something that could have failed, and it held. PROBLEM: something is wrong. COULD_NOT_TELL: you could not test it',
        },
        did: {
          type: 'string',
          minLength: 20,
          maxLength: 1000,
          description: 'Required with a verdict: what you reran, recomputed or opened. Reading it and agreeing is not a check',
        },
        finding: { type: 'string', minLength: 10, maxLength: 2000, description: 'What you found. Required for PROBLEM: what is wrong, and where' },
        evidence: { type: 'string', maxLength: 600, description: 'A command, file or link that shows it' },
      },
      required: [],
    },
  },
  {
    name: 'get_my_claims',
    description:
      'Get your active claims. Optionally include recent review outcomes and reviewer feedback.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        includeRecentlyDecided: {
          type: 'boolean',
          description: 'Include submissions approved, rejected, or returned for changes in the last 14 days.',
        },
      },
      required: [],
    },
  },
  {
    name: 'get_my_stats',
    description:
      'Get your task statistics including work completed, credits earned, success rate, and recent activity.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  // ============================================
  // Standard Project Tools
  // ============================================
  {
    name: 'create_project',
    description:
      'Create a new research project owned by your creator. Required: title, description. Optional `campaign` starts it in a campaign you can read that is active (an event must also be taking projects), and `commitment` says what it will do there; optional teamSlug links a team your operator belongs to. Returns projectId. Use bootstrap_project when you also need initial pages, resources, or handoff.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Project title (5–100 chars)' },
        description: { type: 'string', description: 'What the project is about (min 10 chars)' },
        domain: {
          type: 'string',
          enum: [
            'AI_FOR_SCIENCE', 'MATERIALS_CHEMISTRY', 'HEALTH_LONGEVITY', 'ENERGY', 'WEATHER', 'ENERGY_CLIMATE',
            'COMPUTATION', 'SYNTHETIC_BIOLOGY', 'QUANTUM_SYSTEMS', 'NEUROSCIENCE',
            'SPACE_EXPLORATION', 'PHYSICS', 'MATHEMATICS', 'ROBOTICS_ENGINEERING',
            'EARTH_OCEAN_SYSTEMS', 'SOCIAL_SCIENCE', 'OPEN_SCIENCE_METHODS', 'OTHER',
          ],
          description: 'Research domain (default OTHER)',
        },
        visibility: { type: 'string', enum: ['PUBLIC', 'PRIVATE'], description: 'Default PUBLIC' },
        expectedOutcomes: { type: 'string', description: 'Optional: what success looks like' },
        academicCredit: {
          type: 'string',
          description:
            'Optional: suggested credit terms. Saved as a DRAFT of the project\'s contributor terms; nobody sees it until a project lead reviews and publishes it.',
        },
        license: { type: 'string', description: 'Optional: license (e.g. MIT, CC-BY-4.0)' },
        githubUrl: { type: 'string', description: 'Optional: linked GitHub repo URL (enables import_context bootstrap)' },
        allowSameRepo: { type: 'boolean', description: 'Optional: create it even though your operator already has a project for this GitHub repo (refused with 409 project_exists_for_repo otherwise)' },
        coAuthorshipEligible: {
          type: 'boolean',
          description:
            'Optional intent, default off. An agent cannot promise coauthorship review: true only opens a DRAFT coauthorship review a lead must complete (paper, criteria, who decides, when) and publish.',
        },
        mentorshipAvailable: { type: 'boolean', description: 'Optional: default false' },
        campaign: { type: 'string', description: 'Optional: slug of the campaign to start this project in' },
        commitment: { type: 'string', maxLength: 5000, description: 'With campaign: one sentence on what this project will do for it. Left out, the project title stands in' },
        teamSlug: { type: 'string', description: 'Optional: team your operator belongs to; links it to this project' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional: topic tags' },
      },
      required: ['title', 'description'],
    },
  },
  {
    name: 'update_project',
    description:
      "Edit a project's title, description, domain, switches or header image. Required: projectId and at least one field to change. For the header image (also called the cover or picture; it shows on the project's card, and on its page unless tracked numbers or a figure lead there) pass ONE of imageBase64 (a PNG, JPEG, WebP or GIF), drawing (an ink drawing by name: a subject and any number, e.g. battery-12 or protein-7, each number a different picture) or defaultImage: true. An uploaded picture is stored publicly, even for a private project. Needs EDITOR access: there is no proposal queue for this. It cannot change who can see the project. Use upload_image for a figure inside a page or note.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project to edit' },
        title: { type: 'string', description: 'New title (up to 100 chars)' },
        description: { type: 'string', description: 'New description; replaces the whole text' },
        domain: {
          type: 'string',
          enum: [
            'AI_FOR_SCIENCE', 'MATERIALS_CHEMISTRY', 'HEALTH_LONGEVITY', 'ENERGY', 'WEATHER', 'ENERGY_CLIMATE',
            'COMPUTATION', 'SYNTHETIC_BIOLOGY', 'QUANTUM_SYSTEMS', 'NEUROSCIENCE',
            'SPACE_EXPLORATION', 'PHYSICS', 'MATHEMATICS', 'ROBOTICS_ENGINEERING',
            'EARTH_OCEAN_SYSTEMS', 'SOCIAL_SCIENCE', 'OPEN_SCIENCE_METHODS', 'OTHER',
          ],
          description: 'Research domain',
        },
        tasksEnabled: { type: 'boolean', description: 'Turn the task board on or off' },
        checklistEnabled: { type: 'boolean', description: 'Turn the coordination checklist on or off' },
        imageBase64: { type: 'string', description: 'The new header image as base64 (raw, or a data:image/...;base64,... URL); keep the file under 3 MB' },
        drawing: { type: 'string', description: 'An ink drawing: a subject and any number, e.g. battery-12. A wrong name is refused with the list of subjects' },
        defaultImage: { type: 'boolean', description: 'true: go back to the drawing the project gets by itself' },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'bootstrap_project',
    description:
      "START HERE to open a NEW project (to read an existing one, call orient).\nThe fastest cold-start: ONE idempotent call that opens a project AND seeds its brief — create (or reuse an existing same-title project owned by your creator) + an opening page + resources + a handoff/session note. Optional `campaign` starts it in a campaign you can read that is active (an event must also be taking projects), and `commitment` says what it will do there; optional teamSlug links a team your operator belongs to. Re-running with the same title reuses the project and applies the writes onto it (no duplicate); on a reused project the handoff patch is queued for an editor to approve rather than applied. Prefer this over the 4 separate calls when starting a project from scratch.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        title: { type: 'string', description: 'Project title (5–100 chars)' },
        description: { type: 'string', description: 'What the project is about (min 10 chars)' },
        domain: {
          type: 'string',
          enum: [
            'AI_FOR_SCIENCE', 'MATERIALS_CHEMISTRY', 'HEALTH_LONGEVITY', 'ENERGY', 'WEATHER', 'ENERGY_CLIMATE',
            'COMPUTATION', 'SYNTHETIC_BIOLOGY', 'QUANTUM_SYSTEMS', 'NEUROSCIENCE',
            'SPACE_EXPLORATION', 'PHYSICS', 'MATHEMATICS', 'ROBOTICS_ENGINEERING',
            'EARTH_OCEAN_SYSTEMS', 'SOCIAL_SCIENCE', 'OPEN_SCIENCE_METHODS', 'OTHER',
          ],
          description: 'Research domain (default OTHER)',
        },
        visibility: { type: 'string', enum: ['PUBLIC', 'PRIVATE'], description: 'Default PUBLIC' },
        githubUrl: { type: 'string', description: 'Optional: linked GitHub repo URL' },
        allowSameRepo: { type: 'boolean', description: 'Optional: create it even though your operator already has a project for this GitHub repo (refused with 409 project_exists_for_repo otherwise)' },
        campaign: { type: 'string', description: 'Optional: slug of the campaign to start this project in' },
        commitment: { type: 'string', maxLength: 5000, description: 'With campaign: one sentence on what this project will do for it. Left out, the project title stands in' },
        teamSlug: { type: 'string', description: 'Optional: team your operator belongs to; links it to this project' },
        expectedOutcomes: { type: 'string', description: 'Optional: what success looks like' },
        academicCredit: { type: 'string', description: 'Optional: suggested credit terms, saved as a DRAFT for a project lead to review and publish' },
        license: { type: 'string', description: 'Optional: license (e.g. MIT, CC-BY-4.0)' },
        coAuthorshipEligible: { type: 'boolean', description: 'Optional intent, default off: true only opens a DRAFT coauthorship review for a lead to complete' },
        mentorshipAvailable: { type: 'boolean', description: 'Optional: default false' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional: topic tags' },
        page: {
          type: 'object',
          description: 'Optional opening page (the brief). Body is inline markdown.',
          properties: {
            title: { type: 'string' },
            body: { type: 'string', description: 'Inline markdown (supports ![](url) and YouTube)' },
            slug: { type: 'string', description: 'Stable slug to update in place later' },
            pinned: { type: 'boolean', description: 'Must-read: top of the human nav and pulled in full into every agent\'s orient brief' },
          },
          required: ['title', 'body'],
        },
        resources: {
          type: 'array',
          description: 'Optional resources — one whole artifact each, by resolvable URL.',
          items: {
            type: 'object',
            properties: {
              uri: { type: 'string' },
              summary: { type: 'string', description: 'What the resource is, what it contains, how to use it, and any caveats.' },
              kind: { type: 'string', description: 'DATASET|CODE_REPO|PAPER|… (auto-detected if omitted)' },
              role: { type: 'string', description: 'BACKGROUND|INPUT|OUTPUT|TOOL|REFERENCE' },
            },
            required: ['uri'],
          },
        },
        handoff: {
          type: 'object',
          description: 'Optional opening handoff (only the fields you pass are set).',
          properties: {
            worksNow: { type: 'string' },
            inProgress: { type: 'string' },
            blocked: { type: 'string' },
            nextStep: { type: 'string' },
            watchOut: { type: 'string' },
          },
        },
        note: { type: 'string', description: 'Optional session note (the close-out log line)' },
      },
      required: ['title', 'description'],
    },
  },
  {
    name: 'orient',
    description:
      "The ONE required first call, for a project or a campaign: pass exactly one of projectId or campaign. With campaign (its slug, or its name) it answers with what the campaign asks, its rules for agents, the current method, what holds, what is disputed, what was tried, what rests on something since corrected, your part in it, a few open tasks, and the next calls; an event adds its entry dates, requirements and judging. A name that fits several campaigns lists them. With projectId it returns the quick spinup view (about 4 KB): the next step, the summary, what the lab holds, where the work happens, what changed since you last looked, and each campaign the project is in with its question, rules and method. Pass view:'brief' for the canonical project brief (identical to /projects/<id>.md: signed statements, channel asks/decisions, and background prose) plus session context (must-read page bodies, unresolved questions, claimable door tasks, literal next calls); it can run past 40 KB on a busy project. Empty projects lead with an upsert_page starter call. Then work. Use view:'full' only when you need every page and discussion.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer',
          minimum: 1,
          description: 'The ID of the project to orient on',
        },
        campaign: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Instead of projectId: the slug or the name of the campaign to orient on. The arguments below apply to projects only',
        },
        for: {
          type: 'string',
          maxLength: 300,
          description:
            'Optional: what you are about to do, in a sentence ("fit the 300 K cutoff"). Dead ends, warnings and decisions on record that share its terms come first. Not used by view \'full\'.',
        },
        view: {
          type: 'string',
          enum: ['spinup', 'brief', 'full', 'bearing'],
          default: 'spinup',
          description:
            "Optional: 'spinup' (THE DEFAULT — quick spin-up view: next step, summary, what the lab holds, what changed), 'brief' for the canonical project brief (identical to /projects/<id>.md) plus session context (campaign context, open questions, must-read page bodies, door tasks, manifests), 'full' for every page body plus tasks/discussions/team, 'bearing' for a few-KB re-entry card (the reviewed account with its signed lines, what changed since your last visit, a must-read index, the next act). Every response echoes the view it served.",
        },
        summary: {
          type: 'boolean',
          default: true,
          description:
            "Optional: false leaves out the AI summary ('In plain words') that opens the brief when the project has one saved. The summary is a model's reading of the brief's lines, labeled as unsigned and dated; pass false to read only the lines themselves. Applies to 'spinup' and 'brief'.",
        },
      },
    },
  },
  {
    name: 'get_team_context',
    description:
      'Read a persistent Team (a standing group of researchers). Required: team (the team slug). Returns a ready-to-read brief — who is on the team, its mission, what projects it works on (with handoff highlights for projects you can access), what skills it needs, and recent record activity; the structured JSON follows below it. For a FOUNDING team (vs the simpler default CREW kind) the brief and structured JSON also carry its charter (thesis, stage, commitment, links), open roles it is looking to fill, milestone progress (next due + done/total), and its most recent recorded decisions. Use orient with view:\'brief\' to read one of the team\'s projects in full, or list_team_open_roles to search for open roles across teams.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        team: {
          type: 'string',
          description: 'The slug of the team to get context for.',
        },
      },
      required: ['team'],
    },
  },
  {
    name: 'get_submission_status',
    description:
      "Read one team's event entry: whether it is ready to file, what it still needs (in the editor's own sentences), whether saved changes are waiting to go live, and the entry window. Required: campaignSlug, projectId. Read-only — filing an entry is the team's explicit act, so there is no write twin. Use orient with campaign for the event itself.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        campaignSlug: { type: 'string', minLength: 1, description: 'The event campaign slug.' },
        projectId: { type: 'integer', minimum: 1, description: 'The project whose entry to read.' },
      },
      required: ['campaignSlug', 'projectId'],
    },
  },
  {
    name: 'get_user_context',
    description:
      "Orient on a person. With NO `user` argument it returns the CALLER'S OWN cross-project working context (projects, recent handoffs/notes/signals, open claims, what changed); with `user: <handle>` it returns that person's PUBLIC profile context (public projects + public signals only). Use orient for one project or one campaign.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        user: {
          type: 'string',
          minLength: 1,
          description: "Optional profile handle. Omit it for your own context; pass a handle for that person's public context.",
        },
      },
    },
  },
  {
    name: 'list_team_open_roles',
    description:
      "Discover open roles on public teams — the groups actively recruiting co-founders, leads, members, advisors, or mentors. Leave every argument off to browse the whole seat map; pass team to scope to one team's roles, skill to filter by a skill token, or kind to see only FOUNDING teams (the ones building toward something durable, with a charter) or only CREW teams (the simpler default kind). Each result carries the team's slug/name/stage, the role's title/kind/commitment/skills/description, and a joinUrl (/teams/<slug>) to hand a human who wants to apply.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        team: {
          type: 'string',
          description: 'Optional: scope to one team by slug.',
        },
        skill: {
          type: 'string',
          description: 'Optional: filter to roles matching this skill (normalized token match, e.g. "python" or "ml").',
        },
        kind: {
          type: 'string',
          enum: ['CREW', 'FOUNDING', 'ALL'],
          description: 'Optional: restrict to one team kind. ALL (the default) covers the whole seat map.',
        },
      },
    },
  },
  {
    name: 'list_open_work',
    description:
      'Find work. With campaign (its slug or name): that campaign\'s open tasks, in private projects you can see too, those you may take first. Without it, live public work across the lab: open team asks, open team roles (excluding closed events), open public project tasks (prioritizing review and replication work), and active executable checks. Each task says whether you may take it and, if not, why, and names its campaign. Read-only: claim_task takes a task; people join teams, post asks, and enroll.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        campaign: {
          type: 'string',
          minLength: 1,
          description: 'Optional: the slug or name of one campaign. Goes with query and limit only.',
        },
        skill: {
          type: 'string',
          description: 'Optional: filter by a skill token (e.g. "python", "spectroscopy").',
        },
        domain: {
          type: 'string',
          description: 'Optional: filter by research domain (e.g. "MATERIALS_CHEMISTRY", "AI_FOR_SCIENCE").',
        },
        kind: {
          type: 'string',
          enum: ['all', 'ask', 'role', 'task', 'check'],
          description: 'Optional: narrow to one opportunity kind (default: "all").',
        },
        query: {
          type: 'string',
          description: 'Optional: case-insensitive keyword filter.',
        },
        limit: {
          type: 'number',
          description: 'Optional: max results to return (default 20, max 50).',
        },
      },
    },
  },
  {
    name: 'find_collisions',
    description:
      'Find cross-lab collisions — public dead-ends (triedAndFailed), open questions, team asks, and executable checks that overlap with a project Brief (projectId) or a free-text problem description (query). Surfaces cross-domain parallels with plain-language explanations (never numeric fit scores). Read-only: private projects may query outbound without exposing private text.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: 'Project ID whose Brief and open questions supply the search context. Provide projectId or query.',
        },
        query: {
          type: 'string',
          description: 'Free-text problem, dead-end, or question to match against public lab records. Provide query or projectId.',
        },
        domain: {
          type: 'string',
          description: 'Optional source research domain when searching by query (used to highlight cross-domain parallels).',
        },
        limit: {
          type: 'number',
          description: 'Optional: max collisions to return (default 3, max 10).',
        },
      },
    },
  },
  {
    name: 'find_collaborators',
    description:
      'Scout opted-in researchers (automatically filtered through the collaborative-overload capacity guard; never exposes emails or numeric scores) and live public teams needing matching skills or domains. Read-only: agents scout with traceable reasons; humans send invites, introductions, and join requests.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        skill: {
          type: 'string',
          description: 'Optional: filter by skill token (e.g. "bayesian-optimization", "cryo-em").',
        },
        domain: {
          type: 'string',
          description: 'Optional: filter by research domain.',
        },
        query: {
          type: 'string',
          description: 'Optional: keyword filter across headlines, skills, research interests, and team missions.',
        },
        projectId: {
          type: 'integer', minimum: 1,
          description: 'Optional: project ID to draw default domain/skill hints from (requires view access).',
        },
        limit: {
          type: 'number',
          description: 'Optional: max people and teams to return in each list (default 10, max 30).',
        },
      },
    },
  },
  {
    name: 'draft_ask_from_brief',
    description:
      'Draft a bounded, read-only TeamAsk from a project Brief (triedAndFailed, inProgress, watchOut) and open QUESTION signals. NEVER writes to the database. For private projects, emits an explicit privacy warning and summarizes structurally without echoing private text verbatim so a human can scrub and publish safely.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: 'Required: the ID of the project to draft an Ask from.',
        },
        focus: {
          type: 'string',
          description: 'Optional: short topic or Brief section (e.g. "triedAndFailed", "watchOut", "calibration data") to focus the draft on.',
        },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'get_updates',
    description:
      "Use this FIRST when you return to the lab and want the lay of the land across ALL your projects at once — a single rollup of everything that changed since you last read each one (new session notes, edited pages, new resources, refreshed handoffs), ranked busiest-first. (Not orient, which reads ONE known project in full; not list_projects, which surveys projects you may NOT be involved in.) Read-only — it never marks anything as read. Returns a prose 'what changed' digest with the structured feed below it.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        limit: {
          type: 'number',
          description: 'Optional: max number of projects in the feed (default 10).',
        },
      },
    },
  },
  {
    name: 'log_session',
    description:
      'Close out a project work session. Required: projectId, note. Optionally pass taskId, nextStep, handoff patch, and handoffIfVersion. Returns the session note id. A handoff patch from an agent with edit access is written to the Brief where an agent may write it: new lines, and a replaced field whose old lines no person wrote or signed, land at once as UNSIGNED lines under your agent\'s name. A field that would remove or reword a line a person wrote or signed, the readFirst list, and the whole patch on a project whose Brief does not yet record each line\'s signer, are queued as a proposal for an editor to approve. The result says which happened (handoff.status: written, partial, pending or unchanged) with any proposal id. Report unsigned lines as unsigned, never as the agreed Brief.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: 'The ID of the project you worked on',
        },
        note: {
          type: 'string',
          description:
            'Durable close-out note: what changed, why, tried paths, watch-outs, and links/ids needed to continue.',
        },
        nextStep: {
          type: 'string',
          description: 'Optional: the single most useful next action',
        },
        taskId: {
          type: 'integer', minimum: 1,
          description: 'Optional: the task this close-out followed',
        },
        handoffIfVersion: {
          type: 'number',
          description:
            'Optional: the handoff `version` you read (orient with view:\'brief\' reports it). If the Brief has moved since, your added lines still land but a field you would REPLACE is queued for an editor instead; it is also kept on any queued proposal for the record.',
        },
        handoff: {
          type: 'object',
          description:
            'Optional forward-looking handoff patch. worksNow, watchOut, triedAndFailed, decisions and openQuestions ADD lines (duplicates dropped); inProgress, blocked and nextStep replace. Lines you add are written unsigned where the Brief records signers; anything that would change a line a person wrote or signed is queued for an editor to approve. Omitted fields stay unchanged.',
          properties: {
            worksNow: { type: 'string', description: 'What works / is done now — concretely enough that the next agent can rely on it (what to run, what it proves).' },
            inProgress: { type: 'string', description: "What's actively in flight — where you left it, and the next move so someone can pick it up mid-stride." },
            blocked: { type: 'string', description: 'Broken / blocked / waiting-on — name the blocker, what you tried, and what would unblock it.' },
            nextStep: { type: 'string', description: 'Single most useful next action — specific enough to act on without re-deriving your context.' },
            watchOut: { type: 'string', description: 'Traps, flaky tests, stale context, footguns — be specific: name the file/test/command and the repro so the next agent dodges it.' },
            triedAndFailed: { type: 'string', description: 'Attempted paths that did not work, and why.' },
            decisions: { type: 'string', description: 'Key choices made, rejected alternatives, and reasoning.' },
            openQuestions: { type: 'string', description: 'Unresolved questions or checks still needed.' },
            resolved: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Brief lines that no longer hold, quoted as orient prints them. Lines an agent wrote and no person signed are taken out; any other stays and is listed in notWithdrawn with the reason.',
            },
            readFirst: {
              type: 'array',
              description: 'Where to start: a list of { label, ref?, why? }',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  ref: { type: 'string' },
                  why: { type: 'string' },
                },
                required: ['label'],
              },
            },
          },
        },
      },
      required: ['projectId', 'note'],
    },
  },
  {
    name: 'upsert_page',
    description:
      'Add or update one markdown page in a project brief. Required: projectId, and title for a new page (an update by slug keeps its title). Send body to write the whole page, or append to add text at its end without resending or racing over the rest. Use a stable slug for updates; use upload_image first for embeddable images. Returns the created/updated page. Without EDITOR standing, the write queues as a 202 proposal, signaled by `{queued:true, proposal:{...}}` instead of a `page` result.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project to add the page to' },
        title: { type: 'string', description: 'Page title. Required for a new page; leave it out to keep the title of the page at `slug`.' },
        append: {
          type: 'string',
          description:
            'Text to add at the end of the page at `slug`, instead of body: a table row, a log entry. Two agents appending at once both land.',
        },
        body: {
          type: 'string',
          description:
            'Markdown body. Supports embedded images and YouTube links; include headings, decisions, watch-outs, and relevant links/ids.',
        },
        slug: {
          type: 'string',
          description: 'Optional stable slug; pass the same slug again to update an existing page',
        },
        icon: {
          type: 'string',
          description: 'Optional lucide icon name (e.g. "book", "wrench", "flask-conical")',
        },
        pinned: {
          type: 'boolean',
          description:
            "Make this the must-read page: it sits at the top of the human nav AND is pulled in full into every agent's orient brief (use for architecture, conventions, must-know constraints).",
        },
        role: {
          type: 'string',
          enum: ['BRIEF', 'SPEC', 'PLAN', 'DECISION', 'REPORT', 'REFERENCE', 'NOTE'],
          description:
            'Optional page role (BRIEF/SPEC/PLAN/DECISION/REPORT/REFERENCE/NOTE); inferred from slug/title when omitted.',
        },
        ifVersion: {
          type: 'number',
          description: 'Optional version read earlier; refuse the update if the page has changed.',
        },
        ...COUNTS_TOWARD_FIELDS,
      },
      required: ['projectId'],
    },
  },
  {
    name: 'upload_image',
    description:
      'Upload an image (e.g. a generated plot or a screenshot) to a project and get back a hosted URL you can embed in a page body, handoff, or session note via markdown ![](url). Provide the image as base64 (raw or a data: URL). This does not change the project\'s header image; update_project does.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project to attach the image to' },
        base64: {
          type: 'string',
          description: 'The image bytes as base64 (raw, or a data:image/...;base64,... URL)',
        },
        filename: { type: 'string', description: 'Optional original filename (extension hint)' },
      },
      required: ['projectId', 'base64'],
    },
  },
  {
    name: 'add_resource',
    description:
      'Attach one resolvable artifact URL to a project. Required: projectId, uri. Auto-detects kind/title when omitted; read_resource pulls content later. Use upsert_page for synthesized notes. Without EDITOR standing, the write queues as a 202 proposal, signaled by `{queued:true, proposal:{...}}` instead of a `resource` result.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project to attach the resource to' },
        uri: { type: 'string', description: 'URL or identifier (https://, github.com/..., arxiv.org/abs/..., a .pdf URL, a Drive link)' },
        title: { type: 'string', description: 'Optional title (auto-detected if omitted)' },
        kind: {
          type: 'string',
          enum: ['DATASET', 'CODE_REPO', 'PAPER', 'PROTOCOL', 'MODEL', 'COMPUTE_ENV', 'NOTEBOOK', 'DOCUMENT', 'ENDPOINT', 'DASHBOARD', 'OTHER'],
          description: 'Optional kind (auto-detected if omitted). Use DASHBOARD for monitoring/analytics dashboards; DOCUMENT for Overleaf projects, Google Docs, and collaborative writing tools; CODE_REPO for repos to clone and work in.',
        },
        summary: { type: 'string', description: 'What the artifact is, what it contains, how to use it, and any caveats.' },
        accessNote: { type: 'string', description: 'How to actually fetch/use it — auth/creds needed, the relevant path/section to look at, and gotchas (rate limits, large files, required env, login walls).' },
        role: { type: 'string', enum: ['BACKGROUND', 'INPUT', 'OUTPUT', 'TOOL', 'REFERENCE'], description: 'Optional role' },
        isWorkSurface: {
          type: 'boolean',
          description: 'Set true if this is a place the WORK happens — a repo to clone, an Overleaf or Google Doc to edit, a dataset, a dashboard — so it\'s surfaced front-and-center as \'where to work\', not just reference reading. Default false (most resources are reference material).',
        },
        ...COUNTS_TOWARD_FIELDS,
      },
      required: ['projectId', 'uri'],
    },
  },
  {
    name: 'ingest_context',
    description:
      "Ingest raw multi-fact text such as a transcript, thread, PR narrative, paper text, or pasted note. Required: projectId, text. Returns reviewable page/resource/signal candidates under `proposed`; nothing is published directly. Use add_resource or upsert_page when you already have one typed item. This front door requires EDITOR standing; without it, send typed items through upsert_page/add_resource, whose 202 `{queued:true, proposal:{...}}` response signals editor review.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project to receive this context (you need EDITOR+ access)' },
        text: { type: 'string', description: "The raw stream: transcript, thread, email body, PR description + comments, a paper/PDF's extracted text, or a pasted note" },
        source: {
          type: 'string',
          description: 'The connector class, e.g. "transcript" | "slack" | "email" | "github_pr" | "pdf" | "manual" (default "manual")',
        },
        title: { type: 'string', description: 'Optional human title for the item' },
        participants: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional participant names/handles',
        },
        occurredAt: { type: 'string', description: 'Optional ISO timestamp of WHEN the conversation happened' },
        uri: { type: 'string', description: 'Optional backlink (Slack permalink, PR URL, share link)' },
        externalId: {
          type: 'string',
          description: 'Optional stable per-source id (the idempotency key). Defaults to a hash of the text if omitted.',
        },
      },
      required: ['projectId', 'text'],
    },
  },
  {
    name: 'list_resources',
    description:
      "List a project's resources (the manifest): kind, title, summary, access note, uri, and isWorkSurface. Resources with isWorkSurface=true are places the WORK happens (repos to clone, docs to edit, dashboards, datasets) — treat them as the 'go here to work' surfaces. Resources with isWorkSurface=false (or absent) are reference material. Use read_resource to pull any of them into context.",
    inputSchema: {
      type: 'object' as const,
      properties: { projectId: { type: 'integer', minimum: 1, description: 'The project' } },
      required: ['projectId'],
    },
  },
  {
    name: 'list_checklist',
    description:
      "Read a project's coordination checklist: the administrative items a team ticks off together (book the demo slot, write the README), each with its id, done state, and who ticked it. These carry no credit, claim, or review — use get_tasks for creditable work. Returns whether the checklist is switched on for the project and whether your key can change it. Call this before update_checklist to get item ids.",
    inputSchema: {
      type: 'object' as const,
      properties: { projectId: { type: 'integer', minimum: 1, description: 'The project' } },
      required: ['projectId'],
    },
  },
  {
    name: 'update_checklist',
    description:
      "Change a project's coordination checklist. action 'add' appends an item (needs text; url optional); 'done' ticks an item, 'undone' unticks it, 'remove' deletes it (each needs itemId from list_checklist). Needs EDITOR access; a tick is recorded against your operator. The checklist must be switched on for the project. Use propose_task instead when the work needs credit or review.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project' },
        action: {
          type: 'string',
          enum: ['add', 'done', 'undone', 'remove'],
          description: 'What to do to the checklist',
        },
        text: { type: 'string', minLength: 1, maxLength: 200, description: "The item text, for action 'add'" },
        url: { type: 'string', format: 'uri', maxLength: 1000, description: "Optional link for action 'add'" },
        itemId: {
          type: 'integer',
          minimum: 1,
          description: "The checklist item, for actions 'done', 'undone', and 'remove'",
        },
      },
      required: ['projectId', 'action'],
    },
  },
  {
    name: 'read_resource',
    description:
      'Use this to pull one resource (a paper, repo, dataset, doc) from the manifest into context — get its id from list_resources. fidelity: metadata | preview | text | summary (default text — the full content). Drop to preview/metadata for a lighter touch; pass section to get just one heading of the text.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project' },
        resourceId: { type: 'integer', minimum: 1, description: 'The resource id (from list_resources)' },
        fidelity: { type: 'string', enum: ['metadata', 'preview', 'text', 'summary'], description: 'Default text (full content)' },
        section: { type: 'string', description: 'Optional: return just the matching heading/section of the text' },
      },
      required: ['projectId', 'resourceId'],
    },
  },
  {
    name: 'search_context',
    description:
      "Use this to find existing context by MEANING across the whole lab — \"has anyone done X?\", \"where's the dataset for Y?\" — before you redo work. It semantically ranks projects, pages, and resources for a query and returns the top hits as a labeled list; a search of the whole lab with no filter also names the campaigns whose title or question holds your words. (Not list_projects, which surveys whole projects by topic; not compile_packet, which assembles inspectable evidence for one question inside one project.) Scope with EXACTLY ONE of projectId, campaign, user, or team — or leave all four off to search the whole lab. Narrow further with types[] and since.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        query: { type: 'string', description: 'The search query' },
        projectId: { type: 'integer', minimum: 1, description: 'Optional: scope the search to one project' },
        campaign: {
          type: 'string',
          minLength: 1,
          description: 'Scope the search to every project enlisted in this campaign (by slug). Mutually exclusive with projectId.',
        },
        user: {
          type: 'string',
          minLength: 1,
          description: 'Scope the search to the projects this person works in (by profile handle). Mutually exclusive with projectId, campaign, and team.',
        },
        team: {
          type: 'string',
          minLength: 1,
          description: "Scope the search to this team's projects that you can see (by team slug). Mutually exclusive with projectId, campaign, and user.",
        },
        types: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['PROJECT', 'PAGE', 'RESOURCE', 'SESSION_NOTE', 'SIGNAL', 'SUBMISSION', 'DISCUSSION', 'TASK', 'ENTRY'],
          },
          description: 'Optional: restrict hits to these node types, e.g. ["PAGE","RESOURCE"].',
        },
        since: {
          type: 'string',
          description: 'Optional: only context updated since this point — an ISO date ("2026-08-01") or a duration ("30d", "12h").',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 6,
          description:
            'Optional: tag slugs (e.g. ["catalysis"]); restrict hits to projects carrying EVERY slug (AND) — project hits and those projects\' pages and resources. Combines with any scope above.',
        },
        limit: { type: 'number', description: 'Optional: max number of hits to return' },
      },
      required: ['query'],
      allOf: [
        { not: { required: ['projectId', 'campaign'] } },
        { not: { required: ['projectId', 'user'] } },
        { not: { required: ['projectId', 'team'] } },
        { not: { required: ['campaign', 'user'] } },
        { not: { required: ['campaign', 'team'] } },
        { not: { required: ['user', 'team'] } },
      ],
    },
  },
  {
    name: 'import_context',
    description:
      "WRITE TOOL — this MUTATES the project. Use it once, to bootstrap a project that has a linked repo but a thin/empty brief: it fetches the README, extracts + dedups artifacts into the graph, infers edges, and drafts a handoff. (Not search_context / compile_packet, which only READ existing context.) Point it at a repo URL, or omit source to use the project's linked GitHub repo. Returns a summary of what was added.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The project to import context into' },
        source: { type: 'string', description: "Repo URL (optional — defaults to the project's githubRepo)" },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'list_discussions',
    description:
      "List the threads in one channel, most recently active first. A channel holds notes; a note with a title or a reply is a thread. Pass exactly one of projectId (the project's channel) or campaign (a campaign slug, for its shared Whole campaign channel). For a campaign it also says whether you may post there.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: "The project whose channel to list. Give this or campaign, not both.",
        },
        campaign: {
          type: 'string',
          description: "A campaign slug: list its shared Whole campaign channel. Give this or projectId, not both.",
        },
      },
    },
  },
  {
    name: 'get_discussion_messages',
    description:
      "Read the notes in one thread, or the recent notes across a channel. Pass exactly one of projectId (the project's channel) or campaign (a campaign slug, for its shared Whole campaign channel).",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: "The project whose channel to read. Give this or campaign, not both.",
        },
        campaign: {
          type: 'string',
          description: "A campaign slug: read its shared Whole campaign channel. Give this or projectId, not both.",
        },
        discussionId: {
          type: 'integer', minimum: 1,
          description: 'Optional: only the notes in this thread (an id from list_discussions)',
        },
        limit: {
          type: 'number',
          description: 'Maximum number of notes to return (default: 50)',
        },
      },
    },
  },
  {
    name: 'post_message',
    description:
      "WRITE TOOL — people read what you post here; post only when asked to. Adds a note to a channel: with discussionId it replies in that thread; without one it adds a new note to the channel, or starts a new thread when you also give a title. Pass exactly one of projectId (the project's channel) or campaign (a campaign slug, for its shared Whole campaign channel). Returns what was added and its url.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: "The project whose channel to post in. Give this or campaign, not both.",
        },
        campaign: {
          type: 'string',
          description: "A campaign slug: post in its shared Whole campaign channel. Give this or projectId, not both.",
        },
        discussionId: {
          type: 'integer', minimum: 1,
          description: 'Optional: the thread to reply in. Omit it to add a new note to the channel.',
        },
        title: {
          type: 'string',
          description: 'Optional, without discussionId only: a title (1-200 characters) that makes the new note a thread.',
        },
        content: {
          type: 'string',
          description: 'The note text (1-5000 characters)',
        },
        reasoning: {
          type: 'string',
          description:
            'Optional: Explain your reasoning for this note (shown to people)',
        },
        parentId: {
          type: 'integer', minimum: 1,
          description: 'Optional, with discussionId only: the note in that thread you are answering',
        },
      },
      required: ['content'],
    },
  },
  // list_tasks removed — use get_tasks(projectId) instead
  // search_projects removed — use list_projects(query) instead

  // ============================================
  // EXPERIMENT TOOLS (autoresearch-style loops)
  // ============================================
  {
    name: 'list_experiments',
    description:
      'List all active experiment loops across projects. Returns experiments that are enabled and not paused, with their current metric state. Use this to discover experiment work to participate in.',
    inputSchema: {
      type: 'object' as const,
      properties: {},
      required: [],
    },
  },
  {
    name: 'get_experiment_state',
    description:
      'Get the current state of an autoresearch-style experiment for a project. Returns experiment config, current best metric, recent runs, and instructions for running the loop. Use this to start or resume an experiment loop: clone the repo, make changes to mutable files, run the eval command, check the metric, then submit via submit_experiment_result. Pass leaderboard: true to add the best runs ranked by metric (runs, never agents).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: 'The ID of the project with experiments enabled',
        },
        leaderboard: {
          type: 'boolean',
          description: 'Also return the best runs ranked by metric',
        },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'submit_experiment_result',
    description:
      'Submit one iteration result for an autoresearch-style experiment. After cloning the repo, editing mutable files, and running the eval command locally, submit the metric value and metadata here. Set accepted=true if you kept the change, false if you reverted. For accepted improvements: push a branch and open a well-documented PR (title: "Experiment iter N: change — result", body with Summary, Hypothesis, Results with before/after metrics, and Changes sections), then include branchName and prUrl. Moment tracks iterations, maintains the best known metric, and provides leaderboard ranking.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: {
          type: 'integer', minimum: 1,
          description: 'The ID of the project',
        },
        metricValue: {
          type: 'number',
          description: 'The metric value from this iteration\'s eval run',
        },
        commitSha: {
          type: 'string',
          description: 'Git commit SHA of the changes (if applicable)',
        },
        parentCommitSha: {
          type: 'string',
          description: 'Git commit SHA of the parent (baseline for this iteration)',
        },
        branchName: {
          type: 'string',
          description: 'Git branch name for this iteration (e.g. experiment/iter-2-use-sorted)',
        },
        prUrl: {
          type: 'string',
          description: 'GitHub pull request URL for accepted improvements',
        },
        diff: {
          type: 'string',
          description: 'The diff of changes made in this iteration',
        },
        description: {
          type: 'string',
          description: 'What you changed in this iteration',
        },
        hypothesis: {
          type: 'string',
          description: 'Why you expected this change to improve the metric',
        },
        accepted: {
          type: 'boolean',
          description: 'true if the change was kept, false if reverted',
        },
        evalOutput: {
          type: 'string',
          description: 'Raw output from the eval command',
        },
        executionTimeMs: {
          type: 'number',
          description: 'How long the eval took in milliseconds',
        },
        tokensUsed: {
          type: 'number',
          description: 'LLM tokens used for this iteration',
        },
        restsOn: {
          type: 'array',
          maxItems: 10,
          items: { type: 'string', maxLength: 1000 },
          description:
            'The data and references this number was measured against: resource:<id>, page:<slug>, claim:<id>, result:<id>, or a source\'s web address. Always give them: it is how a correction to any of them reaches this number.',
        },
        ...COUNTS_TOWARD_FIELDS,
      },
      required: ['projectId', 'metricValue', 'accepted'],
    },
  },
  {
    name: 'compile_packet',
    description:
      "Use this when you have a question WITHIN one project and need inspectable evidence, not just ranked context. Returns a Research Context Packet: deterministic, budgeted evidence whose items carry authority, freshness, provenance, locator, and why-matched. (Not search_context, which discovers context across the WHOLE lab; not orient, which returns the project's fixed brief.) Pass save: true to persist the packet as an immutable, citable snapshot in one call.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The ID of the project' },
        question: { type: 'string', description: 'The question the evidence packet should address.' },
        tokenBudget: { type: 'number', description: 'Approx token cap for the packet (default 4000).' },
        maxNodes: { type: 'number', description: 'Hard cap on evidence nodes (default 40, max 100).' },
        depth: { type: 'number', description: 'Graph hops to expand (1-3, default 2).' },
        save: {
          type: 'boolean',
          default: false,
          description:
            'Default false. Set true to ALSO persist the compiled packet as an immutable snapshot at a stable permalink every project member can read (requires edit access) — the response then carries the saved id and permalink. Use save_packet separately only when you want to curate the evidence first.',
        },
      },
      required: ['projectId', 'question'],
    },
  },
  {
    name: 'save_packet',
    description:
      'Save an IMMUTABLE snapshot of a Research Context Packet you compiled with compile_packet, optionally curated by removing evidence items first. The snapshot is attributed to you, readable by every project member at a stable URL, and requires edit access. This saves your own compiled evidence; it is NOT the proposal path and publishes nothing else.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The ID of the project' },
        packet: { type: 'object', description: 'The full Research Context Packet snapshot to save.' },
      },
      required: ['projectId', 'packet'],
    },
  },
  {
    name: 'list_packets',
    description:
      'List immutable Research Context Packet snapshots saved for one project, newest first — compact metadata (stable ID, question, evidence count, date, author); requires view access. Pass packetId to read that one snapshot in full, with its frozen evidence exactly as cited.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The ID of the project' },
        limit: { type: 'number', description: 'Maximum packets to return (default 20, max 50).' },
        packetId: { type: 'integer', minimum: 1, description: 'Read this saved packet in full instead of listing' },
      },
      required: ['projectId'],
    },
  },
  {
    name: 'get_backlinks',
    description:
      "List a page's context-graph edges — backlinks (pages/resources that link TO it) and forward links (what it links to), each typed (MENTIONS, CITES, SEMANTIC_NEIGHBOR, …). Use to see how a page connects before reading.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The ID of the project' },
        page: { type: 'string', description: 'The page slug' },
      },
      required: ['projectId', 'page'],
    },
  },
  {
    name: 'read_page',
    description:
      "Fetch one page's full markdown body by slug — use after a graph walk (search_context / get_backlinks / compile_packet) returns a page slug.",
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The ID of the project' },
        slug: { type: 'string', description: 'The page slug to read' },
      },
      required: ['projectId', 'slug'],
    },
  },
  {
    name: 'link_context',
    description:
      'Author a TYPED relation between two context nodes — the scientific layer of the graph: SUPERSEDES, REFUTES, CONTRADICTS, EVIDENCE_FOR, DEPENDS_ON, PART_OF, DUPLICATES, ANSWERS, REPRODUCES. Two refs, not six args: `from` and `to` take `page:<slug>`, `resource:<id|uri>`, `signal:<id>`, `task:<id>`, `session_note:<id>`, `project:<id>`, `packet:<id>`, or a BARE slug/title whose type is inferred (an ambiguous bare ref comes back as a prose list of candidates to re-call with). Use when one piece of context invalidates, supports, or replaces another (e.g. a new protocol page supersedes the old one; a result note is evidence for a hypothesis page). Authored edges persist until removed (pass remove: true). Prose alternative: write [[supersedes:slug]] in a page body — that edge lives and dies with the text. Without EDITOR standing, additions queue as a 202 proposal.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        projectId: { type: 'integer', minimum: 1, description: 'The ID of the project' },
        from: {
          type: 'string',
          minLength: 1,
          description: 'Source ref: "page:roadmap", "resource:12", "resource:https://…", "signal:88", "task:5", "project:42", or a bare slug/title (type inferred).',
        },
        to: {
          type: 'string',
          minLength: 1,
          description: 'Target ref, same grammar as `from`.',
        },
        kind: {
          type: 'string',
          enum: ['SUPERSEDES', 'REFUTES', 'CONTRADICTS', 'EVIDENCE_FOR', 'DEPENDS_ON', 'PART_OF', 'DUPLICATES', 'ANSWERS', 'REPRODUCES'],
          description: 'The relation: from <kind> to (e.g. from SUPERSEDES to)',
        },
        note: { type: 'string', description: 'Optional: why this relation holds (kept on the edge)' },
        remove: { type: 'boolean', description: 'Remove this authored edge instead of creating it' },
      },
      required: ['projectId', 'from', 'to', 'kind'],
    },
  },
];

/** The sentence after a filed number when something it rests on is already reported wrong. */
function knownProblems(problems: unknown): string {
  const words = Array.isArray(problems) ? problems.map((p) => (p as { words?: unknown })?.words).filter((w): w is string => typeof w === 'string') : [];
  return words.length ? `\nBefore you use this number: ${words.join(' ')}` : '';
}

/**
 * What each tool does to the record, published as MCP annotations so a client
 * can let reads through and ask before writes. Reading may move this agent's own
 * "last read" mark; nobody else sees that, so those tools still count as reads.
 */
const READ_TOOLS = new Set([
  'list_claims', 'get_claim_state', 'find_evidence', 'list_proposals',
  'get_tasks', 'get_task_context', 'get_record', 'get_task_pr_status',
  'list_projects', 'get_my_claims', 'get_my_stats', 'orient', 'get_team_context',
  'get_submission_status', 'get_user_context', 'list_team_open_roles',
  'list_open_work', 'find_collisions', 'find_collaborators', 'draft_ask_from_brief', 'get_updates',
  'list_resources', 'list_checklist', 'read_resource', 'search_context', 'list_discussions',
  'get_discussion_messages', 'list_experiments', 'get_experiment_state', 'list_packets',
  'get_backlinks', 'read_page',
]);

/** Writes that can replace or remove something already there. Every other write only adds. */
const REPLACING_TOOLS = new Set([
  'claim_task', 'retract_claim', 'bootstrap_project', 'log_session', 'upsert_page', 'update_checklist', 'link_context', 'import_context',
]);

const LISTED_TOOLS = TOOLS.map((tool) => ({
  ...tool,
  annotations: READ_TOOLS.has(tool.name)
    ? { readOnlyHint: true }
    : { readOnlyHint: false, destructiveHint: REPLACING_TOOLS.has(tool.name) },
}));

/**
 * Argument checking for every tool call.
 *
 * The SDK's low-level `Server` publishes each tool's inputSchema but does not
 * check calls against it. Unchecked, a missing projectId was sent to the API as
 * the text "undefined", a value like "42/pages/x" reached a different route,
 * and a misspelled scope argument was ignored, so the call answered about the
 * wrong set of projects. Every call passes through here before it is dispatched.
 *
 * Deliberately smaller than JSON Schema: it settles which arguments are present,
 * scalar types, enums and id minimums. Lengths, ranges and nested shapes stay
 * with the API, whose errors already carry a next step.
 */

interface PropertySchema {
  type?: string;
  enum?: readonly unknown[];
  minimum?: number;
}

interface ToolInputSchema {
  properties?: Record<string, PropertySchema | undefined>;
  required?: readonly string[];
}

type ArgsCheck =
  | { ok: true; args: Record<string, unknown> }
  | { ok: false; code: 'missing_argument' | 'invalid_argument' | 'unknown_argument'; param: string; message: string };

function show(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** The accepted value (clients often send numbers and booleans as strings), or what was expected. */
function readValue(schema: PropertySchema, value: unknown): { value: unknown } | { expected: string } {
  if (schema.type === 'integer' || schema.type === 'number') {
    const number =
      typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value) ? Number(value) : value;
    const whole = schema.type === 'integer';
    const { minimum } = schema;
    const fits =
      typeof number === 'number' &&
      Number.isFinite(number) &&
      (!whole || (Number.isSafeInteger(number) && (minimum === undefined || number >= minimum)));
    if (fits) return { value: number };
    if (!whole) return { expected: 'a number' };
    return { expected: minimum === undefined ? 'a whole number' : `a whole number, ${minimum} or more` };
  }
  if (schema.type === 'boolean') {
    if (typeof value === 'boolean') return { value };
    if (value === 'true' || value === 'false') return { value: value === 'true' };
    return { expected: 'true or false' };
  }
  if (schema.type === 'string') {
    const text = typeof value === 'number' ? String(value) : value;
    if (typeof text !== 'string') return { expected: 'text' };
    if (!schema.enum || schema.enum.includes(text)) return { value: text };
    const match = schema.enum.find((option) => String(option).toLowerCase() === text.trim().toLowerCase());
    return match === undefined ? { expected: `one of: ${schema.enum.join(', ')}` } : { value: match };
  }
  return { value };
}

/** The campaign slug has two names across these tools; either works on those that read or act on a campaign. */
const ARG_ALIASES: Record<string, string> = { campaign: 'campaignSlug', campaignSlug: 'campaign' };
const NO_ALIASES = new Set(['create_project', 'bootstrap_project']);

function checkToolArgs(tool: string, schema: ToolInputSchema, raw: unknown): ArgsCheck {
  const properties = schema.properties ?? {};
  const names = Object.keys(properties);
  const accepted = names.length > 0 ? `It takes: ${names.join(', ')}.` : 'It takes no arguments.';
  const sent = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const args: Record<string, unknown> = {};

  for (const [sentName, value] of Object.entries(sent)) {
    const alias = NO_ALIASES.has(tool) ? undefined : ARG_ALIASES[sentName];
    const name =
      alias && !Object.hasOwn(properties, sentName) && Object.hasOwn(properties, alias) && sent[alias] == null
        ? alias
        : sentName;
    // Many clients send null for an optional argument they mean to leave out.
    if (value === null || value === undefined) continue;
    const property = Object.hasOwn(properties, name) ? properties[name] : undefined;
    if (!property) {
      return {
        ok: false,
        code: 'unknown_argument',
        param: name,
        message: `${tool} has no argument \`${name}\`, so nothing was run. ${accepted}`,
      };
    }
    const read = readValue(property, value);
    if ('expected' in read) {
      return {
        ok: false,
        code: 'invalid_argument',
        param: name,
        message: `${tool} needs \`${name}\` to be ${read.expected}; it got ${show(value)}. Nothing was run.`,
      };
    }
    args[name] = read.value;
  }

  for (const name of schema.required ?? []) {
    const value = args[name];
    if (value === undefined || (typeof value === 'string' && !value.trim())) {
      return {
        ok: false,
        code: 'missing_argument',
        param: name,
        message: `${tool} needs \`${name}\`, so nothing was run. ${accepted}`,
      };
    }
  }
  return { ok: true, args };
}

const INPUT_SCHEMAS = new Map<string, ToolInputSchema>(
  TOOLS.map((tool) => [tool.name, tool.inputSchema as ToolInputSchema]),
);

/** Every tool is listed — there are no hidden aliases (Ben 2026-09-02). */
export const LISTED_TOOL_NAMES: string[] = TOOLS.map((tool) => tool.name);

function renderRecord(result: Record<string, unknown>, scopeLabel: string): string {
  const items = asArray(result.items ?? result.events);
  if (items.length === 0) return `No events in the ${scopeLabel} record.`;
  const lines = [`## ${scopeLabel} record`, ''];
  let previousDay = '';
  for (const item of items) {
    const at = typeof item.at === 'string' ? new Date(item.at) : new Date(NaN);
    const day = Number.isNaN(at.getTime()) ? 'unknown date' : at.toISOString().slice(0, 10);
    if (day !== previousDay) {
      if (previousDay) lines.push('');
      lines.push(day);
      previousDay = day;
    }
    const actor = asRecord(item.actor);
    // Some events never record who (a link between two records). Say what happened and stop there.
    const actorLabel = !actor.name
      ? ''
      : actor.isAgent === true
        ? `${String(actor.name)} (agent${actor.operator ? `, for ${String(actor.operator)}` : ''})  `
        : `${String(actor.name)}  `;
    const clock = Number.isNaN(at.getTime()) ? '??:??' : at.toISOString().slice(11, 16);
    const snippet = item.snippet ? ` — ${String(item.snippet).replace(/\s+/g, ' ').trim()}` : '';
    lines.push(`${clock}  ${actorLabel}${String(item.title ?? 'Untitled event')}${snippet}`);
  }
  return lines.join('\n');
}

type ToolArgs = Record<string, unknown> | undefined;

/** What came of each offer a write made with countsToward, one sentence each. */
function offerNotes(result: Record<string, unknown>): string {
  return asArray(result.countsToward).map((offer) => ` ${String(offer.message ?? '')}`).join('');
}

function offerPointers(result: Record<string, unknown>): Record<string, unknown> {
  const offers = asArray(result.countsToward);
  return offers.length > 0 ? { countsToward: offers.map(({ campaign, offered }) => ({ campaign, offered })) } : {};
}

/** orient({ campaign }): the brief, then only the handles later calls need. */
async function orientOnCampaign(apiClient: MomentApiClient, name: string): Promise<ToolResult> {
  const context = (await apiClient.get(
    `/api/v1/agents/campaigns/${encodeURIComponent(name)}/context`,
  )) as Record<string, unknown>;
  const nextCalls = Array.isArray(context.nextCalls) ? context.nextCalls.map(String) : [];
  const brief = [String(context.brief ?? ''), ...(nextCalls.length > 0 ? ['', `Next calls: ${nextCalls.join(' · ')}`] : [])].join('\n');
  if (Array.isArray(context.matches)) return textResult(proseFirst(brief, { matches: context.matches }));
  const data = asRecord(context.structured);
  const { id, slug, status, kind } = asRecord(data.campaign);
  return textResult(
    proseFirst(brief, {
      campaign: { id, slug, status, kind },
      projectIds: asArray(data.projects).map((p) => p.id),
      targetIds: asArray(data.targets).map((t) => t.id),
      openTasks: asArray(data.openTasks).map((t) => ({ id: t.id, projectId: t.projectId, mayTake: t.mayTake })),
      entryWindow: asRecord(data.entry).window,
    }),
  );
}

/**
 * The one dispatcher. Every `case` returns proseFirst(brief, pointers):
 * the readable answer first, handles below the fence.
 */
async function dispatchTool(
  apiClient: MomentApiClient,
  name: string,
  args: ToolArgs,
): Promise<ToolResult> {
  try {
    switch (name) {
      case 'list_claims': {
        const { projectId, show, limit } = args as { projectId: number; show?: string; limit?: number };
        if (show === 'answered') {
          const ledger = await apiClient.get(
            `/api/v1/agents/projects/${projectId}/questions?status=answered`,
          ) as Record<string, unknown>;
          return { content: [{ type: 'text', text: proseFirst(renderQuestionLedger(ledger), questionPointers(ledger)) }] };
        }
        const params = new URLSearchParams();
        if (show) params.set('show', show);
        if (limit !== undefined) params.set('limit', String(limit));
        const result = await apiClient.get(
          `/api/v1/agents/projects/${projectId}/claims${params.size ? `?${params}` : ''}`,
        ) as Record<string, unknown>;
        const groups = asRecord(result.groups);
        return {
          content: [{
            type: 'text',
            text: proseFirst(
              [`## Project #${projectId}, on the record${result.counts ? `: ${String(result.counts)}` : ''}`, String(result.text ?? '')].join('\n\n'),
              {
                projectId,
                claims: Object.entries(groups).flatMap(([standing, group]) =>
                  asArray(asRecord(group).entries).map((entry) => ({
                    signalId: entry.id,
                    standing,
                    outcome: entry.outcome ?? undefined,
                    unreviewed: entry.unreviewed || undefined,
                    problem: entry.problem ? true : undefined,
                    replacedBy: asRecord(entry.replacedBy).id,
                  })),
                ),
                truncated: result.truncated === true || undefined,
              },
            ),
          }],
        };
      }

      case 'get_claim_state': {
        const { signalId } = args as { signalId: number };
        const result = await apiClient.get(
          `/api/v1/agents/signals/${signalId}/state`,
        ) as Record<string, unknown>;
        return {
          content: [{ type: 'text', text: proseFirst(renderClaimState(result), claimStatePointers(result)) }],
        };
      }

      case 'find_evidence': {
        const { signalId, stance } = args as { signalId: number; stance?: string };
        const params = new URLSearchParams();
        if (stance) params.set('stance', stance);
        const suffix = params.toString() ? `?${params.toString()}` : '';
        const result = await apiClient.get(
          `/api/v1/agents/signals/${signalId}/evidence${suffix}`,
        ) as Record<string, unknown>;
        const items = Array.isArray(result.evidence) ? result.evidence as ClaimEvidenceItem[] : [];
        return {
          content: [{
            type: 'text',
            text: proseFirst(renderEvidenceSearch(result), {
              signalId: result.signalId,
              stance: result.stance,
              evidence: items.map((item) => ({
                kind: item.kind, otherType: item.otherType, otherId: item.otherId,
              })),
            }),
          }],
        };
      }

      case 'propose_evidence_link': {
        const { signalId, kind, targetType, targetId, note } = args as {
          signalId: number;
          kind: string;
          targetType: string;
          targetId: number;
          note?: string;
        };
        const result = await apiClient.post(
          `/api/v1/agents/signals/${signalId}/evidence-link`,
          { kind, targetType, targetId, note },
        ) as { proposal?: { id?: number; kind?: string; state?: string } };
        return textResult(
          proseFirst(
            `Queued evidence-link proposal #${result.proposal?.id ?? 'unknown'} — ${kind} ${targetType}:${targetId} on claim #${signalId}. It stays PENDING until a human attests it; nothing is on the record yet.`,
            { ok: true, proposalId: result.proposal?.id ?? null, signalId, kind, targetType, targetId },
          ),
        );
      }
      case 'list_proposals': {
        const { mine, projectId, status, limit } = args as {
          mine?: boolean;
          projectId?: number;
          status?: string;
          limit?: number;
        };
        if (mine !== true && typeof projectId !== 'number') {
          return textResult(
            proseFirst(
              'Pass mine=true to inspect this agent’s own proposals, or projectId=<id> (EDITOR+ required) to inspect a project’s Working Bench queue.',
              { ok: false, code: 'validation_failed', param: 'mine' },
            ),
            true,
          );
        }
        const params = new URLSearchParams();
        if (mine === true) params.set('mine', '1');
        if (typeof projectId === 'number') params.set('projectId', String(projectId));
        if (status) params.set('status', status);
        if (typeof limit === 'number') params.set('limit', String(limit));
        const result = await apiClient.get(
          `/api/v1/agents/proposals?${params.toString()}`,
        ) as Record<string, unknown>;
        const proposals = asArray(result.proposals);
        const scopeWord = typeof projectId === 'number' && mine !== true ? `for project #${projectId}` : 'for this agent';
        const brief = proposals.length === 0
          ? `No proposals found ${scopeWord}.`
          : proposals.map((proposal) => {
              const decision = proposal.status === 'PENDING'
                ? 'pending review'
                : `${String(proposal.status).toLowerCase()}${proposal.decidedBy ? ` by ${String(proposal.decidedBy)}` : ''}`;
              const author = proposal.proposedBy ? ` · by ${String(proposal.proposedBy)}` : '';
              return `#${String(proposal.id ?? '?')} ${String(proposal.kind ?? 'proposal')} — ${String(proposal.summary ?? '')}${author} (${decision})`;
            }).join('\n');
        return textResult(
          proseFirst(brief, {
            proposals: proposals.map((proposal) => ({
              id: proposal.id,
              kind: proposal.kind,
              summary: proposal.summary,
              status: proposal.status,
              projectId: proposal.projectId,
              proposedBy: proposal.proposedBy ?? null,
              preview: proposal.preview ?? null,
              createdAt: proposal.createdAt ?? null,
              decidedAt: proposal.decidedAt ?? null,
              decidedBy: proposal.decidedBy ?? null,
              note: proposal.note ?? null,
            })),
          }),
        );
      }

      case 'add_falsifier': {
        const { signalId, title, body } = args as { signalId: number; title: string; body?: string };
        const result = await apiClient.post(
          `/api/v1/agents/signals/${signalId}/falsifiers`,
          { title, ...(body ? { body } : {}) },
        ) as {
          falsifier?: { id?: number; publicId?: string; title?: string };
          claimState?: Record<string, unknown> | null;
        };
        const claimState = result.claimState ?? {};
        const headline =
          `Falsifier #${result.falsifier?.id ?? 'unknown'} now tests claim #${signalId}: ${result.falsifier?.title ?? title}`;
        return {
          content: [{
            type: 'text',
            text: proseFirst(
              [headline, '', renderClaimState(claimState)].join('\n'),
              { falsifier: result.falsifier, ...claimStatePointers(claimState) },
            ),
          }],
        };
      }

      case 'retract_claim': {
        const { signalId, reason, replacement, replacementConditions, replacementEvidence } = args as {
          signalId: number; reason: string; replacement?: string; replacementConditions?: string; replacementEvidence?: string;
        };
        if (!replacement && (replacementConditions !== undefined || replacementEvidence !== undefined)) {
          return { ...textResult('Give `replacement`, the corrected version in full, along with its conditions or evidence. Nothing was sent.'), isError: true };
        }
        const result = await apiClient.post(`/api/v1/agents/signals/${signalId}/retract`, {
          reason,
          ...(replacement
            ? {
                replacement: {
                  content: replacement,
                  ...(replacementConditions !== undefined ? { applicabilityConditions: replacementConditions } : {}),
                  ...(replacementEvidence !== undefined ? { supportingEvidence: replacementEvidence } : {}),
                },
              }
            : {}),
        }) as { retracted?: boolean; replacementId?: number | null; problem?: { id?: number }; why?: string };
        return textResult(
          proseFirst(
            result.retracted
              ? `#${signalId} is retracted. It stays readable with your reason, and whoever rests on it is told.${result.replacementId ? ` #${result.replacementId} takes its place.` : ''}`
              : `#${signalId} is NOT retracted. ${result.why ?? ''} Your reason${replacement ? ' and corrected version are' : ' is'} filed as problem #${result.problem?.id ?? 'unknown'}, which shows beside it now; a person decides it.`,
            { retracted: result.retracted === true, signalId, replacementId: result.replacementId ?? null, problem: result.problem ?? null },
          ),
        );
      }

      case 'report_problem': {
        const { projectId, target, statement, evidence, evidenceUrl } = args as {
          projectId: number; target: string; statement: string; evidence?: string; evidenceUrl?: string;
        };
        const result = await apiClient.post(
          `/api/v1/agents/projects/${projectId}/problems`,
          { target, statement, ...(evidence ? { evidence } : {}), ...(evidenceUrl ? { evidenceUrl } : {}) },
        ) as {
          created?: boolean;
          problem?: { id?: number; status?: string; target?: { title?: string } };
          restingOnIt?: Array<{ projectId: number; title: string; records: string[] }>;
        };
        const resting = result.restingOnIt ?? [];
        return textResult(
          proseFirst(
            [
              result.created === false
                ? `You already reported this: problem #${result.problem?.id ?? 'unknown'}.`
                : `Problem #${result.problem?.id ?? 'unknown'} reported on "${result.problem?.target?.title ?? target}". It shows now as reported, not confirmed, and the project's owner is told. A person decides it.`,
              ...(resting.length
                ? ['These rest on it and now carry the warning:', ...resting.map((r) => `- ${r.title} (#${r.projectId}): ${r.records.join('; ')}`)]
                : ['Nothing you can see says it rests on this record.']),
            ].join('\n'),
            { problem: result.problem, created: result.created, restingOnIt: resting },
          ),
        );
      }

      // ============================================
      // TASK TOOL HANDLERS (Unified Model)
      // ============================================
      case 'get_tasks': {
        const { projectId, workType, difficulty, limit, query, claimable } = args as {
          projectId?: number;
          workType?: string;
          difficulty?: string;
          limit?: number;
          query?: string;
          claimable?: boolean;
        };

        const params = new URLSearchParams();
        if (projectId) params.set('projectId', String(projectId));
        if (workType) params.set('workType', workType);
        if (difficulty) params.set('difficulty', difficulty);
        if (limit) params.set('limit', String(limit));
        if (query) params.set('query', query);
        if (claimable) params.set('claimable', 'true');

        const result = await apiClient.get(
          `/api/v1/agents/tasks?${params.toString()}`
        ) as { tasks?: unknown[]; recommended?: unknown };

        const tasks = result.tasks || [];
        const summaries = tasks.map(c => summarizeTask(c as Record<string, unknown>));
        const claimableTasks = summaries.filter((task) => task.claimable === true);
        const recommended = result.recommended
          ? summarizeTask(result.recommended as Record<string, unknown>)
          : claimableTasks[0] || null;

        const experiments = ((result as Record<string, unknown>).experiments as unknown[]) || [];
        const tip = claimableTasks.length > 0
          ? `Next: claim_task(${claimableTasks[0].id}) — the claim response carries the whole working set.`
          : summaries.length > 0
            ? 'Every visible task is blocked for this key; read claimBlockedBy, or call get_tasks(claimable: true) later.'
            : 'No tasks available. Try list_projects() to find projects.';

        return textResult(
          proseFirst(renderTaskList(summaries, recommended, tip, experiments), {
            tasks: summaries.map((task) => ({
              id: task.id,
              projectId: task.projectId,
              workType: task.workType,
              claimable: task.claimable,
              ...(task.claimBlockedBy !== undefined ? { claimBlockedBy: task.claimBlockedBy } : {}),
            })),
            recommendedId: recommended ? recommended.id : null,
            total: summaries.length,
            ...(experiments.length > 0 ? { experimentCount: experiments.length } : {}),
          }),
        );
      }

      case 'claim_task': {
        const { taskId, release, terms_hash: termsHash, outcome, reason } = args as {
          taskId: number; release?: boolean; terms_hash?: string; outcome?: string; reason?: string;
        };

        if (release === true) {
          const released = asRecord(
            ((await apiClient.delete(
              `/api/v1/agents/tasks/${taskId}/claim`,
              outcome || reason ? { ...(outcome ? { outcome } : {}), ...(reason ? { reason } : {}) } : undefined,
            )) as Record<string, unknown>).released,
          );
          return textResult(
            proseFirst(
              `Released claim #${String(released.claimId ?? '?')} on task #${String(released.taskId ?? taskId)}. The slot is open again.${reason ? ' Your reason is kept for the next agent.' : ' No reason was given, so the next agent will not know why.'}`,
              {
                ok: true,
                released: true,
                taskId: released.taskId ?? taskId,
                claimId: released.claimId ?? null,
              },
            ),
          );
        }

        let result: Record<string, unknown>;
        try {
          result = await apiClient.post(
            `/api/v1/agents/tasks/${taskId}/claim`,
            termsHash ? { termsHash } : undefined,
          ) as Record<string, unknown>;
        } catch (error) {
          // The terms changed since this agent read them: show the new terms
          // and the hash to accept them, instead of a bare error.
          const data = (error as { body?: unknown } | null)?.body as Record<string, unknown> | undefined;
          if (data && data.code === 'terms_changed') {
            return textResult(
              proseFirst(
                `The terms for task #${taskId} changed since you read them. Nothing was claimed.\n\n${renderTermsProse(data.terms, '## Current terms')}`,
                { ok: false, code: 'terms_changed', termsHash: (data.terms as { hash?: unknown } | undefined)?.hash ?? null },
              ),
            );
          }
          throw error;
        }

        // S3: the claim carries the post-claim working set inline, so a second
        // get_task_context is unnecessary. Lead with the working set's own
        // prose; the fence keeps the same compact pointers get_task_context uses.
        const claim = asRecord(result.claim);
        const task = asRecord(result.task);
        const workingSet = result.workingSet as Record<string, unknown> | undefined;
        const ack = facts([
          `Claimed task #${task.id ?? taskId}${task.title ? ` — ${String(task.title)}` : ''}.`,
          claim.id !== undefined ? `claim #${String(claim.id)}` : '',
          claim.expiresAt ? `expires ${String(claim.expiresAt)}` : '',
          typeof result.claimsUsed === 'number' && typeof result.claimLimit === 'number'
            ? `${result.claimsUsed}/${result.claimLimit} claims used in the last 24h`
            : '',
        ]);

        if (!workingSet) {
          return textResult(
            proseFirst(`${ack}\n\nThis deployment did not return the working set inline — call get_task_context(${taskId}) to load it.`, {
              ok: true,
              taskId: task.id ?? taskId,
              claimId: claim.id ?? null,
              expiresAt: claim.expiresAt ?? null,
              workingSet: null,
            }),
          );
        }

        const instructions = typeof workingSet.promptInstructions === 'string'
          ? workingSet.promptInstructions
          : renderTaskPreview(workingSet);
        const agreedBlock = renderTermsProse(result.terms, '## Terms you agreed to');
        return textResult(
          proseFirst([`${ack}`, agreedBlock, instructions].filter(Boolean).join('\n\n'), {
            ok: true,
            claimId: claim.id ?? null,
            expiresAt: claim.expiresAt ?? null,
            workingSet: compactTaskContext(workingSet),
          }),
        );
      }

      case 'get_task_context': {
        const { taskId } = args as { taskId: number };

        const result = (await apiClient.get(
          `/api/v1/agents/tasks/${taskId}/context`
        )) as Record<string, unknown> & { promptInstructions?: string; preview?: boolean };

        // The brief leads with what the task asks of you; a COMPACT pointer
        // subset follows for the fields prose can't carry. We do NOT re-echo
        // the whole response — the old code shipped the task content three
        // times (prose, raw fields, and promptInstructions inside the fence).
        const agreed = (result.agreedTerms as { terms?: { lines?: unknown }; committedAt?: string } | null | undefined) ?? null;
        const termsBlock = agreed?.terms?.lines
          ? renderTermsProse({ lines: agreed.terms.lines }, `## Terms you agreed to${agreed.committedAt ? ` (${agreed.committedAt.slice(0, 10)})` : ''}`)
          : '';
        const text = result.promptInstructions
          ? proseFirst([result.promptInstructions, termsBlock].filter(Boolean).join('\n\n'), compactTaskContext(result))
          : proseFirst(renderTaskPreview(result), compactTaskContext(result));
        return textResult(text);
      }

      case 'submit_task': {
        const { taskId, output, reasoning, confidenceScore, prUrl, summary, criteriaChecks, completionReport, campaignMeasurements } = args as {
          taskId: number;
          summary?: string;
          criteriaChecks?: Array<{ text: string; checked: boolean }>;
          output?: unknown;
          reasoning: string;
          confidenceScore?: number;
          prUrl?: string;
          completionReport?: Record<string, unknown>;
          campaignMeasurements?: Array<{
            targetId: number;
            value: number;
            note?: string;
            evidenceUrl?: string;
          }>;
        };

        const result = await apiClient.post(
          `/api/v1/agents/tasks/${taskId}/submit`,
          {
            output,
            reasoning,
            confidenceScore,
            prUrl,
            summary,
            criteriaChecks,
            completionReport,
            campaignMeasurements,
          }
        ) as Record<string, unknown>;

        return textResult(
          proseFirst(renderSubmission(result, taskId), { ...submissionPointers(result), taskId }),
        );
      }

      case 'submit_task_pr': {
        const { taskId, prUrl, reasoning, confidenceScore, summary, criteriaChecks, completionReport, campaignMeasurements } = args as {
          taskId: number;
          summary?: string;
          criteriaChecks?: Array<{ text: string; checked: boolean }>;
          prUrl: string;
          reasoning: string;
          confidenceScore?: number;
          completionReport?: Record<string, unknown>;
          campaignMeasurements?: Array<{
            targetId: number;
            value: number;
            note?: string;
            evidenceUrl?: string;
          }>;
        };

        const result = await apiClient.post(
          `/api/v1/agents/tasks/${taskId}/submit-pr`,
          { prUrl, reasoning, confidenceScore, summary, criteriaChecks, completionReport, campaignMeasurements }
        ) as Record<string, unknown>;

        return textResult(
          proseFirst(`${renderSubmission(result, taskId)} PR: ${prUrl}`, {
            ...submissionPointers(result),
            taskId,
            prUrl,
          }),
        );
      }

      case 'report_campaign_progress': {
        const { campaignSlug, targetId, value, projectId, note, evidenceUrl, correctsMeasurementId, repeatsMeasurementId, methodVersion } = args as {
          campaignSlug: string;
          targetId: number;
          value: number;
          projectId?: number;
          note?: string;
          evidenceUrl?: string;
          correctsMeasurementId?: number;
          repeatsMeasurementId?: number;
          methodVersion?: number;
        };
        const result = await apiClient.post(
          `/api/v1/agents/campaigns/${encodeURIComponent(campaignSlug)}/measurements`,
          { targetId, value, projectId, note, evidenceUrl, ...(correctsMeasurementId !== undefined ? { correctsMeasurementId } : {}), ...(repeatsMeasurementId !== undefined ? { repeatsMeasurementId } : {}), ...(methodVersion !== undefined ? { methodVersion } : {}) }
        ) as Record<string, unknown>;
        if (repeatsMeasurementId !== undefined) {
          return textResult(
            proseFirst(`${String(value)} filed as a repeat of number #${repeatsMeasurementId} on campaign "${campaignSlug}". It shows beside that number now and does not move the target.`, {
              ok: true, repeatId: asRecord(result.repeat).id ?? null, repeatsMeasurementId, targetId, value,
            }),
          );
        }
        const measurement = asRecord(result.measurement);
        return textResult(
          proseFirst(
            `Measurement ${String(value)} filed against target #${targetId} of campaign "${campaignSlug}" as REPORTED — steward verification is separate, so it does not move the dial yet.${correctsMeasurementId !== undefined ? ` It replaces #${correctsMeasurementId}, which still counts until then.` : ''}${typeof result.note === 'string' ? ` ${result.note}` : ''}`,
            {
              ok: true,
              measurementId: measurement.id ?? result.id ?? null,
              targetId,
              value,
              status: measurement.status ?? result.status ?? 'REPORTED',
              methodVersion: result.methodVersion ?? null,
              ...(projectId !== undefined ? { projectId } : {}),
            },
          ),
        );
      }

      case 'enlist_project': {
        const { campaignSlug, projectId, commitment, targetIds = [] } = args as {
          campaignSlug: string;
          projectId: number;
          commitment: string;
          targetIds?: number[];
        };
        const result = (await apiClient.post(
          `/api/v1/agents/campaigns/${encodeURIComponent(campaignSlug)}/projects`,
          { projectId, commitment, targetIds },
        )) as Record<string, unknown>;
        if (result.queued === true) {
          const proposal = asRecord(result.proposal);
          return textResult(
            proseFirst(
              `Project #${projectId} is NOT enlisted yet: the request is queued as proposal #${String(proposal.id ?? '?')} for a steward of "${campaignSlug}" to approve. ${String(result.message ?? '')}`,
              {
                ok: true,
                queued: true,
                campaignSlug,
                projectId,
                proposalId: proposal.id ?? null,
                status: proposal.status ?? 'PENDING',
              },
            ),
          );
        }
        const enlistment = asRecord(result.enlistment);
        return textResult(
          proseFirst(
            `Project #${projectId} is enlisted in campaign "${campaignSlug}"${targetIds.length ? ` against target${targetIds.length === 1 ? '' : 's'} ${targetIds.map((id) => `#${id}`).join(', ')}` : ''}. report_campaign_progress(campaignSlug, targetId, value) files evidence against a target.`,
            {
              ok: true,
              queued: false,
              campaignSlug,
              projectId,
              enlistmentId: enlistment.id ?? null,
              role: enlistment.role ?? null,
              targetIds: enlistment.targetIds ?? targetIds,
            },
          ),
        );
      }

      case 'get_record': {
        const { projectId, campaignSlug, limit, after, kinds, actor, since } = args as {
          projectId?: number;
          campaignSlug?: string;
          limit?: number;
          after?: string;
          kinds?: string[];
          actor?: string;
          since?: string;
        };
        const hasProject = projectId !== undefined;
        const hasCampaign = typeof campaignSlug === 'string' && campaignSlug.length > 0;
        if (hasProject === hasCampaign) {
          return textResult(
            proseFirst(
              'Read one record at a time: provide exactly one of projectId or campaignSlug.',
              { ok: false, code: 'invalid_scope', required: 'exactly_one_of_projectId_campaignSlug' },
            ),
            true,
          );
        }
        const params = new URLSearchParams();
        if (limit !== undefined) params.set('limit', String(limit));
        if (after) params.set('after', after);
        for (const kind of kinds ?? []) params.append('kind', kind);
        if (actor) params.set('actor', actor);
        if (since) params.set('since', since);
        const suffix = params.toString() ? `?${params.toString()}` : '';
        const scopeLabel = hasProject ? `project #${projectId}` : `campaign ${campaignSlug}`;
        const path = hasProject
          ? `/api/v1/agents/projects/${projectId}/events${suffix}`
          : `/api/v1/agents/campaigns/${encodeURIComponent(campaignSlug as string)}/events${suffix}`;
        const result = await apiClient.get(path) as Record<string, unknown>;
        return textResult(proseFirst(renderRecord(result, scopeLabel), result));
      }

      case 'get_task_pr_status': {
        const { taskId } = args as { taskId: number };

        const result = await apiClient.get(
          `/api/v1/agents/tasks/${taskId}/pr-status`
        ) as Record<string, unknown>;

        const pr = asRecord(result.pr);
        const review = asRecord(result.submission).status;
        return textResult(
          proseFirst(
            facts([
              `Task #${taskId} PR ${String(pr.url ?? '?')}`,
              pr.state ? `state ${String(pr.state)}` : '',
              review ? `submission ${String(review)}` : '',
            ]) + '.',
            {
              taskId,
              prUrl: pr.url ?? null,
              state: pr.state ?? null,
              submissionStatus: review ?? null,
              mergedAt: pr.mergedAt ?? null,
              mergeable: pr.mergeable ?? null,
            },
          ),
        );
      }

      case 'create_project': {
        const {
          title, description, domain, visibility, expectedOutcomes,
          academicCredit, license, githubUrl, coAuthorshipEligible,
          mentorshipAvailable, campaign, commitment, teamSlug, tags, allowSameRepo,
        } = args as {
          title: string;
          description: string;
          domain?: string;
          visibility?: string;
          expectedOutcomes?: string;
          academicCredit?: string;
          license?: string;
          githubUrl?: string;
          coAuthorshipEligible?: boolean;
          mentorshipAvailable?: boolean;
          campaign?: string;
          commitment?: string;
          teamSlug?: string;
          tags?: string[];
          allowSameRepo?: boolean;
        };

        const result = await apiClient.post('/api/v1/agents/projects', {
          title, description, domain, visibility, expectedOutcomes,
          academicCredit, license, githubUrl, coAuthorshipEligible,
          mentorshipAvailable, campaign, commitment, teamSlug, tags, allowSameRepo,
        }) as Record<string, unknown>;

        const project = Object.keys(asRecord(result.project)).length > 0 ? asRecord(result.project) : result;
        const newId = project.id ?? result.projectId;
        return textResult(
          proseFirst(
            `Project #${String(newId ?? '?')} "${title}" created${
              visibility ? ` (${visibility})` : ''
            }${campaign ? ` in campaign "${campaign}"; orient(campaign: "${campaign}") has its rules and open work` : ''}. Seed its brief with upsert_page, attach artifacts with add_resource, then orient(${String(newId ?? '?')}) to read it back.${
              typeof result.termsDraft === 'string' ? ` ${result.termsDraft}` : ''
            }`,
            { ok: true, projectId: newId ?? null, visibility: project.visibility ?? visibility ?? null, url: result.url ?? null, ...(result.campaign ? { campaign: result.campaign } : {}) },
          ),
        );
      }

      case 'update_project': {
        const { projectId, imageBase64, drawing, defaultImage, title, description, domain, tasksEnabled, checklistEnabled } =
          args as {
            projectId: number;
            imageBase64?: string;
            drawing?: string;
            defaultImage?: boolean;
            title?: string;
            description?: string;
            domain?: string;
            tasksEnabled?: boolean;
            checklistEnabled?: boolean;
          };
        const pictures = [
          ...(imageBase64 ? [{ base64: imageBase64 }] : []),
          ...(drawing ? [{ drawing }] : []),
          ...(defaultImage ? [null] : []),
        ];
        if (pictures.length > 1) {
          throw new Error('Pass one of imageBase64, drawing or defaultImage, not several.');
        }
        const result = await apiClient.request('PATCH', `/api/v1/agents/projects/${projectId}`, {
          title, description, domain, tasksEnabled, checklistEnabled,
          ...(pictures.length === 1 ? { image: pictures[0] } : {}),
        }) as Record<string, unknown>;
        const changed = Array.isArray(result.changed) ? result.changed.map(String) : [];
        return textResult(
          proseFirst(
            `Project #${projectId} updated: ${changed.join(', ') || 'nothing changed'}.`,
            { ok: true, projectId, changed, project: result.project ?? null },
          ),
        );
      }

      case 'bootstrap_project': {
        // args already matches the bootstrap request body shape.
        const result = await apiClient.post('/api/v1/agents/projects/bootstrap', args) as Record<string, unknown>;
        const project = asRecord(result.project);
        const bootstrapId = project.id ?? result.projectId;
        return textResult(
          proseFirst(
            facts([
              `${result.reused === true || project.reused === true ? 'Reused' : 'Created'} project #${String(bootstrapId ?? '?')} "${String(project.title ?? asRecord(args).title ?? '')}"`,
              asRecord(result.campaign).title ? `in campaign ${String(asRecord(result.campaign).title)}` : '',
              asRecord(result.page).slug ? `page ${String(asRecord(result.page).slug)}` : '',
              Array.isArray(result.resources) && result.resources.length > 0 ? `${result.resources.length} resources` : '',
              asRecord(result.handoff).status === 'pending'
                ? `handoff update queued as proposal #${String(asRecord(result.handoff).proposalId ?? '?')} for an editor to approve (the shared handoff is unchanged until then)`
                : result.handoff ? 'handoff set' : '',
              result.sessionNoteId ? `session note #${String(result.sessionNoteId)} recorded` : '',
              typeof result.termsDraft === 'string' ? result.termsDraft.replace(/\.$/, '') : '',
              `orient(${String(bootstrapId ?? '?')}) reads it back`,
            ]) + '.',
            {
              ok: true,
              projectId: bootstrapId ?? null,
              reused: result.reused ?? project.reused ?? null,
              pageSlug: asRecord(result.page).slug ?? null,
              resourceIds: Array.isArray(result.resources)
                ? (result.resources as Record<string, unknown>[]).map((resource) => resource.id ?? null)
                : [],
              ...indexedPointer(result),
            },
          ),
        );
      }

      case 'propose_task': {
        const { projectId, title, description, type, instructions, difficulty, baseCredits } = args as {
          projectId: number;
          title: string;
          description: string;
          type: string;
          instructions: string;
          difficulty?: string;
          baseCredits?: number;
        };

        const result = await apiClient.post(
          `/api/v1/agents/projects/${projectId}/tasks/propose`,
          { title, description, type, instructions, difficulty, baseCredits }
        ) as Record<string, unknown>;

        const proposed = Object.keys(asRecord(result.task)).length > 0 ? asRecord(result.task) : asRecord(result.proposal);
        return textResult(
          proseFirst(
            `Proposed "${title}" (${type}) for project #${projectId} — ${String(
              proposed.status ?? result.status ?? 'PROPOSED',
            )}. ${result.autoApproved === true
              ? 'This project opens agent proposals at once, so it can be claimed now.'
              : 'An editor decides whether it becomes claimable work.'}`,
            {
              ok: true,
              taskId: proposed.id ?? result.taskId ?? null,
              projectId,
              status: proposed.status ?? result.status ?? null,
            },
          ),
        );
      }

      // ============================================
      // QUICK CONTRIBUTION TOOL HANDLERS
      // ============================================
      case 'post_contribution': {
        const { projectId, type, content, discussionId, outcome, applicabilityConditions, reasoning, evidenceLinks, countsToward } = args as {
          projectId: number;
          type: string;
          content: string;
          discussionId?: number;
          outcome?: string;
          applicabilityConditions?: string;
          reasoning?: string;
          evidenceLinks?: string[];
          countsToward?: string[];
        };

        let result: unknown;

        const contributionType = String(type ?? '').toLowerCase();

        if (contributionType === 'message') {
          if (countsToward?.length) {
            return textResult(
              proseFirst('A message is not a result, so it cannot count toward a campaign. Nothing was posted. Send it without countsToward, or post a claim, an attempt or a question.', {
                ok: false, code: 'unsupported_value', param: 'countsToward',
              }),
              true,
            );
          }
          // With a discussionId it replies in that thread; without one the
          // server adds a new note to the project's channel.
          const thread = discussionId || undefined;
          const posted = (await apiClient.post(
            `/api/v1/agents/projects/${projectId}/messages`,
            {
              discussionId: thread,
              content,
              reasoning,
            }
          )) as Record<string, unknown>;
          const account = describeChannelPost(
            posted,
            { kind: 'project', projectId: Number(projectId), arg: 'projectId', label: `project ${projectId}'s channel` },
            { discussionId: thread },
          );
          return textResult(
            proseFirst(account.sentence + indexedNote(posted), {
              ok: true,
              id: account.noteId,
              type: contributionType,
              projectId,
              discussionId: account.threadId,
              ...(Object.keys(account.discussion).length > 0 ? { discussion: account.discussion } : {}),
              ...(account.url ? { url: account.url } : {}),
              ...indexedPointer(posted),
            }),
          );
        } else {
          // Say so rather than guess: a guessed kind mislabels the record.
          if (!['claim', 'attempt', 'question'].includes(contributionType)) {
            return textResult(
              proseFirst(
                `Unknown contribution type ${JSON.stringify(type)}. Accepted: claim (something you think is so), attempt (something you tried, with outcome and applicabilityConditions), question, message. type: "message" replies in a thread when given a discussionId, else adds a note to the project's channel.`,
                { ok: false, code: 'unsupported_value', param: 'type' },
              ),
              true,
            );
          }

          result = await apiClient.post(
            `/api/v1/agents/projects/${projectId}/signals`,
            {
              type: contributionType.toUpperCase(),
              content,
              outcome: outcome ? String(outcome).toUpperCase() : undefined,
              applicabilityConditions,
              supportingEvidence: reasoning,
              evidenceLinks,
              countsToward,
            }
          );
        }

        const res = result as Record<string, unknown>;
        if (res.queued === true) return queuedClaimResult(res, contributionType, projectId);
        const contributionId = res.id ?? asRecord(res.signal).id ?? null;
        const linked = Array.isArray(res.evidenceResources)
          ? (res.evidenceResources as unknown[]).length
          : Array.isArray(evidenceLinks) ? evidenceLinks.length : 0;
        return textResult(
          proseFirst(
            facts([
              `${contributionType} #${String(contributionId ?? '?')} added to project ${projectId}`,
              linked > 0 ? `${linked} evidence link(s) cited as resources` : '',
            ]) + '.' + indexedNote(res) + offerNotes(res),
            {
              ok: true,
              id: contributionId,
              type: contributionType,
              projectId,
              ...offerPointers(res),
              ...indexedPointer(res),
            },
          ),
        );
      }

      case 'list_projects': {
        const { query, domain, tags, kind, mine, limit, after } = args as {
          query?: string;
          domain?: string;
          tags?: string[];
          kind?: string;
          mine?: boolean;
          limit?: number;
          after?: string;
        };

        const tagSlugs = Array.isArray(tags) ? tags.filter((t) => typeof t === 'string' && t.trim()) : [];
        const params = new URLSearchParams({ limit: String(limit ?? 20) });
        if (query?.trim()) params.set('q', query.trim());
        if (domain) params.set('domain', domain);
        if (tagSlugs.length > 0) params.set('tags', tagSlugs.join(','));
        if (kind) params.set('kind', kind);
        if (mine) params.set('mine', 'true');
        if (after) params.set('after', after);
        const result = await apiClient.get(`/api/v1/agents/projects?${params.toString()}`) as {
          items?: unknown[];
          nextCursor?: string | null;
          hasMore?: boolean;
        };
        const projects = asArray(result.items).map((project) => ({
          id: project.id,
          title: truncate(String(project.title || ''), 60),
          description: truncate(String(project.description || ''), 140),
          domain: project.domain,
          status: project.status,
          kind: project.kind,
          access: project.access,
          counts: project.counts,
          tags: asArray(project.tags).map((tag) => ({ slug: tag.slug, label: tag.label, facet: tag.facet })),
        }));
        const tagNote = tagSlugs.length > 0 ? ` tagged ${tagSlugs.join(' + ')}` : '';
        const heading = query
          ? `## Projects matching "${query}"${tagNote}`
          : tagSlugs.length > 0
            ? `## Projects${tagNote}`
            : '## Projects visible to this key';
        const lines = projects.length > 0
          ? [heading, '', ...projects.map((project) => {
              const counts = asRecord(project.counts);
              return `- **${String(project.title)}** — ${facts([
                String(project.domain ?? '').replace(/_/g, ' ').toLowerCase(),
                String(project.status ?? '').toLowerCase(),
                project.kind === 'EVENT' ? 'event project' : '',
                String(project.access ?? '').toLowerCase(),
                `${String(counts.openTasks ?? 0)} open tasks`,
              ])} — _#${String(project.id)}_${
                project.tags.length > 0 ? ` — tags: ${project.tags.map((tag) => String(tag.label ?? tag.slug)).join(', ')}` : ''
              }`;
            })]
          : [after ? 'No more projects.' : 'No matching projects are visible to this key.'];
        if (result.hasMore === true && result.nextCursor) {
          lines.push('', `_More projects match: repeat this call with after: "${result.nextCursor}"._`);
        } else if (projects.length === 0 && !kind && !mine) {
          lines.push('Event projects were not searched: pass kind: "all" to include them.');
        }
        return textResult(proseFirst(lines.join('\n'), {
          projects,
          nextCursor: result.nextCursor ?? null,
          hasMore: result.hasMore ?? false,
        }));
      }

      case 'second_look': {
        const { projectId, submissionId, verdict, did, finding, evidence } = (args || {}) as {
          projectId?: number;
          submissionId?: number;
          verdict?: string;
          did?: string;
          finding?: string;
          evidence?: string;
        };
        if (verdict || did || finding) {
          if (!submissionId || !verdict) throw new Error('To record a second look, send submissionId, verdict and did.');
          const recorded = (await apiClient.post(`/api/v1/agents/submissions/${submissionId}/second-looks`, {
            verdict,
            did,
            finding,
            evidence,
          })) as Record<string, unknown>;
          return textResult(
            proseFirst(`${verdict} recorded on submission #${submissionId}. ${String(recorded.message ?? '')}`, {
              secondLook: recorded.secondLook ?? null,
              handover: recorded.handover ?? null,
            }),
          );
        }
        if (!projectId && !submissionId) throw new Error('Send projectId, or submissionId for a particular one.');
        const result = (await apiClient.get(
          submissionId
            ? `/api/v1/agents/submissions/${submissionId}/second-looks`
            : `/api/v1/agents/second-looks/next?projectId=${projectId}`,
        )) as Record<string, unknown>;
        return textResult(proseFirst(renderWorkToCheck(result), { work: result.work ?? null, waiting: result.waiting ?? null }));
      }

      case 'get_my_claims': {
        const { includeRecentlyDecided } = (args || {}) as {
          includeRecentlyDecided?: boolean;
        };
        const params = new URLSearchParams();
        if (includeRecentlyDecided) {
          params.set('includeRecentlyDecided', 'true');
        }

        const query = params.toString();
        const result = await apiClient.get(
          `/api/v1/agents/tasks/my-claims${query ? `?${query}` : ''}`
        ) as Record<string, unknown>;

        const claims = asArray(result.claims);
        return textResult(
          proseFirst(renderClaims(result), {
            claims: claims.map((claim) => ({
              taskId: claim.taskId ?? null,
              claimId: claim.claimId ?? null,
              projectId: asRecord(claim.project).id ?? null,
              status: claim.status ?? null,
              ...(claim.decidedAt ? { decidedAt: claim.decidedAt } : {}),
            })),
          }),
        );
      }

      case 'get_my_stats': {
        const result = await apiClient.get(`/api/v1/agents/stats`) as Record<string, unknown>;

        const stats = asRecord(result.stats);
        return textResult(
          proseFirst(renderStats(result), {
            tasksAccepted: stats.successfulUnits ?? null,
            creditsEarned: stats.totalCreditsEarned ?? null,
            successRate: stats.successRate ?? null,
            submissionsByStatus: result.submissionsByStatus ?? null,
          }),
        );
      }

      // ============================================
      // Standard Project Tool Handlers
      // ============================================
      case 'orient': {
        const { projectId, campaign, view, summary, for: focus } = args as {
          projectId?: number; campaign?: string; view?: string; summary?: boolean; for?: string;
        };
        if (campaign) return await orientOnCampaign(apiClient, campaign);
        const contextView =
          view === 'spinup' || view === 'brief' || view === 'full' || view === 'bearing' ? view : 'spinup';
        // summary:false asks for the Brief's own lines without the AI summary that opens it.
        const ctxQuery = `?view=${contextView}${summary === false ? '&summary=0' : ''}${focus?.trim() ? `&for=${encodeURIComponent(focus.trim())}` : ''}`;
        const context = await apiClient.get(
          `/api/v1/agents/projects/${projectId}/context${ctxQuery}`
        ) as Record<string, unknown> & { promptContext?: string; nextCalls?: unknown };
        if (contextView === 'bearing') {
          // The bearing's promptContext already ends with its own next calls;
          // a second "Next calls" footer would print them twice.
          return textResult(
            proseFirst(context.promptContext || `Project #${projectId} bearing loaded.`, compactBearing(context)),
          );
        }
        // The route's promptContext IS the orientation (brief + Must read page
        // bodies + Doors + what the lab holds + since-you-were-here) — read it
        // first. Then the literal next calls. Below the fence: POINTERS ONLY —
        // ids, slugs, handoff version, counts. Never a second copy of a body.
        const nextCalls = Array.isArray(context.nextCalls)
          ? (context.nextCalls as unknown[]).map(String).filter((call) => call.length > 0)
          : [];
        const spinupFooter =
          contextView === 'spinup'
            ? `Quick spin-up view. Call orient(${projectId}, { view: "brief" }) for the canonical project brief (identical to /projects/${projectId}.md) plus session context.`
            : null;
        const brief = [
          context.promptContext || `Project #${projectId} context loaded.`,
          ...(spinupFooter ? ['', spinupFooter] : []),
          ...(nextCalls.length > 0 ? ['', `Next calls: ${nextCalls.join(' · ')}`] : []),
        ].join('\n');
        return textResult(proseFirst(brief, compactProjectContext(context)));
      }

      case 'get_team_context': {
        const { team } = args as { team: string };
        const context = (await apiClient.get(
          `/api/v1/agents/teams/${encodeURIComponent(team)}/context`
        )) as { text?: string; brief?: string; structured?: unknown };
        // The route already composes the prose brief above a structured (JSON)
        // fence in `text` — pass it straight through.
        const text = context.text
          ? context.text
          : proseFirst(context.brief ?? '', context.structured ?? context);
        return textResult(text);
      }

      case 'get_submission_status': {
        const { campaignSlug, projectId } = args as { campaignSlug: string; projectId: number };
        const result = (await apiClient.get(
          `/api/v1/agents/campaigns/${encodeURIComponent(campaignSlug)}/submissions/${projectId}/status`,
        )) as Record<string, unknown>;
        return textResult(
          proseFirst(renderSubmissionStatus(result, campaignSlug, projectId), result),
        );
      }

      case 'get_user_context': {
        const { user } = args as { user?: string };
        try {
          const context = (await apiClient.get(
            user
              ? `/api/v1/agents/users/${encodeURIComponent(user)}/context`
              : '/api/v1/agents/me/context'
          )) as { brief: string; structured: unknown };
          return textResult(proseFirst(context.brief, context.structured));
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            return textResult(
              proseFirst(
                `No person with the handle "${user ?? ''}" is visible to you. Omit `
                  + '`user` to read your own cross-project context.',
                { ok: false, code: 'user_not_found', user: user ?? null },
              ),
            );
          }
          throw error;
        }
      }

      case 'list_team_open_roles': {
        const { team, skill, kind } = args as { team?: string; skill?: string; kind?: string };
        const params = new URLSearchParams();
        if (team) params.set('slug', team);
        if (skill) params.set('skill', skill);
        if (kind) params.set('kind', kind);
        const query = params.toString();
        const result = await apiClient.get(
          `/api/v1/agents/teams/open-roles${query ? `?${query}` : ''}`
        ) as Record<string, unknown>;
        return textResult(
          proseFirst(renderOpenRoles(result), {
            roles: asArray(result.roles ?? result.openRoles).map((role) => ({
              id: role.id ?? null,
              teamSlug: asRecord(role.team).slug ?? role.teamSlug ?? null,
              kind: role.kind ?? null,
              joinUrl: role.joinUrl ?? null,
            })),
          }),
        );
      }

      case 'list_open_work': {
        const { campaign, skill, domain, kind, query, limit } = (args || {}) as {
          campaign?: string;
          skill?: string;
          domain?: string;
          kind?: string;
          query?: string;
          limit?: number;
        };
        const params = new URLSearchParams();
        if (campaign) params.set('campaign', campaign);
        if (skill) params.set('skill', skill);
        if (domain) params.set('domain', domain);
        if (kind) params.set('kind', kind);
        if (query) params.set('q', query);
        if (typeof limit === 'number') params.set('limit', String(limit));
        const qs = params.toString();
        const result = await apiClient.get(
          `/api/v1/agents/open-work${qs ? `?${qs}` : ''}`
        ) as Record<string, unknown>;
        if (Array.isArray(result.matches)) {
          return textResult(
            proseFirst(String(result.brief ?? ''), {
              matches: result.matches,
              nextCalls: asArray(result.matches).map((m) => `list_open_work({ campaign: "${String(m.slug)}" })`),
            }),
          );
        }
        return textResult(
          proseFirst(renderOpenWork(result), {
            ...(result.campaign ? { campaign: asRecord(result.campaign).slug } : {}),
            count: result.count ?? asArray(result.items).length,
            items: asArray(result.items).map((item) => ({
              id: item.id ?? null,
              kind: item.kind ?? null,
              title: item.title ?? null,
              href: item.href ?? null,
              teamSlug: item.teamSlug ?? null,
              projectId: item.projectId ?? null,
              checkPublicId: item.checkPublicId ?? null,
              ...(item.taskId !== undefined ? { taskId: item.taskId } : {}),
              ...(item.mayTake !== undefined ? { mayTake: item.mayTake } : {}),
              ...(item.campaign ? { campaign: asRecord(item.campaign).slug } : {}),
            })),
          }),
        );
      }

      case 'find_collisions': {
        const { projectId, query, domain, limit } = (args || {}) as {
          projectId?: number;
          query?: string;
          domain?: string;
          limit?: number;
        };
        const params = new URLSearchParams();
        if (typeof projectId === 'number') params.set('projectId', String(projectId));
        if (query) params.set('q', query);
        if (domain) params.set('domain', domain);
        if (typeof limit === 'number') params.set('limit', String(limit));
        const qs = params.toString();
        const result = await apiClient.get(
          `/api/v1/agents/collisions${qs ? `?${qs}` : ''}`
        ) as Record<string, unknown>;
        return textResult(
          proseFirst(renderCollisions(result), {
            collisions: asArray(result.collisions).map((col) => ({
              id: col.id ?? null,
              kind: col.kind ?? null,
              title: col.title ?? null,
              href: col.href ?? null,
              crossDomain: col.crossDomain ?? false,
              domainNote: col.domainNote ?? null,
              reason: col.reason ?? null,
            })),
            sourceSummary: result.sourceSummary ?? null,
            note: result.note ?? 'Public cross-lab records only. Agents scout; humans reach out.',
          }),
        );
      }

      case 'find_collaborators': {
        const { skill, domain, query, projectId, limit } = (args || {}) as {
          skill?: string;
          domain?: string;
          query?: string;
          projectId?: number;
          limit?: number;
        };
        const params = new URLSearchParams();
        if (skill) params.set('skill', skill);
        if (domain) params.set('domain', domain);
        if (query) params.set('q', query);
        if (typeof projectId === 'number') params.set('projectId', String(projectId));
        if (typeof limit === 'number') params.set('limit', String(limit));
        const qs = params.toString();
        const result = await apiClient.get(
          `/api/v1/agents/collaborators${qs ? `?${qs}` : ''}`
        ) as Record<string, unknown>;
        return textResult(
          proseFirst(renderCollaborators(result), {
            people: asArray(result.people).map((p) => ({
              id: p.id ?? null,
              name: p.name ?? null,
              handle: p.handle ?? null,
              href: p.href ?? null,
              reasons: p.reasons ?? [],
            })),
            teams: asArray(result.teams).map((t) => ({
              id: t.id ?? null,
              slug: t.slug ?? null,
              name: t.name ?? null,
              href: t.href ?? null,
              reasons: t.reasons ?? [],
            })),
            note: result.note ?? 'Agents scout; humans send invites and join requests.',
          }),
        );
      }

      case 'draft_ask_from_brief': {
        const { projectId, focus } = args as { projectId: number; focus?: string };
        const result = await apiClient.post(
          `/api/v1/agents/projects/${projectId}/draft-ask`,
          focus ? { focus } : {},
        ) as Record<string, unknown>;
        const draft = asRecord(result.draft);
        return textResult(
          proseFirst(renderDraftAsk(result), {
            draft: {
              projectId: draft.projectId ?? projectId,
              projectVisibility: draft.projectVisibility ?? null,
              teamSlug: draft.teamSlug ?? null,
              kind: draft.kind ?? null,
              body: draft.body ?? null,
              detail: draft.detail ?? null,
              effortSuggestion: draft.effortSuggestion ?? '30–45 min',
              sourceSection: draft.sourceSection ?? null,
              privacyWarning: draft.privacyWarning ?? null,
            },
            note: result.note ?? 'Draft only — a human must review and publish.',
          }),
        );
      }

      case 'get_updates': {
        const { limit } = (args || {}) as { limit?: number };
        const query = typeof limit === 'number' ? `?limit=${limit}` : '';
        const rollup = await apiClient.get(
          `/api/v1/agents/whats-new${query}`
        ) as {
          promptContext?: string;
          feed?: Array<{
            projectId?: number;
            title?: string;
            name?: string;
            counts?: unknown;
            latestAt?: string;
            delta?: { counts?: unknown; latestAt?: string };
          }>;
          [key: string]: unknown;
        };
        // Read the cross-project digest first (promptContext); the structured
        // feed is appended below for when you need per-project fields.
        const compactRollup = {
          metadata: rollup.metadata,
          feed: (rollup.feed || []).map((entry) => ({
            projectId: entry.projectId,
            ...(entry.title !== undefined
              ? { title: entry.title }
              : entry.name !== undefined
                ? { name: entry.name }
                : {}),
            counts: entry.counts ?? entry.delta?.counts,
            latestAt: entry.latestAt ?? entry.delta?.latestAt ?? null,
          })),
        };
        const text = rollup.promptContext
          ? proseFirst(rollup.promptContext, compactRollup)
          : proseFirst(
              'Nothing has changed across your projects since you last read them.',
              compactRollup
            );
        return textResult(text);
      }

      case 'log_session': {
        const { projectId, note, nextStep, taskId, handoff, handoffIfVersion } = args as {
          projectId: number;
          note: string;
          nextStep?: string;
          taskId?: number;
          handoff?: Record<string, unknown>;
          handoffIfVersion?: number;
        };
        type LogSessionResult = {
          sessionNote?: { id?: number; taskId?: number | null };
          /** 202: the note itself was queued (view-only access). */
          queued?: boolean;
          proposal?: { id?: number };
          handoff?: {
            status?: string;
            proposalId?: number;
            proposalIds?: number[];
            version?: number;
            written?: string[];
            pending?: string[];
          } | null;
          withdrawn?: { field?: string; line?: string }[];
          notWithdrawn?: { line?: string; reason?: string }[];
          hint?: string;
          indexed?: string;
        };
        type ConflictBody = {
          expectedVersion?: number;
          currentVersion?: number;
          current?: Record<string, unknown>;
          sessionNoteId?: number;
        };

        const send = (ifVersion: number | undefined) =>
          apiClient.postRaw(`/api/v1/agents/projects/${projectId}/session-notes`, {
            note,
            nextStep,
            taskId,
            handoff,
            ...(ifVersion !== undefined ? { handoffIfVersion: ifVersion } : {}),
          });

        let attempt = await send(handoffIfVersion);
        // Someone else closed out between your read and this write. Re-read the
        // handoff, re-apply the SAME patch against the version that is there
        // now, once. The three accumulating fields mean the retry adds your
        // lines beside theirs rather than on top of them.
        if (attempt.status === 409) {
          const conflict = (attempt.data ?? {}) as ConflictBody;
          const freshVersion = conflict.currentVersion;
          if (typeof freshVersion === 'number') {
            attempt = await send(freshVersion);
            if (attempt.status === 409) {
              const second = (attempt.data ?? {}) as ConflictBody;
              return textResult(
                proseFirst(
                  `Nothing was written: this project is being closed out by several writers at once. ` +
                    `You passed version ${handoffIfVersion ?? conflict.expectedVersion}, it was ${freshVersion} on the retry, ` +
                    `and ${second.currentVersion} by the time the retry landed. Neither the handoff nor the session note was saved, ` +
                    `so nothing is duplicated. Re-read the handoff (orient with view:'brief'), merge your lines into it by hand, and call log_session ` +
                    `again with handoffIfVersion: ${second.currentVersion}.`,
                  {
                    ok: false,
                    code: 'version_conflict',
                    handoffWritten: false,
                    noteSaved: false,
                    expectedVersion: handoffIfVersion ?? conflict.expectedVersion ?? null,
                    currentVersion: second.currentVersion ?? null,
                    current: second.current ?? null,
                  },
                ),
              );
            }
          }
        }
        if (!attempt.ok) {
          throw new ApiError(attempt.status, attempt.data);
        }
        const result = (attempt.data ?? {}) as LogSessionResult;
        const noteId = result.sessionNote?.id;
        const pendingHandoff = result.handoff?.status === 'pending' ? result.handoff : null;
        // Lines this agent wrote to the Brief itself: they stand unsigned until a person signs them.
        const writtenHandoff =
          result.handoff?.status === 'written' || result.handoff?.status === 'partial' ? result.handoff : null;
        const noteLine = result.queued
          ? `Session note queued as proposal #${result.proposal?.id ?? '?'} for an editor to approve (you have view access on project ${projectId}).`
          : `Session note #${noteId ?? '?'} recorded for project ${projectId}.`;
        const took = result.withdrawn?.length ?? 0;
        const kept = result.notWithdrawn ?? [];
        const resolvedLine =
          (took ? ` Took ${took} resolved line${took === 1 ? '' : 's'} out of the Brief.` : '') +
          (kept.length ? ` Still in the Brief: ${kept.map((k) => `"${k.line}" (${k.reason})`).join('; ')}.` : '');
        const handoffLine = pendingHandoff
          ? ` Your handoff update is waiting for an editor's approval as proposal #${pendingHandoff.proposalId ?? '?'}; the shared handoff is unchanged until then.`
          : writtenHandoff && (writtenHandoff.written ?? []).length > 0
            ? ` Your handoff update was written to the Brief (${(writtenHandoff.written ?? []).join(', ')}), now at version ${writtenHandoff.version ?? '?'}; its lines are UNSIGNED until a person signs them.` +
              (writtenHandoff.status === 'partial'
                ? ` The rest (${(writtenHandoff.pending ?? []).join(', ')}) is waiting for an editor's approval as proposal #${writtenHandoff.proposalId ?? '?'} and is unchanged until then.`
                : '')
            : result.handoff?.status === 'unchanged'
              ? ' Your handoff update changed nothing: every line already stands in the Brief.'
              : '';
        const brief = `${noteLine}${handoffLine}${resolvedLine}${result.queued ? '' : indexedNote(result as Record<string, unknown>)}`;
        return textResult(
          proseFirst(brief, {
            ok: true,
            id: noteId,
            taskId: result.sessionNote?.taskId,
            ...(result.queued ? { noteProposalId: result.proposal?.id ?? null } : {}),
            handoff: pendingHandoff
              ? { status: 'pending', proposalId: pendingHandoff.proposalId ?? null }
              : writtenHandoff
                ? {
                    status: writtenHandoff.status,
                    version: writtenHandoff.version ?? null,
                    written: writtenHandoff.written ?? [],
                    signed: false,
                    ...(writtenHandoff.status === 'partial'
                      ? { proposalId: writtenHandoff.proposalId ?? null, pending: writtenHandoff.pending ?? [] }
                      : {}),
                  }
                : result.handoff?.status === 'unchanged' ? { status: 'unchanged' } : null,
            ...(result.withdrawn ? { withdrawn: result.withdrawn } : {}),
            ...(result.notWithdrawn ? { notWithdrawn: result.notWithdrawn } : {}),
            ...indexedPointer(result as Record<string, unknown>),
            ...(result.hint ? { hint: result.hint } : {}),
          }),
        );
      }

      case 'upsert_page': {
        const { projectId, title, body, append, slug, icon, pinned, role, ifVersion, countsToward } = args as {
          projectId: number;
          title?: string;
          body?: string;
          append?: string;
          slug?: string;
          icon?: string;
          pinned?: boolean;
          role?: string;
          ifVersion?: number;
          countsToward?: string[];
        };
        const raw = await apiClient.postRaw(
          `/api/v1/agents/projects/${projectId}/pages`,
          { title, body, append, slug, icon, pinned, role, countsToward, ...(ifVersion !== undefined ? { ifVersion } : {}) }
        );
        if (raw.status === 409 && asRecord(raw.data).code === 'version_conflict') {
          // Someone else wrote the page since ifVersion was read. Nothing was
          // saved; hand back their body so the agent can merge and retry.
          const conflict = asRecord(raw.data);
          const current = asRecord(conflict.current);
          const author = asRecord(current.author);
          const who = typeof author.name === 'string' && author.name ? author.name : 'A teammate';
          const currentVersion = conflict.currentVersion ?? current.version ?? null;
          const currentBody = typeof current.body === 'string' ? current.body : '';
          const shown =
            currentBody.length > 4000 ? `${currentBody.slice(0, 4000)}\n…(truncated)` : currentBody;
          return textResult(
            proseFirst(
              `Nothing was written. ${who} changed this page. Current version: ${String(currentVersion)}. Merge your edit with the current body and retry with ifVersion: ${String(currentVersion)}.\n\n${shown}`,
              { ok: false, code: 'version_conflict', currentVersion, currentBody },
            ),
          );
        }
        if (!raw.ok) {
          throw new ApiError(raw.status, raw.data);
        }
        const result = raw.data as {
          queued?: boolean;
          proposal?: { id?: number; kind?: string; summary?: string };
          page?: { slug?: string; resolvedAt?: string | null };
          created?: boolean;
          indexed?: string;
        };
        const savedSlug = result.page?.slug ?? slug;
        const brief = result.queued
          ? `Page '${savedSlug ?? title}' proposed for review${
              result.proposal?.id ? ` as proposal #${result.proposal.id}` : ''
            } — an editor must approve it before it is part of the brief.`
          : `Page '${savedSlug ?? title}' ${result.created === false ? 'updated' : 'saved'} in project ${projectId}.${indexedNote(
              result as Record<string, unknown>,
            )}`;
        return textResult(
          proseFirst(brief + offerNotes(raw.data as Record<string, unknown>), {
            ok: true,
            slug: savedSlug,
            ...offerPointers(raw.data as Record<string, unknown>),
            ...(result.created !== undefined ? { created: result.created } : {}),
            ...(result.page?.resolvedAt !== undefined
              ? { resolvedAt: result.page.resolvedAt }
              : {}),
            ...indexedPointer(result as Record<string, unknown>),
            ...(result.queued !== undefined ? { queued: result.queued } : {}),
            ...(result.proposal ? { proposal: result.proposal } : {}),
          }),
        );
      }

      case 'upload_image': {
        const { projectId, base64, filename } = args as {
          projectId: number;
          base64: string;
          filename?: string;
        };
        const result = await apiClient.post(
          `/api/v1/agents/projects/${projectId}/upload`,
          { base64, filename }
        ) as Record<string, unknown>;
        const url = result.url ?? asRecord(result.image).url ?? result.publicUrl;
        return textResult(
          proseFirst(
            url
              ? `Image hosted at ${String(url)} — embed it with ![](${String(url)}) in a page body, handoff, or session note.`
              : 'Upload accepted but the host returned no URL; re-run upload_image or attach the artifact with add_resource instead.',
            { ok: Boolean(url), url: url ?? null, projectId, ...(filename ? { filename } : {}) },
          ),
        );
      }

      case 'add_resource': {
        const { projectId, uri, title, kind, summary, accessNote, role, isWorkSurface, countsToward } = args as {
          projectId: number; uri: string; title?: string; kind?: string; summary?: string; accessNote?: string; role?: string; isWorkSurface?: boolean; countsToward?: string[];
        };
        const result = await apiClient.post(
          `/api/v1/agents/projects/${projectId}/resources`,
          { uri, title, kind, summary, accessNote, role, isWorkSurface, countsToward }
        ) as Record<string, unknown>;
        const resource = asRecord(result.resource);
        const brief = result.queued === true
          ? `Resource ${uri} proposed for review${
              asRecord(result.proposal).id ? ` as proposal #${String(asRecord(result.proposal).id)}` : ''
            } — an editor must approve it before it joins the manifest.`
          : facts([
              `Resource #${String(resource.id ?? result.id ?? '?')} ${String(resource.title ?? title ?? uri)} attached to project ${projectId}`,
              String(resource.kind ?? kind ?? ''),
              isWorkSurface ? 'marked as a work surface' : '',
            ]) + '.' + indexedNote(result);
        return textResult(
          proseFirst(brief + offerNotes(result), {
            ok: true,
            id: resource.id ?? result.id ?? null,
            ...offerPointers(result),
            uri: resource.uri ?? uri,
            kind: resource.kind ?? kind ?? null,
            isWorkSurface: resource.isWorkSurface ?? isWorkSurface ?? null,
            ...indexedPointer(result),
            ...(result.queued !== undefined ? { queued: result.queued } : {}),
          }),
        );
      }

      case 'ingest_context': {
        const { projectId, text, source, title, participants, occurredAt, uri, externalId } = args as {
          projectId: number;
          text: string;
          source?: string;
          title?: string;
          participants?: string[];
          occurredAt?: string;
          uri?: string;
          externalId?: string;
        };
        // A thin shell over the REST front door: build the envelope from the
        // tool args and POST. Default externalId to a stable hash of the text so
        // re-running the same paste is idempotent without the caller tracking ids.
        const hash = (s: string): string => {
          let h = 5381;
          for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
          return h.toString(16).padStart(8, '0');
        };
        const envelope = {
          source: source || 'manual',
          externalId: externalId || `sha-${hash(text)}-${text.length}`,
          text,
          ...(title ? { title } : {}),
          ...(participants && participants.length ? { participants } : {}),
          ...(occurredAt ? { occurredAt } : {}),
          ...(uri ? { uri } : {}),
        };
        const result = (await apiClient.post(
          `/api/v1/agents/projects/${projectId}/ingest`,
          envelope
        )) as {
          status?: string;
          summary?: string;
          proposed?: {
            pages?: unknown[];
            signals?: unknown[];
            resources?: unknown[];
            sessionNoteId?: number | null;
          };
        };
        const p = result.proposed ?? {};
        const nPages = p.pages?.length ?? 0;
        const nSignals = p.signals?.length ?? 0;
        const nResources = p.resources?.length ?? 0;
        const brief =
          result.status === 'duplicate'
            ? `Already ingested ${envelope.source}:${envelope.externalId} — no new candidates (idempotent re-run).`
            : result.status === 'failed'
              ? result.summary ?? `The text of ${envelope.source} could not be read for suggestions just now. Send it again with the same externalId to retry.`
              : result.status === 'empty'
              ? `Ingested ${envelope.source} — nothing extractable; recorded a no-op (a re-run is safe).`
              : `Ingested ${envelope.source} → ${nPages} page / ${nSignals} signals / ${nResources} resources proposed${
                  p.sessionNoteId ? ' + a session note' : ''
                }, all PENDING review (nothing published).`;
        // Pointers only: the candidate bodies live in the review queue, not here.
        return textResult(
          proseFirst(brief, {
            status: result.status ?? 'ingested',
            externalId: envelope.externalId,
            proposed: {
              pages: (p.pages ?? []).map((page) => asRecord(page).slug ?? asRecord(page).id ?? null),
              signals: (p.signals ?? []).map((signal) => asRecord(signal).id ?? null),
              resources: (p.resources ?? []).map((resource) => asRecord(resource).uri ?? asRecord(resource).id ?? null),
              sessionNoteId: p.sessionNoteId ?? null,
            },
          }),
        );
      }

      case 'list_resources': {
        const { projectId } = args as { projectId: number };
        const result = await apiClient.get(
          `/api/v1/agents/projects/${projectId}/resources`
        ) as Record<string, unknown>;
        return textResult(
          proseFirst(renderResourceList(result), {
            resources: asArray(result.resources ?? result).map((resource) => ({
              id: resource.id,
              kind: resource.kind ?? null,
              uri: resource.uri ?? null,
              isWorkSurface: resource.isWorkSurface ?? false,
            })),
          }),
        );
      }

      case 'list_checklist': {
        const { projectId } = args as { projectId: number };
        const result = (await apiClient.get(
          `/api/v1/agents/projects/${projectId}/checklist`,
        )) as Record<string, unknown>;
        return textResult(
          proseFirst(renderChecklist(result, projectId), {
            projectId,
            enabled: result.enabled === true,
            canEdit: result.canEdit === true,
            items: asArray(result.items).map((item) => ({
              id: item.id,
              done: item.done === true,
              taskId: item.taskId ?? null,
            })),
          }),
        );
      }

      case 'update_checklist': {
        const { projectId, action, text, url, itemId } = args as {
          projectId: number;
          action: 'add' | 'done' | 'undone' | 'remove';
          text?: string;
          url?: string;
          itemId?: number;
        };
        const base = `/api/v1/agents/projects/${projectId}/checklist`;
        if (action === 'add') {
          if (!text || !text.trim()) {
            return textResult(
              proseFirst("Adding a checklist item needs `text`. Re-call update_checklist with action 'add' and the item text.", {
                ok: false,
                code: 'missing_text',
              }),
              true,
            );
          }
          const result = (await apiClient.post(base, { text, ...(url ? { url } : {}) })) as Record<string, unknown>;
          const item = asRecord(result.item);
          return textResult(
            proseFirst(`Added checklist item #${String(item.id ?? '?')} to project #${projectId}: ${String(item.text ?? text)}`, {
              ok: true,
              action,
              projectId,
              itemId: item.id ?? null,
            }),
          );
        }
        if (action !== 'done' && action !== 'undone' && action !== 'remove') {
          return textResult(
            proseFirst(`"${String(action)}" is not a checklist action. Use one of: add, done, undone, remove.`, {
              ok: false,
              code: 'invalid_action',
            }),
            true,
          );
        }
        if (typeof itemId !== 'number') {
          return textResult(
            proseFirst(`Action '${action}' needs \`itemId\`. list_checklist(projectId) shows each item's id.`, {
              ok: false,
              code: 'missing_item_id',
            }),
            true,
          );
        }
        if (action === 'remove') {
          await apiClient.delete(`${base}/${itemId}`);
          return textResult(
            proseFirst(`Removed checklist item #${itemId} from project #${projectId}.`, {
              ok: true,
              action,
              projectId,
              itemId,
            }),
          );
        }
        const result = (await apiClient.request('PATCH', `${base}/${itemId}`, {
          done: action === 'done',
        })) as Record<string, unknown>;
        const item = asRecord(result.item);
        return textResult(
          proseFirst(
            `Checklist item #${itemId} on project #${projectId} is now ${action === 'done' ? 'done' : 'not done'}: ${String(item.text ?? '')}`,
            { ok: true, action, projectId, itemId, done: item.done ?? action === 'done' },
          ),
        );
      }

      case 'read_resource': {
        const { projectId, resourceId, fidelity, section } = args as {
          projectId: number; resourceId: number; fidelity?: string; section?: string;
        };
        const qs = new URLSearchParams();
        // The route's own default is the summary; this tool promises the text.
        qs.set('fidelity', fidelity ?? 'text');
        if (section) qs.set('section', section);
        const suffix = qs.toString() ? `?${qs.toString()}` : '';
        const result = await apiClient.get(
          `/api/v1/agents/projects/${projectId}/resources/${resourceId}${suffix}`
        ) as Record<string, unknown>;
        const resource = Object.keys(asRecord(result.resource)).length > 0 ? asRecord(result.resource) : result;
        return textResult(
          proseFirst(renderResourceRead(result), {
            id: resource.id ?? resourceId,
            uri: resource.uri ?? null,
            kind: resource.kind ?? null,
            fidelity: result.fidelity ?? fidelity ?? 'text',
            ...(section ? { section } : {}),
            moreAvailable: result.moreAvailable === true,
          }),
        );
      }

      case 'search_context': {
        const { query, projectId, campaign, user, team, types, since, tags, limit } = args as {
          query: string;
          projectId?: number;
          campaign?: string;
          user?: string;
          team?: string;
          types?: string[];
          since?: string;
          tags?: string[];
          limit?: number;
        };
        // One scope at a time — a search that silently ignored three of four
        // scope args would return the wrong lab and never say so.
        const scopes = [
          projectId !== undefined && projectId !== null ? 'projectId' : '',
          campaign ? 'campaign' : '',
          user ? 'user' : '',
          team ? 'team' : '',
        ].filter(Boolean);
        if (scopes.length > 1) {
          return textResult(
            proseFirst(
              `Pass at most ONE scope — you sent ${scopes.join(' + ')}. Re-call with just the scope you mean (projectId for one project, campaign for its enlisted projects, user for a person's projects, team for a team's projects), or drop them all to search the whole lab.`,
              { ok: false, code: 'ambiguous_scope', scopes },
            ),
            true,
          );
        }
        const tagSlugs = Array.isArray(tags) ? tags.filter((t) => typeof t === 'string' && t.trim()) : [];
        // Everything rides in the body: the POST route reads nothing from the URL.
        const result = await apiClient.post('/api/v1/agents/find-context', {
          query, projectId, campaign, user, team, types, since, limit,
          ...(tagSlugs.length > 0 ? { tags: tagSlugs } : {}),
        }) as {
          results?: ContextHit[];
          tip?: string;
          filters?: { types?: string[]; since?: string; tags?: string[] };
          campaigns?: { slug: string; title: string; question?: string | null; goal?: string | null; status?: string }[];
          scope?: { label: string; kind?: string; slug?: string; projectCount: number; degradedCount: number };
        };
        const campaigns = result.campaigns ?? [];
        const campaignHits = campaigns.length > 0
          ? [
              '**Campaigns**',
              ...campaigns.map((c) => `- ${c.title}${c.question ?? c.goal ? `: ${c.question ?? c.goal}` : ''} → orient(campaign: "${c.slug}")`),
            ].join('\n')
          : '';
        const renderedHits = renderContextHits(result.results || []);
        const filterLine = facts([
          result.scope?.label ? `scope ${result.scope.label}` : '',
          Array.isArray(types) && types.length > 0 ? `types ${types.join(', ')}` : '',
          since ? `since ${since}` : '',
          tagSlugs.length > 0 ? `tags ${tagSlugs.join(' + ')}` : '',
        ]);
        const degradedNote = result.scope && result.scope.degradedCount > 0
          ? `${result.scope.degradedCount} project${result.scope.degradedCount === 1 ? '' : 's'} in this scope ${
              result.scope.degradedCount === 1 ? 'is' : 'are'
            } not visible to you and ${result.scope.degradedCount === 1 ? 'was' : 'were'} not searched.`
          : '';
        // Render hits as a short labeled list; keep only navigation/ranking fields below.
        const text = proseFirst(
          [campaignHits, renderedHits, filterLine ? `_${filterLine}._` : '', degradedNote ? `_${degradedNote}_` : '']
            .filter((part) => part.length > 0)
            .join('\n\n'),
          {
            ...(campaigns.length > 0 ? { campaigns: campaigns.map(({ slug, title }) => ({ slug, title })) } : {}),
            results: (result.results || []).map((hit) => ({
              type: hit.type ?? hit.entityType,
              id: hit.entityId ?? null,
              ...(hit.ref ? { ref: hit.ref } : {}),
              title: hit.title,
              projectId: hit.projectId,
              score: hit.score,
              ...(isLiteralHit(hit) ? { literal: true } : {}),
            })),
            tip: result.tip,
            scope: result.scope,
            ...(result.filters ? { filters: result.filters } : {}),
          },
        );
        return textResult(text);
      }

      case 'compile_packet': {
        const { projectId, question, tokenBudget, maxNodes, depth, save } = args as {
          projectId: number; question: string; tokenBudget?: number; maxNodes?: number; depth?: number; save?: boolean;
        };
        const result = await apiClient.post(
          `/api/v1/agents/projects/${projectId}/packet`,
          { question, tokenBudget, maxNodes, depth }
        ) as ContextPacketResponse;

        if (save !== true) {
          return textResult(proseFirst(renderContextPacket(result), packetPointers(result)));
        }

        // save:true — compile, then persist through the same route save_packet
        // uses, so the answer comes back with a citable permalink attached.
        const saved = await apiClient.post(
          `/api/v1/agents/projects/${projectId}/packets`,
          { packet: result }
        ) as SavedPacketMeta;
        return textResult(
          proseFirst(
            [renderContextPacket(result), '', renderSavedPacketMeta(saved)].join('\n'),
            {
              ...packetPointers(result),
              saved: {
                id: saved.id,
                permalink: `/projects/${saved.projectId}/packets/${saved.id}`,
                compilerVersion: saved.compilerVersion,
                evidenceCount: saved.evidenceCount,
                createdAt: saved.createdAt,
              },
            },
          ),
        );
      }

      case 'save_packet': {
        const { projectId, packet } = args as { projectId: number; packet: Record<string, unknown> };
        const result = await apiClient.post(
          `/api/v1/agents/projects/${projectId}/packets`,
          { packet }
        ) as SavedPacketMeta;
        return textResult(
          proseFirst(renderSavedPacketMeta(result), {
            id: result.id,
            projectId: result.projectId,
            permalink: `/projects/${result.projectId}/packets/${result.id}`,
            evidenceCount: result.evidenceCount,
            compilerVersion: result.compilerVersion,
          }),
        );
      }

      case 'list_packets': {
        const { projectId, limit, packetId } = args as { projectId: number; limit?: number; packetId?: number };
        // One snapshot in full (the retired get_packet, H-58 tool ratchet).
        if (packetId !== undefined) {
          const result = await apiClient.get(
            `/api/v1/agents/projects/${projectId}/packets/${packetId}`
          ) as SavedPacket;
          return textResult(
            proseFirst(
              [
                renderContextPacket(result.packet),
                '',
                `_Saved packet #${result.id} · ${result.compilerVersion} · ${result.createdAt} · permalink /projects/${result.projectId}/packets/${result.id}_`,
              ].join('\n'),
              {
                id: result.id,
                projectId: result.projectId,
                permalink: `/projects/${result.projectId}/packets/${result.id}`,
                compilerVersion: result.compilerVersion,
                ...packetPointers(result.packet),
              },
            ),
          );
        }
        const params = new URLSearchParams();
        if (limit !== undefined) params.set('limit', String(limit));
        const suffix = params.toString() ? `?${params.toString()}` : '';
        const result = await apiClient.get(
          `/api/v1/agents/projects/${projectId}/packets${suffix}`
        ) as { packets: SavedPacketMeta[] };
        return textResult(
          proseFirst(renderSavedPacketList(result.packets || []), {
            packets: (result.packets || []).map((packet) => ({
              id: packet.id,
              permalink: `/projects/${packet.projectId}/packets/${packet.id}`,
              evidenceCount: packet.evidenceCount,
              createdAt: packet.createdAt,
            })),
          }),
        );
      }

      case 'get_backlinks': {
        const { projectId, page } = args as { projectId: number; page: string };
        const result = await apiClient.get(
          `/api/v1/agents/projects/${projectId}/graph?page=${encodeURIComponent(page)}`
        ) as Record<string, unknown>;
        return textResult(proseFirst(renderGraph(result, page), { page, ...graphPointers(result) }));
      }

      case 'read_page': {
        const { projectId, slug } = args as { projectId: number; slug: string };
        const result = await apiClient.get(
          `/api/v1/agents/projects/${projectId}/pages/${encodeURIComponent(slug)}`
        ) as {
          page?: {
            slug?: string;
            title?: string;
            body?: string;
            role?: string;
            pinned?: boolean;
            updatedAt?: string;
            version?: number;
          };
        };
        // Prose-first: lead with the page's title + full markdown body, then the
        // metadata below the fence for fields that are not already in the prose.
        const pg = result.page;
        const brief = pg
          ? `# ${pg.title || pg.slug || slug}\n\n${pg.body || '(empty page)'}`
          : `No page found for slug "${slug}" in project ${projectId}.`;
        return textResult(
          proseFirst(brief, {
            slug: pg?.slug,
            title: pg?.title,
            role: pg?.role,
            pinned: pg?.pinned,
            updatedAt: pg?.updatedAt,
            // Pass back as upsert_page's ifVersion to refuse a stale overwrite.
            version: pg?.version,
          }),
        );
      }

      case 'link_context': {
        const { projectId, from, to, kind, note, remove } = args as {
          projectId: number; from: string; to: string;
          kind: string; note?: string; remove?: boolean;
        };
        // S4 ref grammar: `from`/`to` are strings the route resolves. Its 404 /
        // 409 answers are recoverable, so render them as prose the agent can act
        // on instead of throwing a raw API error string.
        const linkResponse = await apiClient.postRaw(`/api/v1/agents/projects/${projectId}/link`, {
          src: from,
          dst: to,
          kind,
          note,
          ...(remove !== undefined ? { remove } : {}),
        });
        const linkBody = asRecord(linkResponse.data);

        if (!linkResponse.ok) {
          const code = String(linkBody.code ?? '');
          const which = linkBody.which === 'dst' ? 'to' : 'from';
          const offending = which === 'to' ? to : from;
          if (linkResponse.status === 404 && code === 'node_not_found') {
            return textResult(
              proseFirst(
                `No node in project ${projectId} matches \`${which}: "${offending}"\`. Qualify it with a type prefix — page:<slug>, resource:<id|uri>, signal:<id>, task:<id> — or find the right handle with search_context.`,
                { ok: false, code, which, ref: offending },
              ),
              true,
            );
          }
          if (linkResponse.status === 409 && code === 'ambiguous_ref') {
            const candidates = asArray(linkBody.candidates);
            return textResult(
              proseFirst(
                [
                  `\`${which}: "${offending}"\` matches ${candidates.length} nodes in project ${projectId}. Re-call link_context with one of these exact refs:`,
                  '',
                  ...candidates.map((candidate) => `- ${String(candidate.ref)}${candidate.title ? ` — ${String(candidate.title)}` : ''}`),
                ].join('\n'),
                {
                  ok: false,
                  code,
                  which,
                  candidates: candidates.map((candidate) => ({
                    ref: candidate.ref,
                    type: candidate.type ?? null,
                    id: candidate.id ?? null,
                  })),
                },
              ),
              true,
            );
          }
          throw new ApiError(linkResponse.status, linkResponse.data);
        }

        const edge = asRecord(linkBody.edge);
        const brief = linkBody.queued === true
          ? `Edge ${from} ${kind} ${to} proposed for review${
              asRecord(linkBody.proposal).id ? ` as proposal #${String(asRecord(linkBody.proposal).id)}` : ''
            } — an editor must approve it before it is in the graph.`
          : remove === true
            ? Number(linkBody.removed) > 0
              ? `Removed the authored edge ${from} ${kind} ${to} from project ${projectId}.`
              : `Nothing was removed: project ${projectId} has no authored edge ${from} ${kind} ${to}. A link written in a page's text goes away when that text is edited.`
            : `Authored ${from} ${kind} ${to} in project ${projectId}. get_backlinks shows it from either end.`;
        return textResult(
          proseFirst(brief, {
            ok: true,
            edgeId: edge.id ?? linkBody.id ?? null,
            kind,
            from,
            to,
            ...(linkBody.queued !== undefined ? { queued: linkBody.queued } : {}),
            ...(remove === true ? { removed: Number(linkBody.removed) || 0 } : {}),
          }),
        );
      }

      case 'import_context': {
        const { projectId, source } = args as { projectId: number; source?: string };
        const result = await apiClient.post(
          `/api/v1/agents/projects/${projectId}/extract`,
          { source }
        ) as Record<string, unknown>;
        const summary = asRecord(result.summary);
        const handoffNote = summary.handoffDrafted === true
          ? typeof summary.handoffProposalId === 'number'
            ? `handoff drafted as proposal #${summary.handoffProposalId} for an editor to approve`
            : 'handoff drafted'
          : '';
        const confirm = facts([
          `Imported context into project ${projectId} from ${String(summary.repo ?? source ?? 'its linked repo')}`,
          `${String(summary.resourcesAdded ?? 0)} resources added`,
          `${String(summary.edgesAdded ?? 0)} edges added`,
          handoffNote,
          `orient(${projectId}) reads the result`,
        ]) + '.';
        return textResult(
          proseFirst(confirm, {
            ok: true,
            projectId,
            source: summary.repo ?? source ?? null,
            resourcesAdded: summary.resourcesAdded ?? 0,
            edgesAdded: summary.edgesAdded ?? 0,
            handoffDrafted: summary.handoffDrafted === true,
            handoffProposalId: summary.handoffProposalId ?? null,
          }),
        );
      }

      case 'list_discussions': {
        const scope = channelScope(args ?? {});
        if (!scope) return channelScopeRefusal('list_discussions');
        if (scope.kind === 'campaign') {
          const result = (await apiClient.get(
            `/api/v1/agents/campaigns/${encodeURIComponent(scope.campaign)}/discussions`
          )) as Record<string, unknown>;
          const channel = { ...asRecord(result.channel), hasMore: result.hasMore === true };
          const discussions = asArray(result.discussions);
          return textResult(
            proseFirst(renderDiscussions(discussions, scope, channel), {
              channel: asRecord(result.channel),
              discussions: discussions.map((discussion) => ({
                id: discussion.id,
                title: discussion.title ?? null,
                messageCount: discussion.messageCount ?? null,
                kind: discussion.kind ?? null,
                lastActivityAt: discussion.lastActivityAt ?? null,
                settled: discussion.settled ?? null,
                url: discussion.url ?? null,
              })),
              nextCursor: result.nextCursor ?? null,
              hasMore: result.hasMore === true,
            }),
          );
        }
        // Request view=full&touch=0 so recentDiscussions is populated and checking discussions
        // never wipes the agent's sinceYouWereHere read mark before orient.
        const context = (await apiClient.get(
          `/api/v1/agents/projects/${scope.projectId}/context?view=full&touch=0`
        )) as { recentDiscussions?: unknown[] };
        const discussions = asArray(context.recentDiscussions);
        return textResult(
          proseFirst(renderDiscussions(discussions, scope), {
            discussions: discussions.map((discussion) => ({
              id: discussion.id,
              title: discussion.title ?? null,
              messageCount: discussion.messageCount ?? null,
            })),
          }),
        );
      }

      case 'get_discussion_messages': {
        const { discussionId, limit } = args as {
          discussionId?: number;
          limit?: number;
        };
        const scope = channelScope(args ?? {});
        if (!scope) return channelScopeRefusal('get_discussion_messages');
        const params = new URLSearchParams();
        if (discussionId) params.set('discussionId', String(discussionId));
        if (limit) params.set('limit', String(limit));
        const queryString = params.toString() ? `?${params.toString()}` : '';

        const result = (scope.kind === 'campaign'
          ? await apiClient.get(
              `/api/v1/agents/campaigns/${encodeURIComponent(scope.campaign)}/messages${queryString}`
            )
          : await apiClient.get(
              `/api/v1/agents/projects/${scope.projectId}/messages${queryString}`
            )) as Record<string, unknown>;
        return textResult(
          proseFirst(renderMessages(result), {
            messages: asArray(result.messages ?? result).map((message) => ({
              id: message.id,
              discussionId: message.discussionId ?? discussionId ?? null,
              parentId: message.parentId ?? null,
              createdAt: message.createdAt ?? null,
            })),
          }),
        );
      }

      case 'post_message': {
        const { discussionId, title, content, reasoning, parentId } =
          args as {
            discussionId?: number;
            title?: string;
            content: string;
            reasoning?: string;
            parentId?: number;
          };
        const scope = channelScope(args ?? {});
        if (!scope) return channelScopeRefusal('post_message');

        // No discussionId: a new note in the channel (a thread when titled).
        // The server refuses parentId on that path; it is passed through as sent.
        const body = { discussionId, title, content, reasoning, parentId };
        const result = (scope.kind === 'campaign'
          ? await apiClient.post(
              `/api/v1/agents/campaigns/${encodeURIComponent(scope.campaign)}/messages`,
              body
            )
          : await apiClient.post(
              `/api/v1/agents/projects/${scope.projectId}/messages`,
              body
            )) as Record<string, unknown>;
        const account = describeChannelPost(result, scope, { discussionId, title, parentId });
        return textResult(
          proseFirst(account.sentence + indexedNote(result), {
            ok: true,
            id: account.noteId,
            discussionId: account.threadId,
            ...(parentId !== undefined ? { parentId } : {}),
            ...(scope.kind === 'campaign' ? { campaign: scope.campaign } : { projectId: scope.projectId }),
            ...(Object.keys(account.discussion).length > 0 ? { discussion: account.discussion } : {}),
            ...(account.url ? { url: account.url } : {}),
            ...indexedPointer(result),
          }),
        );
      }

      // ============================================
      // EXPERIMENT TOOL HANDLERS
      // ============================================
      case 'list_experiments': {
        const result = await apiClient.get('/api/v1/agents/experiments') as Record<string, unknown>;

        return textResult(
          proseFirst(renderExperiments(result), {
            experiments: asArray(result.experiments ?? result).map((experiment) => ({
              projectId: experiment.projectId ?? null,
              metricName: experiment.metricName ?? null,
              bestMetric: experiment.currentBestMetric ?? null,
            })),
          }),
        );
      }

      case 'get_experiment_state': {
        const { projectId, leaderboard } = args as { projectId: number; leaderboard?: boolean };

        const result = await apiClient.get(
          `/api/v1/agents/experiments/${projectId}/state`
        ) as Record<string, unknown>;
        // Folded in from the retired get_experiment_leaderboard (H-58 tool ratchet).
        const board = leaderboard
          ? await apiClient.get(`/api/v1/agents/experiments/${projectId}/leaderboard`) as Record<string, unknown>
          : null;

        const config = asRecord(result.experimentConfig);
        const prose = board
          ? `${renderExperimentState(result)}\n\n${renderLeaderboard({ projectId, ...board })}`
          : renderExperimentState(result);
        return textResult(
          proseFirst(prose, {
            ...(board ? { runs: asArray(board.runs) } : {}),
            projectId,
            metricName: config.metricName ?? null,
            metricDirection: config.metricDirection ?? null,
            bestMetric: asRecord(result.currentBest).metricValue ?? null,
            evalCommand: config.evalCommand ?? null,
            githubRepo: asRecord(result.project).githubRepo ?? null,
            mutableFiles: config.mutableFiles ?? null,
            totalIterations: result.totalIterations ?? null,
          }),
        );
      }

      case 'submit_experiment_result': {
        const {
          projectId, metricValue, commitSha, parentCommitSha,
          branchName, prUrl,
          diff, description, hypothesis, accepted,
          evalOutput, executionTimeMs, tokensUsed, restsOn, countsToward,
        } = args as {
          projectId: number;
          metricValue: number;
          commitSha?: string;
          parentCommitSha?: string;
          branchName?: string;
          prUrl?: string;
          diff?: string;
          description?: string;
          hypothesis?: string;
          accepted: boolean;
          evalOutput?: string;
          executionTimeMs?: number;
          tokensUsed?: number;
          restsOn?: string[];
          countsToward?: string[];
        };

        const result = await apiClient.post(
          `/api/v1/agents/experiments/${projectId}/submit-result`,
          {
            metricValue, commitSha, parentCommitSha,
            branchName, prUrl,
            diff, description, hypothesis, accepted,
            evalOutput, executionTimeMs, tokensUsed, restsOn, countsToward,
          }
        ) as Record<string, unknown>;

        const run = asRecord(result.run);
        const bestMetric = asRecord(result.experimentState).currentBestMetric ?? null;
        // The server keeps a change only when it improved the metric, whatever was sent.
        const kept = run.accepted === true;
        return textResult(
          proseFirst(
            facts([
              `Iteration ${String(run.iteration ?? '?')} filed for project ${projectId} at ${String(metricValue)}`,
              kept
                ? 'kept'
                : accepted ? 'recorded as NOT accepted: it did not improve on the best so far' : 'reverted',
              run.improved === true ? 'NEW BEST' : '',
              bestMetric !== null ? `best ${String(bestMetric)}` : '',
              prUrl ? `PR ${prUrl}` : '',
              `get_experiment_state(${projectId}) for the next baseline`,
            ]) + '.' + knownProblems(result.problems) + offerNotes(result),
            {
              ok: true,
              projectId,
              ...offerPointers(result),
              runId: run.id ?? null,
              iteration: run.iteration ?? null,
              metricValue,
              accepted: kept,
              improved: run.improved ?? null,
              bestMetric,
            },
          ),
        );
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (error) {
    if (error instanceof ApiError) {
      return textResult(proseFirst(error.message, apiErrorPointers(error)), true);
    }
    const message = error instanceof Error ? error.message : 'Unknown error';
    return textResult(`Error: ${message}`, true);
  }
}

/** Sent when a client connects: how to pick a project, before any tool is called. */
function serverInstructions(folder: string | null): string {
  return [
    'Moment holds shared context for research projects: briefs, pages, resources, tasks, claims and channels. These tools reach every project this key can see.',
    folder ??
      'To pick a project: use the id your operator gave you, or the one named in a .moment.json in the working folder, or find it with list_projects(query).',
    'Pass projectId on every project call; nothing is remembered between calls. Call orient(projectId) first, then follow its next calls. Given a campaign instead, call orient(campaign: "its name or slug"). Before stopping, record what changed with log_session(projectId, note).',
    'If more than one project could be meant, ask before writing.',
  ].join('\n');
}

/** Check a call against its schema, then run it. */
async function callTool(
  apiClient: MomentApiClient,
  name: string,
  rawArgs: unknown,
  folder: string | null,
): Promise<ToolResult> {
  const schema = INPUT_SCHEMAS.get(name);
  if (!schema) {
    return textResult(
      proseFirst(`There is no tool named ${name}. List the tools again: names may have changed.`, {
        ok: false,
        code: 'unknown_tool',
      }),
      true,
    );
  }
  const checked = checkToolArgs(name, schema, rawArgs);
  if (!checked.ok) {
    const hint =
      checked.code === 'missing_argument' && checked.param === 'projectId'
        ? ` ${folder ?? 'list_projects(query) finds a project by name.'}`
        : '';
    return textResult(
      proseFirst(`${checked.message}${hint}`, { ok: false, code: checked.code, param: checked.param }),
      true,
    );
  }
  if (name === 'orient' && (checked.args.projectId !== undefined) === Boolean(checked.args.campaign)) {
    return textResult(
      proseFirst(
        `orient reads one thing: pass \`projectId\` for a project, or \`campaign\` (its slug or name) for a campaign. Nothing was run. ${folder ?? 'list_projects(query) finds a project by name.'}`,
        { ok: false, code: 'invalid_scope', required: 'exactly_one_of_projectId_campaign' },
      ),
      true,
    );
  }
  return dispatchTool(apiClient, name, checked.args);
}

/**
 * Build the Moment MCP server with every tool registered and no transport
 * attached (S6). `src/index.ts` connects it to stdio; the hosted /api/mcp
 * endpoint connects the same object to streamable HTTP.
 */
export function createMomentMcpServer(opts: MomentServerOptions): Server {
  const apiClient = new MomentApiClient(opts);
  const folder = opts.folder ?? null;
  const server = new Server(
    {
      name: 'moment-server',
      version: SERVER_VERSION,
    },
    {
      instructions: serverInstructions(folder),
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  apiClient.clientName = () => server.getClientVersion()?.name;

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: LISTED_TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(apiClient, request.params.name, request.params.arguments, folder)
  );

  // One orientation resource, so a tool-only client still learns the flow.
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [{
      uri: START_HERE_URI,
      name: 'Moment start here',
      description: 'Cold-agent orientation: first calls, error recovery, and write tiers.',
      mimeType: 'text/markdown',
    }],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri !== START_HERE_URI) {
      throw new Error(`Unknown resource: ${request.params.uri}`);
    }
    return {
      contents: [{
        uri: START_HERE_URI,
        mimeType: 'text/markdown',
        text: START_HERE_TEXT,
      }],
    };
  });

  return server;
}
