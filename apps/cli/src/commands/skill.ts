import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  PLATFORM_GUIDE_SLUG,
  SKILL_LIST_MAX_PAGE_SIZE,
  parseSkillFrontmatter,
  skillKindSchema,
  skillScopeSchema,
  slugifyName,
  type PushSkillRequest,
  type SkillDetail,
  type SkillFile,
  type SkillInfo,
  type SkillListResult,
  type SubscribeSkillResult,
  type SyncSkill,
} from '@eat/shared';
import { Api } from '../client.js';
import { safeJoin, unlinkIfExists } from './sync.js';

const IGNORED = new Set(['node_modules', '.git', '.eat-meta.json']);

/**
 * 推送用的元信息：命令行参数优先，其次 SKILL.md frontmatter。
 * frontmatter 的 description 支持块标量（`>-`、`|`）与引号跨行写法，解析在 @eat/shared。
 *
 * name / description 两处都读不到时返回 undefined，**不回落到目录名**（决策 44）：
 * 目录名只用来推 slug。旧写法把目录名当 name 推上去，等于每推一次就把平台上那个
 * 「运营周报生成」覆盖成 `weekly-report`——不传不是要改名，是没要改它，交给服务端保持原值。
 */
export function resolvePushMeta(
  content: string,
  dirName: string,
  opts: { slug?: string; name?: string; description?: string },
): { slug: string; name?: string; description?: string } {
  const fm = parseSkillFrontmatter(content);
  // 空白值等同没有：`name:` 写了个空的话，带上去只会被服务端的 min(1) 拒掉
  const given = (v: string | undefined): string | undefined => (v?.trim() ? v : undefined);
  return {
    slug: opts.slug ?? slugifyName(given(fm.name) ?? dirName),
    name: given(opts.name) ?? given(fm.name),
    description: given(opts.description) ?? given(fm.description),
  };
}

/** 终端里占两列的字符：CJK、全角标点、谚文，以及 BMP 之外的（emoji 等） */
function charWidth(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp > 0xffff) return 2;
  return /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(ch)
    ? 2
    : 1;
}

/**
 * 一行一条的清单里显示描述：描述可能是 SKILL.md 里 `|` 保留块的多行文本（决策 36），
 * 原样打出来会把清单撑成好几屏，这里折成单行并按**终端显示列宽**截断
 * （按字符数截会漏掉「一个汉字占两列」，同样的数字对中文等于放宽一倍）。
 *
 * 200 列 ≈ 100 个汉字 / 200 个英文字符：实测团队 skill 的触发描述绝大多数落在这个长度内、
 * 完整显示，只有把整套触发规则写进 description 的那种（官方 learn 那类，近千字符）才会被截。
 * 想看全的：`eat skill list --full`、`eat skill export <slug>`、控制台详情页。
 */
export function oneLine(text: string, maxWidth = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  let width = 0;
  let out = '';
  for (const ch of flat) {
    const w = charWidth(ch);
    if (width + w > maxWidth - 1) return `${out}…`; // 末列留给省略号
    out += ch;
    width += w;
  }
  return out;
}

function collectFiles(root: string, rel = ''): SkillFile[] {
  const out: SkillFile[] = [];
  const abs = path.join(root, rel);
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (IGNORED.has(entry.name) || entry.name.startsWith('.')) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectFiles(root, childRel));
    } else if (entry.isFile() && childRel !== 'SKILL.md') {
      const buf = fs.readFileSync(path.join(root, childRel));
      const isBinary = buf.includes(0);
      const mode = fs.statSync(path.join(root, childRel)).mode;
      out.push({
        path: childRel,
        encoding: isBinary ? 'base64' : 'utf8',
        content: isBinary ? buf.toString('base64') : buf.toString('utf8'),
        executable: (mode & 0o111) !== 0,
      });
    }
  }
  return out;
}

export async function skillPush(
  dir: string,
  opts: { slug?: string; name?: string; description?: string; changelog?: string; private?: boolean },
): Promise<void> {
  const root = path.resolve(dir);
  const skillMd = path.join(root, 'SKILL.md');
  if (!fs.existsSync(skillMd)) {
    console.error(`错误: ${root} 下没有 SKILL.md——skill 目录必须包含 SKILL.md`);
    process.exitCode = 1;
    return;
  }
  const content = fs.readFileSync(skillMd, 'utf8');
  const { slug, name, description } = resolvePushMeta(content, path.basename(root), opts);
  if (!slug) {
    console.error('错误: 无法从目录名/名称推导 slug（可能是纯中文），请用 --slug 指定');
    process.exitCode = 1;
    return;
  }
  if (!name) {
    console.log('提示: 没读到 name（SKILL.md frontmatter 里写，或用 --name 指定）——平台上已有的 skill 保持原名，新建的以 slug 作名称');
  }
  if (!description) {
    console.log(
      '提示: 没读到 description（SKILL.md frontmatter 里写，或用 --description 指定）——AI 靠它判断何时使用这个 skill；平台上已有的描述保持不变',
    );
  }
  // name / description 读不到就不放进请求体：服务端据此保持原值（决策 44）
  const payload: PushSkillRequest = {
    slug,
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    content,
    files: collectFiles(root),
    changelog: opts.changelog ?? '',
    ...(opts.private ? { visibility: 'private' as const } : {}),
  };
  const api = Api.fromSaved();
  const res = await api.request<SkillDetail>('POST', '/api/skills/push', payload);
  console.log(
    `已推送 ${res.slug} v${res.currentVersion}「${res.name}」（${res.files.length} 个附属文件，可见性: ${res.visibility}）`,
  );
  if (res.currentVersion === 1) {
    console.log('这是新建的 skill，团队成员现在可以在控制台或 eat skill list 里看到并订阅它。');
  }
}

/** eat skill list 的默认条数：一次请求拿完，不做翻页（AI 拿到半页会当成全部） */
export const SKILL_LIST_CLI_DEFAULT_LIMIT = 100;

export interface SkillListOpts {
  full?: boolean;
  search?: string;
  scope?: string;
  kind?: string;
  limit?: string;
}

/** --limit：默认 100，上限 1000（服务端 pageSize 的上限），非法值直接报错而不是悄悄取默认 */
export function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return SKILL_LIST_CLI_DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > SKILL_LIST_MAX_PAGE_SIZE) {
    throw new Error(`--limit 需为 1..${SKILL_LIST_MAX_PAGE_SIZE} 的整数`);
  }
  return n;
}

/** 把 CLI 参数拼成 GET /api/skills 的查询串；scope / kind 取值非法时报错并列出可选值 */
export function buildListQuery(opts: SkillListOpts): string {
  const params = new URLSearchParams();
  if (opts.search) params.set('q', opts.search);
  if (opts.scope) {
    const parsed = skillScopeSchema.safeParse(opts.scope);
    if (!parsed.success) throw new Error(`--scope 取值需为: ${skillScopeSchema.options.join(' | ')}`);
    params.set('scope', parsed.data);
  }
  if (opts.kind) {
    const parsed = skillKindSchema.safeParse(opts.kind);
    if (!parsed.success) throw new Error(`--kind 取值需为: ${skillKindSchema.options.join(' | ')}`);
    params.set('kind', parsed.data);
  }
  params.set('pageSize', String(parseLimit(opts.limit)));
  return params.toString();
}

/** 清单里每条 skill 的行首标记：捆绑 ◆ / 已订阅 ● / 未订阅 ○ */
export function listMark(s: SkillInfo): string {
  if (s.bundled) return '◆';
  return s.subscribed ? '●' : '○';
}

export async function skillList(opts: SkillListOpts = {}): Promise<void> {
  let query: string;
  try {
    query = buildListQuery(opts);
  } catch (e) {
    console.error(`错误: ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const api = Api.fromSaved();
  const res = await api.request<SkillListResult>('GET', `/api/skills?${query}`);
  const rows = res.items;
  if (rows.length === 0) {
    const filtered = opts.search || opts.scope || opts.kind;
    console.log(
      filtered
        ? '没有符合筛选条件的 skill（放宽 --search / --scope / --kind 再试）。'
        : '平台上还没有可见的 skill。用 eat skill push <目录> 上传第一个。',
    );
    return;
  }
  for (const s of rows) {
    const tags = [s.bundled ? '捆绑' : '', s.visibility === 'private' ? '私有' : ''].filter(Boolean);
    const tag = tags.length > 0 ? ` [${tags.join(' ')}]` : '';
    // --full 时只折成单行、不截断（清单仍是一行一条，长描述自己换行）
    const desc = oneLine(s.description, opts.full ? Number.POSITIVE_INFINITY : undefined);
    console.log(
      `${listMark(s)} ${s.slug} v${s.currentVersion}${tag}  ${s.name} — ${desc}（作者: ${s.ownerName}，订阅 ${s.subscriberCount} 人）`,
    );
  }
  console.log(
    '\n● 已订阅（eat sync 会落地到本地）  ○ 未订阅（eat skill subscribe <slug> 订阅）  ◆ 捆绑（管理员设定，人人同步、不可退订）',
  );
  if (res.total > rows.length) {
    console.log(
      `共 ${res.total} 条，已显示前 ${rows.length} 条：用 --search <关键词> 过滤，或 --limit <n> 放大（最多 ${SKILL_LIST_MAX_PAGE_SIZE}）。`,
    );
  }
  if (!opts.full && rows.some((s) => oneLine(s.description).endsWith('…'))) {
    console.log('部分触发描述过长已截断，看完整内容: eat skill list --full 或 eat skill export <slug>');
  }
}

export async function skillRead(slug: string, opts: { json?: boolean } = {}): Promise<void> {
  const skill = await fetchExportable(slug);
  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          slug: skill.slug,
          name: skill.name,
          version: skill.version,
          content: skill.content,
          files: skill.files.map((f) => ({ path: f.path, executable: f.executable })),
        },
        null,
        2,
      ),
    );
    return;
  }
  process.stdout.write(skill.content.endsWith('\n') ? skill.content : `${skill.content}\n`);
  if (skill.files.length > 0) {
    console.error(
      `提示：该 Skill 另含 ${skill.files.length} 个附属文件（${skill.files.map((f) => f.path).join(', ')}），需要读取时可用 eat skill export ${skill.slug}`,
    );
  }
}

export async function skillSubscribe(slug: string, opts: { reason?: string } = {}): Promise<void> {
  const res = await Api.fromSaved().request<SubscribeSkillResult>(
    'POST',
    `/api/skills/${encodeURIComponent(slug)}/subscribe`,
    { reason: opts.reason ?? '' },
  );
  if (res.status === 'pending') {
    const idPart = res.requestId ? `（${res.requestId}）` : '';
    console.log(`已提交本人确认单${idPart}：你开启了 CLI/MCP 本人确认开关，请在网页或飞书卡片确认后再运行 eat sync。`);
    if (res.requestId) console.log(`查看进度：eat requests show ${res.requestId}`);
    return;
  }
  console.log(`已订阅 ${slug}，运行 eat sync 落地到本地`);
}

export async function skillUnsubscribe(slug: string): Promise<void> {
  await Api.fromSaved().request('DELETE', `/api/skills/${slug}/subscribe`);
  console.log(`已退订 ${slug}，下次 eat sync 时会从本地移除`);
}

export interface SkillExportOpts {
  out?: string;
  force?: boolean;
}

/** 导出落点：--out 优先（相对当前目录解析），否则在当前目录下建与 slug 同名的目录 */
export function resolveExportDir(slug: string, out: string | undefined, cwd = process.cwd()): string {
  return path.resolve(cwd, out ?? slug);
}

/** 导出用的 skill 内容视图：平台 skill 与内置指南的公共部分 */
export interface ExportableSkill {
  slug: string;
  name: string;
  version: number;
  content: string;
  files: SkillFile[];
}

/**
 * 先删后写：--force 覆盖时目标可能是一个软链（写进去会顺着链接改到目录外的文件），
 * 也可能带着旧的权限位（mode 只在创建时生效，原地覆盖恢复不了可执行位）。
 */
function writeFile(target: string, content: string | Buffer, executable: boolean): void {
  unlinkIfExists(target);
  fs.writeFileSync(target, content, { mode: executable ? 0o755 : 0o644 });
}

/**
 * 把 skill 内容写到 dir，返回写出的相对路径列表。
 *
 * 与 eat sync 的落地有两点刻意不同：① 不写 .eat-meta.json——导出的是可自由编辑、
 * 可再 push 的工作副本，不该被 sync 当成受管目录接管；② 目标目录非空时必须显式 --force，
 * 且 --force 也只覆盖同名文件、不清空目录（导出路径由用户随手指定，不能像受管目录那样整个删掉重建）。
 */
export function writeSkillExport(dir: string, skill: ExportableSkill, force: boolean): string[] {
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(dir);
  } catch {
    st = undefined;
  }
  if (st && !st.isDirectory()) {
    throw new Error(`目标路径已存在且不是目录: ${dir}`);
  }
  if (st && fs.readdirSync(dir).length > 0 && !force) {
    throw new Error(`目标目录非空: ${dir}；换一个 --out，或用 --force 覆盖其中的同名文件`);
  }

  const written: string[] = [];
  fs.mkdirSync(dir, { recursive: true });
  writeFile(path.join(dir, 'SKILL.md'), skill.content, false);
  written.push('SKILL.md');
  for (const f of skill.files) {
    const target = safeJoin(dir, f.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    writeFile(target, f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : f.content, f.executable);
    written.push(f.path);
  }
  return written;
}

async function fetchExportable(slug: string): Promise<ExportableSkill> {
  const api = Api.fromSaved();
  if (slug === PLATFORM_GUIDE_SLUG) {
    // 内置指南不落库，GET /api/skills/:slug 查不到；从 sync-bundle 取（每个用户都有这一条）
    const bundle = await api.request<SyncSkill[]>('GET', '/api/skills/sync-bundle');
    const guide = bundle.find((s) => s.slug === PLATFORM_GUIDE_SLUG);
    if (!guide) throw new Error(`平台未提供内置 skill ${slug}`);
    return { slug: guide.slug, name: guide.name, version: guide.version, content: guide.content, files: guide.files };
  }
  const d = await api.request<SkillDetail>('GET', `/api/skills/${slug}`);
  return { slug: d.slug, name: d.name, version: d.currentVersion, content: d.content, files: d.files };
}

export async function skillExport(slug: string, opts: SkillExportOpts): Promise<void> {
  const dir = resolveExportDir(slug, opts.out);
  const skill = await fetchExportable(slug);
  const written = writeSkillExport(dir, skill, opts.force ?? false);
  console.log(`已导出 ${skill.slug} v${skill.version}「${skill.name}」→ ${dir}（${written.length} 个文件）`);
  if (skill.files.some((f) => f.executable)) {
    console.log('  注意：其中包含可执行脚本，运行前先读一遍内容');
  }
  if (slug === PLATFORM_GUIDE_SLUG) {
    console.log('  这是平台内置指南的只读副本：它由 eat sync 自动分发与更新，改了也推不回平台。');
  } else {
    const rel = path.relative(process.cwd(), dir) || '.';
    console.log(`  改完推回平台：eat skill push ${rel}（仅作者可推新版本）`);
    console.log(`  想基于它做自己的一份：eat skill push ${rel} --slug <你的 slug>，并改掉 SKILL.md 里的 name`);
  }
}
