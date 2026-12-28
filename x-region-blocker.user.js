// ==UserScript==
// @name         X Region Blocker
// @namespace    azuwan.x-region-blocker
// @version      1.10.0
// @description  Hide tweets on X.com from accounts based in regions you choose, and optionally block/mute those accounts on X itself so they're gone in the X app too.
// @match        https://x.com/*
// @match        https://twitter.com/*
// @match        https://mobile.x.com/*
// @match        https://mobile.twitter.com/*
// @run-at       document-idle
// @grant        unsafeWindow
// @noframes
// @updateURL    https://raw.githubusercontent.com/plusminuswan/x-scripts/main/x-region-blocker.user.js
// @downloadURL  https://raw.githubusercontent.com/plusminuswan/x-scripts/main/x-region-blocker.user.js
// ==/UserScript==

(() => {
  'use strict';

  /* ================= Page access (Firefox runs userscripts in a sandbox) ================= */
  const W = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
  const toPage = (o) => (typeof cloneInto === 'function' ? cloneInto(o, W) : o);
  const pageFn = (f) => (typeof exportFunction === 'function' ? exportFunction(f, W) : f);
  const pageFetch = (url, opts) => W.fetch(url, opts ? toPage(opts) : undefined);

  /* ================= Storage ================= */
  const K = { settings: 'xrb_settings_v1', cache: 'xrb_cache_v1', pause: 'xrb_pause_v1', follow: 'xrb_following_v1', acted: 'xrb_acted_v1' };
  const readJSON = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? d : v; } catch { return d; } };
  const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

  const DEFAULTS = {
    blocked: [], mode: 'hide', showBadge: true, queryId: '', enabled: true,
    skipFollowing: true,
    quoteMode: 'quote',     // quoted author blocked → 'quote' hide quoted part only | 'whole' hide whole tweet
    action: 'off',          // 'off' | 'mute' | 'block'  — applied on X itself
    unattended: false,      // keep refreshing + scrolling the For You feed by itself
    uaMinutes: 20,          // minutes between runs
    uaSteps: 15,            // screens to scroll per run
    quietOn: true,          // no unattended runs during quiet hours
    quietFrom: '00:00',
    quietTo: '07:00',
    dailyCap: 50,           // max mutes/blocks per day
    actGap: 8,              // seconds between mutes/blocks
  };
  let S = Object.assign({}, DEFAULTS, readJSON(K.settings, {}));
  let cache = readJSON(K.cache, {});            // handle -> { c, t }
  let following = new Set(readJSON(K.follow, []));  // handles you follow (learned from X's own responses)
  let acted = readJSON(K.acted, {});            // handle -> { a: 'mute'|'block', c: country, t }
  const saveS = () => writeJSON(K.settings, S);
  let dirty = { cache: false, follow: false };
  setInterval(() => {
    if (dirty.cache) { writeJSON(K.cache, cache); dirty.cache = false; }
    if (dirty.follow) { writeJSON(K.follow, [...following].slice(-5000)); dirty.follow = false; }
  }, 4000);

  const CACHE_DAYS = 90;
  const DWELL_MS = 900;           // tweet must stay on screen this long before it's looked up
  const FALLBACK_QID = 'XRqGa7EeokUU5kppkh13EA';
  const BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
  const now = () => Date.now();
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const status = { last: 'No lookups yet', ok: 0, fail: 0, skipped: 0, qidSource: S.queryId ? 'saved' : 'fallback', actLast: '' };

  /* ================= Learn who you follow + query ID from X's own traffic ================= */
  const QRE = /\/graphql\/([A-Za-z0-9_-]+)\/AboutAccountQuery/;
  const noteUrl = (u) => {
    const m = QRE.exec(String(u || ''));
    if (m && m[1] !== S.queryId) { S.queryId = m[1]; status.qidSource = 'detected'; saveS(); }
  };

  function learnFollowing(text) {
    if (!text || text.indexOf('screen_name') < 0) return;
    let j; try { j = JSON.parse(text); } catch { return; }
    const stack = [j]; let n = 0;
    while (stack.length && n++ < 200000) {
      const o = stack.pop();
      if (!o || typeof o !== 'object') continue;
      if (o.__typename === 'User' || (o.legacy && o.legacy.screen_name)) {
        const sn = (o.core && o.core.screen_name) || (o.legacy && o.legacy.screen_name);
        const f = (o.relationship_perspectives && o.relationship_perspectives.following) ?? (o.legacy && o.legacy.following);
        if (sn && typeof f === 'boolean') {
          const h = sn.toLowerCase();
          if (f && !following.has(h)) { following.add(h); dirty.follow = true; }
          if (!f && following.has(h)) { following.delete(h); dirty.follow = true; }
        }
      }
      for (const k in o) { const v = o[k]; if (v && typeof v === 'object') stack.push(v); }
    }
  }

  try {
    const checkEntries = (list) => { for (const e of list) noteUrl(e.name); };
    checkEntries(W.performance.getEntriesByType('resource'));
    new W.PerformanceObserver(pageFn((l) => checkEntries(l.getEntries()))).observe(toPage({ entryTypes: ['resource'] }));
  } catch {}

  let scannedBundles = false;
  async function scanBundles() {
    if (scannedBundles) return; scannedBundles = true;
    const urls = new Set();
    document.querySelectorAll('script[src]').forEach(s => { if (/twimg\.com/.test(s.src)) urls.add(s.src); });
    for (const u of urls) {
      try {
        const m = /queryId:"([A-Za-z0-9_-]+)",operationName:"AboutAccountQuery"/.exec(await (await fetch(u)).text());
        if (m) { S.queryId = m[1]; status.qidSource = 'detected'; saveS(); return; }
      } catch {}
    }
  }
  const currentQid = () => S.queryId || FALLBACK_QID;

  // Learn who you follow without touching X's requests:
  //  - on the Home "Following" tab, original (non-repost) authors are people you follow
  //  - on a profile page, a "Following" button means you follow that account
  function learnFollowingFromPage() {
    try {
      const sel = document.querySelector('[role="tab"][aria-selected="true"]');
      if (location.pathname === '/home' && sel && /^following$/i.test((sel.textContent || '').trim())) {
        document.querySelectorAll('article').forEach(a => {
          if (a.querySelector('[data-testid="socialContext"]')) return; // repost or "liked by"
          const [h] = mainAuthor(a);
          if (h && !following.has(h)) { following.add(h); dirty.follow = true; }
        });
      }
      const pm = /^\/([A-Za-z0-9_]{1,15})(?:\/|$)/.exec(location.pathname);
      if (pm && !['home','explore','notifications','messages','i','search','settings','compose'].includes(pm[1].toLowerCase()) && document.querySelector('[data-testid="primaryColumn"] [data-testid="placementTracking"] [data-testid$="-unfollow"]')) {
        const h = pm[1].toLowerCase();
        if (!following.has(h)) { following.add(h); dirty.follow = true; }
      } else if (pm && !['home','explore','notifications','messages','i','search','settings','compose'].includes(pm[1].toLowerCase()) && document.querySelector('[data-testid="primaryColumn"] [data-testid="placementTracking"] [data-testid$="-follow"]')) {
        const h = pm[1].toLowerCase();
        if (following.has(h)) { following.delete(h); dirty.follow = true; }
      }
    } catch {}
  }

  /* ================= Flags ================= */
  const nameToCode = {};
  try {
    const dn = new Intl.DisplayNames(['en'], { type: 'region' });
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      let n; try { n = dn.of(code); } catch { continue; }
      if (n && n !== code) nameToCode[n.toLowerCase()] = code;
    }
  } catch {}
  Object.assign(nameToCode, { 'united states': 'US', 'united kingdom': 'GB', 'south korea': 'KR', 'north korea': 'KP', 'russia': 'RU', 'vietnam': 'VN', 'czech republic': 'CZ', 'turkey': 'TR', 'türkiye': 'TR', 'hong kong': 'HK', 'macau': 'MO', 'taiwan': 'TW', 'palestine': 'PS', 'brunei': 'BN', 'laos': 'LA', 'syria': 'SY', 'iran': 'IR', 'bolivia': 'BO', 'venezuela': 'VE', 'tanzania': 'TZ', 'moldova': 'MD' });
  const flagOf = (c) => { const code = c && nameToCode[c.toLowerCase()]; return code ? String.fromCodePoint(...[...code].map(ch => 0x1F1E6 + ch.charCodeAt(0) - 65)) : '🌐'; };

  /* ================= Common request headers ================= */
  const csrf = () => (document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/) || [])[1] || '';
  const hdrs = (extra) => Object.assign({
    'authorization': `Bearer ${BEARER}`,
    'x-csrf-token': csrf(),
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-active-user': 'yes',
    'x-twitter-client-language': 'en',
  }, extra || {});

  /* ================= Country lookups ================= */
  const queue = [];
  const pending = new Set();
  let pausedUntil = Number(localStorage.getItem(K.pause) || 0), running = false, badQid = '';
  let rlRemaining = null, rlReset = 0;
  const pauseUntil = (t) => { pausedUntil = t; try { localStorage.setItem(K.pause, String(t)); } catch {} };
  const seenSince = new Map();   // handle -> time it appeared on screen

  async function lookup(handle) {
    if (currentQid() === badQid) { await scanBundles(); if (currentQid() === badQid) { status.last = 'Query ID not working — open any profile → "About this account" once'; return undefined; } }
    const vars = encodeURIComponent(JSON.stringify({ screenName: handle }));
    const res = await pageFetch(`${location.origin}/i/api/graphql/${currentQid()}/AboutAccountQuery?variables=${vars}`,
      { credentials: 'include', headers: hdrs({ 'content-type': 'application/json' }) });
    const code = res.status;
    try {
      const rem = res.headers.get('x-rate-limit-remaining'), rst = res.headers.get('x-rate-limit-reset');
      if (rem !== null) rlRemaining = Number(rem);
      if (rst) rlReset = Number(rst) * 1000;
    } catch {}
    if (code === 429) { pauseUntil(rlReset > now() ? rlReset + 5000 : now() + 15 * 60e3); queue.push(handle); status.last = 'X limit reached — resumes automatically'; return undefined; }
    if (code === 400 || code === 404 || code === 422) { badQid = currentQid(); if (S.queryId === badQid) { S.queryId = ''; saveS(); } status.last = `HTTP ${code} (query ID outdated)`; status.fail++; return undefined; }
    if (code === 401 || code === 403) { status.last = `HTTP ${code} (logged in on this browser?)`; status.fail++; return undefined; }
    if (!res.ok) { status.last = `@${handle}: HTTP ${code}`; status.fail++; return undefined; }
    let j; try { j = JSON.parse(await res.text()); } catch { status.fail++; return undefined; }
    const r = j && j.data && j.data.user_result_by_screen_name && j.data.user_result_by_screen_name.result;
    if (r) learnFollowing(JSON.stringify({ u: r }));
    const country = (r && r.about_profile && r.about_profile.account_based_in) || null;
    status.ok++; status.last = `@${handle} → ${country || 'not shown'}`;
    return country;
  }

  // An account is ready to look up once it has stayed on screen for DWELL_MS.
  const ready = (h) => { const t = seenSince.get(h); return t !== undefined && now() - t >= DWELL_MS; };

  async function pump() {
    if (running) return; running = true;
    while (queue.length) {
      if (now() < pausedUntil) { await sleep(Math.min(pausedUntil - now(), 30000)); continue; }
      let idx = -1;
      for (let i = queue.length - 1; i >= 0; i--) if (ready(queue[i])) { idx = i; break; }
      if (idx < 0) { await sleep(300); continue; }
      const h = queue.splice(idx, 1)[0];
      let c;
      try { c = await lookup(h); } catch (e) { status.last = `@${h}: ${(e && e.message) || 'network error'}`; status.fail++; }
      if (!queue.includes(h)) pending.delete(h);
      if (c !== undefined) { cache[h] = { c, t: now() }; dirty.cache = true; maybeAct(h, c); }
      scan(); updateStatus();
      let gap = 300;
      if (rlRemaining !== null && rlReset > now()) {
        if (rlRemaining <= 1) { pauseUntil(rlReset + 5000); gap = 0; }
        else if (rlRemaining < 10) gap = Math.max(2500, Math.ceil((rlReset - now()) / rlRemaining));
      }
      await sleep(gap);
    }
    running = false;
  }

  let myHandle = null;
  const getMyHandle = () => {
    if (myHandle) return myHandle;
    const a = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    const m = a && /^\/([A-Za-z0-9_]{1,15})$/.exec(a.getAttribute('href') || '');
    if (m) myHandle = m[1].toLowerCase();
    return myHandle;
  };

  function countryOf(handle) {
    if (S.skipFollowing && following.has(handle)) return 'skip';
    if (handle === getMyHandle()) return 'skip';
    const e = cache[handle];
    if (e && now() - e.t < CACHE_DAYS * 864e5) return e.c;
    if (!pending.has(handle)) {
      pending.add(handle); queue.push(handle);
      while (queue.length > 150) { const d = queue.shift(); pending.delete(d); }
      pump();
    }
    return undefined;
  }

  /* ================= Auto mute / block on X itself ================= */
  const actQueue = [];
  let acting = false;
  const actGapMs = () => Math.max(3, Math.min(60, S.actGap || 8)) * 1000;  // set in the panel
  const capNow = () => Math.max(1, Math.min(100, S.dailyCap || 50));  // per-day limit, set in the panel
  const actsToday = () => Object.values(acted).filter(x => now() - x.t < 864e5).length;

  const norm = (s) => String(s || '').toLowerCase().trim();
  const isBlocked = (country) => !!country && country !== 'skip' && S.blocked.some(b => norm(b) && norm(b) === norm(country));

  function maybeAct(handle, country) {
    if (S.action === 'off' || !S.enabled || !isBlocked(country)) return;
    if (acted[handle] || following.has(handle) || handle === getMyHandle()) return;
    if (!actQueue.includes(handle)) { actQueue.push(handle); runActs(); }
  }

  async function runActs() {
    if (acting) return; acting = true;
    while (actQueue.length) {
      if (S.action === 'off') { actQueue.length = 0; break; }
      if (actsToday() >= capNow()) { status.actLast = `Daily limit of ${capNow()} reached — continuing tomorrow`; await sleep(10 * 60e3); continue; }
      const h = actQueue.shift();
      const kind = S.action;
      const path = kind === 'block' ? '/i/api/1.1/blocks/create.json' : '/i/api/1.1/mutes/users/create.json';
      try {
        const res = await pageFetch(location.origin + path, {
          method: 'POST', credentials: 'include',
          headers: hdrs({ 'content-type': 'application/x-www-form-urlencoded' }),
          body: 'screen_name=' + encodeURIComponent(h),
        });
        if (res.ok) {
          acted[h] = { a: kind, c: (cache[h] || {}).c || '', t: now() }; writeJSON(K.acted, acted);
          status.actLast = `${kind === 'block' ? 'Blocked' : 'Muted'} @${h}`;
        } else if (res.status === 429) {
          actQueue.unshift(h); status.actLast = 'X action limit — waiting 15 min'; await sleep(15 * 60e3);
        } else {
          status.actLast = `Couldn't ${kind} @${h} (HTTP ${res.status})`;
        }
      } catch (e) { status.actLast = `Couldn't ${kind} @${h}`; }
      updateStatus();
      await sleep(actGapMs() * (0.8 + Math.random() * 0.4));  // ±20% so it isn't perfectly regular
    }
    acting = false;
  }

  async function undoAll(btn) {
    const list = Object.entries(acted);
    if (!list.length) return;
    if (!confirm(`Undo ${list.length} mutes/blocks made by this script?`)) return;
    btn.disabled = true;
    let done = 0;
    for (const [h, x] of list) {
      const path = x.a === 'block' ? '/i/api/1.1/blocks/destroy.json' : '/i/api/1.1/mutes/users/destroy.json';
      try {
        const res = await pageFetch(location.origin + path, { method: 'POST', credentials: 'include', headers: hdrs({ 'content-type': 'application/x-www-form-urlencoded' }), body: 'screen_name=' + encodeURIComponent(h) });
        if (res.ok) { delete acted[h]; done++; writeJSON(K.acted, acted); }
      } catch {}
      btn.textContent = `Undoing… ${done}/${list.length}`;
      await sleep(3000);
    }
    btn.disabled = false; btn.textContent = 'Undo all'; status.actLast = `Undid ${done}`; fillActed();
  }

  /* ================= Apply to tweets ================= */
  // Main author only: the first User-Name block is the tweet's author
  // (retweet "reposted by" lines and quoted tweets are ignored).
  function mainAuthor(article) {
    const box = article.querySelector('[data-testid="User-Name"]');
    if (!box) return [null, null];
    for (const l of box.querySelectorAll('a[href^="/"]')) {
      const m = /^\/([A-Za-z0-9_]{1,15})$/.exec(l.getAttribute('href') || '');
      if (m) return [m[1].toLowerCase(), box];
    }
    return [null, box];
  }

  // Quoted tweets: every User-Name block after the first belongs to a quoted tweet.
  // Inside a quote card the name usually isn't a link, so read "@handle" from its text.
  function quotedAuthors(article) {
    const out = [];
    const boxes = article.querySelectorAll('[data-testid="User-Name"]');
    for (let i = 1; i < boxes.length; i++) {
      const box = boxes[i];
      let h = null;
      for (const l of box.querySelectorAll('a[href^="/"]')) {
        const m = /^\/([A-Za-z0-9_]{1,15})$/.exec(l.getAttribute('href') || '');
        if (m) { h = m[1]; break; }
      }
      if (!h) { const m = /@([A-Za-z0-9_]{1,15})/.exec(box.textContent || ''); if (m) h = m[1]; }
      if (!h) continue;
      const card = box.closest('div[role="link"]') || box.parentElement;
      out.push([h.toLowerCase(), box, card]);
    }
    return out;
  }

  function badge(box, handle, country) {
    const old = box.querySelector('.xrb-badge');
    const show = S.showBadge && country !== undefined && country !== 'skip';
    if (show) {
      if (!old || old.dataset.h !== handle) {
        if (old) old.remove();
        const b = document.createElement('span');
        b.className = 'xrb-badge'; b.dataset.h = handle;
        b.textContent = `${flagOf(country)}${country ? ' ' + country : ''}`;
        b.title = country || 'Country not shown by X';
        box.appendChild(b);
      }
    } else if (old) old.remove();
  }

  function apply(article, onScreen) {
    const [handle, nameBox] = mainAuthor(article);
    if (!handle) return;
    const quotes = quotedAuthors(article);
    if (onScreen) {
      for (const h of [handle, ...quotes.map(q => q[0])]) if (!seenSince.has(h)) seenSince.set(h, now());
    }
    const country = countryOf(handle);
    badge(nameBox, handle, country);
    const cell = article.closest('[data-testid="cellInnerDiv"]') || article;

    let quoteBlocked = false;
    for (const [qh, qbox, card] of quotes) {
      const qc = countryOf(qh);
      badge(qbox, qh, qc);
      const qb = S.enabled && isBlocked(qc);
      if (qb) quoteBlocked = true;
      const partOnly = qb && S.quoteMode === 'quote';
      if (card) {
        card.classList.toggle('xrb-qhide', partOnly && S.mode === 'hide');
        card.classList.toggle('xrb-blur', partOnly && S.mode === 'blur' && !card.dataset.xrbRevealed);
      }
    }

    const block = S.enabled && (isBlocked(country) || (quoteBlocked && S.quoteMode === 'whole'));
    cell.classList.toggle('xrb-hide', block && S.mode === 'hide');
    cell.classList.toggle('xrb-blur', block && S.mode === 'blur' && !cell.dataset.xrbRevealed);
  }

  let scanQueued = false;
  function scan() {
    if (scanQueued) return; scanQueued = true;
    setTimeout(() => {
      scanQueued = false;
      const vh = window.innerHeight, onScreenNow = new Set();
      document.querySelectorAll('article').forEach(a => {
        const r = a.getBoundingClientRect();
        const on = r.bottom > 40 && r.top < vh - 40;
        if (on) { const [h] = mainAuthor(a); if (h) onScreenNow.add(h); quotedAuthors(a).forEach(q => onScreenNow.add(q[0])); }
        apply(a, on);
      });
      learnFollowingFromPage();
      // Forget the dwell timer for accounts that scrolled away.
      for (const h of [...seenSince.keys()]) if (!onScreenNow.has(h)) seenSince.delete(h);
    }, 150);
  }
  function resetAll() {
    document.querySelectorAll('.xrb-badge').forEach(b => b.remove());
    document.querySelectorAll('.xrb-hide,.xrb-blur,.xrb-qhide').forEach(c => c.classList.remove('xrb-hide', 'xrb-blur', 'xrb-qhide'));
    scan();
  }

  /* ================= Unattended mode ================= */
  // Leave this tab open on Home: every few minutes it refreshes the For You feed,
  // scrolls through it slowly so the lookups run, then waits and repeats.
  const UA = { running: false, note: 'Off', runs: Number(localStorage.getItem('xrb_ua_runs') || 0) };

  function ensureForYou() {
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    const fy = tabs.find(t => /^for you$/i.test((t.textContent || '').trim()));
    if (fy && fy.getAttribute('aria-selected') !== 'true') fy.click();
  }

  const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim()); return m ? (Math.min(23, +m[1]) * 60 + Math.min(59, +m[2])) : null; };
  function inQuiet() {
    if (!S.quietOn) return false;
    const a = toMin(S.quietFrom), b = toMin(S.quietTo);
    if (a === null || b === null || a === b) return false;
    const d = new Date(), n = d.getHours() * 60 + d.getMinutes();
    return a < b ? (n >= a && n < b) : (n >= a || n < b);   // handles ranges past midnight
  }

  async function unattendedLoop() {
    if (UA.running) return; UA.running = true;
    await sleep(8000); // let the feed load
    while (S.unattended) {
      if (inQuiet()) { UA.note = `Quiet hours — resumes at ${S.quietTo}`; updateStatus(); await sleep(60000); continue; }
      if (location.pathname !== '/home') { UA.note = 'Waiting — open the Home tab'; await sleep(10000); continue; }
      ensureForYou();
      await sleep(3000);
      window.scrollTo(0, 0);
      for (let i = 0; i < S.uaSteps && S.unattended; i++) {
        while (now() < pausedUntil && S.unattended) { UA.note = 'Waiting for X limit to reset'; updateStatus(); await sleep(30000); }
        UA.note = `Scrolling ${i + 1}/${S.uaSteps}`; updateStatus();
        window.scrollBy(0, Math.round(window.innerHeight * 0.8));
        await sleep(2500 + Math.random() * 2000);
        // give the lookups for what's on screen time to finish
        for (let w = 0; w < 20 && queue.some(h => seenSince.has(h)) && now() >= pausedUntil; w++) await sleep(1000);
      }
      if (!S.unattended) break;
      UA.runs++; try { localStorage.setItem('xrb_ua_runs', String(UA.runs)); } catch {}
      // wait between runs (±20% so it isn't perfectly regular)
      const next = now() + S.uaMinutes * 60e3 * (0.8 + Math.random() * 0.4);
      while (now() < next && S.unattended) {
        UA.note = `Run ${UA.runs} done · next in ${Math.ceil((next - now()) / 60000)} min`; updateStatus();
        await sleep(15000);
      }
      if (!S.unattended) break;
      while (actQueue.length && S.unattended) { UA.note = 'Finishing mutes/blocks before refresh'; await sleep(5000); }
      if (S.unattended) { location.reload(); return; }
    }
    UA.note = 'Off'; UA.running = false; updateStatus();
  }

  /* ================= UI ================= */
  const css = `
    .xrb-hide{display:none!important}
    .xrb-qhide{display:none!important}
    .xrb-blur{position:relative}
    .xrb-blur article,.xrb-blur[role="link"]>*{filter:blur(10px);pointer-events:none}
    .xrb-blur::after{content:"Hidden by region · tap to show";position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font:600 14px system-ui;color:#fff;background:rgba(0,0,0,.35);cursor:pointer}
    .xrb-badge{margin-left:6px;padding:1px 6px;border-radius:8px;font:500 11px system-ui;background:rgba(29,155,240,.15);color:rgb(29,155,240);white-space:nowrap;align-self:center;flex-shrink:0}
    #xrb-btn{position:fixed;left:0;top:0;z-index:2147483647;width:40px;height:40px;touch-action:none;user-select:none;opacity:.85;border-radius:50%;border:0;background:#1d9bf0;color:#fff;font:700 20px system-ui;box-shadow:0 2px 10px rgba(0,0,0,.3);cursor:pointer}
    #xrb-btn .dot{position:absolute;top:2px;right:2px;width:10px;height:10px;border-radius:50%;background:#aaa;border:2px solid #fff}
    #xrb-panel{position:fixed;left:0;top:0;z-index:2147483647;width:min(330px,calc(100vw - 28px));max-height:72vh;overflow:auto;background:#fff;color:#0f1419;border-radius:14px;box-shadow:0 6px 24px rgba(0,0,0,.3);padding:14px;font:14px system-ui;display:none}
    #xrb-panel.open{display:block}
    #xrb-panel.wide{width:min(460px,calc(100vw - 28px))}
    #xrb-panel .xrb-tabs{display:flex;gap:4px;margin:-4px 0 10px;border-bottom:1px solid #eff3f4;position:sticky;top:-14px;background:#fff;padding-top:4px;z-index:1}
    #xrb-panel .xrb-tabbtn{flex:1;background:none!important;border-radius:0!important;border-bottom:3px solid transparent!important;padding:8px 4px!important;color:#536471!important}
    #xrb-panel .xrb-tabbtn.on{color:#0f1419!important;border-bottom-color:#1d9bf0!important}
    #xrb-panel .xrbl-bar{display:flex;gap:6px;align-items:center;margin-bottom:6px}
    #xrb-panel .xrbl-bar select,#xrb-panel .xrbl-bar input{flex:1;min-width:0;border:1px solid #cfd9de;border-radius:999px;padding:6px 10px;font:13px system-ui;background:#fff;color:#0f1419;margin:0}
    #xrb-panel .xrbl-bar button{flex:0 0 auto}
    #xrb-panel .xrbl-tb{max-height:50vh;overflow:auto;border:1px solid #eff3f4;border-radius:8px}
    #xrb-panel table{width:100%;border-collapse:collapse;font-size:12px}
    #xrb-panel th{position:sticky;top:0;background:#f7f9f9;text-align:left;padding:6px 8px;color:#536471;cursor:pointer;user-select:none;white-space:nowrap}
    #xrb-panel td{padding:6px 8px;border-top:1px solid #eff3f4;white-space:nowrap}
    #xrb-panel td a{color:#1d9bf0;text-decoration:none}
    #xrb-panel .undo{flex:none;padding:4px 10px!important;font-size:11px!important}
    #xrb-panel h3{margin:0 0 8px;font-size:16px}
    #xrb-panel h4{margin:14px 0 4px;font-size:14px}
    #xrb-panel textarea,#xrb-panel input[type=text]{width:100%;box-sizing:border-box;border:1px solid #cfd9de;border-radius:8px;padding:8px;font:13px system-ui;margin:4px 0 8px;color:#0f1419;background:#fff}
    #xrb-panel textarea{height:80px}
    #xrb-panel label{display:flex;align-items:center;gap:6px;margin:4px 0}
    #xrb-panel .row{display:flex;gap:8px;margin-top:10px}
    #xrb-panel button{flex:1;border:0;border-radius:999px;padding:8px;font:600 13px system-ui;cursor:pointer;background:#eff3f4;color:#0f1419}
    #xrb-panel button.primary{background:#0f1419;color:#fff}
    #xrb-panel small{color:#536471;display:block;line-height:1.35}
    #xrb-panel .xrb-filebtn{flex:1;display:block;text-align:center;border-radius:999px;padding:8px;font:600 13px system-ui;cursor:pointer;background:#eff3f4;color:#0f1419}
    #xrb-panel .warn{background:#fff4e5;color:#7a4b00;border-radius:8px;padding:8px;margin:6px 0}
    #xrb-stat,#xrb-acted{background:#f7f9f9;border-radius:8px;padding:8px;margin-top:8px;font:12px ui-monospace,monospace;white-space:pre-wrap;color:#0f1419}
    #xrb-acted{max-height:120px;overflow:auto}
  `;

  let panel, dot;
  function updateStatus() {
    const waiting = now() < pausedUntil;
    if (dot) dot.style.background = waiting ? '#ffad1f' : (status.ok ? '#00ba7c' : (status.fail ? '#f4212e' : '#aaa'));
    const el = panel && panel.querySelector('#xrb-stat');
    if (el) el.textContent =
      `Query ID: ${currentQid()} (${S.queryId ? status.qidSource : 'fallback'})\n` +
      `Lookups OK: ${status.ok} · failed: ${status.fail} · queued: ${queue.length}\n` +
      `Cached: ${Object.keys(cache).length} · following known: ${following.size}\n` +
      (rlRemaining !== null ? `X allowance left: ${rlRemaining}\n` : '') +
      (waiting ? `Paused by X limit — resumes in ${Math.ceil((pausedUntil - now()) / 60000)} min\n` : '') +
      `Last: ${status.last}` +
      (status.actLast ? `\nAuto-action: ${status.actLast}` : '') +
      (S.unattended ? `\nUnattended: ${UA.note}` : '');
  }
  /* ================= Muted list (full-screen view) ================= */
  const esc = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let listEl = null;
  const LV = { sort: 'region', dir: 1, region: '', q: '' };

  async function undoOne(h) {
    const x = acted[h]; if (!x) return false;
    const path = x.a === 'block' ? '/i/api/1.1/blocks/destroy.json' : '/i/api/1.1/mutes/users/destroy.json';
    try {
      const res = await pageFetch(location.origin + path, { method: 'POST', credentials: 'include', headers: hdrs({ 'content-type': 'application/x-www-form-urlencoded' }), body: 'screen_name=' + encodeURIComponent(h) });
      if (res.ok) { delete acted[h]; writeJSON(K.acted, acted); return true; }
    } catch {}
    return false;
  }

  function rowsData() {
    let rows = Object.entries(acted).map(([h, x]) => ({ h, a: x.a, c: x.c || (cache[h] && cache[h].c) || 'Unknown', t: x.t }));
    if (LV.region) rows = rows.filter(r => r.c === LV.region);
    if (LV.q) { const q = LV.q.toLowerCase(); rows = rows.filter(r => r.h.includes(q) || r.c.toLowerCase().includes(q)); }
    const key = { region: r => r.c.toLowerCase() + ' ' + r.h, handle: r => r.h, date: r => r.t, type: r => r.a + ' ' + r.h }[LV.sort];
    rows.sort((a, b) => { const ka = key(a), kb = key(b); return (ka < kb ? -1 : ka > kb ? 1 : 0) * LV.dir; });
    return rows;
  }

  function renderList() {
    if (!listEl) return;
    const all = Object.values(acted);
    const counts = {};
    for (const [h, x] of Object.entries(acted)) { const c = x.c || (cache[h] && cache[h].c) || 'Unknown'; counts[c] = (counts[c] || 0) + 1; }
    const regions = Object.entries(counts).sort((a, b) => b[1] - a[1]);
    const rows = rowsData();
    const arrow = (k) => LV.sort === k ? (LV.dir > 0 ? ' ▲' : ' ▼') : '';

    listEl.querySelector('#xrbl-sum').textContent =
      `${all.length} accounts · ${all.filter(x => x.a === 'mute').length} muted · ${all.filter(x => x.a === 'block').length} blocked` +
      (rows.length !== all.length ? ` · showing ${rows.length}` : '');
    const sel = listEl.querySelector('#xrbl-region');
    if (LV.region && !counts[LV.region]) LV.region = '';
    sel.innerHTML =
      `<option value="">All regions (${all.length})</option>` +
      regions.map(([c, n]) => `<option value="${esc(c)}">${flagOf(c === 'Unknown' ? '' : c)} ${esc(c)} (${n})</option>`).join('');
    sel.value = LV.region;
    listEl.querySelector('thead').innerHTML =
      `<tr><th data-s="region">Region${arrow('region')}</th><th data-s="handle">Account${arrow('handle')}</th><th data-s="type">Type${arrow('type')}</th><th data-s="date">Date${arrow('date')}</th><th></th></tr>`;
    listEl.querySelector('tbody').innerHTML = rows.length ? rows.map(r => `
      <tr>
        <td>${flagOf(r.c === 'Unknown' ? '' : r.c)} ${esc(r.c)}</td>
        <td><a href="/${esc(r.h)}" target="_blank" rel="noopener">@${esc(r.h)}</a></td>
        <td>${r.a === 'block' ? '⛔ Blocked' : '🔇 Muted'}</td>
        <td>${new Date(r.t).toLocaleDateString()}</td>
        <td><button class="undo" data-h="${esc(r.h)}">Undo</button></td>
      </tr>`).join('') : `<tr><td colspan="5" style="text-align:center;color:#536471;padding:24px">Nothing here yet</td></tr>`;
  }

  function exportCsv() {
    const rows = rowsData();
    const csv = 'region,account,type,date\n' + rows.map(r => `"${r.c.replace(/"/g, '""')}",@${r.h},${r.a},${new Date(r.t).toISOString().slice(0, 10)}`).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = 'x-muted-by-region.csv'; document.body.appendChild(a); a.click(); a.remove();
  }

  let listWired = false;
  function wireList() {
    if (listWired) return; listWired = true;
    listEl.addEventListener('click', async (e) => {
      if (e.target.id === 'xrbl-csv') return exportCsv();
      const th = e.target.closest('th[data-s]');
      if (th) { const k = th.dataset.s; LV.dir = LV.sort === k ? -LV.dir : (k === 'date' ? -1 : 1); LV.sort = k; return renderList(); }
      const u = e.target.closest('.undo');
      if (u) {
        u.disabled = true; u.textContent = '…';
        const ok = await undoOne(u.dataset.h);
        if (ok) renderList(); else { u.disabled = false; u.textContent = 'Retry'; }
        fillActed();
      }
    });
    listEl.querySelector('#xrbl-region').addEventListener('change', (e) => { LV.region = e.target.value; renderList(); });
    listEl.querySelector('#xrbl-q').addEventListener('input', (e) => { LV.q = e.target.value.trim(); renderList(); });
  }
  function showTab(name) {
    panel.querySelectorAll('.xrb-tabbtn').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
    panel.querySelectorAll('.xrb-tab').forEach(t => t.style.display = t.dataset.tab === name ? '' : 'none');
    panel.classList.toggle('wide', name === 'list');
    if (name === 'list') { listEl = panel.querySelector('#xrb-tab-list'); wireList(); renderList(); }
    if (typeof placePanel === 'function') placePanel();
  }
  const openList = () => { if (!panel.classList.contains('open')) { panel.classList.add('open'); } showTab('list'); };
  let placePanel = null;

  /* ================= Backup & sync ================= */
  function exportBackup() {
    const data = {
      app: 'x-region-blocker', version: 1, saved: new Date().toISOString(),
      settings: Object.assign({}, S, { queryId: '' }),
      cache, following: [...following], acted,
      btnPos: readJSON('xrb_btn_pos_v1', null),
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
    a.download = `x-region-blocker-backup-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    status.last = `Backup saved (${Object.keys(cache).length} countries, ${Object.keys(acted).length} muted/blocked)`; updateStatus();
  }

  function importBackup(file) {
    const r = new FileReader();
    r.onload = () => {
      let d; try { d = JSON.parse(String(r.result)); } catch { alert('That file is not a Region Blocker backup.'); return; }
      if (!d || d.app !== 'x-region-blocker') { alert('That file is not a Region Blocker backup.'); return; }
      const nc = Object.keys(d.cache || {}).length, na = Object.keys(d.acted || {}).length;
      const useSettings = confirm(`Backup from ${String(d.saved || '').slice(0, 10)}: ${nc} remembered countries, ${na} muted/blocked accounts.\n\nThese will be merged in.\n\nAlso replace your settings (regions, mode, schedule) with the ones in the backup?\nOK = yes, Cancel = keep this device's settings.`);
      // countries: keep whichever entry is newer
      let added = 0;
      for (const [h, x] of Object.entries(d.cache || {})) {
        if (!x || typeof x.t !== 'number') continue;
        if (!cache[h] || cache[h].t < x.t) { if (!cache[h]) added++; cache[h] = x; }
      }
      writeJSON(K.cache, cache);
      for (const h of d.following || []) following.add(String(h).toLowerCase());
      writeJSON(K.follow, [...following].slice(-5000));
      for (const [h, x] of Object.entries(d.acted || {})) if (!acted[h] && x && x.a) acted[h] = x;
      writeJSON(K.acted, acted);
      if (useSettings && d.settings) {
        const keepQid = S.queryId;
        S = Object.assign({}, DEFAULTS, d.settings, { queryId: keepQid });
        saveS();
        if (d.btnPos) writeJSON('xrb_btn_pos_v1', d.btnPos);
      }
      status.last = `Backup loaded: ${added} new countries, ${na} muted/blocked merged`;
      resetAll(); updateStatus(); fillActed();
      if (useSettings) setTimeout(() => location.reload(), 800);
    };
    r.readAsText(file);
  }

  function fillActed() {
    const el = panel && panel.querySelector('#xrb-acted');
    if (!el) return;
    const list = Object.entries(acted).sort((a, b) => b[1].t - a[1].t);
    el.textContent = list.length
      ? `${list.length} total (${actsToday()} today)\n` + list.slice(0, 50).map(([h, x]) => `${x.a === 'block' ? '⛔' : '🔇'} @${h}  ${x.c}`).join('\n')
      : 'None yet';
  }

  function buildUI() {
    const st = document.createElement('style'); st.textContent = css; (document.head || document.documentElement).appendChild(st);
    const btn = document.createElement('button'); btn.id = 'xrb-btn'; btn.textContent = '🌐'; btn.title = 'Region blocker';
    dot = document.createElement('span'); dot.className = 'dot'; btn.appendChild(dot);
    panel = document.createElement('div'); panel.id = 'xrb-panel';
    panel.innerHTML = `
      <div class="xrb-tabs"><button class="xrb-tabbtn on" data-tab="settings">Settings</button><button class="xrb-tabbtn" data-tab="list">Muted list</button></div>
      <div class="xrb-tab" data-tab="settings">
      <h3>Region blocker</h3>
      <small>Tip: drag the 🌐 button to move it.</small>
      <small>One country or region per line, spelled as the badges show it.</small>
      <textarea id="xrb-list" placeholder="One per line"></textarea>
      <label><input type="checkbox" id="xrb-en"> Filtering on</label>
      <label><input type="radio" name="xrb-mode" value="hide"> Hide completely</label>
      <label><input type="radio" name="xrb-mode" value="blur"> Blur (tap to reveal)</label>
      <label><input type="checkbox" id="xrb-badge"> Show country flag on names</label>
      <label><input type="checkbox" id="xrb-skipf"> Don't check accounts I follow</label>
      <small style="margin-top:6px">If a quoted tweet's author is from a blocked region:</small>
      <label><input type="radio" name="xrb-qm" value="quote"> Hide just the quoted part</label>
      <label><input type="radio" name="xrb-qm" value="whole"> Hide the whole tweet</label>

      <h4>Also act on X itself (applies in the X app)</h4>
      <label><input type="radio" name="xrb-act" value="off"> Off</label>
      <label><input type="radio" name="xrb-act" value="mute"> Mute matching accounts</label>
      <label><input type="radio" name="xrb-act" value="block"> Block matching accounts</label>
      <div class="warn">Mute: you stop seeing them; they aren't told. Block: they also can't see or reply to you. Accounts you follow are never touched. Paced by the gap and daily limit below, so X doesn't flag your account.</div>
      <small>Muted/blocked by this script:</small>
      <div id="xrb-acted"></div>
      <div class="row"><button class="primary" id="xrb-list-open">Open muted list tab</button><button id="xrb-undo">Undo all</button></div>

      <h4>Unattended mode (for a computer left on)</h4>
      <label><input type="checkbox" id="xrb-ua"> Run by itself on the Home tab</label>
      <label>Every <input type="text" id="xrb-uamin" style="width:50px;margin:0" inputmode="numeric"> min, scroll <input type="text" id="xrb-uasteps" style="width:45px;margin:0" inputmode="numeric"> screens</label>
      <small>Keep this tab open on Home in its own window (not minimised) and stop the computer from sleeping. Turn on Mute or Block above, otherwise it only hides tweets in this tab.</small>
      <label><input type="checkbox" id="xrb-qon"> Quiet hours: no runs from <input type="text" id="xrb-qfrom" style="width:52px;margin:0" placeholder="00:00"> to <input type="text" id="xrb-qto" style="width:52px;margin:0" placeholder="07:00"></label>
      <label>Seconds between mutes/blocks: <input type="text" id="xrb-gap" style="width:45px;margin:0" inputmode="numeric"> <small style="display:inline">(3–60)</small></label>
      <label>Max mutes/blocks per day: <input type="text" id="xrb-cap" style="width:45px;margin:0" inputmode="numeric"> <small style="display:inline">(1–100)</small></label>

      <h4>Backup &amp; sync</h4>
      <small>Save your settings, remembered countries and muted list to a file, then load it on your other device. Loading merges with what's already there.</small>
      <div class="row"><button id="xrb-exp">Save backup</button><label class="xrb-filebtn">Load backup<input type="file" id="xrb-imp" accept=".json" hidden></label></div>

      <h4>Status</h4>
      <div id="xrb-stat"></div>
      <small style="margin-top:8px">Query ID (leave blank = auto):</small>
      <input type="text" id="xrb-qid">
      <div class="row"><button id="xrb-clear">Clear cache</button><button class="primary" id="xrb-save">Save</button></div>
      </div>
      <div class="xrb-tab" data-tab="list" id="xrb-tab-list" style="display:none">
        <div class="xrbl-bar">
          <select id="xrbl-region" aria-label="Filter by region"></select>
          <input id="xrbl-q" placeholder="Search account">
        </div>
        <div class="xrbl-bar"><small id="xrbl-sum" style="flex:1"></small><button id="xrbl-csv">Export CSV</button></div>
        <div class="xrbl-tb"><table><thead></thead><tbody></tbody></table></div>
      </div>`;
    document.body.append(btn, panel);

    const $ = (s) => panel.querySelector(s);
    const fill = () => {
      $('#xrb-list').value = S.blocked.join('\n');
      $('#xrb-en').checked = S.enabled;
      $('#xrb-badge').checked = S.showBadge;
      $('#xrb-skipf').checked = S.skipFollowing;
      panel.querySelectorAll('[name=xrb-mode]').forEach(r => r.checked = r.value === S.mode);
      panel.querySelectorAll('[name=xrb-qm]').forEach(r => r.checked = r.value === S.quoteMode);
      panel.querySelectorAll('[name=xrb-act]').forEach(r => r.checked = r.value === S.action);
      $('#xrb-qid').value = S.queryId;
      $('#xrb-ua').checked = S.unattended;
      $('#xrb-uamin').value = S.uaMinutes;
      $('#xrb-uasteps').value = S.uaSteps;
      $('#xrb-qon').checked = S.quietOn;
      $('#xrb-qfrom').value = S.quietFrom;
      $('#xrb-qto').value = S.quietTo;
      $('#xrb-cap').value = S.dailyCap;
      $('#xrb-gap').value = S.actGap;
      updateStatus(); fillActed();
    };
    // --- Draggable button: drag to move, tap to open. Position is remembered. ---
    const POS = 'xrb_btn_pos_v1';
    let pos = readJSON(POS, null);
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const place = () => {
      const w = window.innerWidth, h = window.innerHeight;
      if (!pos) pos = { x: w - 54, y: Math.round(h * 0.45) };   // default: middle of the right edge
      pos.x = clamp(pos.x, 4, w - 44); pos.y = clamp(pos.y, 4, h - 44);
      btn.style.left = pos.x + 'px'; btn.style.top = pos.y + 'px';
      // open the panel beside the button, on whichever side has room
      const pw = Math.min(panel.classList.contains('wide') ? 460 : 330, w - 28), ph = Math.min(panel.offsetHeight || 500, h * 0.72);
      const px = pos.x > w / 2 ? pos.x - pw - 8 : pos.x + 48;
      const py = clamp(pos.y - ph / 2, 8, h - ph - 8);
      panel.style.left = clamp(px, 8, w - pw - 8) + 'px'; panel.style.top = py + 'px';
    };
    let drag = null;
    btn.addEventListener('pointerdown', (e) => {
      drag = { sx: e.clientX, sy: e.clientY, ox: pos ? pos.x : 0, oy: pos ? pos.y : 0, moved: false };
      try { btn.setPointerCapture(e.pointerId); } catch {}
    });
    btn.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 6) return;
      drag.moved = true; pos = { x: drag.ox + dx, y: drag.oy + dy }; place();
    });
    btn.addEventListener('pointerup', () => {
      if (!drag) return;
      const moved = drag.moved; drag = null;
      if (moved) { writeJSON(POS, pos); return; }
      fill(); panel.classList.toggle('open'); place();
    });
    btn.addEventListener('pointercancel', () => { drag = null; });
    window.addEventListener('resize', place);
    placePanel = place;
    place();
    $('#xrb-save').addEventListener('click', () => {
      const prevAction = S.action;
      S.blocked = $('#xrb-list').value.split('\n').map(s => s.trim()).filter(Boolean);
      S.enabled = $('#xrb-en').checked;
      S.showBadge = $('#xrb-badge').checked;
      S.skipFollowing = $('#xrb-skipf').checked;
      S.quoteMode = (panel.querySelector('[name=xrb-qm]:checked') || {}).value || 'quote';
      S.mode = (panel.querySelector('[name=xrb-mode]:checked') || {}).value || 'hide';
      const newAction = (panel.querySelector('[name=xrb-act]:checked') || {}).value || 'off';
      if (newAction !== 'off' && newAction !== prevAction) {
        const n = Object.entries(cache).filter(([h, x]) => isBlocked(x.c) && !acted[h] && !following.has(h)).length;
        if (!confirm(`Turn on auto-${newAction}?\n\nAccounts from: ${S.blocked.join(', ') || '(none listed)'}\nwill be ${newAction}ed on your X account as they're found${n ? ` — starting with ${n} already known` : ''}.\n\nYou can undo from this panel.`)) {
          S.action = prevAction;
        } else S.action = newAction;
      } else S.action = newAction;
      S.uaMinutes = Math.max(15, Math.min(240, parseInt($('#xrb-uamin').value, 10) || 20));
      S.uaSteps = Math.max(3, Math.min(40, parseInt($('#xrb-uasteps').value, 10) || 15));
      S.quietOn = $('#xrb-qon').checked;
      if (toMin($('#xrb-qfrom').value) !== null) S.quietFrom = $('#xrb-qfrom').value.trim().padStart(5, '0');
      if (toMin($('#xrb-qto').value) !== null) S.quietTo = $('#xrb-qto').value.trim().padStart(5, '0');
      S.dailyCap = Math.max(1, Math.min(100, parseInt($('#xrb-cap').value, 10) || 50));
      S.actGap = Math.max(3, Math.min(60, parseInt($('#xrb-gap').value, 10) || 8));
      const wantUA = $('#xrb-ua').checked;
      if (wantUA && !S.unattended && S.action === 'off' &&
          !confirm('Mute/Block is off, so unattended mode will only hide tweets in this tab — nothing changes in the X app. Turn it on anyway?')) {
        S.unattended = false;
      } else S.unattended = wantUA;
      const q = $('#xrb-qid').value.trim();
      if (q !== S.queryId) { S.queryId = q; badQid = ''; status.qidSource = q ? 'manual' : 'fallback'; }
      saveS(); panel.classList.remove('open'); resetAll();
      if (S.action !== 'off') for (const [h, x] of Object.entries(cache)) maybeAct(h, x.c);
      if (S.unattended) unattendedLoop();
    });
    $('#xrb-exp').addEventListener('click', exportBackup);
    $('#xrb-imp').addEventListener('change', (e) => { const f = e.target.files && e.target.files[0]; if (f) importBackup(f); e.target.value = ''; });
    $('#xrb-clear').addEventListener('click', () => { cache = {}; writeJSON(K.cache, cache); badQid = ''; resetAll(); updateStatus(); });
    $('#xrb-list-open').addEventListener('click', () => showTab('list'));
    panel.querySelectorAll('.xrb-tabbtn').forEach(b => b.addEventListener('click', () => showTab(b.dataset.tab)));
    $('#xrb-undo').addEventListener('click', (e) => undoAll(e.currentTarget));

    document.addEventListener('click', (e) => {
      const cell = e.target.closest && e.target.closest('.xrb-blur');
      if (cell) { e.preventDefault(); e.stopPropagation(); cell.dataset.xrbRevealed = '1'; cell.classList.remove('xrb-blur'); }
    }, true);
  }

  function start() {
    if (!document.body) return setTimeout(start, 100);
    buildUI();
    new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('scroll', scan, { passive: true });
    setInterval(scan, 1000);        // re-check dwell timers
    setInterval(updateStatus, 2000);
    setTimeout(scanBundles, 4000);
    scan();
    if (S.action !== 'off') for (const [h, x] of Object.entries(cache)) maybeAct(h, x.c);
    if (S.unattended) unattendedLoop();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
