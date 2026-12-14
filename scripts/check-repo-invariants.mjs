import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const errors = [];

function checkDrizzleMigrations() {
  const drizzleDir = join(repoRoot, 'apps/server/drizzle');
  const journalPath = join(drizzleDir, 'meta/_journal.json');
  let journal;
  try {
    journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  } catch (err) {
    errors.push(`drizzle: failed to read/parse meta/_journal.json: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }

  if (!Array.isArray(journal.entries) || journal.entries.length === 0) {
    errors.push('drizzle: meta/_journal.json has no migration entries.');
    return 0;
  }

  const seenTags = new Set();
  let prevWhen = -Infinity;

  for (let i = 0; i < journal.entries.length; i++) {
    const entry = journal.entries[i];
    if (entry.idx !== i) {
      errors.push(
        `drizzle: entry "${entry.tag}" has idx=${entry.idx}, expected ${i}. Fix: keep idx sequential starting from 0.`,
      );
    }
    if (typeof entry.when !== 'number' || !Number.isFinite(entry.when) || entry.when <= prevWhen) {
      errors.push(
        `drizzle: entry "${entry.tag}" has when=${entry.when}, which is not strictly greater than previous when=${prevWhen}. Drizzle silently skips non-monotonic migrations (决策 84). Fix: set when > ${prevWhen}.`,
      );
    }
    if (typeof entry.when === 'number' && Number.isFinite(entry.when)) {
      prevWhen = Math.max(prevWhen, entry.when);
    }

    if (typeof entry.tag !== 'string' || !entry.tag) {
      errors.push(`drizzle: entry at idx=${i} is missing a valid tag.`);
      continue;
    }
    if (seenTags.has(entry.tag)) {
      errors.push(`drizzle: duplicate migration tag "${entry.tag}" in meta/_journal.json.`);
    }
    seenTags.add(entry.tag);

    const expectedPrefix = `${String(i).padStart(4, '0')}_`;
    if (!entry.tag.startsWith(expectedPrefix)) {
      errors.push(
        `drizzle: entry "${entry.tag}" does not start with "${expectedPrefix}". Fix: align numeric prefix with idx.`,
      );
    }

    const sqlPath = join(drizzleDir, `${entry.tag}.sql`);
    if (!existsSync(sqlPath)) {
      errors.push(
        `drizzle: journal references "${entry.tag}" but apps/server/drizzle/${entry.tag}.sql does not exist.`,
      );
    } else if (readFileSync(sqlPath, 'utf8').trim().length === 0) {
      errors.push(`drizzle: apps/server/drizzle/${entry.tag}.sql is empty.`);
    }
  }

  const sqlFiles = readdirSync(drizzleDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of sqlFiles) {
    const tag = file.slice(0, -4);
    if (!seenTags.has(tag)) {
      errors.push(
        `drizzle: apps/server/drizzle/${file} is not registered in meta/_journal.json (will never run).`,
      );
    }
  }

  return journal.entries.length;
}

function normalizeDockerfileFromBuilder(content) {
  const lines = content.split(/\r?\n/);
  const builderStageRe = /^FROM\s+(?:--\S+\s+)*\S+\s+AS\s+builder\b/i;
  const runtimeStageRe = /^FROM\s+(?:--\S+\s+)*\S+$/i;
  const builderIdx = lines.findIndex((line) => builderStageRe.test(line.trim()));
  if (builderIdx === -1) return null;

  const out = [];
  for (let i = builderIdx; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^ENV\s+TZ=/i.test(trimmed)) continue;
    if (builderStageRe.test(trimmed)) {
      out.push('FROM <builder-base> AS builder');
      continue;
    }
    if (runtimeStageRe.test(trimmed)) {
      out.push('FROM <runtime-base>');
      continue;
    }
    out.push(trimmed);
  }
  return out;
}

function checkDockerfileParity() {
  const mainPath = join(repoRoot, 'Dockerfile');
  const cnPath = join(repoRoot, 'Dockerfile_cn');
  const mainLines = normalizeDockerfileFromBuilder(readFileSync(mainPath, 'utf8'));
  const cnLines = normalizeDockerfileFromBuilder(readFileSync(cnPath, 'utf8'));

  if (!mainLines || !cnLines) {
    errors.push('docker: could not locate `FROM ... AS builder` stage in Dockerfile or Dockerfile_cn.');
    return;
  }

  const maxLen = Math.max(mainLines.length, cnLines.length);
  for (let i = 0; i < maxLen; i++) {
    if (mainLines[i] !== cnLines[i]) {
      errors.push(
        `docker: Dockerfile and Dockerfile_cn diverged at builder/runtime instruction #${i + 1}:\n` +
          `    Dockerfile   : ${mainLines[i] ?? '<EOF>'}\n` +
          `    Dockerfile_cn: ${cnLines[i] ?? '<EOF>'}\n` +
          '    Fix: keep build & runtime stages in Dockerfile and Dockerfile_cn synchronized.',
      );
      return;
    }
  }
}

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', '.scratch', '.agents']);

function walkScripts(dir, matchExt, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkScripts(full, matchExt, out);
    else if (matchExt(entry.name)) out.push(full);
  }
  return out;
}

/** Prefer `git ls-files` so gitignored local artifacts (e.g. data/static-sites/, .scratch/) are never scanned. */
function listRepoFilesByExt(ext) {
  try {
    const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', `--`, `*${ext}`], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString('utf8');
    return out
      .split('\0')
      .filter(Boolean)
      .map((rel) => join(repoRoot, rel))
      .filter((full) => existsSync(full))
      .sort();
  } catch {
    return walkScripts(repoRoot, (name) => name.endsWith(ext)).sort();
  }
}

function checkShellScripts() {
  const shFiles = listRepoFilesByExt('.sh');
  for (const file of shFiles) {
    const firstLine = readFileSync(file, 'utf8').split(/\r?\n/, 1)[0] ?? '';
    const shellBin = /^#!.*\b(?:env\s+)?sh\b/.test(firstLine) && !/\bbash\b/.test(firstLine) ? 'sh' : 'bash';
    try {
      execFileSync(shellBin, ['-n', file], { stdio: 'pipe' });
    } catch (err) {
      const stderr = err?.stderr?.toString()?.trim() || String(err);
      errors.push(`shell (${shellBin} -n): ${relative(repoRoot, file)} failed syntax check:\n    ${stderr}`);
    }
  }
  return shFiles.length;
}

function checkPythonScripts() {
  const pyFiles = listRepoFilesByExt('.py');
  if (pyFiles.length === 0) return 0;
  try {
    execFileSync(
      'python3',
      [
        '-B',
        '-c',
        'import ast, sys\nfor p in sys.argv[1:]:\n    with open(p, encoding="utf-8") as f:\n        ast.parse(f.read(), filename=p)\n',
        ...pyFiles,
      ],
      { stdio: 'pipe' },
    );
  } catch (err) {
    if (err?.code === 'ENOENT') {
      errors.push('python (ast.parse): `python3` was not found in PATH.');
    } else {
      const stderr = err?.stderr?.toString()?.trim() || String(err);
      errors.push(`python (ast.parse): syntax check failed:\n    ${stderr}`);
    }
  }
  return pyFiles.length;
}

function checkMjsScripts() {
  const mjsFiles = listRepoFilesByExt('.mjs');
  for (const file of mjsFiles) {
    try {
      execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    } catch (err) {
      const stderr = err?.stderr?.toString()?.trim() || String(err);
      errors.push(`node --check: ${relative(repoRoot, file)} failed syntax check:\n    ${stderr}`);
    }
  }
  return mjsFiles.length;
}

const migrationCount = checkDrizzleMigrations();
checkDockerfileParity();
const shCount = checkShellScripts();
const pyCount = checkPythonScripts();
const mjsCount = checkMjsScripts();

if (errors.length > 0) {
  console.error(`Repository invariant check failed with ${errors.length} error(s):\n`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `Repository invariant checks passed (${migrationCount} migrations, Dockerfile parity, ${shCount} sh, ${pyCount} py, ${mjsCount} mjs).`,
);
