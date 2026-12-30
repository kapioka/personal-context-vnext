import * as z from 'zod/v4';
import { KNOWLEDGE_KINDS } from '../domain/constants.js';
import { id } from './safe-schemas.js';

const utcTime = z.iso.datetime({ precision: 3 });
const captureId = /^muse:([a-f0-9]{64}):[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sourceRef = /^muse:[a-f0-9]{64}:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// The only free text is a short, reviewed semantic summary. These checks catch
// common credential and transcript forms. They cannot classify arbitrary prose.
const unsafeSummary = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
  /\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{16,}|github_pat_[\w]{16,}|AKIA[A-Z0-9]{16}|AIza[\w-]{35}|xox[baprs]-[\w-]{12,})\b/i,
  /\b(?:bearer\s+[\w./+=-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/i,
  /\b(?:password|passwd|api[_ -]?key|client[_ -]?secret|access[_ -]?token|cf-access-client-secret|authorization)["']?\s*[:=]\s*\S/i,
  /[\r\n\u0085\u2028\u2029]|<\/?(?:think|analysis|reasoning)>/i,
  /(?:^|\s)(?:user|assistant|system|muse|ユーザー|アシスタント|内部推論|chain[_ -]of[_ -]thought|hidden[_ -]reasoning)\s*[:：]/i
];

export const museCaptureSchema = z.object({
  capture_id: z.string().regex(captureId),
  occurred_at: utcTime,
  source_ref: z.string().regex(sourceRef),
  summary: z.string().min(1).max(600).refine(summary =>
    summary === summary.trim() && !unsafeSummary.some(pattern => pattern.test(summary)),
  'Use one short semantic summary without transcript, credentials or internal reasoning'),
  evidence_basis: z.enum(['assistant_proposal', 'assistant_inference']),
  sensitivity: z.literal('normal').optional(),
  knowledge: z.discriminatedUnion('status', [
    z.object({ kind: z.enum(KNOWLEDGE_KINDS), status: z.literal('candidate') }).strict(),
    z.object({ kind: z.enum(KNOWLEDGE_KINDS), status: z.literal('needs_review'), conflicts_with: id }).strict()
  ])
}).strict().refine(input => {
  const chat = captureId.exec(input.capture_id)?.[1];
  return chat && input.source_ref === `muse:${chat}:${input.occurred_at}`;
}, 'source_ref must identify the same Muse chat and UTC timestamp');
