import { googleApps, oauthProviders, type OAuthConnectorId } from '../builtinOAuthSpecs.js';

// Built-in connector catalog containing implemented integrations only.

export interface ConnectorCatalogEntry {
  id: string;
  pluginId?: 'connector.gmail' | 'connector.notion' | 'connector.github' | typeof googleApps[number]['pluginId'] | `connector.${OAuthConnectorId}`;
  name: string;
  shortDescription: string;
  detailDescription: string;
  category: string;
  kind: string;
  author: string;
  brandColor: string;
  monogram: string;
  websiteUrl?: string;
  docsUrl?: string;
  privacyUrl?: string;
  samplePrompts?: string[];
  implemented: boolean;
}

export const CONNECTOR_CATEGORIES: readonly string[] = ['效率', '开发', '商业', '创作', '财经', '健康', '未分类', '出行'];

export const CONNECTOR_CATALOG: readonly ConnectorCatalogEntry[] = [
  {
    id: 'gmail',
    name: 'Gmail',
    shortDescription: '撰写邮件，搜索会话并快速生成摘要',
    detailDescription: '轻松访问、搜索、整理并回复电子邮件，提高工作效率。',
    category: '效率',
    kind: '应用',
    author: 'Google',
    brandColor: '#2563eb',
    monogram: 'GM',
    implemented: true,
    pluginId: 'connector.gmail',
    websiteUrl: 'https://mail.google.com/',
    privacyUrl: 'https://policies.google.com/privacy',
    samplePrompts: [
      '找出本周所有需要回复的未读邮件，并通过 Gmail 起草清晰简短的回复。',
      '在 Gmail 中搜索近期关于活动计划或个人项目的邮件，并总结要点或后续步骤。',
      '查看 Gmail 中过去两周的邮件，生成按优先级排列的重要任务和截止日期的待办清单。',
      '找出上个月通过 Gmail 收到的所有账单或付款确认邮件，并整理发件人、金额和日期等信息。',
    ],
  },
  {
    id: 'notion',
    name: 'Notion',
    shortDescription: '搜索和更新内容，实现自动化流程',
    detailDescription: '连接到你的 Notion 工作区，以创建、编辑、搜索和整理页面、数据库及内容。',
    category: '效率',
    kind: 'MCP',
    author: 'Notion',
    brandColor: '#2563eb',
    monogram: 'NO',
    implemented: true,
    pluginId: 'connector.notion',
    websiteUrl: 'https://notion.com/',
    docsUrl: 'https://developers.notion.com/docs/mcp',
    privacyUrl: 'https://notion.so/notion/Privacy-Policy-3468d120cf614d4c9014c09f6adc9091',
    samplePrompts: [
      '在我的 Notion 工作区中搜索关于兴趣爱好的笔记或清单，并总结主要内容和下一步行动。',
      '在 Notion 中更新我的每日日志页，记录今天的亮点、挑战和计划。',
      '找出我的 Notion 中过时或重复的页面，并建议整理或归档的方法。',
      '为学习会议创建一个新的 Notion 页面，包含主题、重点和后续任务。',
    ],
  },
  ...googleApps.map(app => ({
    ...app, implemented: true, kind: '应用', category: '效率', author: 'Google', brandColor: '#4285F4', monogram: 'G',
    privacyUrl: 'https://policies.google.com/privacy',
    ...(app.id === 'google-calendar' ? {
      websiteUrl: 'https://calendar.google.com/',
      detailDescription: '查看日历和活动，找出空闲时段。开启读写权限后，还可以创建活动。',
      samplePrompts: [
        '总结我下周的日程安排，列出重要会议及需要提前准备的事项。',
        '查看本周日历，找出三个适合安排 45 分钟会议的空闲时段。',
        '回顾上个月的日历，按活动类型统计时间分配。',
        '检查明天是否有时间冲突，建议可以调整的会议。',
      ],
    } : {
      websiteUrl: 'https://drive.google.com/',
      detailDescription: '搜索云端硬盘，阅读文档、表格、幻灯片和文本文件。开启读写权限后，还可以创建文件夹。',
      samplePrompts: [
        '列出最近修改的十个文件，按修改时间排序。',
        '搜索名称中包含“周报”的文件，总结最新一份周报的要点。',
        '找到最近的会议纪要，提取待办事项和负责人。',
        '查找项目计划表，整理第一张工作表中的里程碑。',
      ],
    }),
  })),
  ...oauthProviders.map(provider => ({
    ...provider, implemented: true, kind: '应用', detailDescription: provider.authorizationNote,
    brandColor: '#2563eb', monogram: provider.name.slice(0, 2).toUpperCase(),
  })),
  {
    id: 'github',
    name: 'GitHub',
    shortDescription: '管理代码仓库，协作开发与代码审查',
    detailDescription: '直接访问、搜索并组织代码仓库，跟踪问题、审查拉取请求，并自动化工作流程。',
    category: '开发',
    kind: '应用',
    author: 'GitHub',
    brandColor: '#18181b',
    monogram: 'GI',
    implemented: true,
    pluginId: 'connector.github',
    websiteUrl: 'https://github.com/',
    privacyUrl: 'https://docs.github.com/site-policy/privacy-policies/github-privacy-statement',
    samplePrompts: [
      '总结该项目中打开的 pull request 的主要改动和评审状态，并通过 GitHub 完成。',
      '找出该仓库中长期未处理的问题，并建议标签、负责人和下一步行动，并通过 GitHub 完成。',
      '生成最近提交的简要总结，以跟踪进展和更新，并通过 GitHub 完成。',
      '为新贡献者创建清晰的入门说明，涵盖环境配置、项目结构和关键文件，并通过 GitHub 完成。',
    ],
  },
];
