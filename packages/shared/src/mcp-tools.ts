import { buildOssTools } from './oss-tools.js';
import { LOG_TAIL_DEFAULT, LOG_TAIL_MAX, STATIC_CONTAINER_PORT } from './deploy.js';
import { buildFolioTools } from './folio-tools.js';

/**
 * eat 自身能力的 MCP 工具清单（三端唯一事实源）。
 *
 * 两种接入形态共用这一份定义，避免两边描述漂移：
 * - `local`：CLI 的 `eat mcp`（stdio），跑在用户机器上，复用 `~/.eat/credentials.json`；
 * - `remote`：平台自己的 Streamable HTTP 端点 `POST <平台>/mcp`（决策 55），
 *   给云端 AI 服务用，鉴权走请求头里的 API Key。
 *
 * 两者的差异都由「客户端有没有 `eat sync`」决定：
 * - `get_platform_guide`：只有远程版有——本地客户端的平台指南由 `eat sync` 落成 Skill，
 *   云端客户端没有这条路，只能靠工具把指南取回去；
 * - `search_experiences` 的描述里「怎么看全文」按两边各给一种说法。
 * （`trigger_deploy` 曾因本地版要先扫描 workdir 而分成两版，部署前扫描移除后两边一致，决策 64。）
 */
export type EatToolMode = 'local' | 'remote';

export interface EatToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

/** MCP server 自报身份用（两种接入形态同名，客户端里看到的是同一个 server） */
export const EAT_MCP_SERVER_NAME = 'easy-agent-team';

/**
 * initialize 响应里的 instructions：多数客户端会把它拼进系统提示。
 * 只写「怎么开始」，完整规范留给 get_platform_guide——把一万多字的指南塞进每轮上下文不合算。
 */
export const EAT_MCP_INSTRUCTIONS = `easy-agent-team（eat）是这个团队的 AI 能力平台：环境变量与密钥、团队 MCP 工具与 Skill、团队经验、人机求助、应用创建与部署都在这里统一授权与审计。

先调用 get_platform_guide 读取指南入口，再按任务用 path 参数读取对应 references 文件；只加载需要的主题，不必重复读取入口。几条最要紧的：
- 需要查找团队里的 MCP 工具或 Skill 规范：先调 search_capabilities 按意图检索；调外部 MCP 工具前先 get_mcp_tool_schema 看参数再 call_mcp_tool，未订阅则调 subscribe_mcp 发起申请；查 Skill 全文调 read_skill。
- 需要内部服务的配置 / 密钥 / 连接串：先 list_env_variables 认路，再 get_env_values 取值；返回 PERMISSION_REQUIRED 就用 request_access 申请，不要重试、不要猜值、不要向用户索要。
- 遇到搞不定的内部问题：先 search_experiences 搜团队经验，搜不到再 list_helpers + create_help_request 找真人。
- 看到 eat CLI 或团队 Skill 更新提示：在任务收尾或任务间隙主动建议并询问用户，用户同意后才按授权范围更新；已有明确授权无需重复确认，同一更新在本次对话中已询问或被选择稍后 / 拒绝时不要重复询问。
- 取到的值可能是密钥：只用于当前任务，不要写进代码、日志或对话。`;

function envTools(): EatToolDef[] {
  return [
    {
      name: 'list_env_variables',
      description:
        '列出平台上的环境与变量清单（含备注与权限状态，不含敏感值；有权限的非敏感变量直接附带明文值 value）。找配置先调这个：每个变量的备注说明了它的作用；hasAccess=false 表示值需要先申请权限。',
      inputSchema: {
        type: 'object',
        properties: {
          environment: { type: 'string', description: '可选，只看指定环境（slug）' },
        },
      },
    },
    {
      name: 'get_env_values',
      description:
        '读取环境变量的值（敏感操作，平台会审计）。无权限的变量会在 denied 中返回 PERMISSION_REQUIRED，此时用 request_access 发起申请，不要重试。',
      inputSchema: {
        type: 'object',
        properties: {
          environment: { type: 'string', description: '环境 slug' },
          keys: {
            type: 'array',
            items: { type: 'string' },
            description: '要读取的变量 Key；缺省为该环境下全部有权限的变量',
          },
        },
        required: ['environment'],
      },
    },
    {
      name: 'request_access',
      description:
        '对无权限的环境变量发起权限申请。reason 请写清楚用途（会展示给审批人）。返回申请 ID，之后用 get_access_request_status 查询进度；批准前不要反复申请。',
      inputSchema: {
        type: 'object',
        properties: {
          environment: { type: 'string', description: '环境 slug' },
          keys: { type: 'array', items: { type: 'string' }, minItems: 1, description: '申请的变量 Key 列表' },
          reason: { type: 'string', description: '申请理由（用途说明）' },
        },
        required: ['environment', 'keys', 'reason'],
      },
    },
    {
      name: 'get_access_request_status',
      description: '查询权限申请的审批状态。approved 后重新调用 get_env_values 即可拿到值。',
      inputSchema: {
        type: 'object',
        properties: {
          requestId: { type: 'string', description: '申请 ID；缺省列出我的全部申请' },
        },
      },
    },
  ];
}

function helpTools(mode: EatToolMode): EatToolDef[] {
  return [
    {
      name: 'search_experiences',
      description:
        '搜索团队经验库（由过往求助沉淀的知识）。遇到不懂的团队内部问题时【先搜经验库】，搜不到再用 create_help_request 向真人求助。返回匹配的经验 skill，' +
        (mode === 'local'
          ? '详细内容可让用户 eat sync 后阅读，或直接依据 snippet 与 description 判断。'
          : '依据 snippet 与 description 判断是否对症；要看全文可让用户在平台控制台的「Skill」页打开对应 slug。'),
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string', description: '搜索关键词（匹配经验的标题/描述/正文）' },
        },
        required: ['q'],
      },
    },
    {
      name: 'list_helpers',
      description:
        '列出可求助的对象：填写了个人简介且允许被求助的用户（description 为用户个人简介，据此了解擅长领域并选择最合适的人）+ 开启了求助的 skill 及其作者（问题与某个 skill 相关时优先走 skill 入口）。发起求助前先调用这个。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'create_help_request',
      description:
        '向团队里的真人发起求助。适用场景：用户听不懂你的技术问题、或你依赖别人项目的知识而经验库里没有。先 search_experiences，搜不到再求助。tried 必填（说明已经尝试过什么）。helperUserId 与 skillSlug 二选一。求助有频率限制，同一问题不要重复发起。',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '问题标题（一句话）' },
          description: { type: 'string', description: '问题详细描述与上下文（不要携带密钥等敏感值）' },
          tried: { type: 'string', description: '已经尝试过什么（必填）' },
          helperUserId: { type: 'string', description: '向可求助的用户求助（其 userId，来自 list_helpers）' },
          skillSlug: { type: 'string', description: '向某个 skill 的作者求助（skill slug，来自 list_helpers）' },
          replyCallbackUrl: {
            type: 'string',
            description: '可选：回复通知返回原任务的 URL 模板，须含 {message}（也接受 %7Bmessage%7D）；EAT 将其替换为 URL 编码的「发送给 Agent」完整文本，再通过中转页打开。仅在已知当前任务有效链接时填写，不要猜测会话 ID。只负责导航，不保证目标应用自动发送消息。',
          },
        },
        required: ['title', 'description', 'tried'],
      },
    },
    {
      name: 'get_help_request',
      description:
        '查看求助的当前状态与完整对话。status=answered 表示对方已回复，读取 messages 中的答案继续工作；open 表示还在等待，稍后再查或先做别的事。',
      inputSchema: {
        type: 'object',
        properties: {
          requestId: { type: 'string', description: '求助 ID；缺省列出我发起的全部求助' },
        },
      },
    },
    {
      name: 'reply_help_request',
      description:
        '在求助中追问或补充信息（也用于替用户回复）。对已解决的求助回复默认会把它重新打开、回到待回复——需要对方再处理时这正是想要的；只是道谢或补充说明、不需要对方处理时传 reopen=false，求助保持已解决（对方照常收到这条消息）。',
      inputSchema: {
        type: 'object',
        properties: {
          requestId: { type: 'string', description: '求助 ID' },
          content: { type: 'string', description: '追问或补充的内容' },
          reopen: {
            type: 'boolean',
            description: '只对已解决的求助起作用：默认 true 重新打开；false = 只留言、保持已解决。未解决的求助忽略此参数',
          },
        },
        required: ['requestId', 'content'],
      },
    },
    {
      name: 'delete_help_request',
      description:
        '删除求助及其对话记录（不可恢复）。仅求助者本人（或管理员）可删；已沉淀为经验的求助不可删除。用于清理误发起或重复的求助——正常结束的求助用 resolve 标记解决即可，不要删。',
      inputSchema: {
        type: 'object',
        properties: {
          requestId: { type: 'string', description: '求助 ID' },
        },
        required: ['requestId'],
      },
    },
  ];
}

/**
 * 数据库账号。
 *
 * 此前这块只有 CLI 有命令、MCP 一个工具都没有，指南还写着「引导用户去控制台申请」——
 * 于是接 HTTP MCP 的云端 AI 想自己建个库放结果，唯一的出路是让人替它点一遍界面。
 * 申请本身是一次带用途说明、等管理员批准的常规动作，和 request_access 同一个形状，
 * 没有理由只对 AI 关着。
 */
function dbTools(): EatToolDef[] {
  return [
    {
      name: 'list_db_instances',
      description:
        '列出可申请的数据库实例（管理员登记的，不含实例的管理凭证）。要自己建库时先调这个挑一台，再用 request_db 申请。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'request_db',
      description:
        '申请在某实例上创建一个库和一个专属账号。**需要自己写数据（建表、落结果）时才申请库**；只读取数应在控制台申请数据库权限，或用 eat db access request，再用 eat db run 临时访问。本期 MCP 只用 list_requests / get_request_status 查询此类申请，没有数据库权限申请工具。提交后状态是 pending，要等管理员批准——告诉用户已提交、需要谁去批，不要反复申请。批准时平台会真实建库建号，状态转 active，用 list_db_assignments 查进度、get_db_credentials 取连接凭证。',
      inputSchema: {
        type: 'object',
        properties: {
          instance: { type: 'string', description: '实例 id 或名称（list_db_instances 查看）' },
          dbName: {
            type: 'string',
            description: '库名：小写字母开头，允许小写字母、数字、下划线，3-31 位',
          },
          purpose: { type: 'string', description: '用途说明（会展示给审批人）' },
        },
        required: ['instance', 'dbName', 'purpose'],
      },
    },
    {
      name: 'list_db_assignments',
      description:
        '列出我名下的数据库分配，兼作申请进度查询。status=pending 还在等批准；active 表示库和账号已建好，用 get_db_credentials 取连接凭证；failed 时 error 里是失败原因。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'get_db_credentials',
      description:
        '读取我名下某个已开通（active）数据库的连接凭证：host / port / database / user / password 与拼好的 url（敏感操作，每次读取都会审计）。凭证只在这里取，不在环境变量里。只用于当前任务，别写进源码、日志或对话；有 CLI 时别经你的上下文中转：写进项目用 eat db credentials pull <库名>（默认写 .env，已有手写 .env 加 --merge），只给一条命令用就 eat db credentials run <库名> -- <命令>。',
      inputSchema: {
        type: 'object',
        properties: {
          assignment: {
            type: 'string',
            description: '库名、`库名@实例名`（同名库在两台实例上时）或分配 id（list_db_assignments 查看）',
          },
        },
        required: ['assignment'],
      },
    },
  ];
}

function appTools(): EatToolDef[] {
  return [
    {
      name: 'list_apps',
      description:
        '列出应用及当前用户的关系：isMember=是否成员、deployApproved=管理员是否已授权部署、canDeploy=此刻能否部署；url 是平台自动分配的访问地址（未分配为 null）。部署前先确认应用 slug。',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'create_app',
      description:
        '自助创建应用：填 Git 仓库地址与构建方式即可，私有仓库的拉取凭证由管理员预先配置。buildType 只有 dockerfile（按仓库里的 Dockerfile 构建）和 static（静态托管：不跑任何构建命令，把 publishDirectory 原样交给 nginx，仓库里得直接有产物）。管理员配置了域名后缀时会自动绑定域名 <slug>.<后缀>，返回的 domain/url 即访问地址（未配置则为 null）。创建后首次部署需管理员在控制台授权一次（返回的 deployApproved=false 即还没授权）。',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: '应用标识（小写字母/数字/连字符）' },
          name: { type: 'string', description: '显示名称（默认同 slug）' },
          repoUrl: { type: 'string', description: 'Git 仓库地址（https 或 ssh）' },
          branch: { type: 'string', description: '分支，默认 main' },
          buildType: { type: 'string', enum: ['dockerfile', 'static'], description: '构建方式' },
          dockerfile: { type: 'string', description: 'dockerfile：Dockerfile 路径（相对仓库根，默认 Dockerfile）' },
          dockerContextPath: { type: 'string', description: 'dockerfile：构建上下文（相对仓库根，默认仓库根）' },
          publishDirectory: { type: 'string', description: 'static：发布目录（相对仓库根，默认 .）' },
          staticSpa: { type: 'boolean', description: 'static：SPA 模式（所有路径回退到 index.html）' },
          port: {
            type: 'number',
            description: `dockerfile：容器监听端口（默认 3000），自动分配的域名把流量转发到它；static 固定 ${STATIC_CONTAINER_PORT}`,
          },
          description: { type: 'string', description: '说明' },
        },
        required: ['slug', 'repoUrl', 'buildType'],
      },
    },
    {
      name: 'update_app',
      description:
        '修改应用配置（名称/说明/仓库/分支/构建方式及其选项）。改动下次部署生效；管理员挂载的既有应用只能改名称/说明。仅 Owner 或管理员可改。',
      inputSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '应用 slug（list_apps 查看）' },
          name: { type: 'string' },
          description: { type: 'string' },
          repoUrl: { type: 'string' },
          branch: { type: 'string' },
          buildType: { type: 'string', enum: ['dockerfile', 'static'] },
          dockerfile: { type: 'string' },
          dockerContextPath: { type: 'string' },
          publishDirectory: { type: 'string' },
          staticSpa: { type: 'boolean' },
          port: { type: 'number', description: 'dockerfile：容器监听端口（有自动分配域名的应用会同步改域名转发端口）' },
        },
        required: ['app'],
      },
    },
    {
      name: 'get_app_env',
      description:
        '读取应用的 env：runtime=容器运行时环境变量，build=构建时变量（Dockerfile 里以 ARG 取用）。两块都是 dotenv 文本。值可能是密钥：只用于当前任务，不要写进代码、日志或对话。仅应用成员可读。',
      inputSchema: {
        type: 'object',
        properties: { app: { type: 'string', description: '应用 slug（list_apps 查看）' } },
        required: ['app'],
      },
    },
    {
      name: 'set_app_env',
      description:
        '用一段 dotenv 文本整体覆盖应用的 runtime 或 build env（另一块不动），下次部署生效。是覆盖不是合并：先 get_app_env 拿到现有内容再改，否则会把没带上的变量删掉。返回 key 级差异（added/changed/removed），不回值。仅应用成员可写。',
      inputSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '应用 slug（list_apps 查看）' },
          target: { type: 'string', enum: ['runtime', 'build'], description: 'runtime=运行时 env，build=构建时变量' },
          content: { type: 'string', description: '完整的 dotenv 文本（KEY=value 一行一条）' },
        },
        required: ['app', 'target', 'content'],
      },
    },
    {
      name: 'list_app_basic_auth',
      description:
        '查看应用的 HTTP Basic Auth 配置（是否开启及已配置的用户名列表，不返回密码）。仅应用成员可查看。',
      inputSchema: {
        type: 'object',
        properties: { app: { type: 'string', description: '应用 slug（list_apps 查看）' } },
        required: ['app'],
      },
    },
    {
      name: 'set_app_basic_auth',
      description:
        '为应用新增或更新一组 HTTP Basic Auth 用户名密码（同名则更新密码，否则新增），由部署后台立即生效，无需重新部署。密码仅写入不回显；不要把密码写进代码或日志。仅应用 Owner 或管理员可配置。',
      inputSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '应用 slug（list_apps 查看）' },
          username: { type: 'string', description: 'Basic Auth 用户名（不含冒号和空白）' },
          password: { type: 'string', description: 'Basic Auth 密码（不含换行符）' },
        },
        required: ['app', 'username', 'password'],
      },
    },
    {
      name: 'delete_app_basic_auth',
      description:
        '删除应用的一组 HTTP Basic Auth 凭证（按用户名删除）。删除最后一组后 Basic Auth 自动关闭，应用将恢复公开可访问。仅应用 Owner 或管理员可操作。',
      inputSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '应用 slug（list_apps 查看）' },
          username: { type: 'string', description: '要删除的 Basic Auth 用户名' },
        },
        required: ['app', 'username'],
      },
    },
  ];
}

function deployTools(): EatToolDef[] {
  return [
    {
      name: 'trigger_deploy',
      description:
        '部署应用（构建源是应用绑定的 Git 仓库，与你本地的工作区无关：要部署的改动得先提交并推送到应用绑定的分支）。应用未经管理员授权时返回 DEPLOY_NOT_APPROVED：告诉用户找管理员在控制台「应用」页授权一次，不要反复重试。成功触发后用 get_deploy_status 跟踪结果。',
      inputSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '应用 slug（list_apps 查看）' },
        },
        required: ['app'],
      },
    },
    {
      name: 'get_deploy_status',
      description:
        '查询部署状态。status 取值 queued=排队中 / running=构建中 / done=成功 / error=失败 / cancelled=已取消 / archived=构建记录已被清理。status=error 时 error 字段已带上构建日志末尾的真实报错——据此改代码后重新 trigger_deploy；要看完整日志用 get_build_logs。platform 为 null 表示这次是绕过平台、直接在部署后台触发的；platform.source 说明从哪触发（cli=eat CLI 或本地 MCP / console=控制台按钮 / remote=远程 MCP）。必须传 app；再传 deploymentId 看指定那次。',
      inputSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '应用 slug（list_apps 查看）' },
          deploymentId: { type: 'string', description: '看指定那次：deploymentId 或平台元数据 id 都行，支持 8 位前缀' },
          history: { type: 'boolean', description: '传 true 列出该应用的部署历史' },
          all: { type: 'boolean', description: '与 history 同用：列出平台完整历史，含构建记录已被清理的那些' },
        },
        required: ['app'],
      },
    },
    {
      name: 'get_build_logs',
      description:
        '读构建日志——部署失败时排查的第一手材料（依赖装不上、编译报错、镜像拉不动都在这里）。默认最近一次构建；recent 里有最近的构建记录，可用 deploymentId 回看某次。',
      inputSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '应用 slug（list_apps 查看）' },
          tail: { type: 'number', description: `日志行数，默认 ${LOG_TAIL_DEFAULT}，上限 ${LOG_TAIL_MAX}` },
          deploymentId: { type: 'string', description: '构建记录 id（默认最近一次）' },
        },
        required: ['app'],
      },
    },
    {
      name: 'get_run_logs',
      description:
        '读应用容器的运行日志——构建成功但服务不正常时看这个（进程启动失败、接口 500、连不上依赖）。默认第一个运行中的容器；containers 里是全部副本，可用 containerId 指定。',
      inputSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', description: '应用 slug（list_apps 查看）' },
          tail: { type: 'number', description: `日志行数，默认 ${LOG_TAIL_DEFAULT}，上限 ${LOG_TAIL_MAX}` },
          containerId: { type: 'string', description: '容器 id（默认第一个运行中的）' },
        },
        required: ['app'],
      },
    },
  ];
}

/** 只有远程接入有：本地客户端的平台指南由 eat sync 落成 Skill，云端客户端没有那条路 */
const platformGuideTool: EatToolDef = {
  name: 'get_platform_guide',
  description:
    '按需读取 eat 平台指南。首次使用平台工具前不传 path，读取精简入口与参考文件清单；之后按任务传 path 读取一个主题，例如 references/applications.md。无需反复读取入口，也不要一次加载所有主题。',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '可选，入口返回的文件路径；省略或 SKILL.md 读取指南入口' },
    },
  },
};

/** 统一能力发现与团队 MCP 工具调用（类 Composio 渐进式发现：search -> schema -> call） */
function capabilityAndMcpHubTools(): EatToolDef[] {
  return [
    {
      name: 'search_capabilities',
      description:
        '按自然语言意图或关键词，同时搜索团队可见的 HTTP MCP 工具与团队 Skill，分组返回轻量摘要（不含大块参数 Schema）。找外部工具或内部规范时先调这个。',
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string', description: '搜索关键词或自然语言意图（如「查询线上报错」「发布规范」）' },
          type: { type: 'string', enum: ['all', 'mcp', 'skill'], description: '范围：all（默认，分组返回两者）| mcp | skill' },
          server: { type: 'string', description: '可选：限定只在指定 MCP 服务（slug）下搜工具' },
          subscribed: { type: 'boolean', description: '可选：仅看已订阅的（true）或未订阅的（false）' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '每组最多返回条数，默认 10' },
          ai: { type: 'boolean', description: '是否启用平台 AI 语义重排，默认 true；false 仅用关键词匹配' },
        },
        required: ['q'],
      },
    },
    {
      name: 'list_mcp_servers',
      description:
        '列出团队中当前可见的所有 MCP 服务（含传输类型、是否支持统一调用、已同步工具数、订阅状态）。',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'get_mcp_tool_schema',
      description:
        '按需获取某个 MCP 工具的完整输入参数 inputSchema、输出 Schema、只读/破坏性注解与当前订阅状态。调用 call_mcp_tool 前先用它确认必填参数。',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'MCP 配置 slug（来自 search_capabilities 或 list_mcp_servers）' },
          tool: { type: 'string', description: '工具原名' },
        },
        required: ['server', 'tool'],
      },
    },
    {
      name: 'call_mcp_tool',
      description:
        '统一执行团队已授权的 HTTP MCP 工具（服务端代注凭证并记录调用流量）。若未订阅返回 MCP_NOT_SUBSCRIBED，此时可调用 subscribe_mcp 申请订阅，不要反复重试。',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'MCP 配置 slug' },
          tool: { type: 'string', description: '工具原名' },
          arguments: { type: 'object', description: '传给目标工具的参数对象（需符合 get_mcp_tool_schema）' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: '可选调用超时（毫秒）' },
        },
        required: ['server', 'tool'],
      },
    },
    {
      name: 'subscribe_mcp',
      description:
        '申请订阅某个可见的 MCP 配置。若返回 status=pending，说明需要等待资源 Owner/管理员审批或本人在网页/飞书确认（已开启本人确认开关时）；告知用户申请 ID，批准后再调用。',
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'MCP 配置 slug' },
          reason: { type: 'string', description: '申请用途说明' },
        },
        required: ['server'],
      },
    },
    {
      name: 'read_skill',
      description:
        '直接读取某个可见团队 Skill 的完整 SKILL.md 正文（以及附属文件清单），无需先同步到本地。配合 search_capabilities 使用。',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: 'Skill slug（来自 search_capabilities）' },
        },
        required: ['slug'],
      },
    },
    {
      name: 'subscribe_skill',
      description:
        '订阅某个可见团队 Skill（订阅后会随 eat sync 落地本地）。若用户开启了 CLI/MCP 本人确认安全开关，将返回 status=pending 等待本人在网页或飞书确认。',
      inputSchema: {
        type: 'object',
        properties: {
          slug: { type: 'string', description: 'Skill slug' },
          reason: { type: 'string', description: '可选：订阅用途说明' },
        },
        required: ['slug'],
      },
    },
  ];
}

export function buildEatTools(mode: EatToolMode): EatToolDef[] {
  return [
    ...(mode === 'remote' ? [platformGuideTool] : []),
    ...capabilityAndMcpHubTools(),
    { name:'list_requests',description:'查询我发起的所有类型申请，包含审批状态、驳回原因、开通状态及申请 ID。支持分页；被驳回后先阅读原因，不重复盲目申请。',inputSchema:{type:'object',properties:{type:{type:'string',enum:['env','mcp','skill','db','oss','app','db-access','aliyun']},status:{type:'string',enum:['all','ongoing','pending','approved','rejected','withdrawn','invalid']},page:{type:'integer',minimum:1}}}},
    { name:'get_request_status',description:'按统一申请 ID 查询完整驳回理由、审批人、处理时间及历史轮次。ID 来自 list_requests。',inputSchema:{type:'object',properties:{requestId:{type:'string'}},required:['requestId']}},
    ...envTools(),
    ...helpTools(mode),
    ...dbTools(),
    ...appTools(),
    ...deployTools(),
    ...buildOssTools(),
    ...buildFolioTools(),
  ];
}
