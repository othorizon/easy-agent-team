import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const srcRoot = join(webRoot, 'src');

function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** Strip JS/TS comments while preserving newline count so reported line numbers stay exact. */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (m, prefix) => prefix + ' '.repeat(m.length - prefix.length));
}

function lineAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Find native HTML JSX opening tags (lowercase tag names like `<span>`, `<button>`)
 * that pass a `title=` prop, correctly skipping nested `{...}` expressions and quoted strings.
 */
function findNativeHtmlTitleProps(source) {
  const hits = [];
  const tagStartRe = /<([a-z][a-z0-9]*)(?=[\s/>])/g;
  for (const match of source.matchAll(tagStartRe)) {
    let i = (match.index ?? 0) + match[0].length;
    let braceDepth = 0;
    let quote = null;
    while (i < source.length) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '{') {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (braceDepth > 0) braceDepth -= 1;
        i += 1;
        continue;
      }
      if (braceDepth === 0) {
        if (ch === '>') break;
        if (
          /\s/.test(source[i - 1] ?? '') &&
          source.startsWith('title', i) &&
          /^title\s*=/.test(source.slice(i, i + 12))
        ) {
          hits.push(i);
        }
      }
      i += 1;
    }
  }
  return hits;
}

const regexRules = [
  {
    name: 'no-iso-slice-time',
    pattern: () => /\.toISOString\(\)\s*\.\s*slice\(/g,
    message:
      'Do not slice ISO strings to format timestamps (renders UTC instead of local time). Fix: use `formatDateTime()` from `lib/format` (决策 49).',
  },
  {
    name: 'no-browser-dialogs',
    pattern: () => /\bwindow\.(?:confirm|alert|prompt)\s*\(/g,
    message:
      'Do not use blocking browser dialogs. Fix: use `<Confirm>` from `components/confirm` or `toast` from `sonner`.',
  },
];

const violations = [];
const files = collectFiles(srcRoot);

for (const file of files) {
  const raw = readFileSync(file, 'utf8');
  const cleaned = stripComments(raw);
  const rel = relative(webRoot, file);

  if (file.endsWith('.tsx')) {
    for (const index of findNativeHtmlTitleProps(cleaned)) {
      violations.push(
        `${rel}:${lineAt(cleaned, index)} [no-native-html-title] Do not use native HTML \`title=\` attribute. Fix: wrap the element with \`<Tip content="...">\` from \`components/ui/tooltip\` (决策 83).`,
      );
    }
  }

  for (const rule of regexRules) {
    for (const match of cleaned.matchAll(rule.pattern())) {
      const line = lineAt(cleaned, match.index ?? 0);
      violations.push(`${rel}:${line} [${rule.name}] ${rule.message}`);
    }
  }
}

if (violations.length > 0) {
  console.error(`Web convention check failed with ${violations.length} violation(s):\n`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(`Web convention checks passed (${files.length} files, 3 rules).`);
