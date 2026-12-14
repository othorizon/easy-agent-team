import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import type { Command } from 'commander';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  buildAgentInstallGuide,
  buildEatTools,
  buildMcpSetupGuide,
  EAT_MCP_INSTRUCTIONS,
  isFolioTool,
  isOssTool,
  parseSkillFrontmatter,
  platformGuideSyncSkill,
  syncSkillSchema,
} from '@eat/shared';
import { createProgram } from '../src/program.js';

function walkFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

function collectCliText(cmd: Command, trail: string[] = []): Array<{ path: string; text: string }> {
  const path = [...trail, cmd.name()].join(' ');
  const rows = [
    { path, text: cmd.description() },
    ...(cmd.summary() ? [{ path: `${path} (summary)`, text: cmd.summary() }] : []),
    ...cmd.registeredArguments
      .filter((arg) => arg.description)
      .map((arg) => ({ path: `${path} <${arg.name()}>`, text: arg.description })),
    ...cmd.options.map((opt) => ({ path: `${path} ${opt.flags}`, text: opt.description })),
  ];
  for (const sub of cmd.commands) rows.push(...collectCliText(sub, [...trail, cmd.name()]));
  return rows;
}

function findSubcommand(cmd: Command, name: string): Command | undefined {
  return cmd.commands.find((sub) => sub.name() === name || sub.aliases().includes(name));
}

function longFlagsOf(cmd: Command): Set<string> {
  const flags = new Set<string>(['--help', '--version']);
  for (const opt of cmd.options) {
    if (opt.long) flags.add(opt.long);
  }
  return flags;
}

/** Extract direct string-literal `case '...'` labels from the switch matching `switchExpr`. */
function extractSwitchCases(filePath: string, switchExpr: string): string[] {
  const source = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const cases: string[] = [];
  let matchedSwitches = 0;

  const visit = (node: ts.Node) => {
    if (ts.isSwitchStatement(node) && node.expression.getText(sf) === switchExpr) {
      matchedSwitches += 1;
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) {
          cases.push(clause.expression.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  expect(matchedSwitches, `Expected switch (${switchExpr}) in ${filePath}`).toBeGreaterThan(0);
  return cases;
}

/** Truncate a single `eat ...` shell invocation before trailing pipes, chains, or inline comments. */
function truncateAtShellBoundary(command: string): string {
  let quote: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ';' || (ch === '#' && (i === 0 || /\s/.test(command[i - 1])))) {
      return command.slice(0, i).trim();
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      return command.slice(0, i).trim();
    }
    // Single `|` surrounded by whitespace is a shell pipe (unlike `read|write` inside placeholders).
    if (ch === '|' && /\s/.test(command[i - 1] ?? '') && /\s/.test(command[i + 1] ?? '')) {
      return command.slice(0, i).trim();
    }
  }
  return command.trim();
}

/** Extract `eat ...` CLI commands from both inline backticks and fenced shell code blocks. */
function extractEatCommands(markdown: string): string[] {
  const commands: string[] = [];
  const fenceRe = /```(?:sh|bash|shell)\r?\n([\s\S]*?)```/g;
  for (const m of markdown.matchAll(fenceRe)) {
    // Join backslash line continuations before scanning lines
    const joined = m[1].replace(/\\\r?\n\s*/g, ' ');
    for (const rawLine of joined.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('eat ')) commands.push(truncateAtShellBoundary(line));
    }
  }
  const withoutFences = markdown.replace(/```[\s\S]*?```/g, '');
  for (const m of withoutFences.matchAll(/`(eat [^`\n]+)`/g)) {
    commands.push(truncateAtShellBoundary(m[1]));
  }
  return commands;
}

describe('内置平台指南的按需加载结构', () => {
  it('入口只做导航；每个主题链接都能在真实分发文件中找到', () => {
    const guide = syncSkillSchema.parse(platformGuideSyncSkill());
    const meta = parseSkillFrontmatter(guide.content);
    expect(meta.name).toBe(guide.slug);
    expect(meta.description).toBe(guide.description);
    const links = [...guide.content.matchAll(/\[[^\]]+\]\((references\/[^)]+)\)/g)].map((m) => m[1]);
    expect(new Set(links).size).toBe(links.length);
    expect(links.length).toBeGreaterThan(1);
    expect([...links].sort()).toEqual(
      guide.files
        .filter((f) => f.path.startsWith('references/'))
        .map((f) => f.path)
        .sort(),
    );
    const totalBytes =
      Buffer.byteLength(guide.content) + guide.files.reduce((n, f) => n + Buffer.byteLength(f.content), 0);
    expect(Buffer.byteLength(guide.content)).toBeLessThan(totalBytes / 4);
    expect(guide.content.split('\n').length).toBeLessThan(80);
    for (const file of [{ path: 'SKILL.md', content: guide.content }, ...guide.files]) {
      expect(file.content).toBe(
        readFileSync(resolve('../../packages/shared/src/eat-platform-guide', file.path), 'utf8'),
      );
      for (const [, href] of file.content.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        if (/^https?:\/\//.test(href)) continue;
        const linked = posix.normalize(posix.join(posix.dirname(file.path), href));
        expect(['SKILL.md', ...guide.files.map((f) => f.path)]).toContain(linked);
      }
    }
  });

  it('按任务保留模型调用、授权、发布和更新的关键流程', () => {
    const guide = platformGuideSyncSkill();
    const ref = (path: string) => guide.files.find((f) => f.path === `references/${path}.md`)!.content;
    expect(guide.content).not.toContain('https://docs.newapi.pro/zh/docs/api');
    expect(ref('llm-api')).toContain('https://docs.newapi.pro/zh/docs/api');
    expect(ref('llm-api')).toContain('eat llm key export --out');
    expect(ref('llm-api')).toContain('apiBaseUrl');
    expect(ref('environment')).toContain('request_access');
    expect(ref('environment')).toContain('eat env run');
    expect(ref('environment')).toContain('--dry-run');
    expect(ref('databases')).toContain('eat db list');
    expect(ref('applications')).toContain('DEPLOY_NOT_APPROVED');
    expect(ref('folio')).toContain('用户已经选择');
    expect(ref('folio')).toContain('取得用户明确的删除指令');
    expect(ref('updates')).toContain('用户已经明确要求更新');
    expect(ref('updates')).toContain('仅授权 CLI 更新不代表同意同步 Skill');
    expect(ref('access')).toContain('eat login --no-wait');
    expect(ref('access')).toContain('eat login --status');
    expect(guide.files.find((f) => f.path === 'agents/openai.yaml')!.content).toContain(
      '$eat-platform-guide',
    );
  });

  it('读取已有数据走个人授权，云端个人凭证通过临时命令使用', () => {
    const guide = platformGuideSyncSkill();
    const ref = (name: string) => guide.files.find((f) => f.path === `references/${name}.md`)?.content ?? '';
    expect(ref('databases')).toContain('eat db access request');
    expect(ref('databases')).toContain('eat db run');
    expect(ref('databases')).not.toContain('让申请人自己转交');
    expect(ref('environment')).not.toContain('含别人业务库的只读连接信息');
    expect(ref('aliyun')).toContain('eat aliyun run');
    expect(ref('aliyun')).toContain('ossutil 2');
    expect(ref('aliyun')).toContain('不落盘');
    expect(ref('aliyun')).toContain('只供本人临时使用');
    expect(ref('access')).toContain('db-access|aliyun');
  });

  it('磁盘上 eat-platform-guide 目录的所有文件都已纳入 platformGuideSyncSkill 清单', () => {
    const guideDir = resolve(__dirname, '../../../packages/shared/src/eat-platform-guide');
    const diskFiles = walkFiles(guideDir).sort();
    const guide = platformGuideSyncSkill();
    const bundledFiles = ['SKILL.md', ...guide.files.map((f) => f.path)].sort();
    expect(bundledFiles).toEqual(diskFiles);
  });

  it('面向 AI 的输出（MCP 工具、指南、安装文案、CLI 帮助）不泄露内部实现名 Dokploy（决策 33）', () => {
    const guide = platformGuideSyncSkill();
    const leaks: string[] = [];
    const check = (label: string, text: string) => {
      if (/dokploy/i.test(text)) {
        leaks.push(`${label} mentions "Dokploy". Fix: replace with 「部署后台」 per 决策 33.`);
      }
    };

    for (const mode of ['remote', 'local'] as const) {
      for (const tool of buildEatTools(mode)) {
        check(`MCP tool (${mode}) ${tool.name} name`, tool.name);
        check(`MCP tool (${mode}) ${tool.name} description`, tool.description);
        check(`MCP tool (${mode}) ${tool.name} inputSchema`, JSON.stringify(tool.inputSchema));
      }
    }
    check('EAT_MCP_INSTRUCTIONS', EAT_MCP_INSTRUCTIONS);
    check('eat-platform-guide/SKILL.md', guide.content);
    for (const file of guide.files) check(`eat-platform-guide/${file.path}`, file.content);
    check('install.ts buildAgentInstallGuide', buildAgentInstallGuide('https://eat.example.com'));
    check('install.ts buildMcpSetupGuide', buildMcpSetupGuide('https://eat.example.com'));
    for (const entry of collectCliText(createProgram())) check(`CLI help (${entry.path})`, entry.text);

    expect(leaks).toEqual([]);
  });

  it('MCP 工具定义与本地 CLI stdio / 服务端 HTTP 处理器完全对齐，无漏处理或孤儿分支', () => {
    const cliCases = extractSwitchCases(resolve(__dirname, '../src/mcp.ts'), 'req.params.name');
    const serverCases = extractSwitchCases(
      resolve(__dirname, '../../server/src/mcp-server/mcp-tools.service.ts'),
      'name',
    );
    const sharedOssCases = extractSwitchCases(resolve(__dirname, '../../../packages/shared/src/oss-tools.ts'), 'name');
    const serverOssCases = extractSwitchCases(
      resolve(__dirname, '../../server/src/oss/oss-tools.service.ts'),
      'name',
    );
    const sharedFolioCases = extractSwitchCases(
      resolve(__dirname, '../../../packages/shared/src/folio-tools.ts'),
      'name',
    );
    const serverFolioCases = extractSwitchCases(
      resolve(__dirname, '../../server/src/sites/folio-tools.service.ts'),
      'name',
    );

    const localTools = buildEatTools('local').map((t) => t.name);
    const remoteTools = buildEatTools('remote').map((t) => t.name);

    const expectedLocalCore = localTools.filter((name) => !isOssTool(name) && !isFolioTool(name)).sort();
    const expectedRemoteCore = remoteTools.filter((name) => !isOssTool(name) && !isFolioTool(name)).sort();
    const expectedOss = remoteTools.filter(isOssTool).sort();
    const expectedFolio = remoteTools.filter(isFolioTool).sort();

    expect([...new Set(cliCases)].sort()).toEqual(expectedLocalCore);
    expect([...new Set(serverCases)].sort()).toEqual(expectedRemoteCore);
    expect([...new Set(sharedOssCases)].sort()).toEqual(expectedOss);
    expect([...new Set(serverOssCases)].sort()).toEqual(expectedOss);
    expect([...new Set(sharedFolioCases)].sort()).toEqual(expectedFolio);
    expect([...new Set(serverFolioCases)].sort()).toEqual(expectedFolio);
  });

  it('面向 Agent 的指南与安装文案中引用的 MCP 工具与 CLI 命令/选项全部真实存在', () => {
    const remoteToolNames = new Set(buildEatTools('remote').map((t) => t.name));
    // All EAT MCP tools start with an action verb prefix (get_, list_, create_, ...).
    // Scoping to those prefixes catches dead/typo tool names (e.g. get_deploy_logs) without
    // false-positiving on snake_case JSON fields or identifiers like `image_key` / `user_id`.
    const toolVerbPrefixes = new Set([...remoteToolNames].map((n) => n.split('_')[0]));
    const guide = platformGuideSyncSkill();
    const docs = [
      { name: 'eat-platform-guide/SKILL.md', content: guide.content },
      ...guide.files.map((f) => ({ name: `eat-platform-guide/${f.path}`, content: f.content })),
      { name: 'EAT_MCP_INSTRUCTIONS', content: EAT_MCP_INSTRUCTIONS },
      { name: 'install.ts(agent)', content: buildAgentInstallGuide('https://eat.example.com') },
      { name: 'install.ts(mcp)', content: buildMcpSetupGuide('https://eat.example.com') },
    ];

    const errors: string[] = [];
    for (const doc of docs) {
      const proseOnly = doc.content.replace(/```[\s\S]*?```/g, '');
      for (const m of proseOnly.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
        const name = m[1];
        const prefix = name.split('_')[0];
        if (toolVerbPrefixes.has(prefix) && !remoteToolNames.has(name)) {
          errors.push(
            `${doc.name} references unknown MCP tool \`${name}\`. Fix: align with buildEatTools('remote') in packages/shared/src/mcp-tools.ts.`,
          );
        }
      }
    }

    const program = createProgram();
    for (const doc of docs) {
      for (const raw of extractEatCommands(doc.content)) {
        const beforeDashDash = raw.split(' -- ')[0];
        const unwrapped = beforeDashDash.replace(/\[([^\]]+)\]/g, ' $1 ');
        const tokens = unwrapped.split(/\s+/).slice(1);
        let cmd: Command = program;
        const walked: string[] = ['eat'];

        for (const tok of tokens) {
          if (!tok || tok.startsWith('-')) break;
          if (
            tok.startsWith('<') ||
            tok.startsWith('"') ||
            tok.startsWith("'") ||
            tok.includes('/') ||
            tok.includes('|') ||
            tok === '...'
          ) {
            break;
          }
          const sub = findSubcommand(cmd, tok);
          if (sub) {
            walked.push(tok);
            cmd = sub;
          } else if (cmd.registeredArguments.length > 0) {
            // Positional argument placeholder (e.g. `eat config set sync.dir`, `eat deploy [slug]`)
            break;
          } else {
            errors.push(
              `${doc.name} cites unknown CLI subcommand "${walked.join(' ')} ${tok}" in \`${raw}\`. Fix: update prose or register the command in apps/cli/src/program.ts.`,
            );
            break;
          }
        }

        const flags = [...beforeDashDash.matchAll(/(?:^|[\s[])(--[a-z][a-z0-9-]*)/g)].map((x) => x[1]);
        const validFlags = longFlagsOf(cmd);
        for (const fl of flags) {
          if (!validFlags.has(fl)) {
            errors.push(
              `${doc.name} cites unknown flag "${fl}" on "${walked.join(' ')}" in \`${raw}\`. Fix: update prose or add the option in apps/cli/src.`,
            );
          }
        }
      }
    }
    expect(errors).toEqual([]);
  });
});
