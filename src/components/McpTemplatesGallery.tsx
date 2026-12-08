import React, { useCallback, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cloud,
  Database,
  ExternalLink,
  Globe,
  Loader2,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Terminal,
  X,
  Zap,
} from 'lucide-react';
import type { McpOnlineSearchItem, McpServerTransport } from '../../shared/types';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';

export type McpTemplateCategory = 'all' | 'database' | 'docs' | 'browser' | 'dev' | 'utility';

export interface McpTemplateItem {
  name: string;
  title: string;
  category: Exclude<McpTemplateCategory, 'all'>;
  description: string;
  tags: string[];
  transport: McpServerTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** True when user should fill a DSN / path / API token before first run */
  requiresConfig?: boolean;
  configHint?: string;
}

export const MCP_TEMPLATES: McpTemplateItem[] = [
  // --- Database & SQL ---
  {
    name: 'dbhub',
    title: 'DBHub 万能 SQL 数据库',
    category: 'database',
    description: '一个 MCP 统一支持 MySQL / PostgreSQL / MariaDB / SQL Server / SQLite 查询与表结构分析（Bytebase DBHub）',
    tags: ['sql', 'db', 'database', 'mysql', 'postgres', 'postgresql', 'sqlite', 'mssql', 'mariadb', 'dbhub', '数据库', '查表', '万能'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@bytebase/dbhub', '--dsn', 'mysql://root:123456@127.0.0.1:3306/mydb'],
    requiresConfig: true,
    configHint: '将 args 中的 --dsn 替换为你的数据库连接串，例如 mysql://user:pass@host:3306/db 或 postgres://user:pass@host:5432/db',
  },
  {
    name: 'mysql',
    title: 'MySQL 数据库',
    category: 'database',
    description: '连接 MySQL / MariaDB 执行只读 SQL 查询、查看表结构与索引信息',
    tags: ['sql', 'mysql', 'mariadb', 'db', 'database', '数据库', '查表'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@benborla29/mcp-server-mysql'],
    env: {
      MYSQL_HOST: '127.0.0.1',
      MYSQL_PORT: '3306',
      MYSQL_USER: 'root',
      MYSQL_PASS: '',
      MYSQL_DB: '',
    },
    requiresConfig: true,
    configHint: '请在下方环境变量中填写你的 MYSQL_HOST、MYSQL_USER、MYSQL_PASS 与 MYSQL_DB',
  },
  {
    name: 'postgres',
    title: 'PostgreSQL 数据库',
    category: 'database',
    description: '官方 PostgreSQL MCP，支持只读 SQL 查询与 Schema 表结构检索',
    tags: ['sql', 'postgres', 'postgresql', 'pg', 'db', 'database', '数据库', '查表'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-postgres', 'postgresql://postgres:123456@127.0.0.1:5432/postgres'],
    requiresConfig: true,
    configHint: '请将 args 中的 postgresql:// 连接串替换为你的真实 PostgreSQL 地址与库名',
  },
  {
    name: 'sqlite',
    title: 'SQLite 本地数据库',
    category: 'database',
    description: '直接读取与查询本地 .db / .sqlite 文件，支持建表、查表与数据分析',
    tags: ['sql', 'sqlite', 'sqlite3', 'db', 'database', '数据库', '本地库'],
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-sqlite', '--db-path', 'D:\\data\\app.db'],
    requiresConfig: true,
    configHint: '请将 --db-path 后的路径替换为本机实际的 .db / .sqlite 文件路径（需本机已安装 uvx）',
  },
  {
    name: 'mssql',
    title: 'SQL Server (MSSQL)',
    category: 'database',
    description: '通过 DBHub 连接 Microsoft SQL Server 执行 SQL 查询与表结构查看',
    tags: ['sql', 'mssql', 'sqlserver', 'db', 'database', '数据库', '微软'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@bytebase/dbhub', '--dsn', 'sqlserver://sa:YourPass@127.0.0.1:1433/master'],
    requiresConfig: true,
    configHint: '请将 args 中的 sqlserver:// 连接串替换为你的真实 SQL Server 地址、账号和库名',
  },
  {
    name: 'redis',
    title: 'Redis 缓存数据库',
    category: 'database',
    description: '查询与管理本机或远程 Redis 键值、Hash、List 与 TTL 状态',
    tags: ['redis', 'cache', 'kv', 'nosql', 'database', '缓存', '数据库'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-redis', 'redis://127.0.0.1:6379'],
    requiresConfig: true,
    configHint: '如有密码，请将 args 改为 redis://:yourpassword@127.0.0.1:6379/0',
  },
  {
    name: 'mongodb',
    title: 'MongoDB 文档数据库',
    category: 'database',
    description: '官方 MongoDB MCP，支持集合查询、聚合管道与索引检查',
    tags: ['mongo', 'mongodb', 'nosql', 'db', 'database', '文档库', '数据库'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'mongodb-mcp-server'],
    env: {
      MDB_MCP_CONNECTION_STRING: 'mongodb://127.0.0.1:27017/mydb',
    },
    requiresConfig: true,
    configHint: '请在环境变量中修改 MDB_MCP_CONNECTION_STRING 为你的 MongoDB 连接地址',
  },

  // --- Docs & Web Search ---
  {
    name: 'context7',
    title: 'Context7 实时框架文档',
    category: 'docs',
    description: '实时拉取最新版开源框架与库文档（Spring / React / Vue / Tailwind 等）',
    tags: ['docs', 'context7', 'documentation', 'react', 'spring', 'vue', '文档', '框架'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@upstash/context7-mcp'],
  },
  {
    name: 'fetch',
    title: 'Fetch 网页内容抓取',
    category: 'docs',
    description: '抓取任意网页与接口文档并自动转换为干净的 Markdown 供 AI 阅读',
    tags: ['fetch', 'http', 'web', 'markdown', 'crawler', '网页', '抓取'],
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-fetch'],
  },
  {
    name: 'brave-search',
    title: 'Brave 联网搜索',
    category: 'docs',
    description: '通过 Brave Search API 进行实时网页与本地信息检索',
    tags: ['search', 'brave', 'web', '搜索', '联网'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-brave-search'],
    env: { BRAVE_API_KEY: '' },
    requiresConfig: true,
    configHint: '请在环境变量中填写 BRAVE_API_KEY',
  },
  {
    name: 'tavily',
    title: 'Tavily AI 联网搜索',
    category: 'docs',
    description: '专为 AI Agent 优化的高质量实时搜索与网页内容提取',
    tags: ['search', 'tavily', 'ai', 'web', '搜索', '联网'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'tavily-mcp@latest'],
    env: { TAVILY_API_KEY: '' },
    requiresConfig: true,
    configHint: '请在环境变量中填写 TAVILY_API_KEY',
  },
  {
    name: 'sequential-thinking',
    title: 'Sequential Thinking 深度思考',
    category: 'docs',
    description: '官方结构化分步推理工具，适合复杂架构设计与疑难排错',
    tags: ['thinking', 'reasoning', 'plan', '思考', '规划', '推理'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
  },

  // --- Browser & E2E ---
  {
    name: 'playwright',
    title: 'Playwright 浏览器自动化',
    category: 'browser',
    description: '微软官方 Playwright MCP，驱动真实浏览器点击、填表、截图与页面调试',
    tags: ['playwright', 'browser', 'e2e', 'test', '浏览器', '自动化', '测试', '前端'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
  },
  {
    name: 'chrome-devtools',
    title: 'Chrome DevTools 调试',
    category: 'browser',
    description: 'Google 官方 Chrome DevTools MCP，检查 DOM、控制台报错、网络请求与性能',
    tags: ['chrome', 'devtools', 'cdp', 'browser', 'debug', '浏览器', '调试', '抓包', '前端'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'chrome-devtools-mcp@latest'],
  },
  {
    name: 'puppeteer',
    title: 'Puppeteer 网页操作',
    category: 'browser',
    description: '使用 Puppeteer 进行页面导航、元素交互、脚本执行与整页截图',
    tags: ['puppeteer', 'browser', 'screenshot', '浏览器', '截图'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-puppeteer'],
  },

  // --- Dev & DevOps ---
  {
    name: 'filesystem',
    title: 'Filesystem 本地文件读写',
    category: 'dev',
    description: '安全授权指定本地工作区目录的文件读取、搜索与修改能力',
    tags: ['file', 'fs', 'filesystem', 'local', '文件', '目录', '本地'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\VibeCoding'],
    requiresConfig: true,
    configHint: '请将 args 最后的目录路径修改为你希望开放给 AI 的本地目录',
  },
  {
    name: 'git',
    title: 'Git 仓库分析',
    category: 'dev',
    description: '读取本地 Git 提交历史、Diff 变更、分支状态与冲突分析',
    tags: ['git', 'diff', 'commit', 'repo', '代码', '仓库'],
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-git', '--repository', 'D:\\VibeCoding'],
    requiresConfig: true,
    configHint: '请将 --repository 后的路径修改为你的本地 Git 项目路径',
  },
  {
    name: 'github',
    title: 'GitHub 仓库协作',
    category: 'dev',
    description: '操作 GitHub 仓库、Issue、Pull Request、代码搜索与 Releases',
    tags: ['github', 'git', 'pr', 'issue', '仓库', '协作'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: '' },
    requiresConfig: true,
    configHint: '请在环境变量中填写 GITHUB_PERSONAL_ACCESS_TOKEN',
  },
  {
    name: 'gitlab',
    title: 'GitLab 企业仓库',
    category: 'dev',
    description: '对接私有化或公有 GitLab，查询 MR、Issue、Pipeline 与项目文件',
    tags: ['gitlab', 'git', 'mr', 'ci', '企业', '仓库'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-gitlab'],
    env: {
      GITLAB_PERSONAL_ACCESS_TOKEN: '',
      GITLAB_API_URL: 'https://gitlab.com/api/v4',
    },
    requiresConfig: true,
    configHint: '请在环境变量中填写 GITLAB_PERSONAL_ACCESS_TOKEN 与私有 GitLab 的 API 地址',
  },
  {
    name: 'docker',
    title: 'Docker 容器运维',
    category: 'dev',
    description: '查看本机 Docker 容器、镜像、日志并执行启停管理',
    tags: ['docker', 'container', 'devops', '容器', '运维'],
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-docker'],
  },
  {
    name: 'memory',
    title: 'Memory 知识图谱记忆',
    category: 'dev',
    description: '跨会话持久化项目背景、术语约定与实体关系知识图谱',
    tags: ['memory', 'knowledge', 'graph', '记忆', '知识图谱'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-memory'],
  },

  // --- Utility ---
  {
    name: 'time',
    title: 'Time 时间与时区',
    category: 'utility',
    description: '获取准确当前时间与跨时区时间换算',
    tags: ['time', 'timezone', 'clock', '时间', '时区'],
    transport: 'stdio',
    command: 'uvx',
    args: ['mcp-server-time'],
  },
  {
    name: 'notion',
    title: 'Notion 知识库',
    category: 'utility',
    description: '检索、读取和更新 Notion 页面、数据库与团队 Wiki',
    tags: ['notion', 'wiki', 'notes', '文档', '笔记', '知识库'],
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@notionhq/notion-mcp-server'],
    env: { OPENAPI_MCP_HEADERS: '{"Authorization":"Bearer ntn_xxx","Notion-Version":"2022-06-28"}' },
    requiresConfig: true,
    configHint: '请在环境变量中填入你的 Notion Integration Token',
  },
  {
    name: 'remote-http',
    title: '自定义远程 HTTP MCP',
    category: 'utility',
    description: '接入任意支持 Streamable HTTP / SSE 协议的远程 MCP 服务端点',
    tags: ['http', 'https', 'remote', 'sse', 'custom', '远程', '自定义'],
    transport: 'http',
    url: 'https://example.com/mcp',
    headers: { Authorization: 'Bearer YOUR_TOKEN' },
    requiresConfig: true,
    configHint: '请填写实际的远程 MCP URL 和鉴权 Header',
  },
];

const HOT_KEYWORDS = ['SQL', 'MySQL', 'PostgreSQL', 'Redis', 'Playwright', 'Git', 'Docker'];
const ONLINE_HOT_KEYWORDS = ['sql', 'mysql', 'postgres', 'redis', 'figma', 'jira', 'kubernetes', 'excel'];

function onlineItemToTemplate(item: McpOnlineSearchItem): McpTemplateItem {
  return {
    name: item.name,
    title: item.title,
    category: 'utility',
    description: item.description,
    tags: [],
    transport: item.transport,
    command: item.command,
    args: item.args,
    env: item.env,
    url: item.url,
    headers: item.headers,
    requiresConfig: item.requiresConfig,
    configHint: item.configHint,
  };
}

interface McpTemplatesGalleryProps {
  existingNames: Set<string>;
  installingTemplateName?: string | null;
  onQuickInstall: (tpl: McpTemplateItem) => void;
  onCustomizeInstall: (tpl: McpTemplateItem) => void;
  onCreateCustom: (prefillName?: string) => void;
  onClose?: () => void;
}

export const McpTemplatesGallery: React.FC<McpTemplatesGalleryProps> = ({
  existingNames,
  installingTemplateName,
  onQuickInstall,
  onCustomizeInstall,
  onCreateCustom,
  onClose,
}) => {
  const { tr } = useI18n();
  const [tab, setTab] = useState<'curated' | 'online'>('curated');
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<McpTemplateCategory>('all');

  // Online search state
  const [onlineQuery, setOnlineQuery] = useState('');
  const [onlineSource, setOnlineSource] = useState<'all' | 'registry' | 'npm'>('all');
  const [onlineLoading, setOnlineLoading] = useState(false);
  const [onlineItems, setOnlineItems] = useState<McpOnlineSearchItem[]>([]);
  const [onlineWarnings, setOnlineWarnings] = useState<string[]>([]);
  const [onlineSearchedQuery, setOnlineSearchedQuery] = useState<string | null>(null);
  const [onlineError, setOnlineError] = useState<string | null>(null);

  const runOnlineSearch = useCallback(
    async (rawQ: string, src: 'all' | 'registry' | 'npm' = onlineSource) => {
      const trimmed = rawQ.trim();
      if (!trimmed) return;
      setOnlineLoading(true);
      setOnlineError(null);
      setOnlineWarnings([]);
      try {
        const res = await api.searchOnlineMcpRegistry(trimmed, src);
        setOnlineItems(res.items || []);
        setOnlineWarnings(res.warnings || []);
        setOnlineSearchedQuery(res.query || trimmed);
      } catch (err: unknown) {
        setOnlineError(err instanceof Error ? err.message : String(err));
        setOnlineItems([]);
      } finally {
        setOnlineLoading(false);
      }
    },
    [onlineSource]
  );

  const jumpToOnlineSearch = (kw: string) => {
    setTab('online');
    setOnlineQuery(kw);
    void runOnlineSearch(kw, onlineSource);
  };

  const categories: Array<{ id: McpTemplateCategory; label: string }> = [
    { id: 'all', label: tr('全部', 'All') },
    { id: 'database', label: tr('数据库 / SQL', 'SQL & DB') },
    { id: 'docs', label: tr('文档与搜索', 'Docs & Web') },
    { id: 'browser', label: tr('浏览器调试', 'Browser') },
    { id: 'dev', label: tr('代码与运维', 'Dev & Ops') },
    { id: 'utility', label: tr('效率与远程', 'Utility') },
  ];

  const matched = useMemo(() => {
    const q = query.trim().toLowerCase();
    return MCP_TEMPLATES.filter((tpl) => {
      if (category !== 'all' && tpl.category !== category) return false;
      if (!q) return true;
      return (
        tpl.name.toLowerCase().includes(q) ||
        tpl.title.toLowerCase().includes(q) ||
        tpl.description.toLowerCase().includes(q) ||
        tpl.tags.some((t) => t.toLowerCase().includes(q)) ||
        (tpl.command || '').toLowerCase().includes(q) ||
        (tpl.args || []).join(' ').toLowerCase().includes(q)
      );
    });
  }, [query, category]);

  return (
    <div className="p-3.5 rounded-xl bg-[#21242c] border border-white/[0.07] space-y-3">
      {/* Header + Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-0.5 bg-[#181a1f] p-0.5 rounded-lg border border-white/[0.07] text-[11px]">
            <button
              type="button"
              onClick={() => setTab('curated')}
              className={`px-2.5 py-1 rounded-md inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                tab === 'curated'
                  ? 'bg-[#3574f0]/22 text-[#70b8ff] font-medium'
                  : 'text-[#9aa0ae] hover:text-white'
              }`}
            >
              <Sparkles className="w-3 h-3" />
              <span>{tr(`精选模板 (${MCP_TEMPLATES.length})`, `Curated (${MCP_TEMPLATES.length})`)}</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('online')}
              className={`px-2.5 py-1 rounded-md inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                tab === 'online'
                  ? 'bg-[#3574f0]/22 text-[#70b8ff] font-medium'
                  : 'text-[#9aa0ae] hover:text-white'
              }`}
            >
              <Cloud className="w-3 h-3" />
              <span>{tr('联网搜索 MCP 市场', 'Search Online Registry')}</span>
            </button>
          </div>
          {tab === 'online' && (
            <span className="text-[11px] text-[#7c8393]">
              {tr('实时检索 MCP 官方注册表 + npm 社区源', 'Live MCP Official Registry + npm')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          {tab === 'curated' ? (
            <div className="flex items-center gap-1.5 px-2.5 h-7 rounded-lg bg-[#12141a] border border-white/[0.08] focus-within:border-[#3574f0] w-64">
              <Search className="w-3.5 h-3.5 text-[#7c8393] shrink-0" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && query.trim() && matched.length === 0) {
                    jumpToOnlineSearch(query.trim());
                  }
                }}
                placeholder={tr('搜索 SQL、MySQL、Redis、浏览器...', 'Search SQL, MySQL, Git...')}
                className="bg-transparent text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none flex-1 min-w-0"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  className="text-[#7c8393] hover:text-white cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void runOnlineSearch(onlineQuery, onlineSource);
              }}
              className="flex items-center gap-1.5"
            >
              <div className="flex items-center gap-1.5 px-2.5 h-7 rounded-lg bg-[#12141a] border border-white/[0.08] focus-within:border-[#3574f0] w-64">
                <Search className="w-3.5 h-3.5 text-[#7c8393] shrink-0" />
                <input
                  autoFocus
                  value={onlineQuery}
                  onChange={(e) => setOnlineQuery(e.target.value)}
                  placeholder={tr('输入关键词联网搜 MCP（如 sql / figma）', 'Search online (e.g. sql, jira)...')}
                  className="bg-transparent text-xs text-[#e6e8ee] placeholder-[#666c7a] outline-none flex-1 min-w-0"
                />
                {onlineQuery && (
                  <button
                    type="button"
                    onClick={() => setOnlineQuery('')}
                    className="text-[#7c8393] hover:text-white cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
              <button
                type="submit"
                disabled={onlineLoading || !onlineQuery.trim()}
                className="px-2.5 h-7 rounded-lg bg-[#3574f0] hover:bg-[#4582f7] disabled:opacity-45 text-white text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
              >
                {onlineLoading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Search className="w-3.5 h-3.5" />
                )}
                <span>{tr('联网搜索', 'Search')}</span>
              </button>
            </form>
          )}
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="px-2 h-7 rounded-lg text-[11px] text-[#9aa0ae] hover:text-white hover:bg-[#323744] cursor-pointer"
            >
              {tr('收起', 'Hide')}
            </button>
          )}
        </div>
      </div>

      {tab === 'curated' ? (
        <>
          {/* Categories + Hot Keywords */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1">
              {categories.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setCategory(cat.id)}
                  className={`px-2 py-1 rounded-md border text-[11px] cursor-pointer transition-colors ${
                    category === cat.id
                      ? 'bg-[#3574f0]/20 border-[#3574f0] text-[#70b8ff] font-medium'
                      : 'bg-[#181a1f] border-white/[0.07] text-[#9aa0ae] hover:text-white'
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1 text-[10.5px]">
              <span className="text-[#7c8393]">{tr('热搜：', 'Quick:')}</span>
              {HOT_KEYWORDS.map((kw) => (
                <button
                  key={kw}
                  type="button"
                  onClick={() => {
                    setCategory('all');
                    setQuery(kw);
                  }}
                  className="px-1.5 py-0.5 rounded bg-[#181a1f] hover:bg-[#2c303b] border border-white/[0.06] text-[#9aa0ae] hover:text-white cursor-pointer transition-colors"
                >
                  {kw}
                </button>
              ))}
              {query.trim() && (
                <button
                  type="button"
                  onClick={() => jumpToOnlineSearch(query.trim())}
                  className="ml-1 px-2 py-0.5 rounded bg-[#3574f0]/20 border border-[#3574f0]/40 text-[#70b8ff] hover:bg-[#3574f0]/30 inline-flex items-center gap-1 cursor-pointer"
                >
                  <Cloud className="w-3 h-3" />
                  <span>{tr(`去网上搜「${query.trim()}」`, `Search online for "${query.trim()}"`)}</span>
                </button>
              )}
            </div>
          </div>

          {/* Curated Template Grid */}
          {matched.length === 0 ? (
            <div className="py-6 px-4 rounded-lg bg-[#181a1f] border border-dashed border-white/[0.1] text-center space-y-2.5">
              <div className="text-xs text-[#9aa0ae]">
                {tr(`内置模板库中未找到「${query}」，可直接联网从 MCP 官方市场与 npm 搜索`, `No curated templates for "${query}"`)}
              </div>
              <div className="flex items-center justify-center gap-2 flex-wrap">
                <button
                  type="button"
                  onClick={() => jumpToOnlineSearch(query.trim())}
                  className="px-3 h-7 rounded-lg bg-[#3574f0] hover:bg-[#4582f7] text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Cloud className="w-3.5 h-3.5" />
                  <span>{tr(`去网上搜索「${query.trim()}」`, `Search Online for "${query.trim()}"`)}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onCreateCustom(query.trim())}
                  className="px-3 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] text-xs inline-flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{tr('手动新建', 'Create Custom')}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 max-h-[340px] overflow-y-auto pr-0.5">
              {matched.map((tpl) => {
                const alreadyAdded = existingNames.has(tpl.name.toLowerCase());
                const isInstalling = installingTemplateName === tpl.name;
                const cmdPreview =
                  tpl.transport === 'http'
                    ? tpl.url || ''
                    : [tpl.command || '', ...(tpl.args || [])].join(' ');
                return (
                  <div
                    key={tpl.name}
                    className="p-2.5 rounded-lg bg-[#181a1f] border border-white/[0.07] hover:border-white/[0.15] flex flex-col justify-between gap-2 transition-colors"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {tpl.category === 'database' ? (
                            <Database className="w-3.5 h-3.5 text-[#f0c674] shrink-0" />
                          ) : tpl.transport === 'http' ? (
                            <Globe className="w-3.5 h-3.5 text-[#70b8ff] shrink-0" />
                          ) : (
                            <Terminal className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />
                          )}
                          <span className="text-[12.5px] font-semibold text-white truncate" title={tpl.title}>
                            {tpl.title}
                          </span>
                        </div>
                        {alreadyAdded && (
                          <span className="px-1.5 py-[1px] rounded bg-[#4ade80]/12 border border-[#4ade80]/30 text-[10.5px] text-[#4ade80] inline-flex items-center gap-0.5 shrink-0">
                            <Check className="w-2.5 h-2.5" />
                            {tr('已装载', 'Added')}
                          </span>
                        )}
                      </div>
                      <div className="text-[11.5px] text-[#9aa0ae] line-clamp-2 leading-relaxed">
                        {tpl.description}
                      </div>
                      <div
                        className="text-[10.5px] font-mono text-[#7c8393] truncate pt-0.5"
                        title={cmdPreview}
                      >
                        {cmdPreview}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-white/[0.06]">
                      <span className="text-[11px] font-mono text-[#7c8393]">{tpl.name}</span>
                      <div className="flex items-center gap-1">
                        {!tpl.requiresConfig && !alreadyAdded ? (
                          <>
                            <button
                              type="button"
                              onClick={() => onCustomizeInstall(tpl)}
                              title={tr('先修改参数再装载', 'Customize before adding')}
                              className="p-1.5 rounded bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#9aa0ae] hover:text-white cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              disabled={isInstalling}
                              onClick={() => onQuickInstall(tpl)}
                              className="px-2.5 h-[28px] rounded bg-[#3574f0] hover:bg-[#4582f7] disabled:opacity-50 text-white text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer"
                            >
                              {isInstalling ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Zap className="w-3 h-3" />
                              )}
                              <span>{tr('一键装载', 'Quick Add')}</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onCustomizeInstall(tpl)}
                            className="px-2.5 h-[28px] rounded bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] hover:text-white text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Plus className="w-3 h-3 text-[#70b8ff]" />
                            <span>
                              {alreadyAdded
                                ? tr('再装载一份', 'Add Another')
                                : tr('配置并装载', 'Configure & Add')}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        /* Online Market Search Tab */
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1">
              {(
                [
                  ['all', tr('全部来源 (官方 + npm)', 'All Sources')],
                  ['registry', tr('MCP 官方注册表', 'Official Registry')],
                  ['npm', tr('npm 社区包', 'npm Registry')],
                ] as const
              ).map(([src, label]) => (
                <button
                  key={src}
                  type="button"
                  onClick={() => {
                    setOnlineSource(src);
                    if (onlineQuery.trim()) {
                      void runOnlineSearch(onlineQuery, src);
                    }
                  }}
                  className={`px-2 py-1 rounded-md border text-[11px] cursor-pointer transition-colors ${
                    onlineSource === src
                      ? 'bg-[#3574f0]/20 border-[#3574f0] text-[#70b8ff] font-medium'
                      : 'bg-[#181a1f] border-white/[0.07] text-[#9aa0ae] hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-1 text-[10.5px]">
              <span className="text-[#7c8393]">{tr('试试搜：', 'Try:')}</span>
              {ONLINE_HOT_KEYWORDS.map((kw) => (
                <button
                  key={kw}
                  type="button"
                  onClick={() => {
                    setOnlineQuery(kw);
                    void runOnlineSearch(kw, onlineSource);
                  }}
                  className="px-1.5 py-0.5 rounded bg-[#181a1f] hover:bg-[#2c303b] border border-white/[0.06] text-[#9aa0ae] hover:text-white cursor-pointer transition-colors"
                >
                  {kw}
                </button>
              ))}
            </div>
          </div>

          {onlineWarnings.length > 0 && (
            <div className="px-3 py-1.5 rounded-lg bg-[#f0c674]/12 border border-[#f0c674]/30 text-[11px] text-[#f0c674] flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              <span>{onlineWarnings.join(' · ')}</span>
            </div>
          )}

          {onlineError && (
            <div className="px-3 py-2 rounded-lg bg-[#472128] border border-[#f75464]/40 text-xs text-[#ff8b96]">
              {tr(`联网搜索失败: ${onlineError}`, `Online search failed: ${onlineError}`)}
            </div>
          )}

          {onlineLoading ? (
            <div className="py-10 flex items-center justify-center gap-2 text-xs text-[#9aa0ae]">
              <Loader2 className="w-4 h-4 animate-spin text-[#70b8ff]" />
              <span>{tr('正在实时检索 MCP 官方注册表与 npm 市场...', 'Searching MCP Registry & npm...')}</span>
            </div>
          ) : onlineSearchedQuery === null ? (
            <div className="py-8 px-4 rounded-lg bg-[#181a1f] border border-dashed border-white/[0.1] text-center space-y-1.5">
              <Cloud className="w-7 h-7 text-[#70b8ff] mx-auto opacity-70" />
              <div className="text-xs font-medium text-white">
                {tr('输入任意关键词实时联网搜索全网 MCP Server', 'Search thousands of MCP servers online')}
              </div>
              <div className="text-[11px] text-[#9aa0ae]">
                {tr('支持中英文搜索（如 sql、数据库、figma、jira、kubernetes、excel），搜到后可直接装载到本机网关', 'Supports SQL, databases, Figma, Jira, K8s and more — install directly into your gateway')}
              </div>
            </div>
          ) : onlineItems.length === 0 ? (
            <div className="py-8 px-4 rounded-lg bg-[#181a1f] border border-dashed border-white/[0.1] text-center space-y-2">
              <div className="text-xs text-[#9aa0ae]">
                {tr(`网上未搜到与「${onlineSearchedQuery}」相关的 MCP Server`, `No online results for "${onlineSearchedQuery}"`)}
              </div>
              <button
                type="button"
                onClick={() => onCreateCustom(onlineQuery.trim())}
                className="px-3 h-7 rounded-lg bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] text-xs inline-flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{tr('手动新建自定义 MCP', 'Create Custom MCP')}</span>
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 max-h-[360px] overflow-y-auto pr-0.5">
              {onlineItems.map((item) => {
                const tpl = onlineItemToTemplate(item);
                const alreadyAdded = existingNames.has(item.name.toLowerCase());
                const isInstalling = installingTemplateName === item.name;
                const cmdPreview =
                  item.transport === 'http'
                    ? item.url || ''
                    : [item.command || '', ...(item.args || [])].join(' ');
                return (
                  <div
                    key={item.id}
                    className="p-2.5 rounded-lg bg-[#181a1f] border border-white/[0.07] hover:border-white/[0.15] flex flex-col justify-between gap-2 transition-colors"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {item.transport === 'http' ? (
                            <Globe className="w-3.5 h-3.5 text-[#70b8ff] shrink-0" />
                          ) : (
                            <Terminal className="w-3.5 h-3.5 text-[#4ade80] shrink-0" />
                          )}
                          <span className="text-[12.5px] font-semibold text-white truncate" title={item.title}>
                            {item.title}
                          </span>
                        </div>
                        <span
                          className={`px-1.5 py-[1px] rounded text-[9.5px] font-mono shrink-0 ${
                            item.source === 'registry'
                              ? 'bg-[#3574f0]/18 text-[#70b8ff] border border-[#3574f0]/35'
                              : 'bg-[#282c35] text-[#9aa0ae] border border-white/[0.08]'
                          }`}
                        >
                          {item.source === 'registry' ? tr('官方源', 'Registry') : 'npm'}
                        </span>
                      </div>

                      <div className="text-[11px] text-[#9aa0ae] line-clamp-2 leading-relaxed">
                        {item.description}
                      </div>

                      <div
                        className="text-[10px] font-mono text-[#7c8393] truncate pt-0.5"
                        title={cmdPreview}
                      >
                        {cmdPreview}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-1.5 pt-1 border-t border-white/[0.06]">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {item.version && (
                          <span className="text-[10px] font-mono text-[#7c8393]">v{item.version}</span>
                        )}
                        {item.homepageUrl && (
                          <a
                            href={item.homepageUrl}
                            target="_blank"
                            rel="noreferrer"
                            title={item.homepageUrl}
                            className="text-[10px] text-[#70b8ff] hover:underline inline-flex items-center gap-0.5"
                          >
                            <span>{tr('主页', 'Docs')}</span>
                            <ExternalLink className="w-2.5 h-2.5" />
                          </a>
                        )}
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {!item.requiresConfig && !alreadyAdded ? (
                          <>
                            <button
                              type="button"
                              onClick={() => onCustomizeInstall(tpl)}
                              title={tr('先修改参数再装载', 'Customize before adding')}
                              className="p-1 rounded bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#9aa0ae] hover:text-white cursor-pointer"
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              disabled={isInstalling}
                              onClick={() => onQuickInstall(tpl)}
                              className="px-2 h-6 rounded bg-[#3574f0] hover:bg-[#4582f7] disabled:opacity-50 text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                            >
                              {isInstalling ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Zap className="w-3 h-3" />
                              )}
                              <span>{tr('一键装载', 'Quick Add')}</span>
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onCustomizeInstall(tpl)}
                            className="px-2 h-6 rounded bg-[#282c35] hover:bg-[#323744] border border-white/[0.08] text-[#e6e8ee] hover:text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Plus className="w-3 h-3 text-[#70b8ff]" />
                            <span>
                              {alreadyAdded
                                ? tr('再装载一份', 'Add Another')
                                : tr('配置并装载', 'Configure & Add')}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
