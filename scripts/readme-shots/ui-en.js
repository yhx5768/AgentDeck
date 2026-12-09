/* English overlay for the README screenshot fixture.
 *
 * AgentDeck's UI ships Chinese copy only; there is no i18n layer. Rather than
 * fork the app, the screenshot harness loads the real frontend and rewrites the
 * chrome (labels, buttons, tooltips) to English at runtime. Chat content, board
 * titles and file paths come from the English fixture already, so only UI
 * strings are handled here.
 *
 * This file is screenshot tooling only — it is never shipped to users.
 */
(() => {
  'use strict';
  if (window.__agentdeckEn) return;
  window.__agentdeckEn = true;

  // Exact node text. Keep values short: these are buttons, tabs and headings.
  const EXACT = {
    '限时': 'Timed',
    '请求你批准': 'asks for your approval',
    '向你提问': 'asks you',
    '提请你验收': 'requests your review',
    '本会话始终允许': 'Allow for this session',
    '允许一次': 'Allow once',
    '确认拒绝': 'Confirm deny',
    '超时自动拒绝': 'Auto-denied on timeout',
    '超时后模型会重新提问': 'The model re-asks after the timeout',
    '55 秒窗口，超时自动拒绝': '55s window · auto-denied on timeout',
    '55 秒窗口，超时模型会重新提问': '55s window · the model re-asks on timeout',
    '55s窗口，超时自动拒绝': '55s window · auto-denied on timeout',
    '55s窗口，超时模型会重新提问': '55s window · the model re-asks on timeout',
    '55 秒窗口　': '55s window  ',
    '55 秒窗口': '55s window',
    '不处理会自动拒绝，worker 收到的是「拒绝」。「本会话始终允许」只对同名工具生效。':
      'Unanswered requests are denied automatically; the worker receives “denied”. “Allow for this session” only covers the same tool.',
    '超时后这次提问作废，模型会重新问你一遍。':
      'On timeout this question is void and the model asks again.',
    '需确认': 'Needs confirm',
    '进度': 'Progress',
    '完成': 'Done',
    '受阻': 'Blocked',
    '待你拍板': 'Needs your call',
    '等你决定': 'Waiting for your decision',
    '在等你': 'Waiting on you',
    '运行中': 'Running',
    '刚处理': 'Just handled',
    '下一项': 'Next',
    '收起右栏': 'Collapse aside',
    '关闭右栏': 'Close aside',
    '展开卡片详情': 'Expand card details',
    '展开全文': 'Show full text',
    '最近回报': 'Latest report',
    '未派工': 'Unassigned',
    'worker 的回报': 'worker reports',
    '回报': 'Report',
    '没有待处理的事': 'Nothing pending',
    '选一张卡片': 'Pick a card',
    '在队列、看板或左栏头像里点一张卡片，这里显示它的概览、产物和动态，并可直接作答。':
      'Pick a card in the queue, the board or the left rail to see its overview, artifacts and activity — and answer it right here.',
    '这条请求已被处理或已超时': 'This request was handled or has timed out',
    '这条提问的内容读不出来（input 里没有 questions）。可以跳过，或到那个会话里看。':
      'This question could not be parsed (no `questions` in the input). Skip it, or open the session to inspect it.',
    '没有绑定看板卡': 'No board card bound',
    '没有绑定看板卡，已跳过': 'No board card bound; skipped',
    '没有绑定 worker 会话': 'No worker session bound',
    '这张卡没有绑定 worker 会话': 'This card has no worker session bound',
    '未知错误': 'Unknown error',
    '已回退到主 Agent 会话：': 'Fell back to the main agent session: ',
    '打开 worker 会话失败': 'Failed to open the worker session',
    '验收意见': 'Review note',
    '验收意见（打回时必填：哪里不满足、希望怎么改）':
      'Review note (required when sending back: what is missing and what to change)',
    '通过验收': 'Approve',
    '打回重做': 'Send back',
    '打回需要写明原因，worker 会按它返工。': 'Sending back needs a reason; the worker reworks against it.',
    '已发送 · 回复中…': 'Sent · replying…',
    '发送中…': 'Sending…',
    '处理中…': 'Working…',
    '处理结果': 'Result',
    '回执见右栏': 'Receipt in the aside',
    '仅本机记录': 'Stored on this device only',
    '用户批准': 'User approved',
    '用户拒绝': 'User denied',
    '用户作答': 'User answered',
    '用户拍板': 'User decided',
    '用户验收通过': 'User approved the review',
    '用户打回': 'User sent it back',
    '已回答：': 'Answered: ',
    '已跳过': 'Skipped',
    '已拒绝': 'Denied',
    '已拍板：': 'Decided: ',
    '已打回重做': 'Sent back',
    '通过': 'Passed',
    '验收': 'Review',
    '拍板': 'Decision',
    '评论': 'Comment',
    '说明': 'Notes',
    '引擎': 'Engine',
    '待处理': 'Pending',
    '打开 worker 会话': 'Open worker session',
    '在看板查看': 'View on the board',
    '收起': 'Collapse',
    '重试': 'Retry',

    '处理中': 'Working',
    '去处理': 'Handle',
    '权限门 · (.+) 在等你': 'Permission · $1 is waiting',
    '运行中': 'Running',
    '待回答': 'Needs answer',
    '全部项目': 'All projects',
    '暂无': 'None',
    '忽略': 'ignored',
    '绑定卡片': 'Bound cards',
    '搜索轨迹': 'Search trajectory',
    '输入消息，Enter 发送，Shift+Enter 换行': 'Message AgentDeck — Enter to send, Shift+Enter for a new line',
    '发消息…': 'Message…',
    '定时': 'Scheduled',
    '写下你的决定、约束或下一步……': 'Write your decision, constraints or next step…',
    '统计本机全部会话：': 'All sessions on this machine: ',
    '。消息按各自发生日期分桶，跨天会话会摊到各活跃日。':
      '. Messages are bucketed by the day they happened; cross-day sessions spread across their active days.',
    '工作目录不存在': 'Working directory does not exist',
    '请输入消息或添加附件': 'Type a message or attach a file',
    '发送消息…': 'Send a message…',

    // shell / sidebar
    '新建会话': 'New session',
    '导入已有': 'Import',
    '工作区': 'Workspace',
    '主 Agent · 点开会话': 'Main agent · open',
    '空闲': 'Idle',
    '需要你': 'Needs you',
    '主 Agent 会话': 'Main agent',
    '看板任务': 'Board',
    '定时任务': 'Scheduled',
    'cron 投递': 'cron delivery',
    '归档': 'Archived',
    '暂无归档': 'No archived sessions',
    '展开侧边栏': 'Expand sidebar',
    '会话列表': 'Sessions',
    '更多操作': 'More',
    '标记待办': 'Mark as todo',
    '复制 resume 命令': 'Copy resume command',
    '删除': 'Delete',
    '删除会话': 'Delete session',
    '重命名': 'Rename',
    '重命名会话': 'Rename session',
    '分叉会话': 'Fork session',
    '迁移工作区': 'Move workspace',
    '迁移这组全部会话': 'Move every session in this group',
    '新建群聊': 'New group',
    '新建单聊': 'New chat',
    '群名': 'Group name',
    '工作目录': 'Working directory',
    '成员名': 'Member name',
    '＋ 加成员': '+ Add member',
    '取消': 'Cancel',
    '创建': 'Create',
    '保存': 'Save',
    '新名称': 'New name',
    '常驻': 'Resident',
    '常驻进程': 'Resident process',
    '常驻进程（可被其他会话发消息）': 'Resident process (reachable from other sessions)',
    '地址名': 'Address',
    '作为主 Agent（注入路由规则并置顶）': 'Use as main agent (routing rules, pinned on top)',
    '你': 'You',

    // personal agent nav / queue
    '在等你处理的事': 'Waiting for you',
    '看板任务总数（含新建/已完成）': 'All board cards (including new / done)',
    '3 项在等你': '3 waiting for you',
    '按紧急度': 'By urgency',
    '按任务': 'By task',
    '待处理': 'Pending',
    '已处理': 'Handled',
    '全部': 'All',
    '权限门': 'Permissions',
    '提问': 'Questions',
    '阻塞': 'Blocked',
    '待验收': 'Review',
    '待人工': 'Needs human',
    '新建': 'New',
    '进行中': 'In progress',
    '已完成': 'Done',
    '已取消': 'Cancelled',
    '看板「待人工」· worker 停在一个决策上': 'Board “Needs human” · worker parked at a decision',
    '看板「待验收」· 不阻塞其他任务': 'Board “Review” · does not block other work',
    '不需要你动手的 worker 回报已折叠，留在「主 Agent 会话」里，不会混进这个队列。':
      'Worker reports that need no action are folded into “Main agent”; they never mix into this queue.',
    '去看看 →': 'Take a look →',
    '更新于': 'Updated',
    '等你处理': 'Waiting for you',
    '待你拍板': 'Needs your call',
    'worker 的说明': 'Worker’s note',
    '你的决定': 'Your decision',
    '同意，继续': 'Approve and continue',
    '暂缓，等我通知': 'Hold until I say so',
    '换个方案：': 'Try another option:',
    '产物': 'Artifacts',
    '暂无产物。worker 发布到这张卡的文件会出现在这里。':
      'No artifacts yet. Files a worker publishes to this card appear here.',
    '最近动态': 'Recent activity',
    '查看全部 →': 'View all →',
    '建卡': 'Card created',
    '任务创建': 'Task created',
    '评论': 'Comment',
    '状态': 'Status',
    '卡片档案': 'Card details',
    '拍板并回复 worker': 'Decide and reply to worker',
    '在对话查看 ↗': 'Open in chat ↗',
    '在对话查看': 'Open in chat',
    '次要入口：作答和跟进都能在这张卡里完成': 'Secondary entry: decide and follow up without leaving this card',
    '添加图片或文件': 'Add image or file',
    '添加图片或文件（可粘贴/拖拽）': 'Add image or file (paste or drop)',
    '发送': 'Send',
    '关闭': 'Close',

    // chat
    '对话': 'Chat',
    '轨迹': 'Trajectory',
    '看板': 'Board',
    '轮次': 'Turns',
    '用户': 'User',
    '助手': 'Assistant',
    '工具': 'Tools',
    '复制': 'Copy',
    '刷新': 'Refresh',
    '项目': 'Project',
    '主 Agent 看板': 'Main agent board',
    '只读': 'Read-only',
    '正在读取看板快照…': 'Loading board snapshot…',
    '已展开': 'expanded',
    '已折叠': 'collapsed',
    '系统': 'System',
    '评论': 'Comment',
    '默认权限': 'Default permissions',
    '默认': 'Default',
    '继承': 'Inherit',
    '权限': 'Permissions',
    '模型': 'Model',
    '推理': 'Reasoning',
    '推理档位': 'Reasoning effort',
    '成员设置': 'Member settings',
    '开始新的对话': 'Start a new conversation',
    '改动从下一轮派发生效（正在跑的成员不受影响）。':
      'Changes apply from the next dispatch; running members are unaffected.',
    '更新说明': 'What’s new',
    '知道了': 'Got it',

    // workspace
    '关闭面板': 'Close panel',
    '只想看有改动的文件': 'Only changed files',
    '筛选文件…': 'Filter files…',
    '显示改动（git diff）': 'Show changes (git diff)',
    '查看源代码（切回渲染）': 'View source (back to preview)',
    '重新读取文件': 'Reload file',
    '下载文件': 'Download file',
    '用系统默认程序打开': 'Open with the default app',
    '收起/展开文件树': 'Collapse / expand file tree',
    '只看有改动的文件': 'Only changed files',
    '复制文件路径': 'Copy file path',

    // stats
    '使用统计': 'Usage stats',
    '统计中…': 'Scanning…',
    '会话': 'Sessions',
    '消息': 'Messages',
    '总 tokens': 'Total tokens',
    '活跃天数': 'Active days',
    '当前连续': 'Current streak',
    '最长连续': 'Longest streak',
    '峰值时段': 'Peak hour',
    '常用模型': 'Favorite model',
    '周一': 'Mon',
    '周三': 'Wed',
    '周五': 'Fri',
    '少': 'Less',
    '多': 'More',

    // permission / ask cards
    '权限请求': 'Permission request',
    '模型提问': 'Model question',
    '查看完整参数': 'Show full input',
    '允许本次': 'Allow once',
    '本次会话都允许': 'Allow for this session',
    '拒绝': 'Deny',
    '确认拒绝': 'Confirm deny',
    '已超时': 'Timed out',
    '其他（自定义）': 'Other (custom)',
    '提交回答': 'Submit answer',
    '跳过': 'Skip',
    '超时未作答会自动拒绝，模型会重新提问，不会丢问题':
      'Unanswered questions are denied on timeout; the model re-asks instead of losing the question.',
    '去回答': 'Answer',
    '已处理': 'Handled',
    '已拒绝': 'Denied',
    '已允许本次': 'Allowed once',
    '已允许同名工具': 'Allowed for this tool',
    '在本会话都允许': 'Allow for this session',
    '提交失败': 'Submit failed',
    '正在连接浏览器…': 'Connecting to the browser…',
    '浏览器面板会在这里显示实时画面。先让 Claude 打开一个页面，或在地址栏输入网址。':
      'The live browser view appears here. Ask Claude to open a page, or type an address.',
    '接管': 'Take over',
    '刷新': 'Refresh',

    // settings / misc (hidden in these shots, kept for tooltips)
    '待办备忘': 'Notes',
    '设置': 'Settings',
    '切换主题': 'Toggle theme',
    '收起侧边栏': 'Collapse sidebar',
    '搜索对话': 'Search sessions',
    '视图选项': 'View options',
    '主 Agent 在线 · 空闲': 'Main agent online · idle',
    '复制完整卡号': 'Copy full card id',
    '任务详情': 'Card details',
    '执行主体': 'Assignee',
    '产物与证据': 'Artifacts & evidence',
    '基础信息': 'Basics',
    '任务概况': 'Summary',
    '关联': 'Links',
    '原始数据': 'Raw data',
    '概览': 'Overview',
    '动态': 'Activity',
    '任务流': 'Activity',
    '复制链接': 'Copy link',
    '新窗口打开': 'Open in new window',
    '分享产物': 'Share artifact',
    '有效期': 'Expires',
    '1 天': '1 day',
    '3 天': '3 days',
    '7 天': '7 days',
    '永久': 'Never',
    '创建公开链接': 'Create public link',
    '任何拿到链接的人都能查看，无需登录；泄露后可随时在「分享管理」里取消。':
      'Anyone with the link can view it without signing in; revoke it any time in Share management.',
  };

  const plural = (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`;

  // Dynamic chrome: counts, relative times, composed headers.
  const RULES = [
    [/^(\d+) 项在等你，点开「需要你」$/, (m, n) => `${n} waiting — open Needs you`],
    [/^(\d+) 项在等你$/, (m, n) => `${n} waiting for you`],
    [/^(\d+) 项待处理 · 最久已等 (.+)$/, (m, n, t) => `${n} pending · oldest ${t}`],
    [/^已等 (.+)$/, (m, t) => `Waiting ${t}`],
    [/^更新于 (.+)$/, (m, t) => `Updated ${t}`],
    [/^最后更新 (.+)$/, (m, t) => `Last updated ${t}`],
    [/^模型在提问 · (.+)$/, (m, where) => `Model question · ${where}`],
    [/^权限门 · (.+) 在等你$/, (m, who) => `Permission · ${who} is waiting`],
    [/^待回答 (\d+)$/, (m, n) => `Needs answer ${n}`],
    [/^运行中 · (.+)$/, (m, t) => `Running · ${t}`],
    [/^给 (.+) 留言（带上这张卡的上下文）$/, (m, who) => `Message ${who} (with this card’s context)`],
    [/^(\d+) 改动$/, (m, n) => `${n} changes`],
    [/^(\d+) 个改动$/, (m, n) => `${n} changes`],
    [/^刚刚$/, () => 'just now'],
    [/^(\d+) 秒前$/, (m, n) => `${n}s ago`],
    [/^(\d+) 分钟前$/, (m, n) => `${n} min ago`],
    [/^(\d+) 小时前$/, (m, n) => `${n}h ago`],
    [/^(\d+) 天前$/, (m, n) => `${n}d ago`],
    [/^昨天$/, () => 'yesterday'],
    [/^(\d+) 条 worker 回报$/, (m, n) => plural(n, 'worker report', 'worker reports')],
    [/^(\d+) 条系统通知$/, (m, n) => plural(n, 'system notice', 'system notices')],
    [/^(\d+) 条 A2A 发送$/, (m, n) => plural(n, 'A2A send', 'A2A sends')],
    [/^(\d+) 个工具调用 · (\d+) 步操作$/, (m, a, b) => plural(a, 'tool call', 'tool calls') + ' · ' + plural(b, 'step', 'steps')],
    [/^(\d+) 步思考$/, (m, n) => plural(n, 'thinking step', 'thinking steps')],
    [/^(\d+) 项已入「需要你」$/, (m, n) => `${n} added to Needs you`],
    [/^（去重 (\d+)）$/, (m, n) => `(deduped ${n})`],
    [/^(\d+) 条 worker 回报 · (\d+) 条系统通知$/, (m, a, b) => plural(a, 'worker report', 'worker reports') + ' · ' + plural(b, 'system notice', 'system notices')],
    [/^(\d+) 轮对话 · (\d+) 步执行（(.+)） · 累计 (.+)$/, (m, a, b, mid, total) => {
      let mm = mid
        .replace(/工具\s*/, 'tools ')
        .replace(/(\d+)\s*分\s*(\d+)\s*秒/, '$1m $2s')
        .replace(/(\d+)\s*分/, '$1m')
        .replace(/(\d+)\s*秒/, '$1s')
        .replace(/以?下/g, '');
      const tt = total.replace(/(\d+)\s*分\s*(\d+)\s*秒/, '$1m $2s').replace(/(\d+)\s*分/, '$1m').replace(/(\d+)\s*秒/, '$1s');
      return `${plural(a, 'turn', 'turns')} · ${plural(b, 'step', 'steps')} (${mm}) · total ${tt}`;
    }],
    [/^(\d+) 条记录 · (\d+) 轮$/, (m, a, b) => `${a} records · ${b} turns`],
    [/^轮次 (\d+)$/, (m, n) => `Turn ${n}`],
    [/^轮次 (\d+) · ⇢ (.+)$/, (m, n, who) => `Turn ${n} · ⇢ ${who}`],
    [/^⇢ 来自 (.+?)：(.+)$/, (m, who, rest) => `⇢ from ${who}: ${rest}`],
    [/^来自 (.+)$/, (m, who) => `from ${who}`],
    [/^(\d+) 条$/, (m, n) => plural(n, 'item', 'items')],
    [/^(\d+) 条 · (.+)$/, (m, n, rest) => plural(n, 'item', 'items') + ' · ' + rest],
    [/^\(调用 (\d+) 个工具\)$/, (m, n) => `(${plural(n, 'tool call', 'tool calls')})`],
    [/^A2A 发$/, () => 'A2A out'],
    [/^A2A 收$/, () => 'A2A in'],
    [/^统计本机全部会话：$/, () => 'All sessions on this machine:'],
    // Status transitions: "进行中 → 待人工"
    [/^(.+) → (.+)$/, (m, a, b) => `${EXACT[a] || a} → ${EXACT[b] || b}`],
    // Composed counter text: "看板:1,读取会话:2,Bash:1"
    [/^([\w\u4e00-\u9fff]+:[\d,]+)+$/, (m) => m.replace(/看板:/g, 'Board:').replace(/读取会话:/g, 'Reads:').replace(/其他:/g, 'Other:').replace(/评论:/g, 'Comment:')],
    [/^评论 ×(\d+)$/, (m, n) => `Comment ×${n}`],
    [/^更新 ×(\d+)$/, (m, n) => `Update ×${n}`],
    [/^建卡 ×(\d+)$/, (m, n) => `Card ×${n}`],
    [/^(\d+) 天$/, (m, n) => `${n} days`],
    [/^(\d+) 天活跃$/, (m, n) => `${n} active days`],
  ];

  // Targeted substring fixes for strings assembled from several parts.
  const PHRASES = [
    ['【需确认】', '【Needs confirm】'],
    ['【进度】', '【Progress】'],
    ['【完成】', '【Done】'],
    ['【受阻】', '【Blocked】'],
    ['【同步】', '【Sync】'],
    ['工具调用共 ', 'Tool calls: '],
    [' 次 · 近 30 天：', ' · last 30 days: '],
    [' 天活跃，', ' active days, '],
    ['主 Agent 看板', 'Main agent board'],
    ['主 Agent 会话', 'Main agent'],
    ['主 Agent', 'Main agent'],
    ['worker 回报', 'worker reports'],
    ['系统通知', 'system notices'],
    ['工具调用', 'tool calls'],
    ['步操作', 'steps'],
    ['步思考', 'thinking steps'],
    ['轮对话', 'turns'],
    ['步执行', 'steps'],
    ['条记录', 'records'],
    ['次看板操作', ' board ops'],
    ['次看板', ' board'],
    ['已入「需要你」', 'added to Needs you'],
    ['需要你', 'Needs you'],
    ['待人工', 'Needs human'],
    ['待验收', 'Review'],
    ['已完成', 'Done'],
    ['进行中', 'In progress'],
    ['已取消', 'Cancelled'],
    ['新建', 'New'],
    ['已展开', 'expanded'],
    ['已折叠', 'collapsed'],
    ['去重', 'deduped'],
    ['累计', 'total'],
    ['来自', 'from'],
    ['调用', 'call'],
    ['/tmp/agentdeck-demo', '/home/demo'],
  ];

  const ATTRS = ['placeholder', 'title', 'aria-label'];

  // Units that only appear when a string was composed at runtime (counts,
  // durations, stats scope). Safe to normalise after the phrase pass.
  function units(s) {
    return s
      .replace(/(\d[\d,]*) 个（([^）]+)）/g, '$1 ($2)')
      .replace(/(\d[\d,]*) 个/g, '$1')
      .replace(/(\d+) 分 (\d+) 秒/g, '$1m $2s')
      .replace(/(\d+) 分/g, '$1m')
      .replace(/(\d+) 秒/g, '$1s')
      .replace(/(\d[\d,]*) 次 · /g, '$1 · ')
      .replace(/(\d+) 天/g, '$1 days');
  }

  function tr(s) {
    if (!s) return s;
    // The fixture lives at /tmp/agentdeck-demo on the capture machine; show a
    // neutral, reproducible path in the screenshots.
    s = s.split('/tmp/agentdeck-demo').join('/home/demo');
    if (!/[\u4e00-\u9fff]/.test(s)) return s;
    const lead = s.match(/^\s*/)[0];
    const tail = s.match(/\s*$/)[0];
    const core = s.trim();
    if (EXACT[core]) return lead + EXACT[core] + tail;
    for (const [re, rep] of RULES) {
      if (!re.test(core)) continue;
      const out = core.replace(re, (...m) => (typeof rep === 'function' ? rep(...m) : rep));
      return lead + units(out) + tail;
    }
    // Fallback: word-by-word for composed strings (trajectory summaries,
    // stats footers). Rule-specific transforms already ran above.
    let out = core;
    for (const [from, to] of PHRASES) out = out.split(from).join(to);
    out = units(out)
      .replace(/(\d+) s\b/g, '$1s')
      .replace(/(\d+) m\b/g, '$1m')
      .replace(/(\d+) d\b/g, '$1d')
      .replace(/\s+/g, ' ')
      .trim();
    return lead + out + tail;
  }

  function walk(root) {
    if (!root) return;
    const doc = root.ownerDocument || root;
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      if (n.nodeType === 3) {
        const t = tr(n.data);
        if (t !== n.data) n.data = t;
        continue;
      }
      if (n.nodeType !== 1) continue;
      if (n.tagName === 'INPUT' && n.value && n.value.includes('/tmp/agentdeck-demo')) {
        n.value = n.value.split('/tmp/agentdeck-demo').join('/home/demo');
      }
      for (const a of ATTRS) {
        const v = n.getAttribute && n.getAttribute(a);
        if (v) {
          const t = tr(v);
          if (t !== v) n.setAttribute(a, t);
        }
      }
      // Skip code and editable content, but only *after* their attributes are
      // translated (the composer is a <textarea> with a placeholder).
      if (/^(SCRIPT|STYLE|PRE|CODE|TEXTAREA)$/.test(n.tagName)) continue;
      for (const ch of n.childNodes) stack.push(ch);
    }
  }

  const start = () => {
    walk(document.body);
    // The capture calls this immediately before each screenshot: a final
    // synchronous sweep, so a re-render cannot race the shot.
    window.__agentdeckEnSweep = () => walk(document.body);
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'characterData') {
          const t = tr(r.target.data);
          if (t !== r.target.data) r.target.data = t;
        } else if (r.type === 'attributes') {
          const v = r.target.getAttribute(r.attributeName);
          if (v) {
            const t = tr(v);
            if (t !== v) r.target.setAttribute(r.attributeName, t);
          }
        } else {
          for (const n of r.addedNodes) walk(n);
          if (r.target.nodeType === 1) {
            for (const a of ATTRS) {
              const v = r.target.getAttribute && r.target.getAttribute(a);
              if (v) {
                const t = tr(v);
                if (t !== v) r.target.setAttribute(a, t);
              }
            }
          }
        }
      }
    });
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ATTRS,
    });
    // The session cwd is an <input>.value: changing it is not a DOM mutation,
    // so the observer never sees it. Re-apply the display path on a light poll.
    setInterval(() => {
      const el = document.getElementById('session-cwd');
      if (el && el.value.includes('/tmp/agentdeck-demo')) {
        el.value = el.value.split('/tmp/agentdeck-demo').join('/home/demo');
      }
    }, 300);
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
