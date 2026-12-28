import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import {
  getOverview,
  getProfiles,
  getResearchDetail,
  getResearchList,
  getTasksAndReminders,
  getTokenMetrics,
  getTopics,
  isValidResearchId,
} from './console-data.js';

export interface ConsoleServerOptions {
  dataDir: string;
  host?: string;
  port?: number;
}

export interface ConsoleServerHandle {
  url: string;
  host: string;
  port: number;
  close(): Promise<void>;
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
  'Cache-Control': 'no-store',
};

function sendResponse(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string,
  method: string | undefined,
  extraHeaders: Record<string, string> = {},
): void {
  const buf = Buffer.from(body, 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...extraHeaders,
    'Content-Type': contentType,
    'Content-Length': String(buf.byteLength),
  });
  if (method === 'HEAD') {
    res.end();
    return;
  }
  res.end(buf);
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  method: string | undefined,
  extraHeaders: Record<string, string> = {},
): void {
  sendResponse(res, status, 'application/json; charset=utf-8', JSON.stringify(payload), method, extraHeaders);
}

function parseOptionalInt(raw: string | null): number | undefined {
  if (raw === null || !raw.trim()) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

function renderConsoleHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PA 只读本地控制台</title>
  <style>
    :root {
      --bg: #f4f6f9;
      --surface: #ffffff;
      --surface-alt: #f8fafc;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #64748b;
      --accent: #2563eb;
      --accent-soft: #dbeafe;
      --ok: #15803d;
      --ok-soft: #dcfce7;
      --warn: #b45309;
      --warn-soft: #fef3c7;
      --err: #b91c1c;
      --err-soft: #fee2e2;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    header {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 14px 20px;
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      align-items: center;
      justify-content: space-between;
      position: sticky;
      top: 0;
      z-index: 10;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .brand h1 {
      font-size: 18px;
      margin: 0;
      font-weight: 700;
    }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: var(--accent-soft);
      color: var(--accent);
    }
    .badge-ok { background: var(--ok-soft); color: var(--ok); }
    .badge-warn { background: var(--warn-soft); color: var(--warn); }
    .badge-err { background: var(--err-soft); color: var(--err); }
    .badge-muted { background: #e2e8f0; color: #334155; }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    button {
      font-family: inherit;
      cursor: pointer;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      border-radius: 8px;
      padding: 6px 12px;
      font-size: 13px;
    }
    button:hover { background: var(--surface-alt); }
    button.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: #fff;
    }
    nav {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
      padding: 12px 20px 0;
      max-width: 1280px;
      margin: 0 auto;
    }
    .tab {
      padding: 8px 14px;
      border-radius: 8px 8px 0 0;
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      font-weight: 600;
    }
    .tab.active {
      background: var(--surface);
      border-color: var(--border);
      border-bottom-color: var(--surface);
      color: var(--accent);
    }
    main {
      max-width: 1280px;
      margin: 0 auto;
      padding: 0 20px 32px;
    }
    .panel {
      display: none;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 0 10px 10px 10px;
      padding: 20px;
    }
    .panel.active { display: block; }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .card {
      background: var(--surface-alt);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
    }
    .card-label { font-size: 12px; color: var(--muted); }
    .card-value { font-size: 22px; font-weight: 700; margin-top: 4px; }
    .card-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
    h2 { font-size: 16px; margin: 20px 0 10px; }
    h2:first-child { margin-top: 0; }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
      margin-bottom: 16px;
    }
    th, td {
      text-align: left;
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    th {
      color: var(--muted);
      font-weight: 600;
      background: var(--surface-alt);
    }
    .mono { font-family: var(--mono); font-size: 12px; }
    .toolbar {
      display: flex;
      gap: 8px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }
    .toolbar select {
      min-width: 128px;
      padding: 7px 10px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--surface);
      color: var(--text);
      font-size: 13px;
    }
    input[type="search"] {
      flex: 1;
      min-width: 220px;
      padding: 7px 10px;
      border: 1px solid var(--border);
      border-radius: 8px;
      font-size: 13px;
    }
    .topic-table-wrap { overflow-x: auto; }
    .topic-table-wrap table { min-width: 620px; }
    .topic-pagination {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 12px;
    }
    pre {
      background: #0f172a;
      color: #f8fafc;
      padding: 14px;
      border-radius: 8px;
      overflow: auto;
      max-height: 480px;
      font-family: var(--mono);
      font-size: 12px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .empty { color: var(--muted); font-size: 13px; padding: 12px 0; }
    .chart-box {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 12px;
      background: var(--surface-alt);
      margin-bottom: 16px;
      overflow-x: auto;
    }
    .drawer {
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 16px;
      background: var(--surface-alt);
      margin-top: 12px;
    }
    .muted { color: var(--muted); }
    @media (max-width: 640px) {
      header, nav, main { padding-left: 12px; padding-right: 12px; }
      .panel { padding: 12px; }
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>PA 只读本地控制台</h1>
      <span class="badge">只读模式 · 仅本机回环</span>
      <span id="status-text" class="card-sub">加载中…</span>
    </div>
    <div class="header-actions">
      <button id="refresh-btn" class="primary" type="button">刷新全部</button>
    </div>
  </header>

  <nav id="tabs">
    <button class="tab active" data-tab="overview" type="button">总览</button>
    <button class="tab" data-tab="profiles" type="button">画像</button>
    <button class="tab" data-tab="topics" type="button">话题记忆</button>
    <button class="tab" data-tab="research" type="button">研究报告</button>
    <button class="tab" data-tab="tasks" type="button">任务与提醒</button>
    <button class="tab" data-tab="tokens" type="button">Token 用量</button>
  </nav>

  <main>
    <section id="panel-overview" class="panel active"></section>
    <section id="panel-profiles" class="panel"></section>
    <section id="panel-topics" class="panel"></section>
    <section id="panel-research" class="panel"></section>
    <section id="panel-tasks" class="panel"></section>
    <section id="panel-tokens" class="panel"></section>
  </main>

  <script>
    (function () {
      var state = {
        activeTab: 'overview',
        overview: null,
        profiles: null,
        topics: null,
        topicQuery: '',
        topicScope: 'active',
        topicOffset: 0,
        topicLimit: 50,
        topicRequest: 0,
        research: null,
        selectedResearch: null,
        tasks: null,
        tokens: null
      };

      function escapeHtml(value) {
        return String(value == null ? '' : value)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function formatBytes(bytes) {
        var n = Number(bytes || 0);
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KiB';
        return (n / (1024 * 1024)).toFixed(2) + ' MiB';
      }

      function statusBadge(status) {
        var s = String(status || 'unknown');
        var cls = 'badge-muted';
        if (s === 'completed' || s === 'succeeded' || s === 'sent' || s === 'delivered' || s === 'scheduled') {
          cls = 'badge-ok';
        } else if (s === 'running' || s === 'queued' || s === 'partial' || s === 'pending' || s === 'reconciling') {
          cls = 'badge-warn';
        } else if (s === 'failed' || s === 'rejected' || s === 'blocked' || s === 'timed_out' || s === 'interrupted') {
          cls = 'badge-err';
        }
        return '<span class="badge ' + cls + '">' + escapeHtml(s) + '</span>';
      }

      function fetchJson(path) {
        return fetch(path, { cache: 'no-store' }).then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        });
      }

      function renderTokenChart(days) {
        if (!days || !days.length) {
          return '<div class="empty">暂无诊断调用记录，无法绘制每日 Token 趋势。</div>';
        }
        var width = Math.max(640, days.length * 56 + 90);
        var height = 220;
        var padL = 54;
        var padR = 48;
        var padT = 20;
        var padB = 40;
        var plotW = width - padL - padR;
        var plotH = height - padT - padB;
        var maxTok = 1;
        for (var i = 0; i < days.length; i++) {
          var t = Number(days[i].inputTokens || 0) + Number(days[i].outputTokens || 0);
          if (t > maxTok) maxTok = t;
        }
        var barW = Math.max(12, Math.min(34, Math.floor(plotW / days.length * 0.58)));
        var stepX = plotW / days.length;
        var bars = '';
        var linePts = [];
        var labels = '';
        for (var j = 0; j < days.length; j++) {
          var d = days[j];
          var cx = padL + stepX * j + stepX / 2;
          var inputH = Math.round((Number(d.inputTokens || 0) / maxTok) * plotH);
          var cacheH = Math.round((Number(d.cacheReadTokens || 0) / maxTok) * plotH);
          var yInput = padT + plotH - inputH;
          var yCache = padT + plotH - cacheH;
          bars += '<rect x="' + (cx - barW / 2).toFixed(1) + '" y="' + yInput + '" width="' + barW + '" height="' + inputH + '" fill="#93c5fd" rx="2"></rect>';
          bars += '<rect x="' + (cx - barW / 2).toFixed(1) + '" y="' + yCache + '" width="' + barW + '" height="' + cacheH + '" fill="#2563eb" rx="2"></rect>';
          var rate = Math.max(0, Math.min(1, Number(d.cacheHitRate || 0)));
          var ry = padT + plotH - Math.round(rate * plotH);
          linePts.push(cx.toFixed(1) + ',' + ry.toFixed(1));
          labels += '<text x="' + cx.toFixed(1) + '" y="' + (height - 14) + '" font-size="10" text-anchor="middle" fill="#64748b">' + escapeHtml(String(d.date).slice(5)) + '</text>';
        }
        var polyline = '<polyline fill="none" stroke="#15803d" stroke-width="2" points="' + linePts.join(' ') + '"></polyline>';
        var dots = '';
        for (var k = 0; k < linePts.length; k++) {
          var xy = linePts[k].split(',');
          dots += '<circle cx="' + xy[0] + '" cy="' + xy[1] + '" r="3.5" fill="#15803d"></circle>';
        }
        return '<div class="chart-box">' +
          '<div class="card-sub" style="margin-bottom:6px">浅蓝：输入 Token ｜ 深蓝：Cache 命中 Token ｜ 绿线：Cache 命中率（0%–100%）</div>' +
          '<svg viewBox="0 0 ' + width + ' ' + height + '" width="100%" height="220" role="img" aria-label="每日 Token 与缓存命中率趋势">' +
          '<line x1="' + padL + '" y1="' + (padT + plotH) + '" x2="' + (width - padR) + '" y2="' + (padT + plotH) + '" stroke="#cbd5e1"></line>' +
          '<text x="' + (padL - 6) + '" y="' + (padT + 8) + '" font-size="10" text-anchor="end" fill="#64748b">' + escapeHtml(maxTok) + '</text>' +
          '<text x="' + (width - padR + 6) + '" y="' + (padT + 8) + '" font-size="10" text-anchor="start" fill="#15803d">100%</text>' +
          '<text x="' + (width - padR + 6) + '" y="' + (padT + plotH) + '" font-size="10" text-anchor="start" fill="#15803d">0%</text>' +
          bars + polyline + dots + labels +
          '</svg></div>';
      }

      function renderOverview() {
        var el = document.getElementById('panel-overview');
        var data = state.overview;
        if (!data) { el.innerHTML = '<div class="empty">加载中…</div>'; return; }
        var c = data.counts || {};
        var cards = [
          ['Schema 版本', data.schemaVersion == null ? '未初始化' : 'v' + data.schemaVersion],
          ['房间 / 会话', (c.rooms || 0) + ' / ' + (c.conversations || 0)],
          ['消息总数', c.messages || 0],
          ['人物 / 已归档画像', (c.persons || 0) + ' / ' + (c.activePersonProfiles || 0)],
          ['记忆话题', c.topics || 0],
          ['研究任务', c.researchTasks || 0],
          ['待提醒 / 7天已发', (c.scheduledReminders || 0) + ' / ' + (c.reminderHistory || 0)],
          ['后台协作任务', c.coordinatorTasks || 0],
          ['文档附件 / 晨报', (c.documents || 0) + ' / ' + (c.briefings || 0)]
        ];
        var cardsHtml = '<div class="grid">';
        for (var i = 0; i < cards.length; i++) {
          cardsHtml += '<div class="card"><div class="card-label">' + escapeHtml(cards[i][0]) + '</div><div class="card-value">' + escapeHtml(cards[i][1]) + '</div></div>';
        }
        cardsHtml += '</div>';

        var statusHtml = '<h2>最近日报与晨报</h2><div class="grid">';
        var tr = data.latestTrending;
        statusHtml += '<div class="card"><div class="card-label">最新 GitHub 日报</div><div class="card-sub">' +
          (tr ? escapeHtml(tr.date) + ' ' + statusBadge(tr.state) : '暂无记录') + '</div></div>';
        var br = data.latestBriefing;
        statusHtml += '<div class="card"><div class="card-label">最新每日晨报</div><div class="card-sub">' +
          (br ? escapeHtml(br.date) + ' ' + statusBadge(br.status) : '暂无记录') + '</div></div>';
        statusHtml += '</div>';

        var dbRows = '';
        var dbs = data.databases || [];
        for (var j = 0; j < dbs.length; j++) {
          var db = dbs[j];
          dbRows += '<tr><td class="mono">' + escapeHtml(db.name) + '</td><td>' +
            (db.exists ? '<span class="badge badge-ok">存在</span>' : '<span class="badge badge-muted">缺失</span>') +
            '</td><td>' + escapeHtml(formatBytes(db.bytes)) + '</td></tr>';
        }

        el.innerHTML = cardsHtml + statusHtml +
          '<h2>SQLite 存储状态</h2>' +
          '<table><thead><tr><th>数据库文件</th><th>状态</th><th>大小</th></tr></thead><tbody>' + dbRows + '</tbody></table>';
      }

      function renderProfiles() {
        var el = document.getElementById('panel-profiles');
        var data = state.profiles;
        if (!data) { el.innerHTML = '<div class="empty">加载中…</div>'; return; }
        var sp = data.selfProfile || {};
        var html = '<h2>AI 自我画像（' + escapeHtml(sp.stateCount || 0) + ' 个历史状态 · 当前 v' + escapeHtml(sp.version || 0) + '）</h2>';
        html += '<p class="card-sub">连续版本的内容和来源都相同时，只计一个状态。所有原始版本均保留。</p>';
        html += '<div class="card" style="margin-bottom:14px">' +
          '<div class="card-sub">更新时间：' + escapeHtml(sp.updatedAt || '无') + '</div>' +
          '<div style="margin-top:8px;white-space:pre-wrap">' + escapeHtml(sp.content || '（暂无已归档自我画像正文）') + '</div>' +
          '</div>';

        if (sp.pending && sp.pending.length) {
          html += '<h2>待整理 AI 建议（' + escapeHtml(sp.pending.length) + '）</h2><table><thead><tr><th>内容</th><th>来源消息</th><th>创建时间</th></tr></thead><tbody>';
          for (var i = 0; i < sp.pending.length; i++) {
            var p = sp.pending[i];
            html += '<tr><td>' + escapeHtml(p.content) + '</td><td class="mono">' + escapeHtml(p.sourceMessageId) + '</td><td class="mono">' + escapeHtml(p.createdAt) + '</td></tr>';
          }
          html += '</tbody></table>';
        }

        var people = data.personProfiles || [];
        html += '<h2>人物画像（' + escapeHtml(people.length) + '）</h2>';
        if (!people.length) {
          html += '<div class="empty">暂无人物画像记录。</div>';
        } else {
          for (var j = 0; j < people.length; j++) {
            var person = people[j];
            var names = person.displayNames && person.displayNames.length ? '（' + person.displayNames.map(escapeHtml).join(' / ') + '）' : '';
            html += '<div class="card" style="margin-bottom:10px">' +
              '<div><strong>' + escapeHtml(person.personId) + '</strong> ' + names +
              ' <span class="badge badge-muted">' + escapeHtml(person.stateCount || 0) + ' 个历史状态 · 当前 v' + escapeHtml(person.revision) + '</span>' +
              ' <span class="card-sub">事实 ' + escapeHtml((person.facts || []).length) + ' 条 · 来源 ' + escapeHtml(person.sourceCount) + ' · 待整理 ' + escapeHtml(person.pendingCount) + '</span></div>';
            if (person.facts && person.facts.length) {
              html += '<ul style="margin:8px 0 0;padding-left:18px">';
              for (var k = 0; k < person.facts.length; k++) {
                var f = person.facts[k];
                html += '<li>' + escapeHtml(f.content) + ' <span class="muted">[' + escapeHtml(f.sourceType) + ']</span></li>';
              }
              html += '</ul>';
            } else {
              html += '<div class="card-sub" style="margin-top:6px">暂无已归档事实条目。</div>';
            }
            html += '</div>';
          }
        }
        el.innerHTML = html;
      }

      function renderTopics() {
        var el = document.getElementById('panel-topics');
        var data = state.topics;
        var toolbar = '<div class="toolbar">' +
          '<input id="topic-search-input" type="search" placeholder="按话题摘要或房间 ID 过滤…" value="' + escapeHtml(state.topicQuery) + '" />' +
          '<select id="topic-scope-select" aria-label="话题范围">' +
          '<option value="active"' + (state.topicScope === 'active' ? ' selected' : '') + '>活跃话题</option>' +
          '<option value="archived"' + (state.topicScope === 'archived' ? ' selected' : '') + '>已归档话题</option>' +
          '<option value="all"' + (state.topicScope === 'all' ? ' selected' : '') + '>全部话题</option>' +
          '</select>' +
          '<button id="topic-search-btn" class="primary" type="button">搜索</button>' +
          '</div>';
        if (!data) { el.innerHTML = toolbar + '<div class="card-sub">归档话题不会自动带入聊天。</div><div class="empty">加载中…</div>'; bindTopicEvents(); return; }
        var items = data.items || [];
        var total = Number(data.total || 0);
        var start = total ? Number(data.offset || 0) + 1 : 0;
        var end = Math.min(Number(data.offset || 0) + items.length, total);
        var html = toolbar + '<div class="card-sub" style="margin-bottom:8px">活跃 ' +
          escapeHtml(data.activeCount || 0) + ' 条 · 归档 ' + escapeHtml(data.archivedCount || 0) +
          ' 条。归档话题不会自动带入聊天。</div>';
        if (!items.length) {
          html += '<div class="empty">没有匹配的记忆话题。</div>';
        } else {
          html += '<div class="topic-table-wrap"><table><thead><tr><th>更新时间</th><th>房间</th><th>版本</th><th>话题摘要</th></tr></thead><tbody>';
          for (var i = 0; i < items.length; i++) {
            var t = items[i];
            var roomLabel = t.room ? (t.room.channel + '/' + t.room.roomType + ':' + t.room.roomId) : t.conversationId;
            html += '<tr><td class="mono">' + escapeHtml(t.updatedAt || t.createdAt) + '</td>' +
              '<td class="mono">' + escapeHtml(roomLabel) + '</td>' +
              '<td>v' + escapeHtml(t.version) + '</td>' +
              '<td>' + (t.archived ? '<span class="badge badge-muted">已归档</span> ' : '') + escapeHtml(t.summary) + '</td></tr>';
          }
          html += '</tbody></table></div>';
        }
        html += '<div class="topic-pagination"><span class="card-sub">第 ' + escapeHtml(start) + '–' + escapeHtml(end) + ' 条，共 ' + escapeHtml(total) + ' 条</span>' +
          '<div class="toolbar" style="margin:0">' +
          '<button id="topic-prev-btn" type="button"' + (Number(data.offset || 0) <= 0 ? ' disabled' : '') + '>上一页</button>' +
          '<button id="topic-next-btn" type="button"' + (Number(data.offset || 0) + items.length >= total ? ' disabled' : '') + '>下一页</button>' +
          '</div></div>';
        el.innerHTML = html;
        bindTopicEvents();
      }

      function bindTopicEvents() {
        var input = document.getElementById('topic-search-input');
        var btn = document.getElementById('topic-search-btn');
        var scope = document.getElementById('topic-scope-select');
        var prev = document.getElementById('topic-prev-btn');
        var next = document.getElementById('topic-next-btn');
        if (btn && input) {
          var runSearch = function () {
            state.topicQuery = input.value || '';
            state.topicOffset = 0;
            loadTopics();
          };
          btn.addEventListener('click', runSearch);
          input.addEventListener('keydown', function (ev) {
            if (ev.key === 'Enter') runSearch();
          });
        }
        if (scope) {
          scope.addEventListener('change', function () {
            state.topicScope = scope.value;
            if (input) state.topicQuery = input.value || '';
            state.topicOffset = 0;
            loadTopics();
          });
        }
        if (prev) {
          prev.addEventListener('click', function () {
            state.topicOffset = Math.max(0, state.topicOffset - state.topicLimit);
            loadTopics();
          });
        }
        if (next) {
          next.addEventListener('click', function () {
            state.topicOffset += state.topicLimit;
            loadTopics();
          });
        }
      }

      function renderResearch() {
        var el = document.getElementById('panel-research');
        var data = state.research;
        if (!data) { el.innerHTML = '<div class="empty">加载中…</div>'; return; }
        var items = data.items || [];
        var html = '<h2>研究任务（共 ' + escapeHtml(data.total || 0) + ' 条）</h2>';
        if (!items.length) {
          html += '<div class="empty">暂无研究任务。</div>';
        } else {
          html += '<table><thead><tr><th>编号</th><th>标题</th><th>状态</th><th>版本</th><th>更新时间</th><th>操作</th></tr></thead><tbody>';
          for (var i = 0; i < items.length; i++) {
            var r = items[i];
            html += '<tr>' +
              '<td class="mono">' + escapeHtml(r.id) + '</td>' +
              '<td><div><strong>' + escapeHtml(r.title) + '</strong></div>' +
              (r.abstract ? '<div class="card-sub">' + escapeHtml(r.abstract) + '</div>' : '') + '</td>' +
              '<td>' + statusBadge(r.status) + (r.archived ? ' <span class="badge badge-muted">已归档</span>' : '') + '</td>' +
              '<td>' + (r.latestVersion != null ? 'v' + escapeHtml(r.latestVersion) : '-') + '</td>' +
              '<td class="mono">' + escapeHtml(r.updatedAt) + '</td>' +
              '<td><button type="button" data-research-id="' + escapeHtml(r.id) + '">查看详情</button></td>' +
              '</tr>';
          }
          html += '</tbody></table>';
        }
        if (state.selectedResearch) {
          var d = state.selectedResearch;
          html += '<div class="drawer">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">' +
            '<strong>' + escapeHtml(d.title) + '</strong>' +
            '<span class="mono">' + escapeHtml(d.id) + '</span>' +
            '</div>' +
            '<div class="card-sub" style="margin:6px 0">目标：' + escapeHtml(d.goal) + '</div>' +
            (d.truncated ? '<div class="badge badge-warn" style="margin-bottom:8px">报告正文已超过 64 KiB，仅展示前 64 KiB</div>' : '') +
            (d.reportMarkdown != null
              ? '<pre>' + escapeHtml(d.reportMarkdown) + '</pre>'
              : '<div class="empty">当前版本无本地 Markdown 正文。</div>') +
            '</div>';
        }
        el.innerHTML = html;
        var btns = el.querySelectorAll('button[data-research-id]');
        for (var j = 0; j < btns.length; j++) {
          btns[j].addEventListener('click', function (ev) {
            var id = ev.currentTarget.getAttribute('data-research-id');
            if (id) loadResearchDetail(id);
          });
        }
      }

      function renderTasks() {
        var el = document.getElementById('panel-tasks');
        var data = state.tasks;
        if (!data) { el.innerHTML = '<div class="empty">加载中…</div>'; return; }

        var html = '<h2>待触发与已登记提醒（' + escapeHtml((data.reminders || []).length) + '）</h2>';
        if (!(data.reminders || []).length) {
          html += '<div class="empty">暂无提醒记录。</div>';
        } else {
          html += '<table><thead><tr><th>触发时间</th><th>周期</th><th>状态</th><th>场景</th><th>事项</th></tr></thead><tbody>';
          for (var i = 0; i < data.reminders.length; i++) {
            var rem = data.reminders[i];
            html += '<tr><td class="mono">' + escapeHtml(rem.remindAt) + '</td>' +
              '<td>' + escapeHtml(rem.recurrence) + '</td>' +
              '<td>' + statusBadge(rem.status) + '</td>' +
              '<td>' + escapeHtml(rem.roomType || '-') + '</td>' +
              '<td>' + escapeHtml(rem.goal) + '</td></tr>';
          }
          html += '</tbody></table>';
        }

        html += '<h2>最近 7 天已发送提醒历史（' + escapeHtml((data.reminderHistory || []).length) + '）</h2>';
        if (!(data.reminderHistory || []).length) {
          html += '<div class="empty">最近 7 天暂无已发送提醒记录。</div>';
        } else {
          html += '<table><thead><tr><th>发送时间</th><th>周期</th><th>事项</th></tr></thead><tbody>';
          for (var h = 0; h < data.reminderHistory.length; h++) {
            var hist = data.reminderHistory[h];
            html += '<tr><td class="mono">' + escapeHtml(hist.sentAt) + '</td><td>' + escapeHtml(hist.recurrence) + '</td><td>' + escapeHtml(hist.goal) + '</td></tr>';
          }
          html += '</tbody></table>';
        }

        html += '<h2>后台协作任务（' + escapeHtml((data.coordinatorTasks || []).length) + '）</h2>';
        if (!(data.coordinatorTasks || []).length) {
          html += '<div class="empty">暂无后台协作任务。</div>';
        } else {
          html += '<table><thead><tr><th>任务 ID</th><th>修订</th><th>阶段</th><th>结论</th><th>投递</th><th>目标摘要</th></tr></thead><tbody>';
          for (var t = 0; t < data.coordinatorTasks.length; t++) {
            var task = data.coordinatorTasks[t];
            html += '<tr><td class="mono">' + escapeHtml(task.taskId) + '</td>' +
              '<td>r' + escapeHtml(task.revision) + '</td>' +
              '<td>' + statusBadge(task.status) + '</td>' +
              '<td>' + (task.conclusionStatus ? statusBadge(task.conclusionStatus) : '-') + '</td>' +
              '<td>' + (task.deliveryStatus ? statusBadge(task.deliveryStatus) : '-') + '</td>' +
              '<td>' + escapeHtml(task.goalSnippet) + '</td></tr>';
          }
          html += '</tbody></table>';
        }

        html += '<h2>文档附件元数据（' + escapeHtml((data.documents || []).length) + '）</h2>';
        if (!(data.documents || []).length) {
          html += '<div class="empty">暂无文档附件记录。</div>';
        } else {
          html += '<table><thead><tr><th>文档 ID</th><th>文件名</th><th>格式</th><th>大小</th><th>字符数</th><th>创建时间</th></tr></thead><tbody>';
          for (var k = 0; k < data.documents.length; k++) {
            var doc = data.documents[k];
            html += '<tr><td class="mono">' + escapeHtml(doc.docId) + '</td><td>' + escapeHtml(doc.fileName) + '</td>' +
              '<td class="mono">' + escapeHtml(doc.ext) + '</td><td>' + escapeHtml(formatBytes(doc.bytes)) + '</td>' +
              '<td>' + escapeHtml(doc.totalChars) + '</td><td class="mono">' + escapeHtml(doc.createdAt) + '</td></tr>';
          }
          html += '</tbody></table>';
        }
        el.innerHTML = html;
      }

      function renderTokens() {
        var el = document.getElementById('panel-tokens');
        var data = state.tokens;
        if (!data) { el.innerHTML = '<div class="empty">加载中…</div>'; return; }
        var totals = data.totals || {};
        var days = data.days || [];
        var html = '<div class="grid">' +
          '<div class="card"><div class="card-label">统计调用数</div><div class="card-value">' + escapeHtml(totals.calls || 0) + '</div></div>' +
          '<div class="card"><div class="card-label">总输入 Token</div><div class="card-value">' + escapeHtml(totals.inputTokens || 0) + '</div></div>' +
          '<div class="card"><div class="card-label">总输出 Token</div><div class="card-value">' + escapeHtml(totals.outputTokens || 0) + '</div></div>' +
          '<div class="card"><div class="card-label">总缓存命中率</div><div class="card-value">' + escapeHtml(((Number(totals.cacheHitRate || 0)) * 100).toFixed(1) + '%') + '</div></div>' +
          '</div>';
        html += renderTokenChart(days);
        if (days.length) {
          html += '<table><thead><tr><th>北京时间日期</th><th>调用次数</th><th>输入 Token</th><th>输出 Token</th><th>Cache 读取</th><th>命中率</th></tr></thead><tbody>';
          for (var i = days.length - 1; i >= 0; i--) {
            var d = days[i];
            html += '<tr><td class="mono">' + escapeHtml(d.date) + '</td><td>' + escapeHtml(d.calls) + '</td><td>' + escapeHtml(d.inputTokens) + '</td><td>' + escapeHtml(d.outputTokens) + '</td><td>' + escapeHtml(d.cacheReadTokens) + '</td><td>' + escapeHtml((Number(d.cacheHitRate || 0) * 100).toFixed(1) + '%') + '</td></tr>';
          }
          html += '</tbody></table>';
        }
        el.innerHTML = html;
      }

      function loadTopics() {
        var request = ++state.topicRequest;
        var url = '/api/topics?scope=' + encodeURIComponent(state.topicScope) + '&limit=' + state.topicLimit + '&offset=' + state.topicOffset +
          (state.topicQuery ? '&query=' + encodeURIComponent(state.topicQuery) : '');
        return fetchJson(url).then(function (data) {
          if (request !== state.topicRequest) return;
          state.topics = data;
          renderTopics();
        });
      }

      function loadResearchDetail(id) {
        return fetchJson('/api/research/' + encodeURIComponent(id)).then(function (data) {
          state.selectedResearch = data;
          renderResearch();
        });
      }

      function loadAll() {
        var status = document.getElementById('status-text');
        status.textContent = '刷新中…';
        return Promise.all([
          fetchJson('/api/overview').then(function (d) { state.overview = d; renderOverview(); }),
          fetchJson('/api/profiles').then(function (d) { state.profiles = d; renderProfiles(); }),
          loadTopics(),
          fetchJson('/api/research').then(function (d) { state.research = d; renderResearch(); }),
          fetchJson('/api/tasks').then(function (d) { state.tasks = d; renderTasks(); }),
          fetchJson('/api/tokens').then(function (d) { state.tokens = d; renderTokens(); })
        ]).then(function () {
          status.textContent = '已更新 · ' + new Date().toLocaleTimeString();
        }).catch(function (err) {
          status.textContent = '加载失败：' + (err && err.message ? err.message : '未知错误');
        });
      }

      var tabButtons = document.querySelectorAll('.tab');
      for (var i = 0; i < tabButtons.length; i++) {
        tabButtons[i].addEventListener('click', function (ev) {
          var target = ev.currentTarget.getAttribute('data-tab');
          if (!target) return;
          state.activeTab = target;
          for (var j = 0; j < tabButtons.length; j++) {
            tabButtons[j].classList.toggle('active', tabButtons[j].getAttribute('data-tab') === target);
          }
          var panels = document.querySelectorAll('.panel');
          for (var k = 0; k < panels.length; k++) {
            panels[k].classList.toggle('active', panels[k].id === 'panel-' + target);
          }
        });
      }

      document.getElementById('refresh-btn').addEventListener('click', loadAll);
      loadAll();
    })();
  </script>
</body>
</html>`;
}

export async function startConsoleServer(options: ConsoleServerOptions): Promise<ConsoleServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4321;
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new Error('只读控制台仅允许监听本机回环地址 127.0.0.1 或 ::1。');
  }
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new Error('监听端口必须是 0 到 65535 之间的整数。');
  }

  const dataDir = resolve(options.dataDir);
  const html = renderConsoleHtml();

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    const method = req.method?.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(
        res,
        405,
        { error: '只读控制台仅支持 GET/HEAD 请求。' },
        method,
        { Allow: 'GET, HEAD' },
      );
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { error: '请求路径无效。' }, method);
      return;
    }

    const pathname = url.pathname;
    if (pathname === '/') {
      sendResponse(res, 200, 'text/html; charset=utf-8', html, method);
      return;
    }
    if (pathname === '/api/overview') {
      sendJson(res, 200, getOverview(dataDir), method);
      return;
    }
    if (pathname === '/api/profiles') {
      sendJson(res, 200, getProfiles(dataDir), method);
      return;
    }
    if (pathname === '/api/topics') {
      const scope = url.searchParams.get('scope') ?? 'active';
      if (scope !== 'active' && scope !== 'archived' && scope !== 'all') {
        sendJson(res, 400, { error: '话题范围无效。' }, method);
        return;
      }
      const query = url.searchParams.get('query') ?? undefined;
      const limit = parseOptionalInt(url.searchParams.get('limit'));
      const offset = parseOptionalInt(url.searchParams.get('offset'));
      sendJson(
        res,
        200,
        getTopics(dataDir, {
          scope,
          ...(query !== undefined ? { query } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(offset !== undefined ? { offset } : {}),
        }),
        method,
      );
      return;
    }
    if (pathname === '/api/research') {
      const limit = parseOptionalInt(url.searchParams.get('limit'));
      sendJson(
        res,
        200,
        getResearchList(dataDir, limit !== undefined ? { limit } : {}),
        method,
      );
      return;
    }
    if (pathname.startsWith('/api/research/')) {
      const rawId = pathname.slice('/api/research/'.length);
      let id: string;
      try {
        id = decodeURIComponent(rawId);
      } catch {
        sendJson(res, 400, { error: '研究编号编码无效。' }, method);
        return;
      }
      if (!isValidResearchId(id)) {
        sendJson(res, 400, { error: '研究编号格式无效。' }, method);
        return;
      }
      const detail = getResearchDetail(dataDir, id);
      if (!detail) {
        sendJson(res, 404, { error: '未找到对应的研究报告。' }, method);
        return;
      }
      sendJson(res, 200, detail, method);
      return;
    }
    if (pathname === '/api/tasks') {
      sendJson(res, 200, getTasksAndReminders(dataDir), method);
      return;
    }
    if (pathname === '/api/tokens') {
      const days = parseOptionalInt(url.searchParams.get('days'));
      sendJson(res, 200, getTokenMetrics(dataDir, days), method);
      return;
    }

    sendJson(res, 404, { error: '接口不存在。' }, method);
  };

  const server = createServer((req, res) => {
    try {
      handleRequest(req, res);
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: '读取本地只读数据失败。' }, req.method?.toUpperCase());
      } else {
        res.destroy();
      }
    }
  });

  await new Promise<void>((resolveReady, rejectReady) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      rejectReady(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveReady();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : port;
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  const url = `http://${formattedHost}:${actualPort}`;

  let closing: Promise<void> | undefined;
  return {
    url,
    host,
    port: actualPort,
    close(): Promise<void> {
      if (closing) return closing;
      closing = new Promise<void>((resolveClose, rejectClose) => {
        server.close(error => {
          if (error) rejectClose(error);
          else resolveClose();
        });
        server.closeAllConnections();
      });
      return closing;
    },
  };
}
