// ==UserScript==
// @name         X Profile Cleaner
// @namespace    azuwan.x-profile-cleaner
// @version      1.2.1
// @description  Delete all your own posts and replies (with their media) and undo your reposts on X.com — including very old tweets, via search-by-year or your X archive. Permanent.
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-idle
// @grant        none
// @noframes
// @updateURL    https://raw.githubusercontent.com/plusminuswan/x-scripts/main/x-profile-cleaner.user.js
// @downloadURL  https://raw.githubusercontent.com/plusminuswan/x-scripts/main/x-profile-cleaner.user.js
// ==/UserScript==

(() => {
  'use strict';

  const K = { job: 'xpc_job_v2', stats: 'xpc_stats_v1' };
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  const jitter = (a, b) => a + Math.random() * (b - a);
  const readJSON = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v == null ? d : v; } catch { return d; } };
  const writeJSON = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

  // job = null | { mode: 'profile'|'search'|'archive', years?, yi?, emptyPasses, ids?, ii? }
  let job = readJSON(K.job, null);
  let stats = readJSON(K.stats, { deleted: 0, unreposted: 0, failed: 0 });
  let note = 'Idle';
  const failed = new WeakSet();
  const saveJob = () => job ? writeJSON(K.job, job) : localStorage.removeItem(K.job);
  const saveStats = () => writeJSON(K.stats, stats);

  /* ---------- Helpers ---------- */
  function myHandle() {
    const a = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    const m = a && /^\/([A-Za-z0-9_]{1,15})$/.exec(a.getAttribute('href') || '');
    return m ? m[1].toLowerCase() : null;
  }
  function authorOf(article) {
    const box = article.querySelector('[data-testid="User-Name"]');
    if (!box) return null;
    for (const l of box.querySelectorAll('a[href^="/"]')) {
      const m = /^\/([A-Za-z0-9_]{1,15})$/.exec(l.getAttribute('href') || '');
      if (m) return m[1].toLowerCase();
    }
    return null;
  }
  async function waitFor(fn, timeout = 4000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { const v = fn(); if (v) return v; await sleep(150); }
    return null;
  }
  const escape = () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true }));
  const postCountText = () => {
    const el = [...document.querySelectorAll('[data-testid="primaryColumn"] div[dir="ltr"]')]
      .find(d => /^[\d.,]+[KM]?\s+posts?$/i.test((d.textContent || '').trim()));
    return el ? el.textContent.trim() : '';
  };
  const searchUrl = (me, y) =>
    `/search?q=${encodeURIComponent(`from:${me} since:${y}-01-01 until:${y + 1}-01-01`)}&src=typed_query&f=live`;
  const go = (path) => { location.href = path; };
  // Navigate once per step. X may rewrite search URLs, so compare against a saved step key
  // instead of the URL (prevents reload loops).
  const needNav = (key, path) => {
    if (job.nav === key) return false;
    job.nav = key; saveJob(); go(path); return true;
  };

  /* ---------- Actions ---------- */
  async function unrepost(article) {
    const btn = article.querySelector('[data-testid="unretweet"]');
    if (!btn) return false;
    btn.click();
    const ok = await waitFor(() => document.querySelector('[data-testid="unretweetConfirm"]'));
    if (!ok) { escape(); return false; }
    ok.click(); return true;
  }
  async function deletePost(article) {
    const caret = article.querySelector('[data-testid="caret"]');
    if (!caret) return false;
    caret.click();
    const item = await waitFor(() => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')]
      .find(m => /^delete$/i.test((m.textContent || '').trim())));
    if (!item) { escape(); return false; }
    item.click();
    const confirmBtn = await waitFor(() => document.querySelector('[data-testid="confirmationSheetConfirm"]'));
    if (!confirmBtn) { escape(); return false; }
    confirmBtn.click();
    await waitFor(() => !article.isConnected, 4000);
    return true;
  }
  async function act(target, kind) {
    target.scrollIntoView({ block: 'center' });
    await sleep(jitter(400, 900));
    let ok = false;
    try { ok = kind === 'repost' ? await unrepost(target) : await deletePost(target); } catch {}
    if (ok) { if (kind === 'repost') stats.unreposted++; else stats.deleted++; }
    else { stats.failed++; failed.add(target); }
    saveStats();
    note = ok ? (kind === 'repost' ? 'Undid a repost' : 'Deleted a post') : 'Skipped one it couldn\'t remove';
    render();
    const total = stats.deleted + stats.unreposted;
    if (ok && total % 50 === 0) { note = 'Short break so X doesn\'t flag the account (1 min)'; render(); await sleep(60000); }
    else await sleep(jitter(2500, 5000));
    return ok;
  }
  function findTarget(me) {
    for (const a of document.querySelectorAll('[data-testid="primaryColumn"] article')) {
      if (failed.has(a)) continue;
      if (a.querySelector('[data-testid="unretweet"]') && authorOf(a) !== me) return [a, 'repost'];
      if (authorOf(a) === me) return [a, 'post'];
    }
    return [null, null];
  }

  /* ---------- Clean the current list page (profile or search) ---------- */
  // Returns 'exhausted' when nothing of yours is left on this page after reloading.
  async function cleanList(me) {
    await sleep(4000);
    let quiet = 0;
    while (job) {
      const [t, kind] = findTarget(me);
      if (t) { quiet = 0; job.emptyPasses = 0; saveJob(); await act(t, kind); continue; }
      if (document.querySelector('[data-testid="emptyState"]')) return 'exhausted';
      window.scrollBy(0, window.innerHeight * 0.9);
      note = 'Looking for more…'; render();
      await sleep(jitter(1500, 2500));
      if (++quiet >= 8) {
        job.emptyPasses = (job.emptyPasses || 0) + 1; saveJob();
        if (job.emptyPasses >= 2) return 'exhausted';
        note = 'Reloading to fetch more…'; render();
        location.reload(); return 'reloading';
      }
    }
    return 'stopped';
  }

  /* ---------- Main ---------- */
  async function run() {
    const me = await waitFor(myHandle, 15000);
    if (!me) { note = 'Could not find your account — are you logged in?'; return finish(); }

    if (job.mode === 'profile') {
      const path = `/${me}/with_replies`;
      if (location.pathname.toLowerCase() !== path.toLowerCase()) { job.nav = null; saveJob(); return go(path); }
      const r = await cleanList(me);
      if (r === 'exhausted') {
        // Profile done → continue with search-by-year for old tweets.
        job = { mode: 'search', years: yearsList(), yi: 0, emptyPasses: 0 }; saveJob();
        needNav('y0', searchUrl(me, job.years[0])); return;
      }
      return;
    }

    if (job.mode === 'search') {
      const y = job.years[job.yi];
      if (needNav('y' + job.yi, searchUrl(me, y))) return;
      note = `Searching your tweets from ${y}…`; render();
      const r = await cleanList(me);
      if (r === 'exhausted') {
        job.yi++; job.emptyPasses = 0; saveJob();
        if (job.yi >= job.years.length) { note = '✅ Finished — checked every year back to 2006'; return finish(); }
        needNav('y' + job.yi, searchUrl(me, job.years[job.yi])); return;
      }
      return;
    }

    if (job.mode === 'archive') {
      while (job && job.ii < job.ids.length) {
        const id = job.ids[job.ii];
        if (location.pathname !== `/${me}/status/${id}` && needNav('i' + job.ii, `/${me}/status/${id}`)) return;
        note = `Tweet #${(job.from || 1) + job.ii} (${job.ii + 1} of ${job.ids.length} in your range)`; render();
        // Wait for this tweet to load, or for X to say it no longer exists.
        const found = await waitFor(() => {
          const a = [...document.querySelectorAll('article')]
            .find(a => a.querySelector(`a[href$="/status/${id}"]`) && (authorOf(a) === me || a.querySelector('[data-testid="unretweet"]')));
          if (a) return a;
          // X's "this post doesn't exist / was deleted" page → skip right away
          const col = document.querySelector('[data-testid="primaryColumn"]');
          const txt = col ? col.textContent || '' : '';
          if (document.querySelector('[data-testid="error-detail"]') ||
              /doesn.t exist|was deleted|has been deleted|is unavailable/i.test(txt)) return 'gone';
          return null;
        }, 8000);
        const art = found && found !== 'gone' ? found : null;
        if (art) {
          await act(art, authorOf(art) === me ? 'post' : 'repost');
        } else {
          note = 'Already gone — skipping'; render(); await sleep(jitter(800, 1500));
        }
        if (!job) return;
        job.ii++; saveJob();
      }
      note = `✅ Finished #${job.from || 1}–#${job.to || job.ids.length}. Load the file again for the next range.`;
      return finish();
    }
  }

  function yearsList() {
    const ys = [];
    for (let y = new Date().getFullYear(); y >= 2006; y--) ys.push(y);
    return ys;
  }

  function confirmDelete(extra) {
    const me = myHandle();
    const typed = prompt(
      `This will PERMANENTLY delete posts and replies (with their photos/videos) on @${me || 'your account'}, and undo reposts.\n` +
      (extra ? extra + '\n' : '') +
      `\nThis cannot be undone. Type DELETE to start:`);
    return typed === 'DELETE';
  }
  function begin(newJob) {
    stats = { deleted: 0, unreposted: 0, failed: 0 }; saveStats();
    job = newJob; saveJob(); note = 'Starting…'; render(); run();
  }
  function startAll() {
    const c = postCountText();
    if (!confirmDelete((c ? `Your profile shows: ${c}\n` : '') + 'It clears your profile first, then searches every year back to 2006 for older tweets.')) return;
    begin({ mode: 'profile', emptyPasses: 0 });
  }
  function startOld() {
    if (!confirmDelete('It searches your tweets one year at a time, back to 2006.')) return;
    begin({ mode: 'search', years: yearsList(), yi: 0, emptyPasses: 0 });
  }
  // Archive: parse the file, then let the user pick order + range in the panel.
  let archiveAll = [];   // tweet IDs sorted oldest → newest
  function loadArchive(file) {
    const reader = new FileReader();
    reader.onload = () => {
      let ids = [];
      try {
        const txt = String(reader.result);
        const arr = JSON.parse(txt.slice(txt.indexOf('[')));
        ids = arr.map(x => (x.tweet || x).id_str || (x.tweet || x).id).filter(Boolean).map(String);
      } catch { alert('Could not read that file. Pick data/tweets.js from your X archive (or tweets-part1.js, etc.).'); return; }
      ids = [...new Set(ids)].filter(i => /^\d+$/.test(i));
      if (!ids.length) { alert('No tweets found in that file.'); return; }
      // Tweet IDs grow over time, so sorting by ID = sorting by date.
      ids.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
      archiveAll = ids;
      const f = box.querySelector('#xpc-arch');
      f.style.display = '';
      f.querySelector('#xpc-acount').textContent = `${ids.length} tweets in this file.`;
      f.querySelector('#xpc-from').value = 1;
      f.querySelector('#xpc-to').value = Math.min(500, ids.length);
      updateEta();
    };
    reader.readAsText(file);
  }
  const SEC_PER_TWEET = 11, SEC_PER_SKIP = 5;
  const fmtDur = (sec) => { const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60); return h ? `${h} h ${m} min` : `${m} min`; };
  const etaFor = (n) => n * SEC_PER_TWEET + Math.floor(n / 50) * 60;
  function rangeFromForm() {
    const f = box.querySelector('#xpc-arch');
    const n = archiveAll.length;
    let from = parseInt(f.querySelector('#xpc-from').value, 10) || 1;
    let to = parseInt(f.querySelector('#xpc-to').value, 10) || n;
    from = Math.max(1, Math.min(n, from)); to = Math.max(from, Math.min(n, to));
    const order = (f.querySelector('[name=xpc-ord]:checked') || {}).value || 'old';
    return { from, to, order };
  }
  function updateEta() {
    if (!archiveAll.length) return;
    const { from, to, order } = rangeFromForm();
    box.querySelector('#xpc-aeta').textContent =
      `#${from}–#${to} ${order === 'old' ? 'counting from the oldest' : 'counting from the newest'} = ${to - from + 1} tweets · about ${fmtDur(etaFor(to - from + 1))} (less if some are already deleted)`;
  }
  function startArchiveRange() {
    const { from, to, order } = rangeFromForm();
    const list = order === 'old' ? archiveAll : [...archiveAll].reverse();
    const ids = list.slice(from - 1, to);
    if (!confirmDelete(`Archive tweets #${from} to #${to} (${order === 'old' ? 'oldest first' : 'newest first'}) — ${ids.length} tweets, about ${fmtDur(etaFor(ids.length))}.`)) return;
    box.querySelector('#xpc-arch').style.display = 'none';
    begin({ mode: 'archive', ids, ii: 0, from, to, order });
  }
  function finish() { job = null; saveJob(); render(); }

  /* ---------- UI ---------- */
  let box;
  function render() {
    if (!box) return;
    let where = '';
    if (job && job.mode === 'search' && job.years) where = ` (year ${job.years[job.yi]})`;
    if (job && job.mode === 'archive') {
      const left = job.ids.length - job.ii;
      where = ` #${(job.from || 1) + job.ii} of #${job.from || 1}–#${job.to || job.ids.length}\nAbout ${fmtDur(etaFor(left))} left (finishes ~${new Date(Date.now() + etaFor(left) * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`;
    }
    box.querySelector('#xpc-stat').textContent =
      `${job ? '🟢 Running: ' + job.mode + where : '⚪ Stopped'}\n${note}\n` +
      `Deleted posts/replies: ${stats.deleted}\nReposts undone: ${stats.unreposted}\nSkipped: ${stats.failed}`;
    box.querySelector('#xpc-start').style.display = job ? 'none' : '';
    box.querySelector('#xpc-stop').style.display = job ? '' : 'none';
  }
  function buildUI() {
    const st = document.createElement('style');
    st.textContent = `
      #xpc-box{position:fixed;left:12px;top:12px;z-index:2147483646;background:#fff;color:#0f1419;border-radius:12px;box-shadow:0 4px 18px rgba(0,0,0,.3);padding:10px;font:13px system-ui;width:270px;max-height:90vh;overflow:auto}
      #xpc-box input[inputmode]{border:1px solid #cfd9de;border-radius:6px;padding:4px;font:13px system-ui}
      #xpc-box.min #xpc-body{display:none}
      #xpc-box b{cursor:pointer;display:block}
      #xpc-stat{white-space:pre-wrap;font:12px ui-monospace,monospace;background:#f7f9f9;border-radius:8px;padding:8px;margin:8px 0}
      #xpc-box button,#xpc-box label.btn{display:block;box-sizing:border-box;width:100%;border:0;border-radius:999px;padding:8px;margin-top:6px;font:600 13px system-ui;cursor:pointer;text-align:center;background:#eff3f4;color:#0f1419}
      #xpc-box .danger{background:#f4212e;color:#fff}
      #xpc-stop{background:#0f1419!important;color:#fff!important}
      #xpc-box small{color:#536471;display:block;line-height:1.35}`;
    document.head.appendChild(st);
    box = document.createElement('div'); box.id = 'xpc-box';
    if (!job) box.classList.add('min');
    box.innerHTML = `<b id="xpc-title">🧹 Profile Cleaner</b>
      <div id="xpc-body">
        <small>Keep this tab open until it says Finished.</small>
        <div id="xpc-stat"></div>
        <div id="xpc-start">
          <button class="danger" id="xpc-all">Delete everything…</button>
          <button id="xpc-old">Only old tweets (search by year)…</button>
          <label class="btn">From X archive (tweets.js)…<input type="file" id="xpc-file" accept=".js,.json" hidden></label>
          <div id="xpc-arch" style="display:none;margin-top:8px;background:#f7f9f9;border-radius:8px;padding:8px">
            <small id="xpc-acount"></small>
            <label style="display:block;margin-top:4px"><input type="radio" name="xpc-ord" value="old" checked> Oldest first</label>
            <label style="display:block"><input type="radio" name="xpc-ord" value="new"> Newest first</label>
            <div style="margin-top:4px">From # <input id="xpc-from" inputmode="numeric" style="width:60px"> to # <input id="xpc-to" inputmode="numeric" style="width:60px"></div>
            <small id="xpc-aeta" style="margin-top:4px"></small>
            <button class="danger" id="xpc-arun">Delete this range…</button>
          </div>
        </div>
        <button id="xpc-stop">Stop</button>
      </div>`;
    document.body.appendChild(box);
    box.querySelector('#xpc-title').onclick = () => box.classList.toggle('min');
    box.querySelector('#xpc-all').onclick = startAll;
    box.querySelector('#xpc-old').onclick = startOld;
    box.querySelector('#xpc-file').onchange = (e) => { const f = e.target.files && e.target.files[0]; if (f) loadArchive(f); e.target.value = ''; };
    box.querySelector('#xpc-arun').onclick = startArchiveRange;
    box.querySelectorAll('#xpc-from,#xpc-to,[name=xpc-ord]').forEach(i => i.addEventListener('input', updateEta));
    box.querySelectorAll('[name=xpc-ord]').forEach(i => i.addEventListener('change', updateEta));
    box.querySelector('#xpc-stop').onclick = () => { note = 'Stopped by you'; finish(); };
    render();
  }

  const init = () => { if (!document.body) return setTimeout(init, 200); buildUI(); if (job) run(); };
  init();
})();
