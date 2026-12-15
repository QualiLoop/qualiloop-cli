/**
 * Exporting a project's corrected pairs to a file, in the formats the app's
 * Export page offers. The formatting happens here, as it does in the browser:
 * the API returns the pairs and the CLI writes the file.
 */

import { ApiError, EXIT, type QualiloopClient } from './api.js';

/** One turn with a saved correction, as `GET /v1/export/project/{id}` returns it. */
export interface CorrectedTurn {
  conversation_id: string;
  turn_index: number;
  user_msg: string;
  assistant_msg: string;
  human_gold_answer: string;
  human_score: number | null;
  guardrails_violation: string;
  ai_score: number;
  updated_at: string;
}

export interface ExportFormat {
  id: string;
  label: string;
  extension: string;
  render: (items: CorrectedTurn[]) => string;
}

const lines = (items: CorrectedTurn[], row: (item: CorrectedTurn) => unknown): string =>
  items.map((item) => JSON.stringify(row(item))).join('\n');

const quoted = (value: string): string => `"${value.replace(/"/g, '""')}"`;

/** The same ids, shapes and extensions as the app's Export page. */
export const EXPORT_FORMATS: ExportFormat[] = [
  {
    id: 'openai-chat-jsonl',
    label: 'OpenAI Chat JSONL',
    extension: 'jsonl',
    render: (items) =>
      lines(items, (item) => ({
        messages: [
          { role: 'user', content: item.user_msg },
          { role: 'assistant', content: item.human_gold_answer },
        ],
        metadata: {
          conversation_id: item.conversation_id,
          turn_index: item.turn_index,
          guardrails_violation: item.guardrails_violation,
        },
      })),
  },
  {
    id: 'openai-completion-jsonl',
    label: 'OpenAI Completion JSONL',
    extension: 'jsonl',
    render: (items) =>
      lines(items, (item) => ({ prompt: `${item.user_msg}\nAI:`, completion: ` ${item.human_gold_answer}\n` })),
  },
  {
    id: 'anthropic-jsonl',
    label: 'Anthropic Claude JSONL',
    extension: 'jsonl',
    render: (items) =>
      lines(items, (item) => ({
        system: 'You are a helpful assistant.',
        input: item.user_msg,
        output: item.human_gold_answer,
        metadata: { conversation_id: item.conversation_id },
      })),
  },
  {
    id: 'csv',
    label: 'CSV (prompt, completion)',
    extension: 'csv',
    render: (items) =>
      [
        'conversation_id,turn_index,prompt,completion',
        ...items.map((item) =>
          [quoted(item.conversation_id), item.turn_index, quoted(item.user_msg), quoted(item.human_gold_answer)].join(','),
        ),
      ].join('\n'),
  },
  {
    id: 'tsv',
    label: 'TSV (prompt, completion)',
    extension: 'tsv',
    render: (items) =>
      [
        'conversation_id\tturn_index\tprompt\tcompletion',
        ...items.map((item) => `${item.conversation_id}\t${item.turn_index}\t${item.user_msg}\t${item.human_gold_answer}`),
      ].join('\n'),
  },
  {
    id: 'qa-json',
    label: 'QA JSON array',
    extension: 'json',
    render: (items) =>
      JSON.stringify(
        items.map((item) => ({ question: item.user_msg, answer: item.human_gold_answer })),
        null,
        2,
      ),
  },
  {
    id: 'prompt-completion',
    label: 'Prompt + Completion plain text',
    extension: 'txt',
    render: (items) =>
      items.map((item) => `Prompt:\n${item.user_msg}\n\nCompletion:\n${item.human_gold_answer}\n----`).join('\n'),
  },
  {
    id: 'instruction-json',
    label: 'Instruction JSON (instruction/input/output)',
    extension: 'jsonl',
    render: (items) => lines(items, (item) => ({ instruction: item.user_msg, input: '', output: item.human_gold_answer })),
  },
  {
    id: 'cot-jsonl',
    label: 'Chain-of-thought JSONL',
    extension: 'jsonl',
    render: (items) =>
      lines(items, (item) => ({
        question: item.user_msg,
        answer: item.human_gold_answer,
        reasoning: '[[ADD_REASONING_HERE]]',
      })),
  },
  {
    id: 'json-batching',
    label: 'Batch JSON',
    extension: 'json',
    render: (items) =>
      JSON.stringify({ generated_at: new Date().toISOString(), total: items.length, pairs: items }, null, 2),
  },
];

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A YYYY-MM-DD date, `days` back from today when none is given. */
export const dateOr = (given: string | undefined, daysBack: number): string => {
  if (given !== undefined) {
    if (!DATE.test(given)) throw new ApiError(`${given} is not a date like 2026-11-17.`, 400, EXIT.usage);
    return given;
  }
  const day = new Date();
  day.setUTCDate(day.getUTCDate() - daysBack);
  return day.toISOString().slice(0, 10);
};

export const exportFormat = (id: string): ExportFormat => {
  const found = EXPORT_FORMATS.find((item) => item.id === id);
  if (!found) {
    throw new ApiError(
      `Unknown format ${id}. Formats: ${EXPORT_FORMATS.map((item) => item.id).join(', ')}.`,
      400,
      EXIT.usage,
    );
  }
  return found;
};

/**
 * The corrected pairs of a project between two dates. The project is named by
 * number or name, as everywhere in the CLI; its internal id is looked up the way
 * the app looks it up from its address.
 */
export const fetchCorrectedPairs = async (
  client: QualiloopClient,
  project: string | undefined,
  from: string,
  to: string,
): Promise<{ number: number; name: string; items: CorrectedTurn[] }> => {
  const shown = await client.action<{ number: number; name: string }>('get_project', { project });
  const found = await client.request<{ id: number }>('GET', `/v1/projects/by-number/${shown.number}`);
  const data = await client.request<{ items: CorrectedTurn[] }>(
    'GET',
    `/v1/export/project/${found.id}?start_date=${from}&end_date=${to}`,
  );
  return { number: shown.number, name: shown.name, items: data.items ?? [] };
};
