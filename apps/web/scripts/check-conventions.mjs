import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const webRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const srcRoot = join(webRoot, 'src');

const BROWSER_DIALOGS = new Set(['confirm', 'alert', 'prompt']);
const GLOBAL_DIALOG_RECEIVERS = new Set(['window', 'globalThis', 'self']);
const ISO_SLICE_METHODS = new Set(['slice', 'substring', 'split']);
// `<iframe title="...">` is a required accessibility label and `<abbr title="...">` carries semantic expansion.
const ALLOWED_NATIVE_TITLE_TAGS = new Set(['iframe', 'abbr']);

function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

function unwrapParens(expr) {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function collectBindingNames(binding, out) {
  if (ts.isIdentifier(binding)) {
    out.add(binding.text);
  } else if (ts.isObjectBindingPattern(binding) || ts.isArrayBindingPattern(binding)) {
    for (const el of binding.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

/** Collect identifier names declared/imported locally so e.g. `const confirm = useConfirm()` is not flagged. */
function collectDeclaredNames(sf) {
  const names = new Set();
  const walk = (node) => {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      collectBindingNames(node.name, names);
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      names.add(node.name.text);
    } else if (ts.isImportClause(node) && node.name) {
      names.add(node.name.text);
    } else if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) {
      names.add(node.name.text);
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return names;
}

const violations = [];
const files = collectFiles(srcRoot).sort();

for (const file of files) {
  const source = readFileSync(file, 'utf8');
  const scriptKind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind);
  const rel = relative(webRoot, file);
  const declaredNames = collectDeclaredNames(sf);

  const visit = (node) => {
    // [no-native-html-title]
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (ts.isIdentifier(node.tagName)) {
        const tag = node.tagName.text;
        if (/^[a-z]/.test(tag) && !ALLOWED_NATIVE_TITLE_TAGS.has(tag)) {
          for (const prop of node.attributes.properties) {
            if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'title') {
              violations.push(
                `${rel}:${lineOf(sf, prop)} [no-native-html-title] Do not use native HTML \`title=\` attribute on <${tag}>. Fix: wrap the element with \`<Tip content="...">\` from \`components/ui/tooltip\` (决策 83).`,
              );
            }
          }
        }
      }
    }

    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);

      // [no-iso-slice-time]: *.toISOString().slice/substring/split(...)
      if (ts.isPropertyAccessExpression(callee) && ISO_SLICE_METHODS.has(callee.name.text)) {
        const receiver = unwrapParens(callee.expression);
        if (
          ts.isCallExpression(receiver) &&
          ts.isPropertyAccessExpression(receiver.expression) &&
          receiver.expression.name.text === 'toISOString'
        ) {
          violations.push(
            `${rel}:${lineOf(sf, node)} [no-iso-slice-time] Do not slice/split ISO strings to format timestamps (renders UTC instead of local time). Fix: use \`formatDateTime()\` from \`lib/format\` (决策 49).`,
          );
        }
      }

      // [no-browser-dialogs]: confirm()/alert()/prompt() or window|globalThis|self.<dialog>()
      const isGlobalPropDialog =
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        GLOBAL_DIALOG_RECEIVERS.has(callee.expression.text) &&
        BROWSER_DIALOGS.has(callee.name.text);
      const isGlobalBracketDialog =
        ts.isElementAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        GLOBAL_DIALOG_RECEIVERS.has(callee.expression.text) &&
        callee.argumentExpression &&
        (ts.isStringLiteral(callee.argumentExpression) ||
          ts.isNoSubstitutionTemplateLiteral(callee.argumentExpression)) &&
        BROWSER_DIALOGS.has(callee.argumentExpression.text);
      const isBareDialog =
        ts.isIdentifier(callee) && BROWSER_DIALOGS.has(callee.text) && !declaredNames.has(callee.text);

      if (isGlobalPropDialog || isGlobalBracketDialog || isBareDialog) {
        violations.push(
          `${rel}:${lineOf(sf, node)} [no-browser-dialogs] Do not use blocking browser dialogs. Fix: use \`<Confirm>\` from \`components/confirm\` or \`toast\` from \`sonner\`.`,
        );
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);
}

if (violations.length > 0) {
  console.error(`Web convention check failed with ${violations.length} violation(s):\n`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

console.log(`Web convention checks passed (${files.length} files, 3 rules).`);
