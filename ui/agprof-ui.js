/* agprof 页面脚本：把「切换账号」区块挂进 Antigravity 的 设置 → 账户 页。
   agprof-ui/7：数据源 GET /accounts（令牌快照 + 当前账号），切号 = 把目标账号的令牌写进
   keyring 再重启应用，不再按 HOME 隔离。保存当前账号走 POST /save。
   由 inject.js 通过 CDP 注入，配置从 window.__AGPROF__ 读。
   契约：README.md §4 / §5 */
(function () {
  'use strict';
  var VER = 'agprof-ui/9';
  var ID = 'agprof-switch';
  if (window.__AGPROF_UI__ && window.__AGPROF_UI__.ver === VER) { try { window.__AGPROF_UI__.remount(); } catch (e) {} return; }

  var CFG = window.__AGPROF__ || {};
  var ERR_TEXT = {
    no_token: '无可用令牌（目标账号没有保存的快照）',
    already_current: '已经是当前账号',
    missing_email: '缺少目标账号',
    quit_timeout: '当前实例退出超时，没有写入令牌',
    store_failed: '写入系统凭据失败',
    launch_failed: '重启 Antigravity 失败',
    switch_in_progress: '已有切换正在进行',
    no_current_token: '读不到当前账号的令牌',
    write_failed: '保存令牌失败'
  };
  var FOOT = '切换会写入目标账号的令牌并重启 Antigravity；当前窗口会关闭。';

  var state = {
    accounts: null, current: null, error: null, loading: false,
    busy: false, confirm: null, message: null, saving: false
  };

  // 配置在页面里可能被注入器后续覆盖（daemon 端口在注入时未必已就绪），每次用都现读。
  function cfg() { return window.__AGPROF__ || CFG || {}; }

  function errText(code) { return ERR_TEXT[code] || String(code || '切换失败'); }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  // 账户页锚点：优先用「退出登录 / Sign out」按钮定位账户卡片，再上溯到内容根。
  // 返回 { host, after }：块插在 after 之后（after 为 null 时追加到 host 末尾）。
  function findAnchors() {
    var btns = document.querySelectorAll('button');
    for (var i = 0; i < btns.length; i++) {
      var t = (btns[i].textContent || '').trim().toLowerCase();
      if (t.indexOf('退出登录') < 0 && t.indexOf('sign out') < 0) continue;
      var card = btns[i].closest ? btns[i].closest('.agy-card') : null;
      var sec = card && card.parentElement;
      var host = sec && sec.parentElement;
      if (host && host.contains(sec)) return { host: host, after: sec };
    }
    var h2s = document.querySelectorAll('h2');
    for (var j = 0; j < h2s.length; j++) {
      var h2t = (h2s[j].textContent || '').trim().toLowerCase();
      if (h2t.indexOf('account') < 0 && h2t.indexOf('账户') < 0) continue;
      var p1 = h2s[j].parentElement, p2 = p1 && p1.parentElement, p3 = p2 && p2.parentElement;
      if (p3) return { host: p3, after: null };
    }
    return null;
  }

  function fallbackHost() {
    var h = document.getElementById('agprof-fallback-host');
    if (!h) {
      h = el('div', null);
      h.id = 'agprof-fallback-host';
      h.style.display = 'none';
      (document.body || document.documentElement).appendChild(h);
    }
    return h;
  }

  function row(label, value) {
    var r = el('div', 'py-2 px-3 w-full bg-transparent flex justify-between gap-4 items-center');
    var left = el('div', 'flex-1 flex flex-col gap-0.5');
    left.appendChild(el('div', 'flex items-center gap-1.5'));
    left.firstChild.appendChild(el('span', null, label));
    if (value) left.appendChild(el('span', 'text-sm text-muted-foreground', value));
    r.appendChild(left);
    return r;
  }

  function fmtTime(ms) {
    try {
      var d = new Date(ms);
      var p = function (n) { return (n < 10 ? '0' : '') + n; };
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    } catch (e) { return String(ms); }
  }

  function fmtExpiry(s) {
    if (!s) return '';
    var d = new Date(s);
    if (isNaN(d.getTime())) return String(s).replace('T', ' ').slice(0, 16);
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function api(path, opts) {
    var C = cfg();
    var url = (C.daemonUrl || '') + path + '?token=' + encodeURIComponent(C.token || '');
    var init = opts || { cache: 'no-store' };
    return fetch(url, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (b) {
        return { status: r.status, ok: r.ok, body: b || {} };
      });
    });
  }

  function footer(card) {
    var foot = el('div', 'py-2 px-3 w-full');
    foot.appendChild(el('span', 'text-xs text-muted-foreground', FOOT));
    card.appendChild(foot);
  }

  function build() {
    var section = el('div', 'space-y-2');
    section.id = ID;

    var head = el('div', 'flex flex-col gap-1');
    var headRow = el('div', 'flex items-center justify-between');
    var titleWrap = el('div', 'flex items-center gap-1.5');
    titleWrap.appendChild(el('h3', 'm-0 font-medium', '切换账号'));
    headRow.appendChild(titleWrap);
    var save = el('button', 'px-2 py-1 rounded border border-border bg-transparent text-sm cursor-pointer shrink-0',
      state.saving ? '保存中…' : '保存当前账号令牌');
    save.id = 'agprof-save';
    save.title = '把当前登录账号的令牌存成快照，以后才能切回它';
    if (state.saving || state.busy) {
      save.disabled = true;
      save.style.opacity = '0.5';
      save.style.cursor = 'default';
    } else {
      save.onclick = function () { doSave(); };
    }
    headRow.appendChild(save);
    head.appendChild(headRow);
    section.appendChild(head);

    var card = el('div', 'agy-card bg-transparent rounded-xl border border-border overflow-hidden divide-y divide-border');
    section.appendChild(card);

    if (state.message) card.appendChild(row(state.message, ''));

    if (state.busy) {
      card.appendChild(row('正在切换…', state.message || '应用会退出，写入目标账号令牌后重启'));
      footer(card);
      return section;
    }
    if (state.confirm) {
      card.appendChild(row('确认切换到 ' + state.confirm, '应用会退出并重启进入目标账号；未保存的对话请先收尾'));
      var bar = el('div', 'py-2 px-3 w-full flex justify-end gap-2');
      var cancel = el('button', 'px-2 py-1 rounded border border-border bg-transparent text-sm cursor-pointer', '取消');
      cancel.onclick = function () { state.confirm = null; render(); };
      var go = el('button', 'px-2 py-1 rounded border border-border bg-muted text-sm cursor-pointer', '确认切换');
      go.id = 'agprof-confirm';
      go.onclick = function () { doSwitch(state.confirm); };
      bar.appendChild(cancel); bar.appendChild(go);
      card.appendChild(bar);
      footer(card);
      return section;
    }
    if (state.error) {
      card.appendChild(row('切换服务不可用', state.error));
      var bar2 = el('div', 'py-2 px-3 w-full flex justify-end');
      var retry = el('button', 'px-2 py-1 rounded border border-border bg-transparent text-sm cursor-pointer', '重试');
      retry.onclick = function () { state.error = null; load(); };
      bar2.appendChild(retry);
      card.appendChild(bar2);
      footer(card);
      return section;
    }
    if (!state.accounts) {
      card.appendChild(row('正在读取账号…', ''));
      footer(card);
      return section;
    }
    if (!state.accounts.length) {
      card.appendChild(row('还没有保存过账号令牌', '先登录目标账号，再点右上角「保存当前账号令牌」'));
      footer(card);
      return section;
    }
    state.accounts.forEach(function (a) {
      var r = el('div', 'py-2 px-3 w-full bg-transparent flex justify-between gap-4 items-center');
      var left = el('div', 'flex-1 flex flex-col gap-0.5');
      left.appendChild(el('div', null, a.email));
      var meta = [];

      if (a.savedAt) meta.push('保存于 ' + fmtTime(a.savedAt));
      if (a.size) meta.push(a.size + ' B');
      if (meta.length) left.appendChild(el('span', 'text-sm text-muted-foreground', meta.join(' · ')));
      r.appendChild(left);
      if (a.current) {
        var badge = el('span', 'px-2 py-1 rounded border border-border text-sm shrink-0', '当前');
        badge.setAttribute('data-agprof-badge', 'current');
        r.appendChild(badge);
      } else {
        var btn = el('button', 'px-2 py-1 rounded border border-border bg-transparent text-sm cursor-pointer shrink-0', '切换');
        btn.setAttribute('data-agprof-email', a.email);
        btn.onclick = function () { state.confirm = a.email; state.message = null; state.error = null; render(); };
        r.appendChild(btn);
      }
      card.appendChild(r);
    });
    footer(card);
    return section;
  }

  function render() {
    var next = build();
    var cur = document.getElementById(ID);
    if (cur) cur.remove();
    var a = findAnchors();
    if (a && a.after && a.after.parentElement) {
      a.after.parentElement.insertBefore(next, a.after);
      var stale = document.getElementById('agprof-fallback-host');
      if (stale) stale.remove();
      return;
    }
    var host = a ? a.host : fallbackHost();
    host.appendChild(next);
  }

  function load() {
    state.loading = true; state.error = null;
    render();
    api('/accounts').then(function (res) {
      if (!res.ok || !res.body || res.body.ok === false) throw new Error('HTTP ' + res.status);
      state.accounts = res.body.accounts || [];
      state.current = res.body.current || null;
      state.loading = false;
      render();
    }).catch(function (e) {
      state.error = String((e && e.message) || e);
      state.loading = false;
      render();
    });
  }

  function doSave() {
    state.saving = true; state.message = null; state.error = null;
    render();
    api('/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(function (res) {
        if (!res.ok || !res.body || res.body.ok !== true) throw new Error(errText(res.body && res.body.error || ('HTTP ' + res.status)));
        state.saving = false;
        state.message = '已保存 ' + res.body.email + '（' + res.body.size + ' B）';
        render();
        load();
      })
      .catch(function (e) {
        state.saving = false;
        state.error = String((e && e.message) || e);
        render();
      });
  }

  function doSwitch(email) {
    state.busy = true; state.confirm = null; state.message = '正在停止当前实例…'; state.error = null;
    render();
    api('/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email })
    }).then(function (res) {
      if (!res.ok || !res.body || res.body.ok !== true) throw new Error(errText(res.body && res.body.error || ('HTTP ' + res.status)));
      state.message = '已写入 ' + email + ' 的令牌，正在重启 Antigravity…';
      render();
    }).catch(function (e) {
      state.busy = false;
      state.error = String((e && e.message) || e);
      render();
    });
  }

  function remount() {
    var cur = document.getElementById(ID);
    if (!cur) { render(); return; }
    var a = findAnchors();
    if (!a) return;
    var parent = a.after ? a.after.parentElement : a.host;
    if (!parent) return;
    if (cur.parentElement !== parent) { a.after ? parent.insertBefore(cur, a.after) : a.host.appendChild(cur); return; }
    if (a.after && cur.nextElementSibling !== a.after) { parent.insertBefore(cur, a.after); }
  }

  window.__AGPROF_UI__ = { ver: VER, remount: remount, render: render, load: load, state: state };

  // 首次挂载 + 观察 React 重渲染（账户页是懒挂载的，弹层关闭时节点会被移除）
  render();
  load();
  var pending = null;
  var mo = new MutationObserver(function () {
    if (pending) return;
    pending = setTimeout(function () {
      pending = null;
      try { remount(); } catch (e) {}
      if (!state.accounts && !state.loading && !state.error) load();
    }, 120);
  });
  mo.observe(document.documentElement, { childList: true, subtree: true });
  setInterval(function () { try { remount(); } catch (e) {} }, 2000);
})();

