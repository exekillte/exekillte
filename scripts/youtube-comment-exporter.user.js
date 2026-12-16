// ==UserScript==
// @name         YouTube 评论生态导出（Muse 工作流配套）
// @namespace    muse.ecology-capture
// @version      0.9.2
// @description  在 YouTube 视频页一键全量导出评论生态为 JSON（统一 schema ecology-capture/v1）：InnerTube continuation 分页抓全部一级评论 + 每楼全部回复 + 字幕轨转录 + 视频元信息，含覆盖对账与结构诊断。页面上下文同源请求，无配额。SPA 切视频自动取消并重置。
// @match        https://www.youtube.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  'use strict';

  // 单例清理：移除旧版本面板
  document.querySelectorAll('[data-ecology-exporter]').forEach((el) => el.remove());
  const oldPanel = document.getElementById('ecology-exporter-panel');
  if (oldPanel) oldPanel.remove();

  // ---------- 工具 ----------
  let retryCount = 0;
  let stopFlag = false;
  const inflight = new Set();
  function abortAll() {
    stopFlag = true;
    inflight.forEach((c) => { try { c.abort(); } catch (_) {} });
    inflight.clear();
  }
  async function fetchJSON(url, body) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (stopFlag) throw new Error('stopped');
      const ctrl = new AbortController();
      inflight.add(ctrl);
      try {
        const timer = setTimeout(() => ctrl.abort(), 8000);
        const r = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        if (r.status === 429 || r.status === 403) throw new Error('rate-limit ' + r.status);
        const j = await r.json();
        if (j && j.error) throw new Error('api-error ' + (j.error.code || '') + ' ' + (j.error.message || ''));
        return j;
      } catch (e) {
        if (stopFlag) throw new Error('stopped');
        retryCount++;
        if (attempt === 2) throw new Error('请求持续失败：' + e.message);
        await new Promise((res) => setTimeout(res, 600 * 2 ** attempt + Math.random() * 300));
      } finally {
        inflight.delete(ctrl);
      }
    }
  }

  async function fetchText(url) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 10000);
        const r = await fetch(url, { credentials: 'include', signal: ctrl.signal });
        clearTimeout(timer);
        if (!r.ok) throw new Error('http ' + r.status);
        return await r.text();
      } catch (e) {
        retryCount++;
        if (attempt === 2) throw e;
        await new Promise((res) => setTimeout(res, 600 * 2 ** attempt));
      }
    }
  }

  async function pool(items, conc, fn, shouldStop) {
    let idx = 0;
    const workers = Array.from({ length: Math.min(conc, items.length) }, async () => {
      while (idx < items.length) {
        if (stopFlag || (shouldStop && shouldStop())) return;
        const i = idx++;
        try { await fn(items[i], i); } catch (_) { /* 单项失败不拖死整个池 */ }
      }
    });
    await Promise.all(workers);
  }

  function find(o, pred) {
    if (!o || typeof o !== 'object') return null;
    if (pred(o)) return o;
    for (const k in o) {
      const r = find(o[k], pred);
      if (r) return r;
    }
    return null;
  }

  function parseCount(text) {
    if (text == null) return null;
    if (typeof text === 'number') return text;
    const s = String(text).replace(/,/g, '').trim();
    const m = s.match(/([\d.]+)\s*([KMB万亿億])?/i);
    if (!m) return null;
    let n = parseFloat(m[1]);
    const unit = (m[2] || '').toUpperCase();
    if (unit === 'K') n *= 1e3;
    else if (unit === 'M') n *= 1e6;
    else if (unit === 'B') n *= 1e9;
    else if (unit === '万') n *= 1e4;
    else if (unit === '亿' || unit === '億') n *= 1e8;
    return Math.round(n);
  }

  const runsText = (t) => {
    if (!t) return '';
    if (typeof t === 'string') return t;
    if (t.simpleText) return t.simpleText;
    if (Array.isArray(t.runs)) return t.runs.map((r) => r.text || (r.attachmentRun ? '[附件]' : '')).join('');
    if (t.content) return t.content;
    return '';
  };

  // ---------- 页面上下文 ----------
  const currentVideoId = () => new URLSearchParams(location.search).get('v');
  const isWatch = () => location.pathname === '/watch' && !!currentVideoId();
  let runGen = 0;

  function getContext() {
    const cfg = window.ytcfg;
    const key = cfg && cfg.get('INNERTUBE_API_KEY');
    let ctx = cfg && cfg.get('INNERTUBE_CONTEXT');
    if (!ctx) {
      ctx = {
        client: {
          clientName: 'WEB',
          clientVersion: (cfg && cfg.get('INNERTUBE_CLIENT_VERSION')) || '2.20250101.00.00',
          hl: document.documentElement.lang || 'en',
        },
      };
    }
    return { key, ctx };
  }

  // 视频元信息：从 fresh next 响应提取（不信 SPA 残留的 ytInitialData）
  function extractMeta(resp) {
    if (!resp) return null;
    const primary = find(resp, (o) => o.videoPrimaryInfoRenderer);
    const secondary = find(resp, (o) => o.videoSecondaryInfoRenderer);
    const p = primary && primary.videoPrimaryInfoRenderer;
    const s = secondary && secondary.videoSecondaryInfoRenderer;
    if (!p && !s) return null;
    const owner = s && s.owner && s.owner.videoOwnerRenderer;
    return {
      title: p ? runsText(p.title) : null,
      author: owner ? runsText(owner.title) : null,
      author_id: owner && owner.navigationEndpoint && owner.navigationEndpoint.browseEndpoint
        ? owner.navigationEndpoint.browseEndpoint.browseId : null,
      view_count: p && p.viewCount && p.viewCount.videoViewCountRenderer
        ? parseCount(runsText(p.viewCount.videoViewCountRenderer.viewCount)) : null,
      published_at: p ? runsText(p.dateText) : null,
    };
  }

  // 评论区 token：优先用当前 videoId 现取（SPA 后 ytInitialData 是旧视频的，B 站串话教训），
  // ytInitialData 仅作兜底且必须核对其中 videoId 与 URL 一致。
  function tokenFromData(data) {
    const sec = find(data, (o) => o.itemSectionRenderer && o.itemSectionRenderer.targetId === 'comments-section');
    const cir = sec && find(sec, (o) => o.continuationItemRenderer);
    return cir ? cir.continuationItemRenderer.continuationEndpoint.continuationCommand.token : null;
  }

  async function commentsSectionToken(post, videoId, diag) {
    // 1) fresh next，最多 3 次（页面刚刷新/网络抖动时单次易失败）
    for (let i = 0; i < 3; i++) {
      try {
        const resp = await post({ videoId });
        if (!diag.meta) diag.meta = extractMeta(resp);
        const tok = tokenFromData(resp);
        if (tok) { diag.tokenSource = 'fresh-next'; return tok; }
        diag.freshTokenMiss = true;
      } catch (e) {
        diag.freshTokenError = e.message;
      }
      await new Promise((res) => setTimeout(res, 1000));
    }
    // 2) ytInitialData 兜底：用权威字段核对视频一致性（currentVideoEndpoint / playerResponse），
    //    不再用「第一个 11 位 videoId」（相关视频 id 会误判为过期数据）
    const data = window.ytInitialData;
    if (data) {
      const authVid =
        (data.currentVideoEndpoint && data.currentVideoEndpoint.watchEndpoint && data.currentVideoEndpoint.watchEndpoint.videoId) ||
        (window.ytInitialPlayerResponse && window.ytInitialPlayerResponse.videoDetails && window.ytInitialPlayerResponse.videoDetails.videoId) ||
        null;
      if (!authVid || authVid === videoId) {
        if (!diag.meta) diag.meta = extractMeta(data);
        const tok = tokenFromData(data);
        if (tok) { diag.tokenSource = 'ytInitialData'; return tok; }
      } else {
        diag.staleInitialData = authVid;
      }
    }
    // 3) 终极兜底：同源拉 watch 页 HTML，解析其中的 ytInitialData
    try {
      const html = await fetchText(`https://www.youtube.com/watch?v=${videoId}`);
      const m = html.match(/var ytInitialData = (\{.*?\});<\/script>/s) || html.match(/ytInitialData\s*=\s*(\{.*?\});/s);
      if (m) {
        const parsed = JSON.parse(m[1]);
        if (!diag.meta) diag.meta = extractMeta(parsed);
        const tok = tokenFromData(parsed);
        if (tok) { diag.tokenSource = 'watch-html'; return tok; }
      }
      diag.htmlTokenMiss = true;
    } catch (e) {
      diag.htmlTokenError = e.message;
    }
    return null;
  }

  // ---------- 字幕 ----------
  function pickCaptionTrack(tracks) {
    if (!tracks || !tracks.length) return null;
    const score = (t) => {
      let sc = 0;
      if (t.kind !== 'asr') sc += 4;
      const lang = (t.languageCode || '').toLowerCase();
      if (lang.startsWith('zh')) sc += 3;
      else if (lang.startsWith('en')) sc += 2;
      const name = runsText(t.name);
      if (/中文|汉语|漢語/.test(name)) sc += 2;
      return sc;
    };
    return [...tracks].sort((a, b) => score(b) - score(a))[0];
  }

  function parseJson3Captions(text) {
    let j;
    try { j = JSON.parse(text); } catch (e) { return null; }
    if (!j || !Array.isArray(j.events)) return null;
    const segs = [];
    for (const ev of j.events) {
      if (!ev.segs) continue;
      const t = ev.segs.map((s) => s.utf8 || '').join('').replace(/\n/g, ' ').trim();
      if (!t) continue;
      segs.push({
        start: Math.round((ev.tStartMs || 0)) / 1000,
        dur: Math.round((ev.dDurationMs || 0)) / 1000,
        text: t,
      });
    }
    return segs.length ? segs : null;
  }

  function parseSrv3Captions(text) {
    if (!text || text.indexOf('<p') === -1) return null;
    const segs = [];
    const re = /<p\s+t="(\d+)"\s+d="(\d+)"[^>]*>([\s\S]*?)<\/p>/g;
    let m;
    const unesc = (s) => s.replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
    while ((m = re.exec(text))) {
      const t = unesc(m[3]).replace(/\n/g, ' ').trim();
      if (!t) continue;
      segs.push({ start: Number(m[1]) / 1000, dur: Number(m[2]) / 1000, text: t });
    }
    return segs.length ? segs : null;
  }

  async function fetchSubtitles(key, ctx, videoId, diag) {
    let tracks = null;
    let duration = null;
    try {
      const player = await fetchJSON(
        `https://www.youtube.com/youtubei/v1/player?key=${key}&prettyPrint=false`,
        { context: ctx, videoId }
      );
      const cap = player && player.captions && player.captions.playerCaptionsTracklistRenderer;
      tracks = cap && cap.captionTracks;
      if (player && player.videoDetails) duration = parseCount(player.videoDetails.lengthSeconds);
      diag.captionSource = 'player-endpoint';
    } catch (e) {
      diag.captionPlayerError = e.message;
    }
    if (!tracks || !tracks.length) {
      const pr = window.ytInitialPlayerResponse;
      if (pr && pr.videoDetails && pr.videoDetails.videoId === videoId) {
        const cap = pr.captions && pr.captions.playerCaptionsTracklistRenderer;
        tracks = cap && cap.captionTracks;
        duration = parseCount(pr.videoDetails.lengthSeconds);
        diag.captionSource = 'ytInitialPlayerResponse';
      }
    }
    if (!tracks || !tracks.length) return { subtitles: null, duration, error: '无字幕轨（或 player 响应未返回字幕列表）' };
    const track = pickCaptionTrack(tracks);
    const available = tracks.map((t) => ({
      language: t.languageCode, kind: t.kind || 'manual', name: runsText(t.name),
    }));
    const base = track.baseUrl;
    const withFmt = (fmt) => base + (base.includes('?') ? '&' : '?') + 'fmt=' + fmt;
    let segments = null;
    try { segments = parseJson3Captions(await fetchText(withFmt('json3'))); } catch (e) { diag.captionJson3Error = e.message; }
    if (!segments) {
      try { segments = parseSrv3Captions(await fetchText(withFmt('srv3'))); } catch (e) { diag.captionSrv3Error = e.message; }
    }
    if (!segments) return { subtitles: null, duration, error: '字幕轨存在但内容拉取失败', available };
    return {
      duration,
      subtitles: {
        track: { language: track.languageCode, kind: track.kind || 'manual', name: runsText(track.name) },
        tracks_available: available,
        segments,
        plain_text: segments.map((s) => s.text).join('\n'),
      },
    };
  }

  // ---------- 响应解析（双格式：commentRenderer 与 commentViewModel 实体层） ----------
  function entityMap(resp, diag) {
    const map = new Map();
    const muts = resp && resp.frameworkUpdates && resp.frameworkUpdates.entityBatchUpdate
      ? resp.frameworkUpdates.entityBatchUpdate.mutations || []
      : [];
    for (const m of muts) {
      const p = m.payload && m.payload.commentEntityPayload;
      if (p) {
        if (p.key) map.set(p.key, p);
        if (m.entityKey) map.set(m.entityKey, p);
        if (!diag.entitySampleKeys) diag.entitySampleKeys = Object.keys(p);
        if (!diag.entityPropsKeys && p.properties) diag.entityPropsKeys = Object.keys(p.properties);
        if (!diag.entityToolbarKeys && p.toolbar) diag.entityToolbarKeys = Object.keys(p.toolbar);
        if (!diag.entityAuthorKeys && p.author) diag.entityAuthorKeys = Object.keys(p.author);
        if (!diag.entitySample) diag.entitySample = JSON.stringify(p).slice(0, 1500);
      } else if (m.payload && !diag.mutationPayloadTypes) {
        diag.mutationPayloadTypes = Object.keys(m.payload);
      }
      const tb = m.payload && m.payload.engagementToolbarStateEntityPayload;
      if (tb) {
        if (!map._toolbar) map._toolbar = new Map();
        if (tb.key) map._toolbar.set(tb.key, tb);
        if (m.entityKey) map._toolbar.set(m.entityKey, tb);
      }
    }
    return map;
  }

  function mentionFromRuns(runs) {
    for (const r of runs || []) {
      const bid = r.navigationEndpoint && r.navigationEndpoint.browseEndpoint && r.navigationEndpoint.browseEndpoint.browseId;
      if (bid && (r.text || '').startsWith('@')) return { channel: bid, name: r.text };
    }
    return null;
  }

  // 实体层 @mention：content.commandRuns 带 startIndex/length 与 browseEndpoint。
  // browseId 的嵌套路径有多种变体（onTap.innertubeCommand / command / 直接 browseEndpoint），
  // 在单个 commandRun 内深搜 browseEndpoint，不写死路径（0.6.0）
  function mentionFromCommandRuns(content) {
    const text = (content && content.content) || '';
    for (const cr of (content && content.commandRuns) || []) {
      const be = find(cr, (o) => o.browseEndpoint && o.browseEndpoint.browseId);
      const bid = be ? be.browseEndpoint.browseId : null;
      if (!bid) continue;
      const slice = text.slice(cr.startIndex || 0, (cr.startIndex || 0) + (cr.length || 0));
      if (slice.startsWith('@')) return { channel: bid, name: slice };
    }
    return null;
  }

  // like 解析：空文本=0 赞（写 0），非空解析失败=null 并计数，两者不混同（0.6.0）
  let likeEmptyZero = 0;
  let likeParseFail = 0;
  function parseLike(raw) {
    if (raw == null || String(raw).trim() === '') { likeEmptyZero++; return 0; } // likeCountNotliked=' ' 即 0 赞（云端实测）
    const n = parseCount(raw);
    if (n == null) { likeParseFail++; return null; }
    return n;
  }

  // published_at 拆出「（修改过）」后缀为 is_edited（0.6.0）
  function splitEdited(text) {
    const s = String(text || '');
    const m = s.match(/^(.*?)[\s]*[（(](修改过|edited)[）)]\s*$/i);
    if (m) return { published_at: m[1].trim(), is_edited: true };
    return { published_at: s, is_edited: false };
  }

  function parseCommentRenderer(cr) {
    const runs = (cr.contentText && cr.contentText.runs) || [];
    const mention = mentionFromRuns(runs);
    const ed = splitEdited(runsText(cr.publishedTimeText));
    return {
      id: cr.commentId,
      author: runsText(cr.authorText),
      author_id: cr.authorEndpoint && cr.authorEndpoint.browseEndpoint ? cr.authorEndpoint.browseEndpoint.browseId : null,
      text: runsText(cr.contentText),
      like: parseLike(runsText(cr.voteCount) || runsText(cr.likeCount)),
      published_at: ed.published_at,
      is_edited: ed.is_edited,
      is_pinned: !!cr.pinnedCommentBadge,
      is_hearted: !!cr.creatorHeart,
      reply_count: parseCount(cr.replyCount),
      mention_channel: mention ? mention.channel : null,
      mention_name: mention ? mention.name : null,
    };
  }

  function parseEntity(p) {
    const props = p.properties || {};
    const author = p.author || {};
    const toolbar = p.toolbar || {};
    const content = props.content || {};
    const text = content.content || runsText(content) || '';
    const mention = mentionFromCommandRuns(content);
    const m = text.match(/^@([\w.\-]{2,60})/);
    const ed = splitEdited(props.publishedTime || runsText(props.publishedTimeText) || '');
    const hearted = false; // 红心由 toolbar 状态实体 heartState 判定（parseThread 注入）；toolbar 含 heartActiveTooltip 等键名不可作判据
    return {
      id: props.commentId || p.key || null,
      author: author.displayName || runsText(author.authorText) || '',
      author_id: author.channelId || author.id || null,
      text: text || (content.attachmentRuns && content.attachmentRuns.length ? '[附件]' : ''),
      like: parseLike(toolbar.likeCountNotliked != null ? toolbar.likeCountNotliked
        : toolbar.likeCountLiked != null ? toolbar.likeCountLiked : toolbar.likeCount),
      published_at: ed.published_at,
      is_edited: ed.is_edited,
      is_pinned: !!(props.pinnedText || p.pinnedText),
      is_hearted: hearted,
      reply_count: parseCount(toolbar.replyCount != null ? toolbar.replyCount : props.replyCount),
      reply_level: props.replyLevel != null ? props.replyLevel : null,
      mention_channel: mention ? mention.channel : null,
      mention_name: mention ? mention.name : (m ? '@' + m[1] : null),
    };
  }

  function parseThread(thread, entities, diag) {
    let comment = null;
    const c = thread.comment || {};
    if (c.commentRenderer) {
      comment = parseCommentRenderer(c.commentRenderer);
    } else if (thread.commentViewModel && thread.commentViewModel.commentViewModel) {
      const vm = thread.commentViewModel.commentViewModel;
      const ent = entities.get(vm.commentKey);
      if (ent) comment = parseEntity(ent);
      else { diag.parseFailures++; return null; }
      if (vm.toolbar && vm.toolbar.replyCount != null) comment.reply_count = parseCount(vm.toolbar.replyCount);
      if (vm.pinnedText) comment.is_pinned = true;
      const tstate = entities._toolbar && entities._toolbar.get(vm.toolbarStateKey || vm.commentKey);
      if (tstate) comment.is_hearted = tstate.heartState === 'TOOLBAR_HEART_STATE_HEARTED';
    } else if (c.commentViewModel) {
      const ent = entities.get(c.commentViewModel.commentKey);
      if (ent) comment = parseEntity(ent);
      else { diag.parseFailures++; return null; }
    }
    if (!comment || !comment.id) { diag.parseFailures++; return null; }
    if (!diag.threadSampleKeys) diag.threadSampleKeys = Object.keys(thread);
    // 0.7.0 云端对齐：commentRepliesRenderer.subThreads 内嵌着已展开的子楼
    // （commentThreadRenderer 列表 + continuation），必须递归展开（yt-dlp 同款做法），
    // 只取 continuation token 会丢深层回复（用户实测 17,692 vs 云端 18,074 的差额主因）
    const repliesTokens = [];
    const embedded = [];
    const rr = thread.replies && thread.replies.commentRepliesRenderer;
    if (rr) {
      for (const st of rr.subThreads || []) {
        if (st.commentThreadRenderer) {
          const sub = parseThread(st.commentThreadRenderer, entities, diag);
          if (sub) embedded.push(sub);
        } else if (st.continuationItemRenderer) {
          const tok = tokenFromCir(st.continuationItemRenderer);
          if (tok) repliesTokens.push(tok);
        }
      }
      if (!repliesTokens.length && !embedded.length) {
        const cir = find(rr, (o) => o.continuationItemRenderer);
        if (cir) { const tok = tokenFromCir(cir.continuationItemRenderer); if (tok) repliesTokens.push(tok); }
      }
    }
    return { comment, repliesTokens, embedded };
  }

  function parseReplyItem(item, entities, diag) {
    if (item.commentRenderer) return parseCommentRenderer(item.commentRenderer);
    if (item.comment && item.comment.commentRenderer) return parseCommentRenderer(item.comment.commentRenderer);
    const vmHolder = item.commentViewModel || (item.comment && item.comment.commentViewModel);
    if (vmHolder) {
      const vm = vmHolder.commentViewModel || vmHolder;
      const ent = entities.get(vm.commentKey);
      if (ent) return parseEntity(ent);
      diag.parseFailures++;
      return null;
    }
    return null;
  }

  // 兜底：continuationItems 解析为 0 时，深搜整个响应里的评论条目
  function deepCollectReplies(resp, entities, diag) {
    const out = [];
    const seen = new Set();
    (function walk(o) {
      if (!o || typeof o !== 'object') return;
      if (o.commentRenderer && o.commentRenderer.commentId && !seen.has(o.commentRenderer.commentId)) {
        seen.add(o.commentRenderer.commentId);
        const c = parseCommentRenderer(o.commentRenderer);
        if (c) out.push(c);
      }
      const vm = o.commentViewModel && o.commentViewModel.commentKey ? o.commentViewModel : null;
      if (vm && !seen.has(vm.commentKey)) {
        seen.add(vm.commentKey);
        const ent = entities.get(vm.commentKey);
        if (ent) { const c = parseEntity(ent); if (c) out.push(c); }
      }
      for (const k in o) walk(o[k]);
    })(resp);
    return out;
  }

  function continuationItems(resp) {
    const eps = (resp && resp.onResponseReceivedEndpoints) || [];
    let items = [];
    for (const ep of eps) {
      const cmd = ep.reloadContinuationItemsCommand || ep.appendContinuationItemsAction;
      if (cmd && cmd.continuationItems) items = items.concat(cmd.continuationItems);
    }
    return items;
  }

  // continuation token 提取：回复响应的 continuationItemRenderer 结构与一级不同
  // （continuationEndpoint 可能缺失，token 藏在 buttonRenderer.command 等处），
  // 故在该节点内深搜 continuationCommand.token，禁止写死路径（0.6.0 根因修复）
  function tokenFromCir(cir) {
    if (!cir) return null;
    const cc = find(cir, (o) => o.continuationCommand && o.continuationCommand.token);
    return cc ? cc.continuationCommand.token : null;
  }

  function nextToken(items, resp, diag) {
    for (let i = items.length - 1; i >= 0; i--) {
      const cir = items[i].continuationItemRenderer;
      if (cir) {
        const tok = tokenFromCir(cir);
        if (tok) { if (diag) diag.tokenVia = 'items'; return tok; }
      }
    }
    // items 里没找到：深搜整个响应（防结构变体导致解析丢失误判为自然结束）
    if (resp) {
      const cir = find(resp, (o) => o.continuationItemRenderer);
      const tok = cir ? tokenFromCir(cir.continuationItemRenderer) : null;
      if (tok) { if (diag) diag.tokenVia = 'deep'; return tok; }
    }
    if (diag) diag.tokenVia = null;
    return null;
  }

  function sortTokenFromHeader(items, wantNewest, diag) {
    const hdr = find(items, (o) => o.commentsHeaderRenderer);
    if (!hdr) return null;
    const h = hdr.commentsHeaderRenderer;
    if (h.countText) diag.reportedCountText = runsText(h.countText);
    const menu = h.sortMenu && h.sortMenu.sortFilterSubMenuRenderer;
    if (!menu || !menu.subMenuItems) return null;
    diag.sortItems = menu.subMenuItems.map((it) => ({ title: runsText(it.title), selected: !!it.selected }));
    const pick = menu.subMenuItems.find((it) => {
      const t = runsText(it.title);
      return wantNewest ? /newest|最新/i.test(t) : /top|热门|最热门/i.test(t);
    }) || menu.subMenuItems[wantNewest ? 1 : 0];
    return pick && pick.serviceEndpoint && pick.serviceEndpoint.continuationCommand
      ? pick.serviceEndpoint.continuationCommand.token
      : null;
  }

  // ---------- 主抓取 ----------
  // ===== 权重预计算（0.8.0，云端 enrich_weights.py 参考实现的 1:1 移植）=====
  // 目的：导出即带权重与生态汇总，喂给 AI 时免去重复统计，直接进入分析。
  function parseAgeDays(s) {
    s = s || '';
    let m = s.match(/(\d+)\s*年/); if (m) return Number(m[1]) * 365;
    m = s.match(/(\d+)\s*个月|(\d+)\s*月/); if (m) return Number(m[1] || m[2]) * 30;
    m = s.match(/(\d+)\s*周/); if (m) return Number(m[1]) * 7;
    m = s.match(/(\d+)\s*天/); if (m) return Number(m[1]);
    if (/小时|分钟|秒/.test(s)) return 0;
    return null;
  }
  function pctRank(sorted, v) {
    if (!sorted.length) return 0;
    let lo = 0, hi = sorted.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] <= v) lo = mid + 1; else hi = mid; }
    return Math.round(1000 * lo / sorted.length) / 10;
  }
  function normLog(x, mx) { return mx > 0 ? Math.round(10000 * Math.log1p(x) / Math.log1p(mx)) / 10000 : 0; }

  function enrichWeights(comments, uploaderId) {
    const all = [];
    for (const t of comments) { all.push(t); for (const r of t.replies) all.push(r); }
    const n = all.length;
    const likesSorted = all.map((c) => c.like || 0).sort((a, b) => a - b);
    const maxLike = likesSorted.length ? likesSorted[likesSorted.length - 1] : 0;
    const authorN = new Map(), authorLikes = new Map(), authorName = new Map();
    for (const c of all) {
      const a = c.author_id || c.author;
      authorN.set(a, (authorN.get(a) || 0) + 1);
      authorLikes.set(a, (authorLikes.get(a) || 0) + (c.like || 0));
      authorName.set(a, c.author);
    }
    const maxAuthorN = Math.max(0, ...authorN.values());
    const handleToId = new Map();
    for (const c of all) if (c.author) handleToId.set(c.author.replace(/^@/, '').toLowerCase(), c.author_id || c.author);
    const mentionIn = new Map();
    for (const c of all) {
      const mn = (c.mention_name || '').replace(/^@/, '').toLowerCase();
      if (mn && handleToId.has(mn)) { const id = handleToId.get(mn); mentionIn.set(id, (mentionIn.get(id) || 0) + 1); }
    }
    const maxMentionIn = Math.max(0, ...mentionIn.values());
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu;
    const baseW = (c) => {
      const like = c.like || 0;
      const age = parseAgeDays(c.published_at);
      const a = c.author_id || c.author;
      const text = c.text || '';
      return {
        like_pct: pctRank(likesSorted, like),
        like_w: normLog(like, maxLike),
        author_n: authorN.get(a) || 0,
        author_likes: authorLikes.get(a) || 0,
        author_w: normLog(authorN.get(a) || 0, maxAuthorN),
        mention_in: mentionIn.get(a) || 0,
        mention_in_w: normLog(mentionIn.get(a) || 0, maxMentionIn),
        age_days: age,
        recency_w: age == null ? null : Math.round(10000 / (1 + age / 365)) / 10000,
        text_len: text.length,
        has_question: text.includes('?') || text.includes('？'),
        has_exclaim: text.includes('!') || text.includes('！'),
        emoji_n: (text.match(emojiRe) || []).length,
      };
    };
    let maxThreadReplies = 0, maxThreadLikes = 0, maxUniqueRepliers = 0;
    const metas = comments.map((t) => {
      const by = new Map(t.replies.map((r) => [r.id, r]));
      const children = new Map();
      for (const r of t.replies) { if (!children.has(r.parent)) children.set(r.parent, []); children.get(r.parent).push(r.id); }
      const depthOf = (r) => { let dep = 2, p = r.parent; const seen = new Set(); while (by.has(p) && !seen.has(p)) { seen.add(p); dep++; p = by.get(p).parent; } return dep; };
      const subtree = (id) => { let cnt = 0, likes = 0; const stack = [...(children.get(id) || [])]; const seen = new Set(); while (stack.length) { const x = stack.pop(); if (seen.has(x) || !by.has(x)) continue; seen.add(x); cnt++; likes += by.get(x).like || 0; stack.push(...(children.get(x) || [])); } return [cnt, likes]; };
      const uniq = new Set(t.replies.map((r) => r.author_id || r.author)).size;
      const tl = (t.like || 0) + t.replies.reduce((s, r) => s + (r.like || 0), 0);
      const maxDepth = t.replies.length ? Math.max(...t.replies.map(depthOf)) : 1;
      maxThreadReplies = Math.max(maxThreadReplies, t.replies.length);
      maxThreadLikes = Math.max(maxThreadLikes, tl);
      maxUniqueRepliers = Math.max(maxUniqueRepliers, uniq);
      return { by, depthOf, subtree, uniq, tl, maxDepth };
    });
    comments.forEach((t, i) => {
      const { depthOf, subtree, uniq, tl, maxDepth } = metas[i];
      const w = baseW(t);
      const rc = t.replies.length;
      w.depth = 1;
      w.thread_replies = rc;
      w.thread_unique_repliers = uniq;
      w.thread_max_depth = maxDepth;
      w.thread_likes = tl;
      w.thread_w = Math.round(10000 * (0.4 * normLog(rc, maxThreadReplies) + 0.3 * normLog(tl, maxThreadLikes) + 0.3 * normLog(uniq, maxUniqueRepliers))) / 10000;
      w.controversy = Math.round(1000 * rc / (1 + (t.like || 0))) / 1000;
      w.score = Math.round(10000 * (0.35 * w.like_w + 0.35 * w.thread_w + 0.15 * w.author_w + 0.15 * (w.recency_w || 0))) / 10000;
      t.weights = w;
      let maxSub = 0;
      for (const r of t.replies) maxSub = Math.max(maxSub, subtree(r.id)[0]);
      for (const r of t.replies) {
        const rw = baseW(r);
        const [subN, subLikes] = subtree(r.id);
        rw.depth = depthOf(r);
        rw.subtree_n = subN;
        rw.subtree_likes = subLikes;
        rw.subtree_w = maxSub ? normLog(subN, maxSub) : 0;
        rw.score = Math.round(10000 * (0.45 * rw.like_w + 0.25 * rw.subtree_w + 0.15 * rw.author_w + 0.15 * (rw.recency_w || 0))) / 10000;
        r.weights = rw;
      }
    });
    // 生态汇总
    const pct = (q) => (n ? likesSorted[Math.min(n - 1, Math.floor(q * n))] : 0);
    const depthDist = {};
    for (const t of comments) { depthDist[1] = (depthDist[1] || 0) + 1; for (const r of t.replies) depthDist[r.weights.depth] = (depthDist[r.weights.depth] || 0) + 1; }
    const threadsSorted = [...comments].sort((a, b) => b.weights.thread_w - a.weights.thread_w);
    const texts = all.map((c) => c.text || '');
    const words = new Map();
    for (const tx of texts) {
      for (const w of tx.toLowerCase().match(/[a-z]{3,}/g) || []) words.set(w, (words.get(w) || 0) + 1);
      for (const seg of tx.match(/[\u4e00-\u9fff]{2,}/g) || []) for (let i = 0; i < seg.length - 1; i++) { const b = seg.slice(i, i + 2); words.set(b, (words.get(b) || 0) + 1); }
    }
    const stop = new Set(['的了','是的','不是','没有','什么','一个','这个','就是','真的','觉得','可以','这样','因为','所以','但是','如果','还是','已经','知道','看到','the','and','you','this','that','with','for','are','was','have','just','like','video','thanks','thank']);
    const kw = [...words.entries()].sort((a, b) => b[1] - a[1]).filter(([w]) => !stop.has(w)).slice(0, 30);
    const langOf = (t) => /[\u3040-\u30ff]/.test(t) ? 'ja' : /[\uac00-\ud7a3]/.test(t) ? 'ko' : /[\u4e00-\u9fff]/.test(t) ? 'zh' : /[a-zA-Z]/.test(t) ? 'latin' : 'other';
    const langs = {}, times = {};
    for (const c of all) {
      const l = langOf(c.text || ''); langs[l] = (langs[l] || 0) + 1;
      const a = parseAgeDays(c.published_at);
      const b = a == null ? 'unknown' : a <= 7 ? '<=1w' : a <= 30 ? '<=1m' : a <= 365 ? '<=1y' : Math.floor(a / 365) + 'y';
      times[b] = (times[b] || 0) + 1;
    }
    const dupMap = new Map();
    for (const t of texts) if (t.length >= 4) dupMap.set(t, (dupMap.get(t) || 0) + 1);
    let dupN = 0; for (const v of dupMap.values()) if (v > 1) dupN += v - 1;
    const topN = (m, k) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([a, c]) => [authorName.get(a) || a, c]);
    const summary = {
      totals: { comments: n, top_level: comments.length, replies: n - comments.length, unique_authors: authorN.size, authors_ge3: [...authorN.values()].filter((v) => v >= 3).length, threads_with_replies: comments.filter((t) => t.replies.length).length },
      like_distribution: { median: pct(0.5), p90: pct(0.9), p99: pct(0.99), max: maxLike, zero_ratio: n ? Math.round(1000 * likesSorted.filter((x) => x === 0).length / n) / 1000 : 0, like_mass: likesSorted.reduce((s, x) => s + x, 0), high_like_count: likesSorted.filter((x) => x >= 100).length },
      depth_distribution: depthDist,
      top_threads: threadsSorted.slice(0, 10).map((t) => ({ id: t.id, author: t.author, like: t.like || 0, replies: t.weights.thread_replies, max_depth: t.weights.thread_max_depth, thread_w: t.weights.thread_w, controversy: t.weights.controversy, excerpt: (t.text || '').slice(0, 80) })),
      top_authors_by_count: topN(authorN, 10),
      top_authors_by_likes: topN(authorLikes, 10),
      most_mentioned: topN(mentionIn, 10),
      keywords: kw,
      language_mix: langs,
      time_buckets: times,
      text_stats: { avg_len: n ? Math.round(10 * texts.reduce((s, t) => s + t.length, 0) / n) / 10 : 0, dup_ratio: n ? Math.round(1000 * dupN / n) / 1000 : 0, question_ratio: n ? Math.round(1000 * texts.filter((t) => t.includes('?') || t.includes('？')).length / n) / 1000 : 0, exclaim_ratio: n ? Math.round(1000 * texts.filter((t) => t.includes('!') || t.includes('！')).length / n) / 1000 : 0 },
      uploader_interaction: { uploader_comments: all.filter((c) => c.author_id === uploaderId).length, pinned: comments.filter((t) => t.is_pinned).length, hearted: all.filter((c) => c.is_hearted).length },
      reading_guide: 'weights.score ranks comments for attention; thread_w ranks discussion threads; controversy flags contested threads (many replies, few likes); like_pct is the like percentile. ecology_summary aggregates are precomputed so analysis can start from them.',
    };
    const meta = {
      version: 'weights/v1',
      formula: {
        like_pct: 'percentile rank of like among all comments (0-100)',
        like_w: 'ln(1+like)/ln(1+max_like)',
        thread_w: '0.4*norm_log(replies)+0.3*norm_log(thread_likes)+0.3*norm_log(unique_repliers)',
        controversy: 'thread_replies/(1+like); high = many replies, few likes (contested)',
        subtree_w: 'norm_log(descendant count within thread)',
        author_w: 'norm_log(author comment count in this video)',
        mention_in_w: 'norm_log(times author is @-mentioned)',
        recency_w: '1/(1+age_days/365)',
        score_top: '0.35*like_w+0.35*thread_w+0.15*author_w+0.15*recency_w',
        score_reply: '0.45*like_w+0.25*subtree_w+0.15*author_w+0.15*recency_w',
      },
    };
    return { summary, meta };
  }

  async function exportAll(btn, wantNewest, subtitlesOnly) {
    btn.disabled = true;
    retryCount = 0;
    likeEmptyZero = 0;
    likeParseFail = 0;
    const gen = ++runGen;
    stopFlag = false;
    const t0 = performance.now();
    const checkGen = () => { if (gen !== runGen) throw new Error('已取消（切换视频或手动停止）'); };
    const diag = { parseFailures: 0, itemTypes: new Set(), pages: 0, replyPages: 0, parentMismatch: 0, replyErrors: 0, replyZeroPages: 0, replyDeepFallback: 0, replyFirstError: null, replyRespSampleKeys: null, replyItemSampleKeys: null };
    // 心跳进度（0.6.2）：每个阶段都更新按钮文字（含秒表），网络慢时也看得见在动，
    // 不再出现「点了没反应」的假死外观；阶段名由各步骤写入 phase。
    let phase = '启动…';
    const heartbeat = setInterval(() => {
      if (gen !== runGen) return;
      const secs = ((performance.now() - t0) / 1000).toFixed(0);
      btn.textContent = `${phase} · ${secs}s · 重试 ${retryCount}`;
    }, 1000);
    const setPhase = (p) => { phase = p; const secs = ((performance.now() - t0) / 1000).toFixed(0); btn.textContent = `${p} · ${secs}s · 重试 ${retryCount}`; };
    try {
      const videoId = currentVideoId();
      let { key, ctx } = getContext();
      if (!key) throw new Error('未取得 INNERTUBE_API_KEY（页面未完全加载？刷新后再试）');
      const post = (body) => fetchJSON(
        `https://www.youtube.com/youtubei/v1/next?key=${key}&prettyPrint=false`,
        { context: ctx, ...body }
      );
      // 会话刷新（0.9.0）：匿名会话的最新序分页深度有方差（实测 60 页截断 vs 436 页完整），
      // 截断会话里重跑排序拿不到新数据，必须换新会话（新 visitorData）再跑。
      const refreshSession = async () => {
        try {
          const html = await fetchText(`https://www.youtube.com/watch?v=${videoId}`);
          const cm = html.match(/"INNERTUBE_CONTEXT":(\{.*?\}),"INNERTUBE_CONTEXT_CLIENT_NAME"/s);
          if (cm) ctx = JSON.parse(cm[1]);
          const km = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/);
          if (km) key = km[1];
          const im = html.match(/var ytInitialData = (\{.*?\});<\/script>/s) || html.match(/ytInitialData\s*=\s*(\{.*?\});/s);
          if (im) window.ytInitialData = JSON.parse(im[1]);
          diag.sessionRefreshes = (diag.sessionRefreshes || 0) + 1;
          return true;
        } catch (e) { diag.sessionRefreshError = String(e && e.message || e); return false; }
      };

      // 字幕改到评论抓完之后再抓（0.6.1）：评论是主产出，字幕阶段的任何卡顿都不许挡在前面。
      // 仅字幕模式除外（它本来就只抓字幕）。硬上限 15 秒，超时跳过。
      let subRes = { subtitles: null, duration: null, error: null };
      const fetchSubsCapped = async () => {
        setPhase('抓字幕…');
        const r = await Promise.race([
          fetchSubtitles(key, ctx, videoId, diag),
          new Promise((res) => setTimeout(() => res({ subtitles: null, duration: null, error: '字幕超时（15s）跳过' }), 15000)),
        ]);
        if (r && r.error && r.error.indexOf('超时') !== -1) diag.captionTimeout = true;
        return r;
      };
      if (subtitlesOnly) {
        subRes = await fetchSubsCapped();
        checkGen();
      }

      let comments = [];
      let subFetched = 0;
      let reported = null;
      if (!subtitlesOnly) {
        // 双序并集（0.6.0）：热门序分页有深度上限（实测约 55 页），最新序按时间全量翻页；
        // 两序都跑、按 id 合并去重，覆盖率以并集为准。终止原因逐序记录。
        const byId = new Map();
        const pendingReplyThreads = new Map();
        const threads = [];
        diag.sortRuns = [];
        const collect = (respObj, itemsArr) => {
          const entities = entityMap(respObj, diag);
          let added = 0;
          for (const it of itemsArr) {
            diag.itemTypes.add(Object.keys(it)[0]);
            if (it.commentThreadRenderer) {
              const parsed = parseThread(it.commentThreadRenderer, entities, diag);
              if (!parsed) continue;
              if (parsed.comment.id.includes('.')) {
                // 回复 id 形如 root.suffix：最新序会把回复线程当一级条目返回，
                // 直接收录会与根楼里的同一回复重复计数（0.9.1 修复）。改挂根楼 embedded。
                const rootId = parsed.comment.id.split('.')[0];
                const rootPrev = byId.get(rootId);
                if (rootPrev) {
                  if (!rootPrev.embedded.some((e) => e.comment.id === parsed.comment.id)) rootPrev.embedded.push(parsed);
                } else {
                  if (!pendingReplyThreads.has(rootId)) pendingReplyThreads.set(rootId, []);
                  pendingReplyThreads.get(rootId).push(parsed);
                }
                continue;
              }
              const prev = byId.get(parsed.comment.id);
              if (!prev) {
                const pend = pendingReplyThreads.get(parsed.comment.id);
                if (pend) { parsed.embedded.push(...pend); pendingReplyThreads.delete(parsed.comment.id); }
                byId.set(parsed.comment.id, parsed);
                threads.push(parsed);
                added++;
              } else {
                // 并集补全（0.7.0）：两序的回复 token 全保留（不同序给的回复子集不同，
                // 云端实测热门序 27 vs 最新序 30），内嵌子楼按 id 合并，reply_count 取大者
                for (const tok of parsed.repliesTokens) if (!prev.repliesTokens.includes(tok)) prev.repliesTokens.push(tok);
                const haveEmb = new Set(prev.embedded.map((e) => e.comment.id));
                for (const e of parsed.embedded) if (!haveEmb.has(e.comment.id)) prev.embedded.push(e);
                const prc = prev.comment.reply_count || 0;
                const nrc = parsed.comment.reply_count || 0;
                if (nrc > prc) prev.comment.reply_count = nrc;
              }
            }
          }
          return added;
        };

        const fetchSort = async (newest) => {
          const run = { sort: newest ? 'time' : 'hot', pages: 0, added: 0, termination: null, last_page_items: 0, token_via_last: null };
          setPhase(`取评论入口（${newest ? '最新序' : '热门序'}）…`);
          let token = await commentsSectionToken(post, videoId, diag);
          checkGen();
          if (!token) { run.termination = 'no_section_token'; diag.sortRuns.push(run); return; }
          let resp = await post({ continuation: token });
          checkGen();
          let items = continuationItems(resp);
          items.forEach((i) => diag.itemTypes.add(Object.keys(i)[0]));
          const st = sortTokenFromHeader(items, newest, diag);
          if (st) {
            resp = await post({ continuation: st });
            checkGen();
            items = continuationItems(resp);
          }
          run.added += collect(resp, items);
          run.pages = 1;
          run.last_page_items = items.length;
          token = nextToken(items, resp, diag);
          run.token_via_last = diag.tokenVia;
          const seenTokens = new Set();
          let zeroStreak = 0;
          while (token) {
            checkGen();
            if (seenTokens.has(token)) { run.termination = 'token_loop'; break; }
            seenTokens.add(token);
            if (run.pages > 3000) { run.termination = 'page_cap'; break; }
            resp = await post({ continuation: token });
            items = continuationItems(resp);
            const added = collect(resp, items);
            run.added += added;
            run.pages++;
            run.last_page_items = items.length;
            token = nextToken(items, resp, diag);
            run.token_via_last = diag.tokenVia;
            if (added === 0 && token) {
              zeroStreak++;
              if (zeroStreak >= 3) { run.termination = 'zero_new_streak'; break; }
            } else {
              zeroStreak = 0;
            }
            setPhase(`抓一级（${newest ? '最新序' : '热门序'}）… ${threads.length} 楼`);
          }
          if (!run.termination) run.termination = 'token_absent';
          diag.sortRuns.push(run);
        };

        await fetchSort(wantNewest);
        checkGen();
        await fetchSort(!wantNewest);
        checkGen();
        // 截断守卫（0.9.0）：大视频一级数远低于页面总数比例 => 本会话分页被截断，换会话重跑
        reported = parseCount(diag.reportedCountText);
        for (let guard = 0; guard < 2; guard++) {
          if (!(reported > 1000 && threads.length < reported * 0.25)) break;
          setPhase(`检测到会话截断（${threads.length}/${reported}），换会话重跑…`);
          if (!(await refreshSession())) break;
          const beforeN = threads.length;
          await fetchSort(wantNewest);
          checkGen();
          await fetchSort(!wantNewest);
          checkGen();
          if (threads.length <= beforeN) break;
        }
        diag.pages = diag.sortRuns.reduce((s, r) => s + r.pages, 0);
        if (threads.length === 0) throw new Error('未抓到任何评论（评论可能关闭或页面未加载完）');

        // 回复（0.7.0 云端对齐）：BFS 展开——队列元素为 (token, parentId)；
        // 内嵌子楼先入账并展开其 token；回复条目若是 commentThreadRenderer 按子楼递归。
        // parent 记录真实父级（回复的回复），root 为一级楼 id。
        let doneThreads = 0;
        const withReplies = threads.filter((t) => t.repliesTokens.length || t.embedded.length);
        // 单楼回复抓取（可重入：已有回复先入账，保障轮次并集补漏）
        const fetchThreadReplies = async (t) => {
          const subsById = new Map(); // id -> {...comment, _parent}
          for (const r of t.comment.replies || []) subsById.set(r.id, { ...r, _parent: r.parent });
          const addSub = (c, parentId) => {
            if (c && c.id && c.id !== t.comment.id && !subsById.has(c.id)) { c._parent = parentId; subsById.set(c.id, c); return true; }
            return false;
          };
          const queue = [];
          const seenR = new Set();
          let rpages = 0;
          const expandEmbedded = (embList, parentId) => {
            for (const e of embList || []) {
              if (addSub(e.comment, parentId)) {
                for (const tok of e.repliesTokens) queue.push([tok, e.comment.id]);
                expandEmbedded(e.embedded, e.comment.id);
              }
            }
          };
          expandEmbedded(t.embedded, t.comment.id);
          for (const tok of t.repliesTokens) queue.push([tok, t.comment.id]);
          try {
            while (queue.length && !stopFlag && gen === runGen) {
              const [rtok, parentId] = queue.shift();
              if (seenR.has(rtok) || rpages >= 500) continue;
              seenR.add(rtok);
              const rresp = await post({ continuation: rtok });
              rpages++;
              const entities = entityMap(rresp, diag);
              const ritems = continuationItems(rresp);
              diag.replyPages++;
              if (!diag.replyRespSampleKeys) diag.replyRespSampleKeys = Object.keys(rresp || {});
              let added = 0;
              for (const it of ritems) {
                diag.itemTypes.add(Object.keys(it)[0]);
                if (!diag.replyItemSampleKeys) diag.replyItemSampleKeys = Object.keys(it);
                if (it.commentThreadRenderer) {
                  const sub = parseThread(it.commentThreadRenderer, entities, diag);
                  if (sub && addSub(sub.comment, parentId)) {
                    added++;
                    for (const tok of sub.repliesTokens) queue.push([tok, sub.comment.id]);
                    expandEmbedded(sub.embedded, sub.comment.id);
                  }
                  continue;
                }
                const rc = parseReplyItem(it, entities, diag);
                if (addSub(rc, parentId)) added++;
              }
              if (added === 0) {
                const deep = deepCollectReplies(rresp, entities, diag);
                for (const rc of deep) if (addSub(rc, parentId)) added++;
                if (added > 0) diag.replyDeepFallback++;
              }
              const ntok = nextToken(ritems, rresp, diag);
              if (ntok) queue.push([ntok, parentId]);
              if (added === 0 && ntok) diag.replyZeroPages++;
            }
          } catch (e) {
            diag.replyErrors++;
            if (!diag.replyFirstError) diag.replyFirstError = String(e && e.message || e);
          }
          // 逐楼对账：token 耗尽但未达 reply_count 的楼计数（区分服务器少给与解析丢失）
          const rcExpected = t.comment.reply_count;
          if (!t._shortCounted && rcExpected != null && subsById.size < rcExpected) {
            t._shortCounted = true;
            diag.replyShortThreads = (diag.replyShortThreads || 0) + 1;
            diag.replyShortMissing = (diag.replyShortMissing || 0) + (rcExpected - subsById.size);
            if (!diag.replyShortSample) diag.replyShortSample = { thread: t.comment.id, expected: rcExpected, fetched: subsById.size, pages: rpages };
          }
          t.comment.replies = [...subsById.values()].map((s) => {
            const dot = s.id.indexOf('.');
            if (dot > 0 && s.id.slice(0, dot) !== t.comment.id) diag.parentMismatch++;
            return {
              id: s.id, author: s.author, author_id: s.author_id, text: s.text,
              like: s.like, published_at: s.published_at,
              is_edited: !!s.is_edited, is_pinned: !!s.is_pinned, is_hearted: !!s.is_hearted,
              parent: s._parent || t.comment.id,
              root: t.comment.id,
              mention_channel: s.mention_channel, mention_name: s.mention_name,
            };
          });
          return subsById.size;
        };
        await pool(withReplies, 16, async (t) => {
          await fetchThreadReplies(t);
          doneThreads++;
          setPhase(`抓回复… ${doneThreads}/${withReplies.length} 楼`);
        }, () => gen !== runGen);
        checkGen();

        // 高权重保障（0.9.0）：回复有缺口且权重潜力高的楼（期望回复>=20 或楼赞数>=100）
        // 做定向补抓轮次：重跑双序拿新 token，再对目标楼并集补漏；低权重缺口放行。
        // 云端实测：匿名会话下服务器对少数深层回复一致少给，多轮收敛后残差即服务器侧上限，
        // 残差如实记录（加权覆盖率见 coverage.like_mass 与 diagnostics.high_weight_assurance）。
        const threadLikesOf = (t) => (t.comment.like || 0) + (t.comment.replies || []).reduce((s, r) => s + (r.like || 0), 0);
        const shortHighWeight = () => threads.filter((t) => {
          const exp = t.comment.reply_count || 0;
          const got = (t.comment.replies || []).length;
          return exp > got && (exp >= 20 || threadLikesOf(t) >= 100);
        });
        diag.assurance = { rounds: [] };
        for (let round = 1; round <= 2; round++) {
          const targets = shortHighWeight();
          if (!targets.length) { diag.assurance.rounds.push({ round, target_threads: 0, recovered: 0 }); break; }
          setPhase(`高权重保障第 ${round} 轮… ${targets.length} 楼待补`);
          const beforeCounts = new Map(targets.map((t) => [t.comment.id, (t.comment.replies || []).length]));
          await refreshSession();
          await fetchSort(wantNewest);
          checkGen();
          await fetchSort(!wantNewest);
          checkGen();
          await pool(targets, 16, async (t) => { await fetchThreadReplies(t); }, () => gen !== runGen);
          checkGen();
          let recovered = 0;
          for (const t of targets) recovered += (t.comment.replies || []).length - (beforeCounts.get(t.comment.id) || 0);
          diag.assurance.rounds.push({ round, target_threads: targets.length, recovered });
          if (recovered === 0) break;
        }
        const residual = shortHighWeight();
        diag.assurance.high_weight_residual_threads = residual.length;
        diag.assurance.high_weight_residual_missing = residual.reduce((s, t) => s + ((t.comment.reply_count || 0) - (t.comment.replies || []).length), 0);
        subFetched = threads.reduce((s, t) => s + (t.comment.replies || []).length, 0);

        // 缺口自检与升级补抓（0.9.2）：总评数与已抓取差太多（缺口率 >5%）时自动升级——
        // 换新会话全量重跑（双序 + 全部楼回复并集），边际回收太小或达 2 轮上限即停。
        // 高权重保障是定向补漏，这一层是总量补漏；两层都如实记录。
        const fetchedNow = () => threads.length + threads.reduce((s, t) => s + (t.comment.replies || []).length, 0);
        diag.gapAssessment = { threshold: 0.05, escalations: [] };
        if (reported) {
          diag.gapAssessment.initial_gap_ratio = Math.round(10000 * (reported - fetchedNow()) / reported) / 10000;
          for (let esc = 1; esc <= 2; esc++) {
            const gapRatio = (reported - fetchedNow()) / reported;
            if (gapRatio <= 0.05) break;
            setPhase(`缺口 ${(gapRatio * 100).toFixed(1)}% 超阈值，升级补抓第 ${esc} 轮…`);
            const before = fetchedNow();
            await refreshSession();
            await fetchSort(wantNewest);
            checkGen();
            await fetchSort(!wantNewest);
            checkGen();
            const allWithReplies = threads.filter((t) => t.repliesTokens.length || t.embedded.length);
            await pool(allWithReplies, 16, async (t) => { await fetchThreadReplies(t); }, () => gen !== runGen);
            checkGen();
            const recovered = fetchedNow() - before;
            diag.gapAssessment.escalations.push({ session: esc, recovered, gap_ratio_after: Math.round(10000 * (reported - fetchedNow()) / reported) / 10000 });
            if (recovered < Math.max(10, reported * 0.001)) break;
          }
          diag.gapAssessment.final_gap_ratio = Math.round(10000 * (reported - fetchedNow()) / reported) / 10000;
          subFetched = threads.reduce((s, t) => s + (t.comment.replies || []).length, 0);
        }

        comments = threads.map((t) => ({
          id: t.comment.id, author: t.comment.author, author_id: t.comment.author_id,
          text: t.comment.text, like: t.comment.like, published_at: t.comment.published_at,
          is_edited: !!t.comment.is_edited, is_pinned: !!t.comment.is_pinned, is_hearted: !!t.comment.is_hearted,
          reply_count: t.comment.reply_count != null ? t.comment.reply_count : (t.comment.replies ? t.comment.replies.length : 0),
          replies: t.comment.replies || [],
        }));
        reported = parseCount(diag.reportedCountText);
      } else if (!diag.meta) {
        await commentsSectionToken(post, videoId, diag).catch(() => null);
      }

      if (!subtitlesOnly) {
        subRes = await fetchSubsCapped();
        checkGen();
      }
      const elapsed = ((performance.now() - t0) / 1000).toFixed(1);
      const meta = diag.meta || {};
      // 0.8.0：权重预计算（云端 enrich_weights.py 参考实现 1:1 移植，parity 已测）
      let enrichRes = null;
      if (!subtitlesOnly && comments.length) {
        try { enrichRes = enrichWeights(comments, meta.author_id || null); } catch (e) { diag.enrichError = String(e && e.message || e); }
      }
      const payload = {
        schema: 'ecology-capture/v1',
        platform: 'youtube',
        content: {
          id: videoId, url: `https://www.youtube.com/watch?v=${videoId}`,
          title: meta.title || null, author: meta.author || null, author_id: meta.author_id || null,
          view_count: meta.view_count != null ? meta.view_count : null,
          published_at: meta.published_at || null,
          duration_seconds: subRes.duration != null ? subRes.duration : null,
        },
        captured_at: new Date().toISOString(),
        coverage: subtitlesOnly ? null : {
          reported_total: reported,
          fetched_total: comments.length + subFetched,
          gap: reported == null ? null : reported - (comments.length + subFetched),
          top_level: comments.length, replies: subFetched,
          orphans: comments.reduce((s, c) => { const ids = new Set(c.replies.map((r) => r.id)); return s + c.replies.filter((r) => r.parent !== c.id && !ids.has(r.parent)).length; }, 0),
          elapsed_seconds: Number(elapsed), retries: retryCount,
          sort: 'union',
          like_mass: comments.reduce((s, c) => s + (c.like || 0) + c.replies.reduce((x, r) => x + (r.like || 0), 0), 0),
          high_like_count: comments.reduce((s, c) => s + ((c.like || 0) >= 100 ? 1 : 0) + c.replies.filter((r) => (r.like || 0) >= 100).length, 0),
        },
        danmaku: [],
        subtitles: subRes.subtitles || null,
        subtitle_error: subRes.error || null,
        diagnostics: {
          pages: diag.pages, reply_pages: diag.replyPages,
          item_types: [...diag.itemTypes], parse_failures: diag.parseFailures,
          parent_mismatch: diag.parentMismatch,
          token_source: diag.tokenSource || null,
          stale_initial_data: diag.staleInitialData || null,
          token_loop: !!diag.tokenLoop, page_cap: !!diag.pageCap,
          zero_new_page: diag.zeroNewPage || null, zero_new_streak: diag.zeroNewStreak || 0,
          fresh_token_miss: !!diag.freshTokenMiss, fresh_token_error: diag.freshTokenError || null,
          html_token_miss: !!diag.htmlTokenMiss, html_token_error: diag.htmlTokenError || null,
          caption_source: diag.captionSource || null,
          caption_timeout: !!diag.captionTimeout,
          sort_runs: diag.sortRuns || null,
          like_empty_zero: likeEmptyZero, like_parse_fail: likeParseFail,
          reply_short_threads: diag.replyShortThreads || 0,
          reply_short_missing: diag.replyShortMissing || 0,
          reply_short_sample: diag.replyShortSample || null,
          high_weight_assurance: diag.assurance || null,
          gap_assessment: diag.gapAssessment || null,
          session_refreshes: diag.sessionRefreshes || 0,
          entity_sample_keys: diag.entitySampleKeys || null,
          entity_props_keys: diag.entityPropsKeys || null,
          entity_toolbar_keys: diag.entityToolbarKeys || null,
          entity_author_keys: diag.entityAuthorKeys || null,
          entity_sample: diag.entitySample || null,
          thread_sample_keys: diag.threadSampleKeys || null,
          reply_errors: diag.replyErrors, reply_zero_pages: diag.replyZeroPages,
          reply_deep_fallback: diag.replyDeepFallback,
          reply_first_error: diag.replyFirstError,
          reply_resp_sample_keys: diag.replyRespSampleKeys,
          reply_item_sample_keys: diag.replyItemSampleKeys,
          sort_items: diag.sortItems || null,
          client_version: ctx.client && ctx.client.clientVersion,
        },
        ecology_summary: enrichRes ? enrichRes.summary : null,
        weights_meta: enrichRes ? enrichRes.meta : null,
        enrich_error: diag.enrichError || null,
        comments,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = subtitlesOnly ? `youtube-subtitles-${videoId}.json` : `youtube-ecology-${videoId}.json`;
      a.click();
      const subNote = subRes.subtitles ? `字幕 ${subRes.subtitles.segments.length} 段` : '无字幕';
      btn.textContent = subtitlesOnly
        ? `完成：${subNote}，${elapsed}s（点我再抓一次）`
        : `完成：一级 ${comments.length} + 回复 ${subFetched} = ${comments.length + subFetched} 条 · ${subNote}，${elapsed}s（点我再抓一次）`;
    } catch (e) {
      btn.textContent = '抓取失败：' + e.message;
    } finally {
      clearInterval(heartbeat);
      btn.disabled = false;
    }
  }

  // ---------- UI 与 SPA 监视 ----------
  const panel = document.createElement('div');
  panel.id = 'ecology-exporter-panel';
  panel.dataset.ecologyExporter = 'youtube-0.4.0';
  panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;display:flex;gap:8px;';
  const mkBtn = (label, newest, subsOnly) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.dataset.label = label;
    b.style.cssText = 'padding:10px 14px;background:#c00;color:#fff;border:none;border-radius:8px;cursor:pointer;font-size:14px;';
    b.onclick = () => exportAll(b, newest, subsOnly);
    return b;
  };
  const btnTop = mkBtn('全量导出（热门序）', false, false);
  const btnNew = mkBtn('全量导出（最新序）', true, false);
  const btnSub = mkBtn('仅字幕', false, true);
  const btnStop = document.createElement('button');
  btnStop.textContent = '停止';
  btnStop.style.cssText = 'padding:10px 10px;background:#555;color:#fff;border:none;border-radius:8px;cursor:pointer;font-size:14px;';
  btnStop.onclick = () => {
    runGen++;
    abortAll();
    [btnTop, btnNew, btnSub].forEach((b) => { b.disabled = false; b.textContent = b.dataset.label; });
  };
  panel.appendChild(btnTop);
  panel.appendChild(btnNew);
  panel.appendChild(btnSub);
  panel.appendChild(btnStop);
  document.body.appendChild(panel);

  function syncPanel() {
    panel.style.display = isWatch() ? 'flex' : 'none';
  }
  let lastVideoId = currentVideoId();
  function onNav() {
    const v = currentVideoId();
    if (v !== lastVideoId) {
      lastVideoId = v;
      runGen++;
      abortAll();
      [btnTop, btnNew, btnSub].forEach((b) => { b.disabled = false; b.textContent = b.dataset.label; });
    }
    syncPanel();
  }
  document.addEventListener('yt-navigate-finish', onNav);
  setInterval(onNav, 500);
  syncPanel();

  // 测试钩子（离线验收用，不影响页面功能）
  window.__ecologyYT = {
    parseCount, parseEntity, parseCommentRenderer, parseThread, parseReplyItem,
    entityMap, continuationItems, nextToken, sortTokenFromHeader,
    parseJson3Captions, parseSrv3Captions, pickCaptionTrack, extractMeta,
    mentionFromCommandRuns,
  };
})();
