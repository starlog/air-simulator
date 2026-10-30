// Command line argument parsing.
import { parseArgs as nodeParseArgs } from 'node:util';

const OPTIONS = {
  set: { type: 'string', multiple: true },
  image: { type: 'string', multiple: true },
  virtual: { type: 'string', multiple: true },
  only: { type: 'string', multiple: true },
  declare: { type: 'string', multiple: true },
  filter: { type: 'string', multiple: true },
  server: { type: 'string' },
  detach: { type: 'boolean' },
  name: { type: 'string' },
  format: { type: 'string' },
  out: { type: 'string', short: 'o' },
  follow: { type: 'boolean', short: 'f' },
  service: { type: 'string' },
  run: { type: 'string' },
  select: { type: 'string' },
  'include-unsafe': { type: 'boolean' },
  all: { type: 'boolean' },
  ttl: { type: 'string' },
  pin: { type: 'boolean' },
  baseline: { type: 'string' },
  note: { type: 'string' },
  force: { type: 'boolean' },
  token: { type: 'string' },
  owners: { type: 'string' },
  q: { type: 'string' },
  'max-simulate-ratio': { type: 'string' },
  'max-violations': { type: 'string' },
  conformance: { type: 'string' },
  protocol: { type: 'string' },
  load: { type: 'boolean' },
  concurrency: { type: 'string' },
  duration: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

const splitCsv = (list) => list.flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean);

/**
 * Parses CLI arguments.
 * @param {string[]} argv Arguments after the executable and script (process.argv.slice(2)).
 * @returns {{ command: string | null, positionals: string[], options: Record<string, string | boolean | string[]>, errors: string[] }}
 */
export function parseArgs(argv) {
  const errors = [];
  let parsed;
  // `swap <run> <svc> --virtual` uses --virtual as a flag, while `up --virtual <svc>` gives it a value: a bare
  // --virtual (last token or followed by another option) is read as the value "true".
  const args = argv.flatMap((a, i, all) => (a === '--virtual' && (i === all.length - 1 || String(all[i + 1]).startsWith('-')) ? ['--virtual=true'] : [a]));
  try {
    parsed = nodeParseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (e) {
    errors.push(e.message);
    return { command: null, positionals: [], options: {}, errors };
  }
  const options = { ...parsed.values };
  if (options.only) options.only = splitCsv(options.only);
  if (options.out !== undefined) options.o = options.out;
  const [command = null, ...positionals] = parsed.positionals;
  return { command, positionals, options, errors };
}

/** Parses "k=v" entries into an object (later entries win). */
export function parseKeyValues(list = []) {
  const out = {};
  for (const item of list) {
    const i = item.indexOf('=');
    if (i <= 0) throw new Error(`Expected key=value, got "${item}"`);
    out[item.slice(0, i)] = item.slice(i + 1);
  }
  return out;
}

/** Parses --declare values "svc:+selector" / "svc:-selector". */
export function parseDeclares(list = []) {
  return list.map((item) => {
    const m = /^([^:]+):([+-])(.+)$/.exec(item);
    if (!m) throw new Error(`Expected svc:+selector or svc:-selector, got "${item}"`);
    return { serviceId: m[1], sign: m[2], selector: m[3] };
  });
}
