// Terminal output helpers: colour detection, aligned tables, status marks.
// No dependencies. Colour follows NO_COLOR / FORCE_COLOR and falls back to plain text when
// stdout is not a terminal (GitHub Actions logs render ANSI, so colour stays on there).

const env = process.env;

export function colourEnabled(stream = process.stdout) {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0') return true;
  if (env.GITHUB_ACTIONS === 'true' || env.GITLAB_CI === 'true') return true;
  return Boolean(stream && stream.isTTY);
}

let enabled = colourEnabled();
export function setColour(on) {
  enabled = on;
}

const codes = {
  bold: [1, 22],
  dim: [2, 22],
  red: [31, 39],
  green: [32, 39],
  yellow: [33, 39],
  blue: [34, 39],
  magenta: [35, 39],
  cyan: [36, 39],
  grey: [90, 39],
};

export const c = Object.fromEntries(
  Object.entries(codes).map(([name, [open, close]]) => [
    name,
    (s) => (enabled ? `\x1b[${open}m${s}\x1b[${close}m` : String(s)),
  ]),
);

const ANSI = /\x1b\[[0-9;]*m/g;
export const visibleLength = (s) => String(s).replace(ANSI, '').length;

function pad(s, width, align) {
  const gap = Math.max(0, width - visibleLength(s));
  return align === 'right' ? ' '.repeat(gap) + s : s + ' '.repeat(gap);
}

/**
 * Render rows as an aligned table.
 * columns: [{ key, label, align: 'left'|'right' }]
 * rows: objects whose values may already contain ANSI colour.
 */
export function table(columns, rows, { indent = 2 } = {}) {
  const widths = columns.map((col) =>
    Math.max(visibleLength(col.label), ...rows.map((r) => visibleLength(r[col.key] ?? ''))),
  );
  const lead = ' '.repeat(indent);
  const head = columns.map((col, i) => pad(c.dim(col.label), widths[i], col.align)).join('  ');
  const rule = columns.map((_, i) => c.dim('─'.repeat(widths[i]))).join('  ');
  const body = rows.map(
    (r) => lead + columns.map((col, i) => pad(String(r[col.key] ?? ''), widths[i], col.align)).join('  '),
  );
  return [lead + head, lead + rule, ...body].join('\n');
}

export const mark = {
  pass: () => c.green('PASS'),
  fail: () => c.red('FAIL'),
  info: () => c.blue('INFO'),
  skip: () => c.grey('SKIP'),
};

export function formatDuration(ms) {
  if (ms == null || Number.isNaN(ms)) return 'n/a';
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s - m * 60);
  return `${m} min ${String(rest).padStart(2, '0')} s`;
}

/** A progress logger: one line per step with elapsed time since the run started. */
export function createLog({ quiet = false, stream = process.stderr, start = Date.now() } = {}) {
  const stamp = () => c.grey(`[${formatDuration(Date.now() - start).padStart(9)}]`);
  return {
    start,
    step(msg) {
      if (!quiet) stream.write(`${stamp()} ${msg}\n`);
    },
    detail(msg) {
      if (!quiet) stream.write(`${' '.repeat(12)}${c.grey(msg)}\n`);
    },
    warn(msg) {
      stream.write(`${stamp()} ${c.yellow('warning')} ${msg}\n`);
    },
    error(msg) {
      stream.write(`${stamp()} ${c.red('error')} ${msg}\n`);
    },
  };
}

export class HeadcountError extends Error {
  /** An error with a "what to do next" hint, printed without a stack trace. */
  constructor(message, hint) {
    super(message);
    this.name = 'HeadcountError';
    this.hint = hint;
  }
}
