/** Printing for people, or JSON for scripts (`--json`). */

export type Row = Record<string, unknown>;

const text = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '-';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (Array.isArray(value)) return value.length ? value.map(text).join(', ') : '-';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value).replace(/\s+/g, ' ');
};

const clip = (value: string, width: number): string =>
  value.length <= width ? value : `${value.slice(0, Math.max(1, width - 1))}…`;

/** A plain table: one header row, columns padded, long cells cut. */
export const table = (rows: Row[], columns: [key: string, label: string, width?: number][]): string => {
  if (!rows.length) return '';
  const cells = rows.map((row) =>
    columns.map(([key, , width]) => clip(text(row[key]), width ?? 60)),
  );
  const widths = columns.map(([, label], index) =>
    Math.max(label.length, ...cells.map((line) => line[index].length)),
  );
  const line = (values: string[]) =>
    values.map((value, index) => value.padEnd(widths[index])).join('  ').trimEnd();
  return [line(columns.map(([, label]) => label)), ...cells.map(line)].join('\n');
};

/** Label and value pairs, aligned. */
export const fields = (pairs: [label: string, value: unknown][]): string => {
  const width = Math.max(...pairs.map(([label]) => label.length));
  return pairs.map(([label, value]) => `${label.padEnd(width)}  ${text(value)}`).join('\n');
};

export interface Output {
  json: boolean;
  /** What a person reads. Not printed with --json. */
  say(message: string): void;
  /** Progress while waiting; stderr, so stdout stays clean for scripts. */
  progress(message: string): void;
  /** The result: JSON with --json, else the human rendering. */
  result(data: unknown, render: () => string): void;
}

export const output = (json: boolean): Output => ({
  json,
  say(message) {
    if (!json) process.stdout.write(`${message}\n`);
  },
  progress(message) {
    process.stderr.write(`${message}\n`);
  },
  result(data, render) {
    if (json) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return;
    }
    const rendered = render();
    if (rendered) process.stdout.write(`${rendered}\n`);
  },
});
