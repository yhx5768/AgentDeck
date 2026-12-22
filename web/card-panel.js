/* AgentDeck · 看板卡片详情共享渲染
 *
 * 看板抽屉 / Personal Agent 右栏 / 产物查看壳（artifact_viewer.go）/ worker 绑定
 * 卡片详情都用这一份渲染：状态胶囊、概览区块、产物轮次、时间线行、卡片档案和留言
 * composer 的 DOM 结构与 CSS 类（pa-* / board-*）只在这里维护一次。
 *
 * 本文件不依赖 app.js / agent*.js：调用方按需传入 md（Markdown 渲染）和
 * preview / share / copyButton 等钩子；在 SPA 里 app.js 的同名函数只是薄包装。
 * 在产物查看壳里通过 /card-panel.js 以普通脚本加载（挂到 window.CardPanel）。
 */
(function () {
  'use strict';

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }

  function escapeHtml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function defaultMd(text) {
    return escapeHtml(text).replace(/\n/g, '<br>');
  }

  // ---------- 状态 ----------

  // 与 Personal Agent 队列 / 右栏相同的状态胶囊配色（.pa-pill.*）。
  var TASK_PILL = {
    '新建': '',
    '进行中': 'b',
    '待人工': 'a',
    '待验收': 'v',
    '已完成': 'g',
    '已取消': '',
  };

  function taskPillClass(status) {
    return TASK_PILL[status] || '';
  }

  function statusPill(task) {
    var status = (task && task.status) || '';
    return el('span', 'pa-pill' + (taskPillClass(status) ? ' ' + taskPillClass(status) : ''), status || '未知');
  }

  function statusCallout(task) {
    var status = (task && task.status) || '';
    var map = {
      '待人工': { cls: 'warn', title: '需要你处理', fallback: '等待用户拍板、补信息或提供权限。' },
      '待验收': { cls: 'warn', title: '等待你验收', fallback: '确认无误后可将任务置为已完成。' },
      '进行中': { cls: 'info', title: '正在执行', fallback: 'worker 执行中。' },
      '已完成': { cls: 'ok', title: '已完成', fallback: '任务已完成。' },
      '已取消': { cls: 'muted', title: '已取消', fallback: '任务已取消。' },
      '新建': { cls: 'info', title: '待开始', fallback: '任务尚未派工。' },
    };
    var info = map[status] || { cls: 'info', title: status || '任务', fallback: '' };
    return {
      cls: info.cls,
      title: info.title,
      text: (task && (task.status_reason || task.progress)) || info.fallback,
    };
  }

  function calloutNode(task) {
    var info = statusCallout(task);
    var box = el('div', 'board-callout ' + info.cls);
    box.append(el('div', 'board-callout-title', info.title), el('div', 'board-callout-text', info.text));
    return box;
  }

  // ---------- 时间线 ----------

  var AVATARS = {
    '用户消息': ['你', 'ev-user'],
    '主 Agent 回复': ['主', 'ev-agent'],
    'worker 回复': ['工', 'ev-report'],
    '最近回报': ['报', 'ev-report'],
    '路由事件': ['路', 'ev-route'],
    '建卡': ['建', 'ev-create'],
    '原始任务': ['原', 'ev-create'],
    'A2A 发': ['发', 'ev-agent'],
    'A2A 收': ['收', 'ev-user'],
    '最近进度': ['进', 'ev-report'],
  };

  function eventAvatar(kind) {
    var pair = AVATARS[kind] || ['事', 'ev-other'];
    var avatar = el('span', 'board-drawer-event-avatar ' + pair[1], pair[0]);
    avatar.setAttribute('aria-hidden', 'true');
    return avatar;
  }

  function isReplyKind(kind) {
    return kind === '主 Agent 回复' || kind === 'worker 回复';
  }

  function replyKey(event) {
    if (!event) return '';
    var data = event.data;
    if (data && data.turn_id) return 'turn:' + data.turn_id;
    return 'sig:' + (event.at || '') + ' ' + (event.text || '');
  }

  function taskEvents(task) {
    // lite 快照的卡还没取时间线：返回空数组，别拿 progress 伪造一条「最近进度」。
    if (task && task.timeline_omitted && !Array.isArray(task.timeline)) return [];
    var events = Array.isArray(task && task.timeline) ? task.timeline.slice() : [];
    if (!events.length && task && task.progress) {
      events = [{ at: task.updated_at || '', kind: '最近进度', text: task.progress }];
    }
    return events;
  }

  function replyKeys(task) {
    return taskEvents(task).filter(function (event) {
      return isReplyKind(event && event.kind);
    }).map(replyKey);
  }

  function timelineRow(event, opts) {
    var o = opts || {};
    var isUser = event.kind === '用户消息';
    var row = el('div', 'board-drawer-event' + (isUser ? ' board-event-user' : ''));
    row.dataset.kind = event.kind || '事件';
    if (isReplyKind(event.kind)) row.dataset.replyKey = replyKey(event);
    if (o.freshKey && isReplyKind(event.kind) && replyKey(event) === o.freshKey) {
      row.classList.add('board-event-fresh');
    }
    var at = el('span', 'board-drawer-event-at', event.at || '');
    var kind = el('span', 'board-drawer-event-kind' + (isUser ? ' kind-user' : ''), event.kind || '事件');
    var text = el('div', 'board-drawer-event-text md');
    var md = typeof o.md === 'function' ? o.md : defaultMd;
    text.innerHTML = md(event.text || '', { artifacts: false });
    row.append(eventAvatar(event.kind), at, kind, text);
    return row;
  }

  var KIND_ORDER = ['主 Agent 回复', 'worker 回复', '用户消息', 'A2A 发', 'A2A 收', '最近回报', '路由事件', '原始任务', '建卡', '最近进度'];

  // opts: {timeline, filters, count, filter, onFilter, md, freshKey}
  // 不传 timeline/filters 时按看板抽屉的固定 id 取（兼容老调用）。
  function renderTimeline(task, opts) {
    var o = opts || {};
    var timeline = o.timeline;
    var filters = o.filters;
    if (!timeline || !filters) return;
    var pendingDetail = !!(task && task.timeline_omitted && !Array.isArray(task.timeline));
    var events = pendingDetail ? [] : taskEvents(task);
    var count = o.count || null;
    if (count) count.textContent = pendingDetail ? '…' : String(events.length);
    var current = o.filter != null ? o.filter : 'all';
    if (pendingDetail) {
      filters.innerHTML = '';
      timeline.innerHTML = '';
      timeline.append(el('div', 'board-pane-muted', '读取时间线…'));
      return;
    }
    if (!events.length) {
      filters.innerHTML = '';
      timeline.innerHTML = '';
      timeline.append(el('div', 'board-pane-muted', '暂无时间线'));
      return;
    }
    var present = KIND_ORDER.filter(function (kind) {
      return events.some(function (e) { return e && e.kind === kind; });
    });
    var extra = events.map(function (e) { return e && e.kind; }).filter(function (k) {
      return k && KIND_ORDER.indexOf(k) < 0;
    });
    var seen = {};
    var kinds = [];
    present.concat(extra).forEach(function (k) {
      if (seen[k]) return;
      seen[k] = true;
      kinds.push(k);
    });
    filters.innerHTML = '';
    var entries = [{ key: 'all', label: '全部', count: events.length }].concat(kinds.map(function (kind) {
      return {
        key: kind,
        label: kind,
        count: events.filter(function (e) { return e && e.kind === kind; }).length,
      };
    }));
    entries.forEach(function (entry) {
      var chip = el('button', 'board-filter-chip' + (current === entry.key ? ' active' : ''), entry.label + ' ' + entry.count);
      chip.type = 'button';
      chip.onclick = function () {
        if (typeof o.onFilter === 'function') o.onFilter(entry.key);
      };
      filters.append(chip);
    });
    timeline.innerHTML = '';
    events.forEach(function (event) {
      if (!event) return;
      if (current !== 'all' && event.kind !== current) return;
      timeline.append(timelineRow(event, { md: o.md, freshKey: o.freshKey }));
    });
  }

  // ---------- 产物 ----------

  function artifactSize(size) {
    var n = Number(size) || 0;
    if (n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
    return (n / 1024 / 1024).toFixed(1).replace(/\.0$/, '') + ' MB';
  }

  function artifactKindLabel(artifact) {
    var map = { html: 'HTML', markdown: 'Markdown', url: '链接', file: '文件' };
    return map[artifact && artifact.kind] || '文件';
  }

  function artifactPreviewable(artifact) {
    return !!(artifact && !artifact.legacy && artifact.url
      && (artifact.kind === 'html' || artifact.kind === 'markdown'));
  }

  function artifactGroupOf(artifact) {
    var round = Number(artifact && artifact.round);
    if (Number.isFinite(round) && round > 0) {
      var n = Math.floor(round);
      return { rank: 0, key: 'round:' + n, round: n, batch: 0 };
    }
    var batch = Number(artifact && artifact.round_batch);
    if (artifact && artifact.round_source === 'inferred'
      && Number.isFinite(batch) && batch > 0) {
      return { rank: 1, key: 'inferred:' + Math.floor(batch), round: 0, batch: Math.floor(batch) };
    }
    return { rank: 2, key: 'history', round: 0, batch: 0 };
  }

  function artifactGroups(artifacts) {
    var groups = new Map();
    (Array.isArray(artifacts) ? artifacts : []).forEach(function (artifact, index) {
      var meta = artifactGroupOf(artifact);
      var group = groups.get(meta.key);
      if (!group) {
        group = Object.assign({}, meta, { items: [] });
        groups.set(meta.key, group);
      }
      group.items.push({ artifact: artifact, index: index });
    });
    var list = Array.from(groups.values());
    list.sort(function (a, b) {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.rank === 0) return b.round - a.round;
      if (a.rank === 1) return a.batch - b.batch;
      return 0;
    });
    list.forEach(function (group) {
      if (group.rank === 0) group.title = '第 ' + group.round + ' 轮';
      else if (group.rank === 1) group.title = '较早产物';
      else group.title = '历史产物';
    });
    return list;
  }

  function artifactTimeRange(items) {
    var stamps = items
      .map(function (item) { return String((item.artifact && item.artifact.created_at) || '').trim(); })
      .filter(Boolean)
      .sort();
    if (!stamps.length) return '';
    var first = stamps[0];
    var last = stamps[stamps.length - 1];
    var compact = function (value) {
      var m = value.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2})/);
      return m ? { day: m[2] + '-' + m[3], time: m[4] } : null;
    };
    var a = compact(first);
    var b = compact(last);
    if (!a || !b) return first === last ? first : first + ' – ' + last;
    if (first === last) return a.day + ' ' + a.time;
    if (a.day === b.day) return a.day + ' ' + a.time + '–' + b.time;
    return a.day + ' ' + a.time + ' – ' + b.day + ' ' + b.time;
  }

  // 托管产物在当前 origin 下有同样的路由；跨 origin 时换 origin 保留 path+query。
  function artifactViewURL(artifact) {
    if (!artifact || !artifact.url) return '';
    if (artifact.legacy || artifact.kind === 'url' || !artifact.id) return artifact.url;
    var parsed;
    try {
      parsed = new URL(artifact.url, location.href);
    } catch (_) {
      return artifact.url;
    }
    if (!location.origin || parsed.origin === location.origin) return artifact.url;
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return artifact.url;
    if (parsed.pathname.indexOf('/api/agent-board/artifacts/') < 0) return artifact.url;
    return location.origin + parsed.pathname + parsed.search;
  }

  function artifactRawURL(artifact) {
    var view = artifactViewURL(artifact);
    if (!view) return '';
    return view + (view.indexOf('?') >= 0 ? '&' : '?') + 'raw=1';
  }

  function copyText(text) {
    var value = String(text == null ? '' : text);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(value);
    }
    return new Promise(function (resolve, reject) {
      var ta = document.createElement('textarea');
      ta.value = value;
      ta.style.cssText = 'position:fixed;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      try {
        if (document.execCommand('copy')) resolve();
        else reject(new Error('copy failed'));
      } catch (e) {
        reject(e);
      } finally {
        ta.remove();
      }
    });
  }

  // 共享的「复制」小按钮：就地反馈 已复制 / 复制失败，1.2s 复原。
  function copyButton(text, label) {
    var base = label || '复制';
    var btn = el('button', 'board-copy-btn', base);
    btn.type = 'button';
    btn.onclick = function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      if (!text) return;
      var finish = function (txt, cls) {
        btn.textContent = txt;
        btn.classList.remove('copied', 'copy-failed');
        if (cls) btn.classList.add(cls);
        clearTimeout(btn.__copyTimer);
        btn.__copyTimer = setTimeout(function () {
          btn.textContent = base;
          btn.classList.remove('copied', 'copy-failed');
        }, 1200);
      };
      copyText(text).then(function () { finish('已复制', 'copied'); })
        .catch(function () { finish('复制失败', 'copy-failed'); });
    };
    return btn;
  }

  function artifactAction(label, href, download) {
    var a = el('a', 'board-artifact-action', label);
    a.href = download ? href + (href.indexOf('?') >= 0 ? '&' : '?') + 'download=1' : href;
    if (download) {
      a.setAttribute('download', '');
    } else {
      a.target = '_blank';
      a.rel = 'noopener';
    }
    return a;
  }

  // opts: {copyButton, preview, share, urlFor}
  function artifactItem(task, artifact, opts) {
    var o = opts || {};
    var item = el('div', 'board-artifact' + (artifact.legacy ? ' board-artifact-legacy' : ''));
    if (artifact.id) item.dataset.artifactId = artifact.id;

    var icon = el('span', 'board-artifact-icon',
      artifact.kind === 'html' ? 'H' : artifact.kind === 'markdown' ? 'M'
        : artifact.kind === 'url' ? '链' : '文');

    var main = el('div', 'board-artifact-main');
    var head = el('div', 'board-artifact-head');
    var title = el('div', 'board-artifact-title', artifact.title || artifact.filename || '未命名产物');
    title.title = title.textContent;
    var badge = el('span', 'board-artifact-badge', artifactKindLabel(artifact));
    head.append(title, badge);

    var meta = el('div', 'board-artifact-meta');
    var bits = [];
    if (artifact.filename) bits.push(artifact.filename);
    var size = artifactSize(artifact.size);
    if (size) bits.push(size);
    if (artifact.source_session) bits.push('来源 ' + artifact.source_session);
    if (artifact.created_at) bits.push(artifact.created_at);
    meta.textContent = bits.join(' · ');
    meta.title = meta.textContent;
    main.append(head, meta);

    if (artifact.legacy) {
      main.append(el('div', 'board-artifact-note', '旧 report_file 路径（未托管）'));
    } else if (artifact.url_local_only) {
      main.append(el('div', 'board-artifact-note board-artifact-note-warn',
        '⚠ 仅本机/局域网可达（未配置 public_base_url）'));
    }

    item.append(icon, main);

    var copyBtn = typeof o.copyButton === 'function'
      ? o.copyButton
      : function (text, label) { return copyButton(text, label); };
    var urlFor = typeof o.urlFor === 'function' ? o.urlFor : artifactViewURL;
    var actions = el('div', 'board-artifact-actions');
    if (artifact.legacy) {
      if (artifact.storage_path) actions.append(copyBtn(artifact.storage_path, '复制路径'));
    } else if (artifact.kind === 'url') {
      if (artifact.url) {
        actions.append(artifactAction('打开', artifact.url));
        actions.append(copyBtn(artifact.url, '复制链接'));
      }
    } else if (artifact.url) {
      var viewURL = urlFor(artifact);
      actions.append(artifactAction('打开', viewURL));
      if (artifactPreviewable(artifact) && typeof o.preview === 'function') {
        var preview = el('button', 'board-artifact-action', '预览');
        preview.type = 'button';
        preview.onclick = function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          o.preview(artifact);
        };
        actions.append(preview);
      }
      actions.append(artifactAction('下载', viewURL, true));
      actions.append(copyBtn(artifact.url, '复制链接'));
    }
    if (!artifact.legacy && artifact.id && typeof o.share === 'function') {
      var share = el('button', 'board-artifact-action board-artifact-share', '分享');
      share.type = 'button';
      share.onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        o.share(artifact);
      };
      actions.append(share);
    }
    if (actions.children.length) main.append(actions);
    return item;
  }

  function artifactRoundCard(group, latest, opts) {
    var section = el('section', 'board-artifact-round' + (latest ? ' board-artifact-round-latest' : ''));
    section.dataset.roundKey = group.key;
    section.dataset.roundTitle = group.title;

    var head = el('div', 'board-artifact-round-head');
    head.append(el('div', 'board-artifact-round-title', group.title));
    if (latest) head.append(el('span', 'board-artifact-round-latest-tag', '最新'));
    var meta = el('div', 'board-artifact-round-meta');
    var bits = [];
    var range = artifactTimeRange(group.items);
    if (range) bits.push(range);
    bits.push(group.items.length + ' 个产物');
    meta.textContent = bits.join(' · ');
    head.append(meta);
    section.append(head);

    group.items.forEach(function (item) {
      section.append(artifactItem(null, item.artifact, opts));
    });
    return section;
  }

  // ---------- 概览区块（与 Personal Agent 右栏同一套 pa-sec / pa-src 结构） ----------

  function artifactsSection(task, opts) {
    var o = opts || {};
    var list = Array.isArray(task && task.artifacts) ? task.artifacts.filter(Boolean) : [];
    var sec = el('section', 'pa-sec');
    var h3 = el('h3');
    h3.append(document.createTextNode('产物'));
    if (list.length) h3.append(el('em', '', String(list.length)));
    sec.append(h3);
    if (!list.length) {
      sec.append(el('p', 'pa-none', o.emptyText || '暂无产物。worker 发布到这张卡的文件会出现在这里。'));
      return sec;
    }
    var box = el('div', 'pa-arts');
    artifactGroups(list).forEach(function (group, index) {
      box.append(artifactRoundCard(group, index === 0, o.artifactOpts || {}));
    });
    sec.append(box);
    return sec;
  }

  function clipText(text, max) {
    var flat = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    return flat.length > max ? flat.slice(0, max - 1) + '…' : flat;
  }

  function tagsRow(task) {
    var tags = Array.isArray(task && task.tags) ? task.tags.filter(Boolean) : [];
    if (!tags.length) return null;
    var row = el('div', 'card-tags');
    tags.forEach(function (tag) { row.append(el('span', 'board-tag', tag)); });
    return row;
  }

  // opts: {md, freshKey, onShowFeed}
  function recentSection(task, opts) {
    var o = opts || {};
    var events = taskEvents(task).slice(0, 3);
    if (!events.length) return null;
    var sec = el('section', 'pa-sec');
    var h3 = el('h3');
    h3.append(document.createTextNode('最近动态'));
    if (typeof o.onShowFeed === 'function') {
      var more = el('button', 'more', '查看全部 →');
      more.type = 'button';
      more.onclick = o.onShowFeed;
      h3.append(more);
    }
    sec.append(h3);
    var list = el('div', 'board-drawer-timeline pa-recent');
    events.forEach(function (event) {
      var clipped = Object.assign({}, event, { text: clipText(event.text, 120) });
      list.append(timelineRow(clipped, { md: o.md, freshKey: o.freshKey }));
    });
    sec.append(list);
    return sec;
  }

  // opts: {rows: [[label, value, mono], ...], clipText}
  function profileSection(task, opts) {
    var o = opts || {};
    var rows = o.rows;
    if (!Array.isArray(rows)) {
      rows = [];
      if (task.worker) rows.push(['worker', task.worker]);
      if (task.session) rows.push(['会话', task.session, true]);
      if (task.cwd) rows.push(['工作区', task.cwd, true]);
      if (task.project) rows.push(['项目', task.project]);
      if (task.status) rows.push(['状态', task.status]);
      if (task.updated_at) rows.push(['更新时间', task.updated_at]);
      if (Array.isArray(task.tags) && task.tags.length) rows.push(['标签', task.tags.join(' / ')]);
      if (task.status_reason || task.progress) rows.push(['说明', task.status_reason || task.progress]);
    }
    var kv = el('dl', 'pa-kv');
    rows.forEach(function (row) {
      var value = row[1];
      if (!value) return;
      kv.append(el('dt', '', row[0]));
      kv.append(el('dd', row[2] ? 'mono' : '', value));
    });
    var summary = el('summary');
    summary.append(el('b', '', '卡片档案'));
    summary.append(el('span', 'pa-ell', clipText(task.progress || task.status_reason || task.id, 28)));
    var details = el('details', 'pa-src');
    details.append(summary, kv);
    return details;
  }

  // ---------- 卡片顶部：状态 pill / 卡号 / 标题 / 提供方行 ----------

  function titleBlock(task, opts) {
    var o = opts || {};
    var frag = document.createDocumentFragment();
    frag.append(el('h2', 'pa-dt', task.full_title || task.title || '（无标题）'));
    var prov = el('div', 'pa-prov');
    if (o.providerNodes && o.providerNodes.length) {
      o.providerNodes.forEach(function (node) { if (node) prov.append(node); });
    } else {
      prov.append(el('b', '', task.worker || '未派工'));
    }
    if (o.updatedText) {
      prov.append(el('i', '', '·'));
      prov.append(el('span', '', o.updatedText));
    }
    if (prov.childNodes.length) frag.append(prov);
    return frag;
  }

  // opts: {active: 'overview'|'feed', onTab: fn}
  function tabs(task, opts) {
    var o = opts || {};
    var active = o.active === 'feed' ? 'feed' : 'overview';
    var box = el('div', 'pa-ctabs');
    box.setAttribute('role', 'tablist');
    var mk = function (value, label, count) {
      var btn = el('button', active === value ? 'on' : '');
      btn.type = 'button';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', active === value ? 'true' : 'false');
      btn.textContent = label;
      if (count != null) btn.append(el('em', '', String(count)));
      btn.onclick = function () {
        if (typeof o.onTab === 'function') o.onTab(value);
      };
      return btn;
    };
    var pending = !!(task && task.timeline_omitted && !Array.isArray(task.timeline));
    box.append(mk('overview', '概览'), mk('feed', '动态', pending ? '…' : taskEvents(task).length));
    return box;
  }

  // ---------- 「发往」收件人切换 ----------

  // opts: {mainName, worker}（worker 由调用方按各自的会话来源解析后传入）
  function recipientRow(task, direct, onChange, opts) {
    var o = opts || {};
    var worker = o.worker || null;
    var useDirect = !!(direct && worker);
    var mainName = o.mainName || '主 Agent';

    var row = el('div', 'board-recipient');
    row.setAttribute('role', 'radiogroup');
    row.setAttribute('aria-label', '发往');

    var lead = el('span', 'br-lead', '发往');
    var seg = el('div', 'br-seg');

    var choice = function (active, disabled, title, value, cls, kids) {
      var b = el('button', 'br-choice' + (active ? ' on' : '') + (cls ? ' ' + cls : ''));
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', active ? 'true' : 'false');
      b.disabled = !!disabled;
      b.title = title;
      kids.forEach(function (k) { if (k) b.append(k); });
      b.onclick = function (ev) {
        if (ev && ev.stopPropagation) ev.stopPropagation();
        if (!disabled && value !== useDirect) onChange(value);
      };
      return b;
    };

    var mainBtn = choice(!useDirect, false,
      '发给主 Agent「' + mainName + '」：协调 / 决策，自动派工、结单与状态流转',
      false, '', [document.createTextNode('主 Agent')]);

    var workerDot = el('span', 'br-dot' + (worker ? ' ok' : ''));
    var workerText = el('span', 'br-worker-name', worker ? (worker.name || worker.peer_name || worker.id || '') : '直接问 worker');
    var workerBtn = choice(useDirect, !worker,
      worker
        ? '直接发给 worker「' + (worker.name || worker.peer_name || worker.id || '') + '」，不经过主 Agent；失败会自动转交主 Agent'
        : '该卡没有可用的 worker 会话（未派工、已归档或不存在）',
      true, 'direct', [workerDot, workerText]);

    seg.append(mainBtn, workerBtn);
    row.append(lead, seg);
    return row;
  }

  // ---------- 留言 composer ----------

  // 与看板右栏留言框 / 看板抽屉共用同一套 .pa-cbox / .board-composer-* 样式。
  // opts: {inputId, attachId, sendId, placeholder, value, disabled, sendDisabled,
  //        ariaLabel, sendLabel, sendTitle, attachIcon, attach(false=不画附件按钮),
  //        onSend}
  function composerBox(opts) {
    var o = opts || {};
    var box = el('div', 'pa-cbox');

    var attach = null;
    if (o.attach !== false) {
      attach = el('button', 'pa-cattach');
      attach.type = 'button';
      attach.title = '添加图片或文件（可粘贴/拖拽）';
      attach.setAttribute('aria-label', '添加图片或文件');
      if (o.attachId) attach.id = o.attachId;
      attach.disabled = !!o.disabled;
      attach.innerHTML = o.attachIcon || '<i data-lucide="plus"></i>';
    }

    var input = el('textarea', 'pa-cnote');
    input.rows = 1;
    if (o.inputId) input.id = o.inputId;
    input.placeholder = o.placeholder || '';
    input.value = o.value || '';
    input.disabled = !!o.disabled;
    input.setAttribute('aria-label', o.ariaLabel || '给主 Agent 留言');

    var send = el('button', 'pa-csend', o.sendLabel || '发送');
    send.type = 'button';
    if (o.sendId) send.id = o.sendId;
    if (o.sendTitle) send.title = o.sendTitle;
    send.disabled = !!o.disabled || !!o.sendDisabled;
    if (typeof o.onSend === 'function') send.onclick = o.onSend;

    if (attach) box.append(attach);
    box.append(input, send);
    return { box: box, attach: attach, input: input, send: send };
  }

  // 看板时间戳统一是服务器本地时间 "YYYY-MM-DD HH:MM:SS"；与 PA 右栏的
  // paRel() 用同一套中文相对时间文案，避免底部状态行因绝对时间换行。
  function relativeTime(value, now) {
    var s = String(value == null ? '' : value).trim();
    if (!s) return '';
    var m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(s);
    var t = m
      ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime()
      : Date.parse(s);
    if (!Number.isFinite(t)) return s;
    var diff = Math.max(0, Math.round(((now || Date.now()) - t) / 1000));
    if (diff < 10) return '刚刚';
    if (diff < 60) return diff + ' 秒前';
    var mins = Math.floor(diff / 60);
    if (mins < 60) return mins + ' 分钟前';
    var hr = Math.floor(mins / 60);
    if (hr < 48) return hr + ' 小时' + (mins % 60 ? ' ' + (mins % 60) + ' 分' : '') + '前';
    return Math.floor(hr / 24) + ' 天前';
  }

  // 卡片概览：与看板右栏（PA aside）同一套区块顺序 —— 标题 / 提供方行 /
  // 产物 / 最近动态 / 卡片档案。看板右栏另有「等你处理」动作区时插在标题后；
  // worker 卡片详情与产物查看壳直接用这一份。
  // opts: {providerNodes, updatedText, artifactOpts, emptyText, md, freshKey,
  //        onShowFeed, profileRows}
  function cardOverview(task, opts) {
    var o = opts || {};
    var frag = document.createDocumentFragment();
    frag.append(titleBlock(task, { providerNodes: o.providerNodes, updatedText: o.updatedText }));
    frag.append(artifactsSection(task, { artifactOpts: o.artifactOpts, emptyText: o.emptyText }));
    var recent = recentSection(task, { md: o.md, freshKey: o.freshKey, onShowFeed: o.onShowFeed });
    if (recent) frag.append(recent);
    frag.append(profileSection(task, { rows: o.profileRows }));
    return frag;
  }

  window.CardPanel = {
    el: el,
    escapeHtml: escapeHtml,
    defaultMd: defaultMd,
    taskPillClass: taskPillClass,
    statusPill: statusPill,
    statusCallout: statusCallout,
    calloutNode: calloutNode,
    eventAvatar: eventAvatar,
    isReplyKind: isReplyKind,
    replyKey: replyKey,
    replyKeys: replyKeys,
    taskEvents: taskEvents,
    timelineRow: timelineRow,
    renderTimeline: renderTimeline,
    artifactSize: artifactSize,
    artifactKindLabel: artifactKindLabel,
    artifactPreviewable: artifactPreviewable,
    artifactGroupOf: artifactGroupOf,
    artifactGroups: artifactGroups,
    artifactTimeRange: artifactTimeRange,
    artifactViewURL: artifactViewURL,
    artifactRawURL: artifactRawURL,
    artifactAction: artifactAction,
    artifactItem: artifactItem,
    artifactRoundCard: artifactRoundCard,
    copyText: copyText,
    copyButton: copyButton,
    artifactsSection: artifactsSection,
    tagsRow: tagsRow,
    recentSection: recentSection,
    profileSection: profileSection,
    cardOverview: cardOverview,
    relativeTime: relativeTime,
    titleBlock: titleBlock,
    tabs: tabs,
    recipientRow: recipientRow,
    composerBox: composerBox,
  };
})();
