import { registerAliyunCommands } from './commands/aliyun.js';
import { registerNotifyCommands } from './commands/notify.js';
import { registerRequestCommands } from './commands/requests.js';
import { registerOssCommands } from './commands/oss.js';
import { Command } from 'commander';
import { CLI_VERSION, LOG_TAIL_DEFAULT, SKILL_LIST_MAX_PAGE_SIZE } from '@eat/shared';
import { login, logout, whoami } from './commands/auth.js';
import {
  envCreate,
  envDelete,
  envList,
  envPull,
  envPush,
  envRequest,
  envRequests,
  envRun,
  envSet,
  envUnset,
  envUpdate,
} from './commands/env.js';
import { askCreate, askDelete, askList, askReply, askResolve, askShow, askTargets } from './commands/ask.js';
import {
  dbAccessRequest,
  dbAccessList,
  dbAccessResetPassword,
  dbAccessRevoke,
  dbRun,
  dbCredentialsPull,
  dbCredentialsRun,
  dbInstances,
  dbList,
  dbRequest,
} from './commands/db.js';
import {
  appCreate,
  appDelete,
  appDeployments,
  appEnvPull,
  appEnvPush,
  appList,
  appShow,
  appStatus,
  appStopBuild,
  appUpdate,
  buildLogs,
  deployRun,
  registerAppBasicAuthCommands,
  runLogs,
} from './commands/app.js';
import { skillExport, skillList, skillPush, skillRead, skillSubscribe, skillUnsubscribe } from './commands/skill.js';
import { selfUpdate } from './commands/self-update.js';
import { sync } from './commands/sync.js';
import { configGet, configList, configSet, configUnset } from './commands/config.js';
import { registerMcpCommands } from './commands/mcp.js';
import { registerSearchCommand } from './commands/search.js';
import { registerPortalCommands } from './commands/portal.js';
import { registerFolioCommands } from './commands/folio.js';
import { registerLlmCommands } from './commands/llm.js';

export function createProgram(): Command {
  const program = new Command();

  program
    .name('eat')
    .description('easy-agent-team CLI：团队 AI 能力的拉取、同步与求助入口')
    .version(CLI_VERSION);

  program
    .command('login')
    .description('通过设备码授权登录平台（默认阻塞等待用户确认；AI 自动执行时用 --no-wait + --status）')
    .option('--server <url>', '平台地址（默认取上次登录记住的地址，或 EAT_SERVER 环境变量）')
    .option('--no-wait', '发起授权后立即返回，不等待用户确认；之后用 eat login --status 领取凭证')
    .option('--status', '查询已发起的授权（通过则领取凭证），立即返回；尚未授权时退出码 2')
    .option('--timeout <seconds>', '阻塞等待的上限秒数（默认等到授权码过期）；超时后授权链接仍有效，可用 --status 接着领')
    .option('--new', '丢开上次尚未完成的授权请求，重新发一个（默认沿用，避免作废已转告用户的代码）')
    .action(login);

  program.command('logout').description('退出登录（删除本地凭证）').action(logout);
  program.command('whoami').description('查看当前登录身份').action(whoami);

  registerNotifyCommands(program);
  registerRequestCommands(program);
  registerSearchCommand(program);
  registerMcpCommands(program);
  registerFolioCommands(program);
  registerPortalCommands(program);
  registerLlmCommands(program);

  const env = program.command('env').description('环境变量：建环境、写变量、推送 / 拉取、注入运行、申请权限');
  env.command('list [environment]').description('列出可见的环境与变量（key + 备注 + 权限状态）').action(envList);
  env
    .command('create <slug>')
    .description('新建环境（你是 Owner）；之后用 eat env set / push 写入变量')
    .option('--name <name>', '显示名称（默认同 slug）')
    .option('--description <text>', '环境说明（AI 会读，写清楚这组变量是干嘛的）')
    .option('--private', '私有环境：只有自己可见，不能授权给他人')
    .action(envCreate);
  env
    .command('update <slug>')
    .description('修改环境的名称 / 说明 / 可见性（Owner 或管理员；可见性只有 Owner 能改）')
    .option('--name <name>', '显示名称')
    .option('--description <text>', '环境说明')
    .option('--visibility <team|private>', '改为 private 会撤销其他成员的全部读取授权、作废待审批申请')
    .action(envUpdate);
  env
    .command('delete <slug>')
    .description('删除环境及其全部变量与读取授权（不可恢复）')
    .option('--yes', '确认删除')
    .action(envDelete);
  env
    .command('set <environment> <key>')
    .description('新增或更新一个变量（有则改、无则建）；不给值 = 只改元信息，没写的元信息保持原值')
    .option('--value <value>', '变量值（会留在 shell 历史里，敏感值建议用 --value-file）')
    .option('--value-file <path>', '从文件读值，- 表示标准输入（证书等多行值；去掉一个结尾换行）')
    .option('--description <text>', '备注：这个变量的作用（AI 会读）')
    .option('--secret', '标为敏感：加密存储、读取落审计（新增时的默认）')
    .option('--no-secret', '标为非敏感：明文存储，有读取权限者在平台直接可见')
    .option('--hidden', '对没有读取权限的成员隐藏（连变量名都看不到）')
    .option('--no-hidden', '对没有读取权限的成员可见名称与备注（看不到值；新增时的默认）')
    .action(envSet);
  env
    .command('unset <environment> <keys...>')
    .description('删除变量（连同它们的读取授权）')
    .action(envUnset);
  env
    .command('push <environment>')
    .description('把 dotenv / JSON 文件推送到环境：默认只增改同名 key，--prune 时删除文件里没有的 key')
    .option('--file <file>', '要推送的文件（默认 .env；- 表示标准输入）')
    .option('--prune', '全量覆盖：删除平台上有、文件里没有的变量（连同其读取授权）')
    .option('--dry-run', '只列出 key 级差异，不写入')
    .option('--no-secret', '本次新建的变量标为非敏感（已存在变量的敏感标记不动）')
    .action(envPush);
  env
    .command('pull <environment>')
    .description('拉取有权限的变量值，默认写入 ./.env（同名文件不是 eat 写的会中止；--merge 合并进去）')
    .option('--keys <keys>', '仅拉取指定 Key（逗号分隔）')
    .option('--out <file>', '输出文件（默认 .env）')
    .option('--merge', '合并进已有文件：同名 key 改值、新 key 追加，其余内容原样保留（改了别人文件里的值会先备份）')
    .option('--print', '打印到标准输出而不写文件')
    .option('--format <format>', '配合 --print：dotenv（默认）/ shell（export 语句，可 eval）/ json')
    .option('--force', '覆盖不是 eat 生成的同名文件（覆盖前自动备份为 <file>.bak-<时间戳>）')
    .action(envPull);
  env
    .command('run <environments> <command...>')
    .usage('<environment>[,<environment>...] [--keys A,B] -- <command...>')
    .description(
      '把环境变量注入子进程后运行命令（命令写在 -- 之后）：值不落盘，退出码透传；平台值覆盖当前 shell 的同名变量，多个环境后者覆盖前者',
    )
    .option('--keys <keys>', '仅注入指定 Key（逗号分隔）；有拿不到的就不启动命令')
    // 命令自带的选项（node -e、npm --prefix…）不放在 -- 之后会被当成 eat 的选项报错，补一句出路
    .showHelpAfterError('提示：要运行的命令写在 -- 之后，例如 eat env run my-env -- node -e "…"')
    .action(envRun);
  env
    .command('request <environment> <keys...>')
    .description('对无权限的变量发起权限申请')
    .requiredOption('--reason <reason>', '申请理由（会展示给审批人）')
    .action(envRequest);
  env.command('requests').description('查看我发起的权限申请与状态').action(envRequests);

  const skill = program.command('skill').description('Skill：上传纳管、浏览、订阅、导出');
  skill
    .command('push <dir>')
    .description('把本地 skill 目录上传到平台（首次创建，再次推送出新版本）')
    .option('--slug <slug>', '平台标识（默认从 SKILL.md frontmatter 或目录名推导）')
    .option('--name <name>', '显示名称（默认取 SKILL.md frontmatter；都没有则保持平台上的原名）')
    .option('--description <description>', '触发描述（默认取 frontmatter；都没有则保持平台上的原描述）')
    .option('--changelog <changelog>', '本次版本说明')
    .option('--private', '设为私有（默认团队可见）')
    .action(skillPush);
  skill
    .command('list')
    .description('列出平台上可见的 skill 与订阅状态（默认 100 条，够用时不必翻页）')
    .option('--search <keyword>', '按关键词过滤（匹配 slug / 名称 / 触发描述）')
    .option('--scope <scope>', '范围: all | subscribed | unsubscribed | mine（默认 all）')
    .option('--kind <kind>', '类型: all | team | private | granted | bundled | experience（默认 all）')
    .option('--limit <n>', `最多返回多少条（默认 100，最大 ${SKILL_LIST_MAX_PAGE_SIZE}）`)
    .option('--full', '不截断触发描述（默认按显示宽度截断，一行一条）')
    .action(skillList);
  skill
    .command('read <slug>')
    .description('直接把平台上可见 skill 的 SKILL.md 打印到标准输出（不落盘、无需先 sync）')
    .option('--json', '输出含元信息与附属文件清单的 JSON')
    .action(skillRead);
  skill
    .command('export <slug>')
    .description('把平台上的 skill 下载到本地目录（SKILL.md + 附属文件，可直接编辑后 push）')
    .option('--out <dir>', '导出到指定目录（默认当前目录下的 <slug>/）')
    .option('--force', '目标目录非空时也导出（覆盖同名文件）')
    .action(skillExport);
  skill
    .command('subscribe <slug>')
    .description('订阅 skill（eat sync 时落地本地；开启本人确认开关时将生成待确认单）')
    .option('--reason <reason>', '可选：订阅用途说明（开启本人确认开关时会展示在确认单里）')
    .action(skillSubscribe);
  skill.command('unsubscribe <slug>').description('退订 skill').action(skillUnsubscribe);

  const ask = program.command('ask').description('向团队真人求助、读取回复');
  ask.command('targets').description('查看可求助的人与 skill').action(askTargets);
  ask
    .command('create')
    .description('发起求助（--to 与 --skill 二选一）')
    .requiredOption('--title <title>', '问题标题')
    .requiredOption('--description <description>', '问题详细描述')
    .requiredOption('--tried <tried>', '已经尝试过什么')
    .option('--to <userId>', '向登记的 helper 求助（用户 ID，eat ask targets 查看）')
    .option('--skill <slug>', '向某个 skill 的作者求助')
    .option('--reply-callback-url <url>', '回复后返回任务的 URL，须含 {message} 占位符（自动 URL 编码替换）')
    .action(askCreate);
  ask.command('list').description('我发起的与找我的求助').action(askList);
  ask.command('show <id>').description('查看求助详情与对话（支持 ID 前缀）').action(askShow);
  ask
    .command('reply <id>')
    .description('回复 / 追问（支持 ID 前缀）；已解决的求助默认会被重新打开')
    .requiredOption('--message <message>', '内容')
    .option('--no-reopen', '只对已解决的求助起作用：只留言（道谢 / 补充说明），求助保持已解决')
    .action(askReply);
  ask.command('resolve <id>').description('标记已解决（支持 ID 前缀）').action(askResolve);
  ask.command('delete <id>').description('删除求助（支持 ID 前缀；仅求助者/管理员，已沉淀为经验的不可删）').action(askDelete);

  program
    .command('sync')
    .description('同步 Skill 到本地（落点按 eat config 记住的配置；默认落地 ~/.agents/skills 并同步到 ~/.claude/skills）')
    .option('-g, --global', '安装到全局目录 ~/.agents/skills + 同步 ~/.claude/skills（默认）')
    .option('-p, --project', '安装到当前项目 ./.agents/skills + 同步 ./.claude/skills')
    .option('--dir <dir>', '直接落地到指定目录，不创建 .agents / .claude（适合不用这套目录规范的 Agent）')
    .option('--force', '覆盖非 eat 管理的同名目录 / 强制重写')
    .option('--dry-run', '只打印本次会落到哪、会新增/更新/移除什么，不写任何文件')
    .option('-y, --yes', '确认本次落点与上次同步不同（落点变更检测拦下时用）')
    .option('--no-save', '不把本次显式指定的落点记为默认（默认会记住，之后裸跑 eat sync 落到同一处）')
    .action(sync);

  const configCmd = program
    .command('config')
    .description('本地配置：平台地址（server）与 eat sync 的落点');
  configCmd.command('list').description('当前生效的平台地址、落点与各配置文件内容').action(configList);
  configCmd.command('get <key>').description('读取某项（server / sync / sync.scope / sync.dir）').action(configGet);
  configCmd
    .command('set <key> <value>')
    .description('设置 server（平台地址）、sync.scope（global|project|dir）或 sync.dir（目录，自动存绝对路径并切到 dir 作用域）')
    .option('--project', '写入项目配置 ./.eat/config.json')
    .option('--user', '写入用户配置 ~/.eat/config.json')
    .action(configSet);
  configCmd
    .command('unset <key>')
    .description('清除某项（server / sync*），恢复默认（不指定文件时项目与用户配置都清）')
    .option('--project', '只清项目配置')
    .option('--user', '只清用户配置')
    .action(configUnset);

  registerOssCommands(program);
  registerAliyunCommands(program);

  const db = program.command('db').description('数据库账号：查看实例、申请库、查看我的分配、取连接凭证');
  db.command('instances').description('查看可用的数据库实例').action(dbInstances);
  db
    .command('request <dbName>')
    .description('申请在某实例上创建库与专属账号')
    .requiredOption('--instance <instance>', '实例 ID 或名称（eat db instances 查看）')
    .requiredOption('--purpose <purpose>', '用途说明（给管理员看）')
    .action(dbRequest);
  db.command('list').description('我的数据库分配与申请进度').action(dbList);
  const dbCredentials = db
    .command('credentials')
    .alias('creds')
    .description('连接凭证（DB_HOST…DB_PASSWORD、DATABASE_URL）：写进 .env 或注入命令运行；<db> 为库名、库名@实例名或分配 id');
  dbCredentials
    .command('pull <db>')
    .description('取连接凭证，默认写入 ./.env（同名文件不是 eat 写的会中止；--merge 合并进去）')
    .option('--out <file>', '输出文件（默认 .env）')
    .option('--merge', '合并进已有文件：同名 key 改值、新 key 追加，其余内容原样保留（改了别人文件里的值会先备份）')
    .option('--print', '打印到标准输出而不写文件')
    .option('--format <format>', '配合 --print：dotenv（默认）/ shell（export 语句，可 eval）/ json / url（只输出连接串）')
    .option('--force', '覆盖不是 eat 生成的同名文件（覆盖前自动备份为 <file>.bak-<时间戳>）')
    .action(dbCredentialsPull);
  dbCredentials
    .command('run <db> <command...>')
    .usage('<db> -- <command...>')
    .description('把连接凭证注入子进程后运行命令（命令写在 -- 之后）：值不落盘，退出码透传；平台值覆盖当前 shell 的同名变量')
    .showHelpAfterError('提示：要运行的命令写在 -- 之后，例如 eat db credentials run crm -- npm run migrate')
    .action(dbCredentialsRun);

  db.command('run <db> <command...>')
    .usage('<db> -- <command...>')
    .description('将 owner 或本人授权的连接凭证注入子进程；值不落盘，退出码透传；管道请显式用 sh -c')
    .showHelpAfterError('提示：eat db run crm -- npm run migrate')
    .action(dbRun);
  const dbAccess = db.command('access').description('数据库权限：开放目录、本人授权、放弃授权与重置个人密码');
  dbAccess.command('request <db>').description('申请只读或读写权限（库名或库名@实例名）').requiredOption('--level <read|write>', '授权级别').requiredOption('--reason <用途>', '申请用途').action(dbAccessRequest);
  dbAccess.command('list').description('开放申请的库与我的授权').action(dbAccessList);
  dbAccess.command('revoke <db>').description('放弃自己的授权（库名或库名@实例名）').action(dbAccessRevoke);
  dbAccess.command('reset-password <db>').description('重置本人个人密码；同一实例的其他库授权也会改用新密码').action(dbAccessResetPassword);

  // deploy 留在顶层：最高频，且做成 `app deploy` 会与 `app <slug>` 形式的参数打架
  program
    .command('deploy [app]')
    .description('部署应用：按应用绑定的 Git 仓库与分支构建（改动需先推送；应用需先经管理员授权一次）')
    .option('--check <cmd>', '可选的本地预跑命令（如 "pnpm build"），非零退出则阻止部署')
    .option('--dir <dir>', '--check 的执行目录（默认当前目录）')
    .action(deployRun);

  const app = program.command('app').description('应用：创建、配置、env、Basic Auth、部署状态、日志');
  app.command('list').description('查看应用清单、自己的成员身份与授权状态').action(appList);
  app.command('show <app>').description('查看应用配置（Git、构建方式、成员、部署授权）').action(appShow);
  app
    .command('create <slug>')
    .description('自助创建应用：填 Git 仓库与构建方式即可，私有仓库的拉取凭证由管理员预先配置（管理员配了域名后缀时自动分配 <slug>.<后缀>）')
    .option('--name <name>', '显示名称（默认同 slug）')
    .requiredOption('--repo <url>', 'Git 仓库地址（https 或 ssh；私有仓库靠管理员配置的 SSH key）')
    .option('--branch <branch>', '分支（默认 main）')
    .requiredOption('--build <type>', '构建方式：dockerfile 或 static（静态托管：不跑构建，仓库里直接放产物）')
    .option('--dockerfile <path>', 'dockerfile：Dockerfile 路径（相对仓库根，默认 Dockerfile）')
    .option('--context <path>', 'dockerfile：构建上下文（相对仓库根，默认仓库根）')
    .option('--publish-dir <path>', 'static：发布目录（相对仓库根，默认 .）')
    .option('--spa', 'static：SPA 模式（所有路径回退到 index.html）')
    .option('--port <n>', 'dockerfile：容器监听端口（默认 3000）；平台自动分配的域名把流量转发到它，static 固定 80')
    .option('--description <text>', '说明')
    .action(appCreate);
  app
    .command('update <app>')
    .description('修改应用配置（下次部署生效）')
    .option('--name <name>', '显示名称')
    .option('--repo <url>', 'Git 仓库地址')
    .option('--branch <branch>', '分支')
    .option('--build <type>', '构建方式：dockerfile 或 static')
    .option('--dockerfile <path>', 'Dockerfile 路径（相对仓库根）')
    .option('--context <path>', '构建上下文（相对仓库根，传空串表示仓库根）')
    .option('--publish-dir <path>', 'static：发布目录')
    .option('--spa', 'static：开启 SPA 模式')
    .option('--no-spa', 'static：关闭 SPA 模式')
    .option('--port <n>', 'dockerfile：容器监听端口（有自动分配域名的应用会同步改域名转发端口）')
    .option('--description <text>', '说明')
    .action(appUpdate);
  app
    .command('delete <app>')
    .description('删除应用（连同部署与容器一起删除；管理员挂载的既有应用只解绑）')
    .option('--yes', '确认删除')
    .action(appDelete);
  app
    .command('status <app>')
    .description('应用最近一次部署的状态与失败原因')
    .option('--deployment <id>', '查看指定的某次部署（支持 ID 前缀）')
    .action(appStatus);
  app
    .command('deployments <app>')
    .description('应用的部署历史（默认最近 10 次构建，含绕过平台直接触发的）')
    .option('--all', '改列平台侧的完整历史，含构建记录已被清理的那些')
    .action(appDeployments);
  app
    .command('stop-build <app>')
    .description('停止应用进行中的部署：中断正在构建的、撤下排队中的（已上线的版本不受影响）')
    .action(appStopBuild);
  app
    .command('build-logs <app>')
    .description('读构建日志（部署失败先看它，能看到真实报错）')
    .option('--tail <n>', `日志行数（默认 ${LOG_TAIL_DEFAULT}）`)
    .option('--deployment <id>', '指定某次构建（默认最近一次）')
    .option('--list', '只列出最近的构建记录')
    .action(buildLogs);
  app
    .command('run-logs <app>')
    .description('读应用容器的运行日志（构建成功但服务不正常时看它）')
    .option('--tail <n>', `日志行数（默认 ${LOG_TAIL_DEFAULT}）`)
    .option('--container <id>', '指定容器（多副本时用，默认第一个运行中的）')
    .option('--list', '只列出当前容器')
    .action(runLogs);

  const appEnv = app.command('env').description('应用的 env：运行时（默认）与构建时（--build）两块，读写的是部署配置本身，下次部署生效');
  appEnv
    .command('pull <app>')
    .description('拉取应用 env，默认写入 ./.env（--build 时 ./.env.build）；同名文件不是 eat 写的会中止，不覆盖')
    .option('--build', '构建时 env（Dockerfile 里以 ARG 取用）而非运行时 env')
    .option('--out <file>', '输出文件')
    .option('--print', '打印到标准输出而不写文件')
    .option('--force', '覆盖不是 eat 生成的同名文件（覆盖前自动备份为 <file>.bak-<时间戳>）')
    .action(appEnvPull);
  appEnv
    .command('push <app>')
    .description('用本地 dotenv 文件整体覆盖应用 env，默认读 ./.env（--build 时 ./.env.build），只回 key 级变化')
    .option('--build', '推送到构建时 env（Dockerfile 里以 ARG 取用）')
    .option('--file <file>', '要推送的 dotenv 文件')
    .action(appEnvPush);

  registerAppBasicAuthCommands(app);

  program
    .command('self-update')
    .description('把 eat CLI 更新到平台当前分发的版本（跨平台单命令，无需重跑安装脚本）')
    .option('--server <url>', '平台地址（默认取已保存的登录地址或 EAT_SERVER）')
    .option('--force', '即使版本未变也重新下载覆盖')
    .action(selfUpdate);

  return program;
}
