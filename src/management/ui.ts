/**
 * The management UI is one server-rendered shell plus a static script and
 * stylesheet. Everything user-provided is written with text nodes, never as
 * HTML, so a resource body or rule text cannot inject markup.
 */

/**
 * The unauthenticated shell carries no selected database metadata: no path,
 * schema, project or task. The client fills the banner after the launch token
 * authenticates /api/session.
 */
export function renderShell(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>SessionRecall 本地管理</title>
<link rel="stylesheet" href="/app.css">
<script src="/app.js" defer></script>
</head>
<body>
<header class="topbar">
  <div class="brand">SessionRecall 本地管理<small>启动令牌认证后加载数据库信息</small></div>
  <dl class="topmeta">
    <div><dt>数据库</dt><dd id="top-database">认证后显示</dd></div>
    <div><dt>Schema</dt><dd id="top-schema">—</dd></div>
    <div><dt>项目</dt><dd id="top-project">—</dd></div>
    <div><dt>任务</dt><dd id="top-task">—</dd></div>
  </dl>
  <div class="mode">只读浏览 + 资源写入。关系与规则的审批只能在 CLI 执行。</div>
</header>
<main id="app">
  <noscript><p class="notice error">本页需要 JavaScript（仅同源 /app.js）。</p></noscript>
  <p class="notice">正在认证… 如果一直停在这里，请确认地址中包含服务器打印的 <code>#token=…</code>。</p>
</main>
<footer class="footer">
  <span>本机回环访问 · 启动令牌保护 · Host/Origin 校验 · 无任意 SQL、无 shell 调用</span>
</footer>
</body>
</html>`
}

export const stylesheet = `
:root { color-scheme: light dark; --line: #8884; --bg: #fff; --fg: #1c1e21; --muted: #5b6470; --accent: #2563eb; --bad: #b91c1c; --ok: #15803d; --warn: #b45309; }
@media (prefers-color-scheme: dark) { :root { --bg: #17191d; --fg: #e6e8ec; --muted: #9aa4b2; --accent: #7aa8ff; --bad: #f87171; --ok: #4ade80; --warn: #fbbf24; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.5 "Segoe UI", system-ui, sans-serif; }
code, pre, .mono { font-family: "Cascadia Mono", Consolas, monospace; font-size: 12.5px; }
.topbar { position: sticky; top: 0; z-index: 5; display: flex; flex-wrap: wrap; gap: 16px; align-items: center; padding: 10px 18px; border-bottom: 1px solid var(--line); background: var(--bg); }
.brand { font-weight: 600; }
.brand small { display: block; font-weight: 400; color: var(--muted); }
.topmeta { display: flex; flex-wrap: wrap; gap: 18px; margin: 0; }
.topmeta div { min-width: 0; }
.topmeta dt { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
.topmeta dd { margin: 0; max-width: 44vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mode { margin-left: auto; color: var(--muted); font-size: 12px; }
main { padding: 18px; max-width: 1280px; margin: 0 auto; }
.footer { padding: 10px 18px 28px; color: var(--muted); font-size: 12px; }
.toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; padding: 12px; border: 1px solid var(--line); border-radius: 10px; margin-bottom: 16px; }
.toolbar label { display: block; color: var(--muted); font-size: 12px; }
.toolbar select, .toolbar input, .toolbar button, form input, form textarea, form button { font: inherit; }
input, select, textarea, button { color: inherit; background: transparent; border: 1px solid var(--line); border-radius: 7px; padding: 6px 9px; }
button { cursor: pointer; }
button:hover { border-color: var(--accent); color: var(--accent); }
button.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
button.primary:hover { color: #fff; opacity: .9; }
h1 { font-size: 20px; margin: 0 0 12px; }
h2 { font-size: 17px; margin: 22px 0 10px; }
h3 { font-size: 15px; margin: 16px 0 8px; }
h4 { margin: 12px 0 6px; font-family: "Cascadia Mono", Consolas, monospace; }
.notice { border: 1px solid var(--line); border-radius: 9px; padding: 10px 12px; color: var(--muted); }
.notice.error { border-color: var(--bad); color: var(--bad); }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
.card { border: 1px solid var(--line); border-radius: 10px; padding: 12px; min-width: 0; }
.card h3 { margin-top: 0; }
dl.meta { display: grid; grid-template-columns: max-content 1fr; gap: 4px 14px; margin: 0 0 12px; }
dl.meta dt { color: var(--muted); }
dl.meta dd { margin: 0; overflow-wrap: anywhere; }
table.list { width: 100%; border-collapse: collapse; }
table.list th, table.list td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--line); vertical-align: top; overflow-wrap: anywhere; }
table.list th { color: var(--muted); font-weight: 500; font-size: 12px; }
table.list tr.click { cursor: pointer; }
table.list tr.click:hover td { background: #8881; }
.badge { display: inline-block; border: 1px solid var(--line); border-radius: 999px; padding: 0 8px; font-size: 11.5px; white-space: nowrap; }
.badge.active, .badge.ok { border-color: var(--ok); color: var(--ok); }
.badge.withdrawn, .badge.bad { border-color: var(--bad); color: var(--bad); }
.badge.superseded, .badge.warn { border-color: var(--warn); color: var(--warn); }
.badge.pending { border-color: var(--warn); color: var(--warn); }
.badge.current { border-color: var(--accent); color: var(--accent); }
pre.text, pre.diff { max-height: 60vh; overflow: auto; padding: 10px; border: 1px solid var(--line); border-radius: 8px; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0 0 10px; }
pre.diff span { display: block; }
.diff-insert { background: #1a7f3722; color: var(--ok); }
.diff-delete { background: #b91c1c22; color: var(--bad); text-decoration: line-through; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
.command-row { display: flex; gap: 8px; align-items: center; margin: 6px 0; flex-wrap: wrap; }
.command-row code { padding: 6px 8px; border: 1px solid var(--line); border-radius: 7px; overflow-wrap: anywhere; }
.pager { display: flex; gap: 8px; align-items: center; margin-top: 10px; }
.toast { position: fixed; right: 18px; bottom: 18px; z-index: 20; max-width: 460px; padding: 10px 12px; border-radius: 9px; border: 1px solid var(--bad); background: var(--bg); color: var(--bad); display: flex; gap: 10px; align-items: center; }
.toast.ok { border-color: var(--ok); color: var(--ok); }
.muted { color: var(--muted); }
form.write { display: grid; gap: 10px; border: 1px solid var(--line); border-radius: 10px; padding: 14px; margin-bottom: 16px; max-width: 900px; }
form.write label { display: grid; gap: 4px; color: var(--muted); font-size: 12px; }
form.write textarea { min-height: 150px; width: 100%; resize: vertical; }
form.write input[type=text], form.write input[type=password] { width: 100%; }
`

export const clientScript = `
'use strict';
(function () {
  var NL = String.fromCharCode(10);
  var app = document.getElementById('app');
  var token = '';
  var state = {
    session: null, tasks: [], project: '', task: '', view: 'overview', detail: null,
    query: '', resourceState: 'all', relationStatus: 'pending', evidenceKind: 'all',
    offset: 0, limit: 25, parentId: '', writeParent: null
  };

  function readToken() {
    var hash = location.hash || '';
    var storageKey = 'sessionrecall.management.token';
    if (hash.indexOf('#token=') === 0) {
      try { token = decodeURIComponent(hash.slice(7)); } catch (error) { token = ''; }
      if (token) {
        try { window.sessionStorage.setItem(storageKey, token); } catch (error) { /* storage may be denied */ }
        // Keep the launch token out of the visible URL and history entry.
        try { history.replaceState(null, '', location.pathname + location.search); } catch (error) { /* ignore */ }
      }
    } else {
      // A same-tab refresh reuses the session-only token; closing the tab clears it.
      try { token = window.sessionStorage.getItem(storageKey) || ''; } catch (error) { token = ''; }
    }
  }

  function el(tag, props, children) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (key) {
        var value = props[key];
        if (value === null || value === undefined) return;
        if (key === 'text') node.textContent = value;
        else if (key === 'class') node.className = value;
        else if (key === 'onclick') node.addEventListener('click', value);
        else if (key === 'value') node.value = value;
        else if (key === 'checked') node.checked = Boolean(value);
        else node.setAttribute(key, value);
      });
    }
    if (children) children.forEach(function (child) {
      if (child === null || child === undefined) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }

  function clear() { while (app.firstChild) app.removeChild(app.firstChild); }
  function title(text) { return el('h1', {}, [text]); }
  function loading() { return el('p', { class: 'notice' }, ['加载中…']); }
  function muted(text) { return el('span', { class: 'muted' }, [text]); }
  function code(text) { return el('code', {}, [text]); }
  function fmt(bytes) {
    if (typeof bytes !== 'number') return '—';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KiB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MiB';
  }
  function shortId(id) {
    if (typeof id !== 'string') return '—';
    return id.length > 30 ? id.slice(0, 27) + '…' : id;
  }
  function badge(text, kind) { return el('span', { class: 'badge ' + (kind || '') }, [text]); }
  function stateBadge(value) {
    var kind = value === 'active' ? 'active' : value === 'withdrawn' ? 'withdrawn' : value === 'superseded' ? 'superseded' : '';
    return badge(value || '—', kind);
  }
  function statusBadge(value) {
    var kind = value === 'active' ? 'active' : value === 'pending' ? 'pending' : value === 'rejected' ? 'bad' : value === 'withdrawn' ? 'withdrawn' : '';
    return badge(value || '—', kind);
  }
  function toast(message, kind) {
    var existing = document.getElementById('toast');
    if (existing) existing.remove();
    var node = el('div', { id: 'toast', class: 'toast ' + (kind || '') }, [
      el('span', {}, [message]),
      el('button', { type: 'button', onclick: function () { node.remove(); } }, ['关闭'])
    ]);
    document.body.appendChild(node);
  }
  function toastError(error) { toast(error && error.message ? error.message : String(error), 'error'); }

  function api(path, options) {
    options = options || {};
    var headers = { 'Accept': 'application/json', 'X-SessionRecall-Token': token };
    if (options.json !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.json === undefined ? undefined : JSON.stringify(options.json),
      cache: 'no-store'
    }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (data) {
        if (!response.ok) {
          if (response.status === 401) {
            try { window.sessionStorage.removeItem('sessionrecall.management.token'); } catch (error) { /* ignore */ }
          }
          var message = data && data.error ? data.error.message : ('HTTP ' + response.status);
          var error = new Error(message);
          error.status = response.status;
          throw error;
        }
        return data;
      });
    });
  }

  function base() {
    return '/api/projects/' + encodeURIComponent(state.project) + '/tasks/' + encodeURIComponent(state.task);
  }
  function targetConfirmation() {
    return {
      database: state.session.database.path,
      schemaVersion: state.session.database.schemaVersion
    };
  }

  function updateTop() {
    var project = document.getElementById('top-project');
    var task = document.getElementById('top-task');
    var database = document.getElementById('top-database');
    var schema = document.getElementById('top-schema');
    if (project) project.textContent = state.project || '—';
    if (task) task.textContent = state.task || '（未选择任务）';
    if (database && state.session) {
      database.textContent = state.session.database.path;
      database.title = state.session.database.path;
    }
    if (schema && state.session) schema.textContent = 'v' + state.session.database.schemaVersion;
  }

  function syncUrl() {
    var url = new URL(location.href);
    if (state.project) url.searchParams.set('project', state.project); else url.searchParams.delete('project');
    if (state.task) url.searchParams.set('task', state.task); else url.searchParams.delete('task');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }

  function meta(rows) {
    var list = el('dl', { class: 'meta' });
    rows.forEach(function (row) {
      list.appendChild(el('dt', {}, [row[0]]));
      var dd = el('dd', {});
      if (row[1] && row[1].nodeType) dd.appendChild(row[1]); else dd.textContent = row[1] === null || row[1] === undefined ? '—' : String(row[1]);
      list.appendChild(dd);
    });
    return list;
  }

  function table(headers, rows) {
    var head = el('tr', {}, headers.map(function (header) { return el('th', {}, [header]); }));
    var body = el('tbody', {}, rows);
    return el('table', { class: 'list' }, [el('thead', {}, [head]), body]);
  }

  function pager(page, onPage) {
    var wrap = el('div', { class: 'pager' });
    var previous = el('button', { type: 'button' }, ['上一页']);
    previous.disabled = page.offset <= 0;
    previous.addEventListener('click', function () { onPage(Math.max(0, page.offset - page.limit)); });
    var next = el('button', { type: 'button' }, ['下一页']);
    next.disabled = page.next === null || page.next === undefined;
    next.addEventListener('click', function () { onPage(page.next); });
    wrap.appendChild(previous);
    wrap.appendChild(next);
    wrap.appendChild(muted('共 ' + page.total + ' 条 · 当前 ' + page.offset + '–' + (page.offset + page.items.length)));
    return wrap;
  }

  function commandBlock(command, label) {
    var button = el('button', { type: 'button' }, ['复制']);
    button.addEventListener('click', function () {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(command).then(function () { button.textContent = '已复制'; }, function () { button.textContent = '复制失败'; });
      } else { button.textContent = '请手动选择'; }
    });
    return el('div', { class: 'command-row' }, [label ? muted(label) : null, code(command), button]);
  }

  function diffPre(parts) {
    var pre = el('pre', { class: 'diff' });
    (parts || []).forEach(function (part) {
      var span = el('span', { class: 'diff-' + part.kind }, [part.lines.join(NL) + (part.lines.length ? NL : '')]);
      pre.appendChild(span);
    });
    return pre;
  }

  function diffView(diff) {
    var wrap = el('div', {});
    if (!diff || !diff.parsed) {
      wrap.appendChild(el('p', { class: 'muted' }, ['无法解析草稿 JSON，按原文比较。']));
      if (diff && diff.fallback) wrap.appendChild(diffPre(diff.fallback.parts));
      return wrap;
    }
    var changed = (diff.fields || []).filter(function (field) { return field.changed; });
    if (changed.length === 0) wrap.appendChild(el('p', { class: 'muted' }, ['两个版本内容相同。']));
    changed.forEach(function (field) {
      wrap.appendChild(el('h4', {}, [field.field]));
      wrap.appendChild(diffPre(field.parts));
    });
    var added = (diff.evidenceIds && diff.evidenceIds.added) || [];
    var removed = (diff.evidenceIds && diff.evidenceIds.removed) || [];
    if (added.length || removed.length) {
      wrap.appendChild(el('p', { class: 'muted' }, ['evidenceIds 新增：' + (added.join(', ') || '无') + '；移除：' + (removed.join(', ') || '无')]));
    }
    return wrap;
  }

  function toolbar() {
    var wrap = el('div', { class: 'toolbar' });
    var projectLabel = el('label', {}, ['项目']);
    var projectSelect = el('select', {});
    (state.session.projects || []).forEach(function (project) {
      projectSelect.appendChild(el('option', { value: project.id, selected: project.id === state.project ? 'selected' : null }, [project.id]));
    });
    projectSelect.addEventListener('change', function () { selectScope(projectSelect.value, ''); });
    projectLabel.appendChild(projectSelect);
    var taskLabel = el('label', {}, ['任务']);
    var taskSelect = el('select', {});
    (state.tasks || []).forEach(function (task) {
      taskSelect.appendChild(el('option', { value: task.id, selected: task.id === state.task ? 'selected' : null }, [task.id]));
    });
    taskSelect.addEventListener('change', function () { selectScope(state.project, taskSelect.value); });
    taskLabel.appendChild(taskSelect);
    wrap.appendChild(projectLabel);
    wrap.appendChild(taskLabel);
    var nav = el('div', { class: 'actions' });
    [['overview', '概览'], ['resources', '资源'], ['drafts', '草稿'], ['evidence', '证据'], ['relations', '关系'], ['rules', '规则'], ['write', '写入']].forEach(function (entry) {
      var button = el('button', { type: 'button', class: state.view === entry[0] ? 'primary' : '' }, [entry[1]]);
      button.addEventListener('click', function () { state.view = entry[0]; state.detail = null; state.offset = 0; render(); });
      nav.appendChild(button);
    });
    wrap.appendChild(nav);
    return wrap;
  }

  function selectScope(project, task) {
    state.project = project;
    state.task = task;
    state.detail = null;
    state.offset = 0;
    syncUrl();
    updateTop();
    loadTasks(project, function () {
      syncUrl();
      updateTop();
      render();
    });
  }

  function loadTasks(project, done) {
    api('/api/projects/' + encodeURIComponent(project) + '/tasks').then(function (data) {
      state.tasks = data.items || [];
      if (!state.task || !state.tasks.some(function (task) { return task.id === state.task; })) {
        state.task = state.tasks.length ? state.tasks[0].id : '';
      }
      done();
    }).catch(toastError);
  }

  function render() {
    updateTop();
    clear();
    if (!state.session) { app.appendChild(loading()); return; }
    var layout = el('div', {});
    layout.appendChild(toolbar());
    var content = el('div', { id: 'content' });
    layout.appendChild(content);
    app.appendChild(layout);
    if (!state.project) { content.appendChild(el('p', { class: 'notice' }, ['数据库里还没有登记任何项目。'])); return; }
    if (!state.task) { content.appendChild(el('p', { class: 'notice' }, ['这个项目还没有登记任务。'])); return; }
    if (state.view === 'overview') showOverview(content);
    else if (state.view === 'resources') showResources(content);
    else if (state.view === 'drafts') showDrafts(content);
    else if (state.view === 'evidence') showEvidence(content);
    else if (state.view === 'relations') showRelations(content);
    else if (state.view === 'rules') showRules(content);
    else if (state.view === 'write') showWrite(content);
  }

  function backButton(label, action) {
    var button = el('button', { type: 'button' }, [label]);
    button.addEventListener('click', action);
    return button;
  }

  function showOverview(content) {
    content.appendChild(title('任务概览'));
    content.appendChild(loading());
    api(base()).then(function (data) {
      content.replaceChildren(title('任务概览'));
      var cards = el('div', { class: 'cards' });
      var draftCard = el('div', { class: 'card' }, [el('h3', {}, ['当前草稿'])]);
      draftCard.appendChild(meta([
        ['项目', data.project.id], ['项目根', data.project.root], ['任务', data.task.id],
        ['当前版本', data.current ? data.current.revisionId : '无'],
        ['当前创建时间', data.current ? data.current.created : '—']
      ]));
      draftCard.appendChild(el('p', { class: 'muted' }, ['完整历史与高亮差异见「草稿」页。']));
      cards.appendChild(draftCard);
      var handoffCard = el('div', { class: 'card' }, [el('h3', {}, ['最新交接'])]);
      if (!data.latestHandoff || !data.latestHandoff.handoff) {
        handoffCard.appendChild(el('p', { class: 'muted' }, ['该任务还没有交接记录。']));
      } else {
        var handoff = data.latestHandoff.handoff;
        handoffCard.appendChild(meta([
          ['交接 ID', shortId(handoff.handoffId)], ['对应版本', shortId(handoff.revisionId)],
          ['是否过期', data.latestHandoff.stale ? '是（当前草稿已更新）' : '否'],
          ['归档到 seq', String(handoff.archivedThroughSeqExclusive)],
          ['证据条数', String(handoff.evidenceCount)]
        ]));
      }
      cards.appendChild(handoffCard);
      var countCard = el('div', { class: 'card' }, [el('h3', {}, ['计数'])]);
      countCard.appendChild(meta([
        ['草稿修订', String(data.counts.revisions)], ['资源', String(data.counts.resources)],
        ['活动资源', String(data.counts.activeResources)],
        ['待审关系', String(data.counts.pendingRelations)], ['已生效规则', String(data.counts.activeRules)]
      ]));
      cards.appendChild(countCard);
      content.appendChild(cards);
      content.appendChild(el('p', { class: 'muted' }, ['顶部始终显示真实数据库路径、schema 版本、项目与任务。审批动作不在网页里。']));
    }).catch(function (error) { content.replaceChildren(title('任务概览')); content.appendChild(el('p', { class: 'notice error' }, [error.message])); });
  }

  function showResources(content) {
    if (state.detail && state.detail.type === 'resource') { showResourceDetail(content, state.detail.id); return; }
    content.replaceChildren(title('资源'));
    var bar = el('div', { class: 'toolbar' });
    var search = el('input', { type: 'search', placeholder: '搜索 label / 正文', value: state.query });
    var select = el('select', {});
    [['all', '全部状态'], ['active', '活动'], ['superseded', '已被后继取代'], ['withdrawn', '已作废']].forEach(function (entry) {
      select.appendChild(el('option', { value: entry[0], selected: entry[0] === state.resourceState ? 'selected' : null }, [entry[1]]));
    });
    var submit = el('button', { type: 'button' }, ['搜索']);
    function run() { state.query = search.value; state.resourceState = select.value; state.offset = 0; showResources(content); }
    submit.addEventListener('click', run);
    search.addEventListener('keydown', function (event) { if (event.key === 'Enter') run(); });
    select.addEventListener('change', run);
    bar.appendChild(search); bar.appendChild(select); bar.appendChild(submit);
    content.appendChild(bar);
    content.appendChild(loading());
    var path = base() + '/resources?offset=' + state.offset + '&limit=' + state.limit
      + '&query=' + encodeURIComponent(state.query) + '&state=' + state.resourceState;
    api(path).then(function (data) {
      content.replaceChildren(title('资源'), bar);
      if (data.items.length === 0) { content.appendChild(el('p', { class: 'muted' }, ['没有匹配的资源。'])); return; }
      var rows = data.items.map(function (item) {
        var row = el('tr', { class: 'click' }, [
          el('td', {}, [code(shortId(item.evidenceId))]),
          el('td', {}, [item.title]),
          el('td', {}, [stateBadge(item.state)]),
          el('td', {}, [item.scope]),
          el('td', {}, [fmt(item.bytes)]),
          el('td', {}, [item.created])
        ]);
        row.addEventListener('click', function () { state.detail = { type: 'resource', id: item.evidenceId }; showResources(content); });
        return row;
      });
      content.appendChild(table(['ID', '标题', '状态', '范围', '大小', '创建'], rows));
      content.appendChild(pager(data, function (offset) { state.offset = offset; showResources(content); }));
    }).catch(function (error) { content.replaceChildren(title('资源')); content.appendChild(el('p', { class: 'notice error' }, [error.message])); });
  }

  function showResourceDetail(content, id) {
    content.replaceChildren(backButton('返回资源列表', function () { state.detail = null; showResources(content); }), loading());
    api(base() + '/resources/' + encodeURIComponent(id)).then(function (data) {
      content.replaceChildren(backButton('返回资源列表', function () { state.detail = null; showResources(content); }));
      content.appendChild(title('资源 ' + shortId(data.evidenceId)));
      content.appendChild(meta([
        ['ID', code(data.evidenceId)], ['状态', stateBadge(data.state)], ['范围', data.scope],
        ['父版本', data.parent ? code(data.parent) : '—'],
        ['后继版本', data.version && data.version.successor ? code(data.version.successor.id) : '—'],
        ['版本深度', String(data.version ? data.version.depth : 0)],
        ['writer', data.writer], ['来源会话', data.sourceSession || '—'],
        ['来源证据', data.sourceEvidenceId || '—'],
        ['可能的重复', data.possibleDuplicateOf ? code(data.possibleDuplicateOf) : '—'],
        ['创建', data.created], ['字节', fmt(data.bytes)]
      ]));
      if (data.withdrawnAt) content.appendChild(el('p', { class: 'notice error' }, ['已于 ' + data.withdrawnAt + ' 由 ' + data.withdrawnBy + ' 软撤回。']));
      content.appendChild(el('h2', {}, ['正文（完整分页）']));
      var bodyNode = el('pre', { class: 'text' });
      content.appendChild(bodyNode);
      var status = el('p', { class: 'muted' }, ['尚未加载。']);
      content.appendChild(status);
      var more = el('button', { type: 'button' }, ['载入']);
      content.appendChild(more);
      var cursor = 0;
      function loadPage() {
        api(base() + '/resources/' + encodeURIComponent(id) + '/body?offset=' + cursor).then(function (page) {
          bodyNode.textContent += page.text;
          status.textContent = '字符 ' + page.offset + '–' + (page.offset + page.chars) + ' / ' + page.totalChars
            + ' · 字节 ' + page.totalBytes;
          if (page.next === null) { more.disabled = true; more.textContent = '已到结尾'; }
          else { cursor = page.next; more.textContent = '载入更多'; }
        }).catch(toastError);
      }
      more.addEventListener('click', loadPage);
      loadPage();
      var actions = el('div', { class: 'actions' });
      if (data.task !== null) {
        actions.appendChild(backButton('基于此版本创建修订', function () {
          state.view = 'write'; state.parentId = data.evidenceId; state.detail = null; render();
        }));
      }
      if (data.state === 'active') {
        actions.appendChild(backButton('软撤回此资源', function () {
          if (!confirm('确认软撤回 ' + data.evidenceId + '？记录会保留用于审计。')) return;
          api(base() + '/resources/' + encodeURIComponent(id) + '/withdraw', {
            method: 'POST', json: { confirmTarget: targetConfirmation() }
          }).then(function (result) {
            toast('已撤回：' + result.evidenceId + (result.alreadyWithdrawn ? '（此前已撤回）' : ''), 'ok');
            state.detail = null; showResources(content);
          }).catch(toastError);
        }));
      }
      content.appendChild(actions);
    }).catch(function (error) { content.replaceChildren(el('p', { class: 'notice error' }, [error.message]), backButton('返回', function () { state.detail = null; showResources(content); })); });
  }

  function showDrafts(content) {
    if (state.detail && state.detail.type === 'draft') { showDraftDetail(content, state.detail.id); return; }
    content.replaceChildren(title('草稿历史'));
    var search = el('input', { type: 'search', placeholder: '搜索修订 ID / 正文 / 会话', value: state.query });
    var submit = el('button', { type: 'button' }, ['搜索']);
    var bar = el('div', { class: 'toolbar' }, [search, submit]);
    function run() { state.query = search.value; state.offset = 0; showDrafts(content); }
    submit.addEventListener('click', run);
    search.addEventListener('keydown', function (event) { if (event.key === 'Enter') run(); });
    content.appendChild(bar);
    content.appendChild(loading());
    api(base() + '/revisions?offset=' + state.offset + '&limit=' + state.limit + '&query=' + encodeURIComponent(state.query))
      .then(function (data) {
        content.replaceChildren(title('草稿历史'), bar);
        if (data.items.length === 0) { content.appendChild(el('p', { class: 'muted' }, ['这个任务还没有草稿修订。'])); return; }
        var rows = data.items.map(function (item) {
          var row = el('tr', { class: 'click' }, [
            el('td', {}, [item.current ? badge('当前', 'current') : '']),
            el('td', {}, [code(shortId(item.revisionId))]),
            el('td', {}, [item.parentRevisionId ? code(shortId(item.parentRevisionId)) : '—']),
            el('td', {}, [item.created]),
            el('td', {}, [fmt(item.bytes)]),
            el('td', {}, [item.preview])
          ]);
          row.addEventListener('click', function () { state.detail = { type: 'draft', id: item.revisionId }; showDrafts(content); });
          return row;
        });
        content.appendChild(table(['', '修订 ID', '父修订', '创建', '大小', '预览'], rows));
        content.appendChild(pager(data, function (offset) { state.offset = offset; showDrafts(content); }));
      }).catch(function (error) { content.replaceChildren(title('草稿历史')); content.appendChild(el('p', { class: 'notice error' }, [error.message])); });
  }

  function showDraftDetail(content, id) {
    content.replaceChildren(backButton('返回草稿历史', function () { state.detail = null; showDrafts(content); }), loading());
    api(base() + '/revisions/' + encodeURIComponent(id)).then(function (data) {
      content.replaceChildren(backButton('返回草稿历史', function () { state.detail = null; showDrafts(content); }));
      content.appendChild(title('草稿 ' + shortId(data.revisionId)));
      content.appendChild(meta([
        ['修订 ID', code(data.revisionId)], ['父修订', data.parentRevisionId ? code(data.parentRevisionId) : '—'],
        ['版本作用域', data.scope], ['会话', data.session || '—'], ['创建', data.created],
        ['当前版本', data.current ? '是' : '否'], ['字节', fmt(data.bytes)]
      ]));
      content.appendChild(el('h2', {}, ['草稿字段']));
      var draft = data.draft;
      if (draft) {
        var fieldList = el('div', {});
        ['objective', 'done', 'decisions', 'identifiers', 'next', 'lessons', 'gaps'].forEach(function (field) {
          fieldList.appendChild(el('h3', {}, [field]));
          fieldList.appendChild(el('pre', { class: 'text' }, [draft[field] || '（空）']));
        });
        fieldList.appendChild(el('h3', {}, ['evidenceIds']));
        fieldList.appendChild(el('pre', { class: 'text' }, [(draft.evidenceIds || []).join(NL) || '（空）']));
        content.appendChild(fieldList);
      } else {
        content.appendChild(el('pre', { class: 'text' }, [data.body]));
      }
      content.appendChild(el('h2', {}, ['与上一版本的高亮差异']));
      var diffNode = el('div', {}, [loading()]);
      content.appendChild(diffNode);
      api(base() + '/revisions/' + encodeURIComponent(id) + '/diff?against=parent').then(function (diff) {
        diffNode.replaceChildren(diffView(diff));
      }).catch(function (error) { diffNode.replaceChildren(el('p', { class: 'notice error' }, [error.message])); });
    }).catch(function (error) { content.replaceChildren(el('p', { class: 'notice error' }, [error.message]), backButton('返回', function () { state.detail = null; showDrafts(content); })); });
  }

  function showEvidence(content) {
    if (state.detail && state.detail.type === 'evidence') { showEvidenceDetail(content, state.detail.id); return; }
    content.replaceChildren(title('归档证据与资源检索'));
    var bar = el('div', { class: 'toolbar' });
    var search = el('input', { type: 'search', placeholder: '搜索已归档事件、普通资源、草稿正文', value: state.query });
    var select = el('select', {});
    [['all', '全部'], ['resource', '资源'], ['event', '归档事件'], ['draft', '草稿']].forEach(function (entry) {
      select.appendChild(el('option', { value: entry[0], selected: entry[0] === state.evidenceKind ? 'selected' : null }, [entry[1]]));
    });
    var submit = el('button', { type: 'button' }, ['搜索']);
    function run() { state.query = search.value; state.evidenceKind = select.value; state.offset = 0; showEvidence(content); }
    submit.addEventListener('click', run);
    search.addEventListener('keydown', function (event) { if (event.key === 'Enter') run(); });
    select.addEventListener('change', run);
    bar.appendChild(search); bar.appendChild(select); bar.appendChild(submit);
    content.appendChild(bar);
    content.appendChild(loading());
    api(base() + '/evidence?offset=' + state.offset + '&limit=' + state.limit
      + '&query=' + encodeURIComponent(state.query) + '&kind=' + state.evidenceKind)
      .then(function (data) {
        content.replaceChildren(title('归档证据与资源检索'), bar);
        content.appendChild(el('p', { class: 'muted' }, ['计数：资源 ' + data.counts.resource + ' · 草稿 ' + data.counts.draft + ' · 归档事件 ' + data.counts.event]));
        if (data.items.length === 0) { content.appendChild(el('p', { class: 'muted' }, ['没有匹配结果。'])); return; }
        var rows = data.items.map(function (item) {
          var source = item.kind === 'event' || item.type === 'resource'
            ? (item.source ? item.source.host + '/' + item.source.session + ' #' + item.source.seq : '') : '';
          var row = el('tr', { class: 'click' }, [
            el('td', {}, [badge(item.kind)]),
            el('td', {}, [item.title ? item.title : code(shortId(item.evidenceId))]),
            el('td', {}, [item.type]),
            el('td', {}, [item.created]),
            el('td', {}, [fmt(item.bytes)]),
            el('td', {}, [item.preview || ''])
          ]);
          row.addEventListener('click', function () { state.detail = { type: 'evidence', id: item.evidenceId }; state.evidenceView = 'body'; showEvidence(content); });
          return row;
        });
        content.appendChild(table(['类型', 'ID/标题', '证据类型', '创建/观测', '大小', '预览'], rows));
        content.appendChild(pager(data, function (offset) { state.offset = offset; showEvidence(content); }));
      }).catch(function (error) { content.replaceChildren(title('证据检索')); content.appendChild(el('p', { class: 'notice error' }, [error.message])); });
  }

  function showEvidenceDetail(content, id) {
    content.replaceChildren(backButton('返回检索结果', function () { state.detail = null; showEvidence(content); }), loading());
    api(base() + '/evidence/' + encodeURIComponent(id)).then(function (data) {
      content.replaceChildren(backButton('返回检索结果', function () { state.detail = null; showEvidence(content); }));
      content.appendChild(title('证据 ' + shortId(id)));
      var rows = [['ID', code(data.evidenceId)], ['类型', data.type], ['kind', data.kind]];
      if (data.kind === 'event') {
        rows.push(['来源', data.source.host + '/' + data.source.session + ' #' + data.source.seq]);
        rows.push(['完整性', data.completeness]);
        rows.push(['可读', data.readable ? '是' : '否']);
        rows.push(['派生', data.derived ? '是（searchable 为空）' : '否']);
        rows.push(['外置原件', data.hasOriginal ? '有（' + fmt(data.originalBytes) + '）' : '无']);
      }
      if (data.kind === 'resource') {
        rows.push(['状态', stateBadge(data.state)]);
        rows.push(['范围', data.scope]);
        rows.push(['writer', data.writer]);
        rows.push(['来源会话', data.sourceSession || '—']);
        rows.push(['父版本', data.parent ? code(data.parent) : '—']);
      }
      if (data.kind === 'draft') {
        rows.push(['父修订', data.parentRevisionId ? code(data.parentRevisionId) : '—']);
        rows.push(['会话', data.session || '—']);
      }
      rows.push(['创建', data.created]);
      content.appendChild(meta(rows));
      var view = 'body';
      var bodyView = el('button', { type: 'button' }, ['读取存储正文']);
      var originalView = data.kind === 'event' && data.hasOriginal
        ? el('button', { type: 'button' }, ['读取外置原件']) : null;
      var actions = el('div', { class: 'actions' }, [bodyView, originalView]);
      content.appendChild(actions);
      content.appendChild(el('h2', {}, ['正文（完整分页）']));
      var bodyNode = el('pre', { class: 'text' });
      var status = el('p', { class: 'muted' });
      var more = el('button', { type: 'button' }, ['载入']);
      content.appendChild(bodyNode);
      content.appendChild(status);
      content.appendChild(more);
      var cursor = 0;
      function load() {
        var suffix = view === 'original' ? '&view=original' : '&view=body';
        api(base() + '/evidence/' + encodeURIComponent(id) + '/body?offset=' + cursor + suffix).then(function (page) {
          bodyNode.textContent += page.text;
          status.textContent = '视图 ' + page.view + ' · 字符 ' + page.offset + '–' + (page.offset + page.chars)
            + ' / ' + page.totalChars + ' · 字节 ' + page.totalBytes;
          if (page.next === null) { more.disabled = true; more.textContent = '已到结尾'; }
          else { cursor = page.next; more.textContent = '载入更多'; }
        }).catch(toastError);
      }
      function reset(which) {
        view = which; cursor = 0; bodyNode.textContent = ''; more.disabled = false;
        more.textContent = '载入'; load();
      }
      bodyView.addEventListener('click', function () { reset('body'); });
      if (originalView) originalView.addEventListener('click', function () { reset('original'); });
      more.addEventListener('click', load);
      load();
    }).catch(function (error) { content.replaceChildren(el('p', { class: 'notice error' }, [error.message]), backButton('返回', function () { state.detail = null; showEvidence(content); })); });
  }

  function showRelations(content) {
    if (state.detail && state.detail.type === 'relation') { showRelationDetail(content, state.detail.id); return; }
    content.replaceChildren(title('关系审阅'));
    var bar = el('div', { class: 'toolbar' });
    var select = el('select', {});
    [['pending', '待审批'], ['active', '已生效'], ['rejected', '已拒绝'], ['withdrawn', '已撤回'], ['all', '全部']].forEach(function (entry) {
      select.appendChild(el('option', { value: entry[0], selected: entry[0] === state.relationStatus ? 'selected' : null }, [entry[1]]));
    });
    select.addEventListener('change', function () { state.relationStatus = select.value; state.offset = 0; showRelations(content); });
    bar.appendChild(select);
    bar.appendChild(muted('审批与拒绝只能在 CLI 执行；网页不写关系状态。'));
    content.appendChild(bar);
    content.appendChild(loading());
    api(base() + '/relations?status=' + state.relationStatus + '&offset=' + state.offset + '&limit=' + state.limit)
      .then(function (data) {
        content.replaceChildren(title('关系审阅'), bar);
        if (data.available === false) { content.appendChild(el('p', { class: 'notice' }, [data.note])); return; }
        if (data.items.length === 0) { content.appendChild(el('p', { class: 'muted' }, ['没有符合状态的关系。'])); return; }
        var rows = data.items.map(function (item) {
          var row = el('tr', { class: 'click' }, [
            el('td', {}, [statusBadge(item.status)]),
            el('td', {}, [badge(item.type)]),
            el('td', {}, [shortId(item.endpoints.source.title || item.endpoints.source.evidenceId)]),
            el('td', {}, [shortId(item.endpoints.target.title || item.endpoints.target.evidenceId)]),
            el('td', {}, [item.batchId]),
            el('td', {}, [item.created])
          ]);
          row.addEventListener('click', function () { state.detail = { type: 'relation', id: item.relationId }; showRelations(content); });
          return row;
        });
        content.appendChild(table(['状态', '类型', '来源', '目标', '批次', '创建'], rows));
        content.appendChild(pager(data, function (offset) { state.offset = offset; showRelations(content); }));
      }).catch(function (error) { content.replaceChildren(title('关系审阅')); content.appendChild(el('p', { class: 'notice error' }, [error.message])); });
  }

  function endpointCard(label, endpoint) {
    var card = el('div', { class: 'card' });
    card.appendChild(el('h3', {}, [label]));
    card.appendChild(meta([
      ['证据', code(endpoint.evidenceId)], ['kind', endpoint.kind], ['类型', endpoint.type],
      ['标题', endpoint.title || '—'],
      ['可用', endpoint.available ? '是' : '否（' + (endpoint.reason || 'unavailable') + '）']
    ]));
    return card;
  }

  function showRelationDetail(content, id) {
    content.replaceChildren(backButton('返回关系列表', function () { state.detail = null; showRelations(content); }), loading());
    api(base() + '/relations/' + encodeURIComponent(id)).then(function (data) {
      content.replaceChildren(backButton('返回关系列表', function () { state.detail = null; showRelations(content); }));
      content.appendChild(title('关系 ' + shortId(data.relationId)));
      content.appendChild(meta([
        ['关系 ID', code(data.relationId)], ['状态', statusBadge(data.status)], ['类型', badge(data.type)],
        ['批次', code(data.batchId)], ['方向', data.direction.symmetric ? '对称' : '有向'],
        ['方向说明', data.direction.meaning],
        ['理由', data.reason], ['提议者', data.proposer], ['来源会话', data.sourceSession || '—'],
        ['创建', data.created],
        ['审批者', data.approver || '—'], ['审批时间', data.approvedAt || '—'],
        ['拒绝者', data.rejectedBy || '—'], ['拒绝原因', data.rejectReason || '—'],
        ['撤回者', data.withdrawnBy || '—'], ['撤回时间', data.withdrawnAt || '—']
      ]));
      var cards = el('div', { class: 'cards' });
      cards.appendChild(endpointCard('source（端点 1）', data.endpoints.source));
      cards.appendChild(endpointCard('target（端点 2）', data.endpoints.target));
      content.appendChild(cards);
      content.appendChild(el('h2', {}, ['引用原文与核验']));
      data.citations.forEach(function (citation) {
        var block = el('div', { class: 'card' });
        block.appendChild(meta([
          ['证据', code(citation.evidenceId)],
          ['可用', citation.available ? '是' : '否（' + (citation.reason || 'unavailable') + '）'],
          ['原文可在证据中找到', citation.found ? '是' : '否（引文已过期或证据被替换）']
        ]));
        block.appendChild(el('pre', { class: 'text' }, [citation.quote]));
        content.appendChild(block);
      });
      content.appendChild(el('h2', {}, ['审批（只能使用 CLI）']));
      content.appendChild(commandBlock(data.review.command));
      content.appendChild(el('p', { class: 'muted' }, [data.review.note]));
    }).catch(function (error) { content.replaceChildren(el('p', { class: 'notice error' }, [error.message]), backButton('返回', function () { state.detail = null; showRelations(content); })); });
  }

  function showRules(content) {
    if (state.detail && state.detail.type === 'rule') { showRuleDetail(content, state.detail.id); return; }
    content.replaceChildren(title('规则审阅'));
    content.appendChild(loading());
    api(base() + '/rules').then(function (data) {
      content.replaceChildren(title('规则审阅'));
      content.appendChild(el('p', { class: 'muted' }, ['作用域：global + project:' + data.project + '。审批只能使用 CLI；网页是只读审阅。']));
      content.appendChild(el('h2', {}, ['已生效规则']));
      if (data.active.length === 0) content.appendChild(el('p', { class: 'muted' }, ['当前没有生效规则。']));
      data.active.forEach(function (rule) {
        content.appendChild(el('h3', {}, [rule.scope + ' · ' + shortId(rule.id)]));
        content.appendChild(meta([
          ['修订 ID', code(rule.id)], ['批准人', rule.approver], ['批准时间', rule.approved_at],
          ['SHA-256', code(rule.digest)]
        ]));
        content.appendChild(el('pre', { class: 'text' }, [rule.body]));
        var actions = el('div', { class: 'actions' });
        actions.appendChild(backButton('查看版本差异', function () { state.detail = { type: 'rule', id: rule.id }; showRules(content); }));
        content.appendChild(actions);
      });
      content.appendChild(el('h2', {}, ['待审批提案']));
      if (data.pending.length === 0) content.appendChild(el('p', { class: 'muted' }, ['没有待审批提案。']));
      data.pending.forEach(function (proposal) {
        content.appendChild(el('h3', {}, [proposal.scope + ' · ' + shortId(proposal.proposalId)]));
        content.appendChild(meta([
          ['提案 ID', code(proposal.proposalId)], ['作用域', proposal.scopeKind + '（' + proposal.scope + '）'],
          ['期望当前修订', proposal.expected ? code(proposal.expected) : '无'], ['SHA-256', code(proposal.sha256)],
          ['创建', proposal.created]
        ]));
        content.appendChild(el('pre', { class: 'text' }, [proposal.body]));
        content.appendChild(commandBlock(proposal.approveCommand, 'CLI 审批：'));
      });
      content.appendChild(el('h2', {}, ['已批准历史']));
      if (data.history.length === 0) content.appendChild(el('p', { class: 'muted' }, ['没有已批准的历史修订。']));
      data.history.forEach(function (revision) {
        var block = el('div', {});
        block.appendChild(el('h3', {}, [
          revision.scope + ' · ' + shortId(revision.revisionId) + ' ',
          revision.active ? badge('生效中', 'active') : badge('历史', '')
        ]));
        block.appendChild(meta([
          ['批准人', revision.approver], ['批准时间', revision.approvedAt],
          ['父修订', revision.parent ? code(revision.parent) : '—'], ['SHA-256', code(revision.sha256)]
        ]));
        var actions = el('div', { class: 'actions' });
        actions.appendChild(backButton('查看正文与版本差异', function () { state.detail = { type: 'rule', id: revision.revisionId }; showRules(content); }));
        block.appendChild(actions);
        content.appendChild(block);
      });
      content.appendChild(el('p', { class: 'muted' }, [data.note]));
    }).catch(function (error) { content.replaceChildren(title('规则审阅')); content.appendChild(el('p', { class: 'notice error' }, [error.message])); });
  }

  function showRuleDetail(content, id) {
    content.replaceChildren(backButton('返回规则列表', function () { state.detail = null; showRules(content); }), loading());
    api(base() + '/rules/' + encodeURIComponent(id)).then(function (data) {
      content.replaceChildren(backButton('返回规则列表', function () { state.detail = null; showRules(content); }));
      content.appendChild(title('规则 ' + shortId(id)));
      var rows = [
        ['kind', data.kind], ['作用域', data.scopeKind + '（' + data.scope + '）'],
        ['SHA-256', code(data.sha256)]
      ];
      if (data.kind === 'revision') {
        rows.push(['批准人', data.approver], ['批准时间', data.approvedAt],
          ['父修订', data.parent ? code(data.parent) : '—'], ['生效中', data.active ? '是' : '否']);
      } else {
        rows.push(['提案时间', data.created], ['是否已批准', data.approved ? '是' : '否']);
      }
      content.appendChild(meta(rows));
      content.appendChild(el('h2', {}, ['正文']));
      content.appendChild(el('pre', { class: 'text' }, [data.body]));
      if (data.kind === 'proposal' && data.approved === false) {
        content.appendChild(commandBlock(data.approveCommand, 'CLI 审批：'));
      }
      if (data.kind === 'revision') {
        content.appendChild(el('h2', {}, ['与上一版本的差异']));
        var diffNode = el('div', {}, [loading()]);
        content.appendChild(diffNode);
        api(base() + '/rules/' + encodeURIComponent(id) + '/diff?against=parent').then(function (diff) {
          diffNode.replaceChildren(diffPre(diff.parts));
          if (diff.truncated) diffNode.appendChild(el('p', { class: 'muted' }, ['差异过大，已截断。']));
        }).catch(function (error) { diffNode.replaceChildren(el('p', { class: 'notice error' }, [error.message])); });
      }
    }).catch(function (error) { content.replaceChildren(el('p', { class: 'notice error' }, [error.message]), backButton('返回', function () { state.detail = null; showRules(content); })); });
  }

  function showWrite(content) {
    content.replaceChildren(title('资源写入'), loading());
    api(base() + '/write-target').then(function (target) {
      content.replaceChildren(title('资源写入'));
      content.appendChild(meta([
        ['目标数据库', code(target.database)], ['Schema', 'v' + target.schemaVersion],
        ['当前可写', target.writable ? '是（仅资源创建/修订/软撤回）' : '否'],
        ['项目', target.project.id], ['任务', target.task.id],
        ['当前版本', target.task.currentRevision || '无']
      ]));
      if (target.writableReason) content.appendChild(el('p', { class: 'notice error' }, [target.writableReason]));
      content.appendChild(el('p', { class: 'muted' }, ['提交前请核对上面的目标库、schema、项目与任务；提交后返回资源 ID。关系与规则的审批仍走 CLI。']));
      content.appendChild(createForm(target));
      content.appendChild(revisionForm(target));
      content.appendChild(withdrawForm(target));
    }).catch(function (error) { content.replaceChildren(title('资源写入')); content.appendChild(el('p', { class: 'notice error' }, [error.message])); });
  }

  function createForm(target) {
    var form = el('form', { class: 'write' });
    form.appendChild(el('h2', {}, ['新建资源']));
    form.appendChild(el('p', { class: 'muted' }, ['目标：' + target.database + ' · v' + target.schemaVersion + ' · ' + target.project.id + '/' + target.task.id]));
    var label = el('input', { type: 'text', placeholder: '资源标题（label）' });
    var body = el('textarea', { placeholder: '资源正文（完整 Markdown/文本）' });
    var confirm = el('input', { type: 'checkbox' });
    var submit = el('button', { type: 'submit', class: 'primary' }, ['确认目标并创建']);
    form.appendChild(el('label', {}, ['标题', label]));
    form.appendChild(el('label', {}, ['正文', body]));
    form.appendChild(el('label', {}, [el('span', {}, [confirm, ' 我已核对目标数据库、schema 和任务'])]));
    form.appendChild(submit);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!confirm.checked) { toast('请先确认目标。', 'error'); return; }
      submit.disabled = true;
      api(base() + '/resources', {
        method: 'POST',
        json: { label: label.value, body: body.value, confirmTarget: targetConfirmation() }
      }).then(function (result) {
        submit.disabled = false;
        label.value = ''; body.value = ''; confirm.checked = false;
        toast('已创建资源：' + result.evidenceId, 'ok');
        var resultNode = el('div', { class: 'card' }, [
          el('h3', {}, ['创建结果']),
          meta([['资源 ID', code(result.evidenceId)], ['状态', stateBadge('active')], ['SHA-256', code(result.sha256)],
            ['可能的重复', result.possibleDuplicateOf ? code(result.possibleDuplicateOf) : '—']])
        ]);
        form.appendChild(resultNode);
        resultNode.scrollIntoView({ block: 'nearest' });
      }).catch(function (error) { submit.disabled = false; toastError(error); });
    });
    return form;
  }

  function revisionForm(target) {
    var form = el('form', { class: 'write' });
    form.appendChild(el('h2', {}, ['基于父版本创建不可变修订']));
    form.appendChild(el('p', { class: 'muted' }, ['必须先检查父版本：提交时会携带父版本当前 SHA-256，父版本被替换或已作废会拒绝写入。']));
    var parentId = el('input', { type: 'text', placeholder: '父资源 ID（resource:…）', value: state.parentId || '' });
    var check = el('button', { type: 'button' }, ['检查父版本']);
    var parentInfo = el('div', { class: 'muted' }, ['尚未检查父版本。']);
    var label = el('input', { type: 'text', placeholder: '新版本标题（label）' });
    var body = el('textarea', { placeholder: '新版本正文' });
    var submit = el('button', { type: 'submit', class: 'primary' }, ['提交修订']);
    submit.disabled = true;
    var parentSha = '';
    check.addEventListener('click', function () {
      if (!parentId.value.trim()) { toast('请填写父资源 ID。', 'error'); return; }
      check.disabled = true;
      api(base() + '/write-target?parent=' + encodeURIComponent(parentId.value.trim())).then(function (data) {
        check.disabled = false;
        if (!data.parent) { parentInfo.textContent = '没有找到父版本。'; submit.disabled = true; return; }
        parentSha = data.parent.sha256;
        submit.disabled = false;
        parentInfo.replaceChildren(meta([
          ['父资源', code(data.parent.evidenceId)], ['父标题', data.parent.label],
          ['父状态', stateBadge(data.parent.state)], ['父 SHA-256', code(data.parent.sha256)],
          ['父创建时间', data.parent.created], ['已有后继', data.parent.hasSuccessor ? '是（' + data.parent.successorId + '）' : '否']
        ]));
        if (data.parent.state !== 'active' || data.parent.hasSuccessor) {
          submit.disabled = true;
          parentInfo.appendChild(el('p', { class: 'notice error' }, ['该父版本不能创建修订：只有活动且没有后继的版本可以。']));
        }
      }).catch(function (error) { check.disabled = false; submit.disabled = true; toastError(error); });
    });
    form.appendChild(el('label', {}, ['父资源 ID', parentId]));
    form.appendChild(el('div', { class: 'actions' }, [check]));
    form.appendChild(parentInfo);
    form.appendChild(el('label', {}, ['新标题', label]));
    form.appendChild(el('label', {}, ['新正文', body]));
    form.appendChild(submit);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!parentSha) { toast('请先检查父版本。', 'error'); return; }
      submit.disabled = true;
      api(base() + '/resources/' + encodeURIComponent(parentId.value.trim()) + '/revisions', {
        method: 'POST',
        json: {
          label: label.value, body: body.value, parentSha256: parentSha,
          requestId: (crypto && crypto.randomUUID ? crypto.randomUUID() : String(Date.now())),
          confirmTarget: targetConfirmation()
        }
      }).then(function (result) {
        submit.disabled = false;
        label.value = ''; body.value = ''; parentSha = '';
        toast('已创建修订：' + result.evidenceId, 'ok');
        var resultNode = el('div', { class: 'card' }, [
          el('h3', {}, ['修订结果']),
          meta([['新资源 ID', code(result.evidenceId)], ['父资源 ID', code(result.parent)],
            ['SHA-256', code(result.sha256)], ['可能的重复', result.possibleDuplicateOf ? code(result.possibleDuplicateOf) : '—']])
        ]);
        form.appendChild(resultNode);
        state.parentId = '';
      }).catch(function (error) { submit.disabled = false; toastError(error); });
    });
    return form;
  }

  function withdrawForm(target) {
    var form = el('form', { class: 'write' });
    form.appendChild(el('h2', {}, ['软撤回资源']));
    form.appendChild(el('p', { class: 'muted' }, ['只写入 withdrawn_at / withdrawn_by；行、正文与版本链保留。']));
    var id = el('input', { type: 'text', placeholder: '资源 ID（resource:…）' });
    var submit = el('button', { type: 'submit', class: 'primary' }, ['撤回']);
    form.appendChild(el('label', {}, ['资源 ID', id]));
    form.appendChild(submit);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!id.value.trim()) { toast('请填写资源 ID。', 'error'); return; }
      if (!confirm('确认软撤回 ' + id.value.trim() + '？')) return;
      submit.disabled = true;
      api(base() + '/resources/' + encodeURIComponent(id.value.trim()) + '/withdraw', {
        method: 'POST', json: { confirmTarget: targetConfirmation() }
      }).then(function (result) {
        submit.disabled = false;
        toast('已撤回：' + result.evidenceId + (result.alreadyWithdrawn ? '（此前已撤回）' : ''), 'ok');
        id.value = '';
      }).catch(function (error) { submit.disabled = false; toastError(error); });
    });
    return form;
  }

  function boot() {
    readToken();
    if (!token) {
      clear();
      app.appendChild(el('p', { class: 'notice error' }, ['缺少启动令牌。请使用服务器打印的带 #token=… 的地址打开本页；令牌会从地址栏移除，并只保存在当前标签页的 sessionStorage 中。']));
      return;
    }
    var params = new URLSearchParams(location.search);
    var project = params.get('project') || '';
    var task = params.get('task') || '';
    api('/api/session').then(function (data) {
      state.session = data;
      state.project = project || (data.projects.length > 0 ? data.projects[0].id : '');
      state.task = task;
      if (!state.project) { render(); return; }
      loadTasks(state.project, function () {
        syncUrl();
        render();
      });
    }).catch(function (error) {
      clear();
      app.appendChild(el('p', { class: 'notice error' }, [error.message]));
    });
  }

  boot();
})();
`