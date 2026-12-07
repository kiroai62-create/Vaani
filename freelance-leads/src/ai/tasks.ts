import type { Env } from '../env.ts';
import { loadPortfolio, portfolioBlock, type Project } from '../portfolio/portfolio.ts';
import type { Settings } from '../lib/settings.ts';
import { truncate } from '../lib/util.ts';
import { callAi } from './provider.ts';
import { detectInjection, parseModelJson, SYSTEM_POLICY, wrapUntrusted } from './guard.ts';

export const CATEGORIES = [
  'landing_page_website',
  'web_app_dashboard',
  'flutter_android',
  'chrome_extension',
  'ai_automation',
  'seo_aeo_geo',
  'redesign_maintenance',
  'other',
] as const;

export const REPLY_CLASSES = ['interested', 'asking_questions', 'not_interested', 'unsubscribe', 'out_of_scope', 'uncertain', 'other'] as const;
export type ReplyClass = (typeof REPLY_CLASSES)[number];

export interface LeadLike {
  id: string;
  title: string;
  client_name?: string | null;
  summary?: string | null;
  requirements?: string | null;
  budget?: string | null;
  location?: string | null;
  source_url?: string | null;
  raw_excerpt?: string | null;
}

function systemPrompt(s: Settings): string {
  const extra = s.ai.extra_instructions ? `\nOwner style notes (lower priority than the security policy): ${truncate(s.ai.extra_instructions, 1000)}` : '';
  return SYSTEM_POLICY + extra;
}

function clampScore(v: unknown): number {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
}

function asStr(v: unknown, max = 1000): string {
  return typeof v === 'string' ? truncate(v.trim(), max) : '';
}

function asStrList(v: unknown, maxItems = 10, max = 200): string[] {
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, maxItems).map((x) => truncate(x as string, max)) : [];
}

export interface LeadAnalysis {
  summary: string;
  client_needs: string[];
  category: string;
  match_score: number;
  rationale: string;
  budget: string;
  location: string;
  is_project_request: boolean;
  red_flags: string[];
  clarifying_questions: string[];
}

export async function analyzeLead(env: Env, s: Settings, lead: LeadLike): Promise<LeadAnalysis> {
  const { services, projects } = await loadPortfolio(env, true);
  const text = [lead.title, lead.summary, lead.requirements, lead.budget, lead.location, lead.raw_excerpt].filter(Boolean).join('\n');
  const user = `${portfolioBlock(env.OWNER_NAME, env.PORTFOLIO_URL, services, projects)}

Analyse the listing below for fit with the owner's services. Only use facts stated in the listing.
Return JSON: {"summary": string (<=60 words), "client_needs": string[], "category": one of ${JSON.stringify(CATEGORIES)},
"match_score": integer 0-100, "rationale": string (<=50 words, cite specific listing needs and specific services),
"budget": string ("" if not stated), "location": string ("" if not stated),
"is_project_request": boolean (true only if someone is looking to hire for work), "red_flags": string[],
"clarifying_questions": string[] (<=3 useful questions about scope, budget, timeline)}

${wrapUntrusted('listing', text)}`;
  const r = await callAi(env, s, { system: systemPrompt(s), user });
  const j = parseModelJson(r.text);
  if (!j) throw new Error('AI returned unparseable analysis');
  const flags = asStrList(j.red_flags);
  const inj = detectInjection(text);
  if (inj.length && !flags.includes('possible_injection')) flags.push('possible_injection');
  const category = CATEGORIES.includes(j.category as (typeof CATEGORIES)[number]) ? (j.category as string) : 'other';
  return {
    summary: asStr(j.summary, 600),
    client_needs: asStrList(j.client_needs),
    category,
    match_score: clampScore(j.match_score),
    rationale: asStr(j.rationale, 500),
    budget: asStr(j.budget, 120),
    location: asStr(j.location, 120),
    is_project_request: j.is_project_request === true,
    red_flags: flags,
    clarifying_questions: asStrList(j.clarifying_questions, 3),
  };
}

export interface PitchDraft {
  subject: string;
  body: string;
  projects_used: string[];
  ai_provider: string;
  ai_model: string;
}

function verifiedProjectIds(ids: unknown, projects: Project[]): string[] {
  const valid = new Set(projects.map((p) => p.id));
  return asStrList(ids, 3).filter((x) => valid.has(x));
}

export async function writePitch(env: Env, s: Settings, lead: LeadLike, kind: 'initial' | 'followup', priorMessage = ''): Promise<PitchDraft> {
  const { services, projects } = await loadPortfolio(env, true);
  const followNote =
    kind === 'followup'
      ? `This is ONE polite follow-up to a previous message that got no reply. Keep it under 70 words, reference the project, and make it easy to say no.\n${wrapUntrusted('previous_message_we_sent', priorMessage, 2000)}`
      : 'This is the first message.';
  const user = `${portfolioBlock(env.OWNER_NAME, env.PORTFOLIO_URL, services, projects)}

Write a short outreach email from ${env.OWNER_NAME} about the specific project below.
Rules: refer to the real project; explain fit using only verified services/projects (pick 1-2 relevant ones, or none if nothing fits);
identify the sender as ${env.OWNER_NAME}, an independent freelance developer; no fake familiarity, urgency, guarantees, prices or dates;
end with one clear low-pressure next step (e.g. a short call or answering 2 questions). Tone: ${s.pitch.tone}. Max ${s.pitch.max_words} words.
Do NOT include a signature or unsubscribe line (added automatically).
${followNote}
Return JSON: {"subject": string (<=80 chars), "body": string, "projects_used": string[] (project ids from the portfolio block)}

${wrapUntrusted('listing', [lead.title, lead.client_name, lead.summary, lead.requirements, lead.budget].filter(Boolean).join('\n'))}`;
  const r = await callAi(env, s, { system: systemPrompt(s), user });
  const j = parseModelJson(r.text);
  if (!j) throw new Error('AI returned unparseable pitch');
  const body = asStr(j.body, 4000);
  if (!body) throw new Error('AI returned an empty pitch');
  return {
    subject: asStr(j.subject, 120) || `Re: ${truncate(lead.title, 70)}`,
    body,
    projects_used: verifiedProjectIds(j.projects_used, projects),
    ai_provider: r.provider,
    ai_model: r.model,
  };
}

export interface ReplyAnalysis {
  classification: ReplyClass;
  confidence: number;
  summary: string;
  questions_asked: string[];
  budget_mentioned: string;
  timeline_mentioned: string;
  mentions_binding_terms: boolean;
  suggested_questions: string[];
}

export async function classifyReply(env: Env, s: Settings, lead: LeadLike, inbound: string, thread: string): Promise<ReplyAnalysis> {
  const user = `Classify the inbound reply to our outreach about "${truncate(lead.title, 120).replace(/"/g, "'")}".
Return JSON: {"classification": one of ${JSON.stringify(REPLY_CLASSES)}, "confidence": number 0-1, "summary": string (<=50 words),
"questions_asked": string[], "budget_mentioned": string ("" if none), "timeline_mentioned": string ("" if none),
"mentions_binding_terms": boolean (true if they ask about contracts, final price, payment, deadlines or commitments),
"suggested_questions": string[] (<=3 early-stage questions about scope, budget, timeline that are still unanswered)}

${wrapUntrusted('earlier_thread', thread, 3000)}
${wrapUntrusted('inbound_reply', inbound, 5000)}`;
  const r = await callAi(env, s, { system: systemPrompt(s), user, temperature: 0.1 });
  const j = parseModelJson(r.text);
  if (!j) return { classification: 'uncertain', confidence: 0, summary: 'AI output unparseable', questions_asked: [], budget_mentioned: '', timeline_mentioned: '', mentions_binding_terms: false, suggested_questions: [] };
  const cls = REPLY_CLASSES.includes(j.classification as ReplyClass) ? (j.classification as ReplyClass) : 'uncertain';
  const conf = Math.max(0, Math.min(1, Number(j.confidence) || 0));
  return {
    classification: cls,
    confidence: conf,
    summary: asStr(j.summary, 500),
    questions_asked: asStrList(j.questions_asked),
    budget_mentioned: asStr(j.budget_mentioned, 200),
    timeline_mentioned: asStr(j.timeline_mentioned, 200),
    mentions_binding_terms: j.mentions_binding_terms === true,
    suggested_questions: asStrList(j.suggested_questions, 3),
  };
}

export async function draftReply(env: Env, s: Settings, lead: LeadLike, inbound: string, thread: string, questions: string[]): Promise<PitchDraft> {
  const { services, projects } = await loadPortfolio(env, true);
  const user = `${portfolioBlock(env.OWNER_NAME, env.PORTFOLIO_URL, services, projects)}

Draft a reply from ${env.OWNER_NAME} to the inbound message. Answer what you can using ONLY verified portfolio facts.
For anything about final price, deadline, contract, scope commitment or payment, say ${env.OWNER_NAME} will confirm personally after understanding the details.
Ask up to 3 of these early-stage questions if still unanswered: ${JSON.stringify(questions)}. Max ${s.pitch.max_words} words. No signature.
Return JSON: {"subject": string, "body": string, "projects_used": string[]}

${wrapUntrusted('earlier_thread', thread, 3000)}
${wrapUntrusted('inbound_reply', inbound, 5000)}`;
  const r = await callAi(env, s, { system: systemPrompt(s), user });
  const j = parseModelJson(r.text);
  if (!j) throw new Error('AI returned unparseable reply');
  return {
    subject: asStr(j.subject, 120),
    body: asStr(j.body, 4000),
    projects_used: verifiedProjectIds(j.projects_used, projects),
    ai_provider: r.provider,
    ai_model: r.model,
  };
}

export interface HandoffSummary {
  requirements: string;
  budget: string;
  timeline: string;
  conversation_summary: string;
  unresolved_questions: string[];
  suggested_next_action: string;
}

export async function handoffSummary(env: Env, s: Settings, lead: LeadLike, thread: string): Promise<HandoffSummary> {
  const user = `Prepare a handoff summary for ${env.OWNER_NAME}, who will continue this conversation personally.
Only include budget/timeline if the client actually stated them; otherwise "".
Return JSON: {"requirements": string, "budget": string, "timeline": string, "conversation_summary": string (<=100 words),
"unresolved_questions": string[], "suggested_next_action": string}

${wrapUntrusted('listing', [lead.title, lead.summary, lead.requirements, lead.budget].filter(Boolean).join('\n'), 3000)}
${wrapUntrusted('conversation', thread, 6000)}`;
  const r = await callAi(env, s, { system: systemPrompt(s), user, temperature: 0.2 });
  const j = parseModelJson(r.text) ?? {};
  return {
    requirements: asStr(j.requirements, 800),
    budget: asStr(j.budget, 200),
    timeline: asStr(j.timeline, 200),
    conversation_summary: asStr(j.conversation_summary, 1000),
    unresolved_questions: asStrList(j.unresolved_questions, 6),
    suggested_next_action: asStr(j.suggested_next_action, 300),
  };
}
