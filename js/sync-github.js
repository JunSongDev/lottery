/* ============================================================
 * sync-github.js — 推荐记录云端同步（GitHub 仓库 data/records.json）
 * 全局命名空间：window.LRSync
 * 依赖：LR（js/records.js，本地留档与去重口径）
 *
 * 设计（纯 GitHub 静态站，无需额外后端）：
 *   · 读：GitHub Contents API（公开仓库免 token，返回带 CORS 头，
 *     不像 jsDelivr 有 12 小时边缘缓存，页面打开总能读到最新存档）；
 *   · 写：同一 API 的 PUT，需要用户自己的 GitHub Personal Access Token
 *     （只需这一个仓库的 Contents 读写权限）。token 只存本机 localStorage，
 *     绝不写进仓库或 HTML —— 别人没有 token 就写不了，记录文件本身因仓库
 *     公开而可读；
 *   · 去重：统一走 LR.merge / sigOf —— 推荐日期 recDate + 号码内容，
 *     本地与云端双向合并都按同一口径，上传本地历史记录不会重复。
 *
 * 时机：
 *   · 页面打开：自动 pull（静默、尽力而为），把云端有而本地没有的补进来；
 *   · 点"一键同步"：pull + push 双向合并后写回仓库，用于上传本地旧记录；
 *   · 已配 token 时新增推荐：静默 push，保持云端与本地一致。
 * ============================================================ */
(function (root) {
  'use strict';

  var REPO = 'JunSongDev/lottery';
  var BRANCH = 'master';
  var PATH = 'data/records.json';
  var API = 'https://api.github.com/repos/' + REPO + '/contents/' + PATH;
  var TOKEN_KEY = 'lotto-gh-token';    // 仅存本机浏览器，不进仓库
  var TIMEOUT = 12000;

  function token() {
    try { return (root.localStorage && root.localStorage.getItem(TOKEN_KEY) || '').trim(); }
    catch (e) { return ''; }
  }
  function setToken(v) {
    v = String(v == null ? '' : v).trim();
    try {
      if (v) root.localStorage.setItem(TOKEN_KEY, v);
      else root.localStorage.removeItem(TOKEN_KEY);
      return true;
    } catch (e) { return false; }
  }
  function hasToken() { return !!token(); }

  // UTF-8 字符串 <-> base64（记录含中文，不能直接 btoa 原始串）
  function toBase64(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return root.btoa(bin);
  }
  function fromBase64(b64) {
    var bin = root.atob(String(b64 || '').replace(/\s+/g, ''));
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function request(url, opts) {
    return new Promise(function (resolve, reject) {
      if (!root.fetch) { reject(new Error('当前浏览器不支持 fetch')); return; }
      var ctrl = root.AbortController ? new root.AbortController() : null;
      var timer = setTimeout(function () {
        if (ctrl) ctrl.abort();
        reject(new Error('请求超时'));
      }, TIMEOUT);
      var o = {
        method: (opts && opts.method) || 'GET',
        credentials: 'omit',
        cache: 'no-store',
        headers: {
          'Accept': 'application/vnd.github+json',
          'Content-Type': 'application/json'
        },
        signal: ctrl ? ctrl.signal : undefined
      };
      if (opts && opts.token) o.headers.Authorization = 'Bearer ' + opts.token;
      if (opts && opts.body) o.body = opts.body;
      root.fetch(url, o).then(function (res) {
        clearTimeout(timer);
        return res.text().then(function (txt) {
          var json = null;
          try { json = JSON.parse(txt); } catch (e) { /* 非 JSON 响应 */ }
          if (res.status === 404) return resolve({ status: 404, json: json });
          if (!res.ok) {
            var msg = (json && json.message) || ('HTTP ' + res.status);
            var err = new Error(msg);
            err.status = res.status;
            if (res.status === 401 || res.status === 403) err.auth = true;
            reject(err);
            return;
          }
          resolve({ status: res.status, json: json });
        });
      }, function (e) {
        clearTimeout(timer);
        reject(new Error((e && e.message) || '网络错误'));
      });
    });
  }

  // 读取云端存档：{ items, sha }；文件不存在时 items 为空、sha 为 null
  function readRemote(tok) {
    return request(API, { token: tok }).then(function (res) {
      if (res.status === 404 || !res.json || !res.json.content) {
        return { items: [], sha: null };
      }
      var doc = null;
      try { doc = JSON.parse(fromBase64(res.json.content)); } catch (e) { doc = null; }
      return {
        items: (doc && Array.isArray(doc.items)) ? doc.items : [],
        sha: res.json.sha || null
      };
    });
  }

  // 页面打开时静默拉取：把云端独有记录合并进本地
  function pull() {
    return readRemote(token()).then(function (r) {
      var added = root.LR.merge(r.items);
      return { ok: true, added: added, remote: r.items.length };
    }, function (err) {
      return { ok: false, error: (err && err.message) || '拉取失败' };
    });
  }

  // 一键同步 / 自动推送：先合并云端到本地，再把并集写回仓库
  function push(tok) {
    tok = tok || token();
    if (!tok) return Promise.reject(new Error('未配置 GitHub Token'));
    return readRemote(tok).then(function (r) {
      // 双向去重合并：云端独有补进本地（LR.merge），本地全量即并集
      root.LR.merge(r.items);
      var items = root.LR.list();
      var payload = JSON.stringify({ v: root.LR.VERSION, items: items }, null, 2);
      var body = {
        message: 'chore(records): 同步推荐记录',
        content: toBase64(payload),
        branch: BRANCH
      };
      if (r.sha) body.sha = r.sha;   // 已存在文件必须带 sha，否则 GitHub 拒绝覆盖
      return request(API, {
        method: 'PUT',
        token: tok,
        body: JSON.stringify(body)
      }).then(function () {
        return {
          ok: true,
          total: items.length,
          written: items.length
        };
      });
    });
  }

  root.LRSync = {
    token: token,
    setToken: setToken,
    hasToken: hasToken,
    pull: pull,
    push: push,
    API: API
  };
})(window);
