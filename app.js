'use strict';
/* ============================================================================
   達人への道 — スマホ版
   データは端末内（localStorage）に保存し、ログインすれば Supabase 経由で
   PC版と合流する。core.js / supa.js / obsidian.js は PC版と同一ファイル。
   ========================================================================== */

const DATA_KEY = 'tatsujin_data';
const SET_KEY  = 'tatsujin_settings';

let data = null;
let settings = null;
let tickTimer = null;
let confirmDeleteField = null;
let editingField = null;
let syncing = false;
let histAll = false;      // 履歴タブで「全分野」を見ているか
let histLimit = 200;      // 全分野のときに一度に出す件数

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c =>
  ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]));

const me = () => settings.deviceId;
const curField = () => settings.currentField;
const iAmRunning = () => isRunningOn(data, me());

/* ── 保存 / 読み込み ─────────────────────────────────────────────────── */
function defaultSettings() {
  return {
    deviceId: 'mb-' + uid(),
    deviceName: 'スマホ',
    currentField: '',
    autoSync: true,
    auth: null,        // 旧: Supabase のログイン状態。今は localStorage の sb_session_v1（他アプリと共通）
    pending: [],       // まだ送れていないセッション
    pendingOps: [],    // まだ送れていない分野の改名・削除
    pendingEdits: [],  // 時間を直したが、まだ送れていない記録のID
  };
}

function loadSettings() {
  let s = {};
  try { s = JSON.parse(localStorage.getItem(SET_KEY)) || {}; } catch (e) {}
  settings = Object.assign(defaultSettings(), s);
  if (!settings.deviceId) settings.deviceId = 'mb-' + uid();
  if (!Array.isArray(settings.pending))    settings.pending = [];
  if (!Array.isArray(settings.pendingOps)) settings.pendingOps = [];
  if (!Array.isArray(settings.pendingEdits)) settings.pendingEdits = [];
  saveSettings();
}
function saveSettings() {
  try { localStorage.setItem(SET_KEY, JSON.stringify(settings)); } catch (e) { saveFailed(e); }
}

/* 保存に失敗したら知らせる（以前は黙って捨てていたので、容量不足などで記録が残らなくても気づけなかった） */
let saveFailedAt = 0;
function saveFailed(e) {
  if (Date.now() - saveFailedAt < 10000) return;   // 続けて出さない
  saveFailedAt = Date.now();
  try { toast('端末に保存できませんでした。空き容量を確認し、書出タブの JSON で控えを取ってください'); } catch (_) {}
}

/* Supabase（わんにゃんメモリーと同じプロジェクト）

   ログイン情報は他アプリ（本棚・買い物メモなど）と同じ localStorage のキーに置く。
   同じ保存領域で開いている限り、どれか1つでログインすれば全部に効く。
   （iPhoneのホーム画面に別々に追加したものは保存領域自体が分かれるので共有されない）

   以前は settings.auth に持っていたが、createSupa はスクリプト読み込み時に
   一度だけ load() を呼ぶのに対し、settings が入るのは init() の loadSettings() ＝もっと後。
   そのため保存済みのログイン情報が毎回 null として読まれ、開くたびにログアウトしていた。
   localStorage から直接読めば読み込み順に左右されない。

   他アプリの sync.js は expires_at をミリ秒、supa.js は秒で持っている。
   どちらが書いたものでも読めるように、桁で見分けて秒に直す。 */
const SESSION_KEY = 'sb_session_v1';

/* 最後にログインしたメールアドレス。ログイン欄にあらかじめ入れておくためだけのもので、
   パスワードは持たない（そちらは iPhone のパスワード保存に任せる）。
   キーは他アプリと共通なので、1つで入れれば他アプリの欄にも入っている。 */
const LAST_EMAIL_KEY = 'sb_last_email';

function readJson(key) {
  try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; }
}

function loadSharedSession() {
  let raw = readJson(SESSION_KEY);
  if (!raw || !raw.access_token) {
    // このアプリだけ設定の中に持っていた頃のもの。1回だけ共通のキーへ移す。
    const old = (readJson(SET_KEY) || {}).auth;
    if (!old || !old.access_token) return null;
    saveSharedSession(old);
    raw = readJson(SESSION_KEY);
    if (!raw) return null;
  }
  return {
    access_token:  raw.access_token,
    refresh_token: raw.refresh_token,
    expires_at:    raw.expires_at > 1e12 ? Math.floor(raw.expires_at / 1000) : raw.expires_at,
    user:          raw.user || { id: raw.user_id || null, email: raw.email || null },
  };
}

function saveSharedSession(s) {
  forgetLegacyAuth();
  if (!s || !s.access_token) { localStorage.removeItem(SESSION_KEY); return; }
  const u = s.user || {};
  localStorage.setItem(SESSION_KEY, JSON.stringify({
    access_token:  s.access_token,
    refresh_token: s.refresh_token,
    expires_at:    s.expires_at * 1000,        // 他アプリに合わせてミリ秒で書く
    user_id: u.id || null,                     // 他アプリはこの形で読む
    email:   u.email || null,
    user:    { id: u.id || null, email: u.email || null },
  }));
}

/* 引き継いだあとの古いコピーは消す。残しておくと、ログアウトしても
   次に開いたときに settings.auth から復活してしまう。 */
function forgetLegacyAuth() {
  const raw = readJson(SET_KEY);
  if (raw && raw.auth) { raw.auth = null; localStorage.setItem(SET_KEY, JSON.stringify(raw)); }
  if (settings) settings.auth = null;
}

const supa = createSupa({ load: loadSharedSession, save: saveSharedSession });

function queueSession(field, s) {
  settings.pending.push({ id: s.id, field, start: s.start, end: s.end, hours: s.hours, dev: s.dev });
  saveSettings();
}
function queueOp(op) { settings.pendingOps.push(op); saveSettings(); }

/* サーバーにまだ無いセッションを、分野名を添えて集める。
   data.fields[名前].sessions は分野名を持たないので、ここで付け直す。 */
function missingSessions(d, remoteIds) {
  const have = new Set(remoteIds || []);
  const out = [];
  Object.entries((d && d.fields) || {}).forEach(([name, f]) => {
    (f.sessions || []).forEach(s => {
      if (!have.has(s.id)) out.push({ id: s.id, field: name, start: s.start, end: s.end, hours: s.hours, dev: s.dev });
    });
  });
  return out;
}

function loadData() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(DATA_KEY)); } catch (e) {}
  data = raw ? migrateData(raw, settings.deviceId) : createDefaultData();
  touchDevice(data, settings.deviceId, settings.deviceName);
}
function saveData() {
  try { localStorage.setItem(DATA_KEY, JSON.stringify(data)); } catch (e) { saveFailed(e); }
}

/* 時間を直した記録（pendingEdits）を、分野名を添えて集める */
function editedSessions(d, ids) {
  const want = new Set(ids || []);
  const out = [];
  if (!want.size) return out;
  Object.entries((d && d.fields) || {}).forEach(([name, f]) => {
    (f.sessions || []).forEach(s => {
      if (want.has(s.id)) out.push({ id: s.id, field: name, start: s.start, end: s.end, hours: s.hours, dev: s.dev });
    });
  });
  return out;
}

/* 自分の「いま記録中」は自分が一番よく知っている。読み込んだ側で上書きさせない
   （端末の時計がずれていると、止めた直後に「まだ記録中」に戻ることがある） */
function mergeKeepingMyLive(local, remote) {
  const mine = local && local.live && local.live[me()] ? { ...local.live[me()] } : null;
  const out = mergeData(local, remote);
  if (mine && (!mine.active || out.fields[mine.field])) out.live[me()] = mine;
  return out;
}

/* ── トースト ────────────────────────────────────────────────────────── */
let toastTimer = null;
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), text.length > 30 ? 5000 : 2200);
}
function msg(id, text, ok) {
  const el = $(id);
  el.className = ok ? 'msg-ok' : 'msg-err';
  el.textContent = text;
  el.style.display = 'block';
}

/* ── 同期 ────────────────────────────────────────────────────────────── */
function syncEnabled() { return supa.signedIn(); }

function setSyncUI(state, text) {
  const btn = $('sync-btn'), line = $('sync-line');
  btn.className = state === 'syncing' ? 'busy' : state === 'error' ? 'err' : state === 'ok' ? 'ok' : '';
  line.className = state === 'error' ? 'err' : '';
  const n = settings.pending.length + settings.pendingOps.length + settings.pendingEdits.length;
  line.textContent = text + (n && state !== 'syncing' ? `（未送信 ${n}件）` : '');
}

async function doSync(push) {
  if (!syncEnabled()) { setSyncUI('off', '未ログイン（設定タブから）'); return { ok: false, error: 'ログインしてください' }; }
  if (syncing) return { ok: false, error: '同期中です' };
  syncing = true;
  setSyncUI('syncing', '同期中…');
  try {
    touchDevice(data, me(), settings.deviceName);

    if (push) {
      // 分野の改名・削除を先に反映してから記録を送る
      while (settings.pendingOps.length) {
        const op = settings.pendingOps[0];
        if (op.type === 'rename') await supa.renameFieldRows(op.from, op.to);
        else if (op.type === 'delete') await supa.deleteFieldRows(op.field);
        settings.pendingOps.shift();
        saveSettings();
      }
    }

    // 先に読んで合わせてから送る。
    // 以前は「送ってから読む」順で、分野の構造を丸ごと上書きしていたため、
    // 他の端末で足した・消した・改名した分野が、こちらの古い構造でいったん消されていた。
    // 書き込みは「読んだ時刻のままなら」の条件付き。間に他の端末が書いていたら読み直す（最大3回）。
    for (let tries = 0; ; tries++) {
      const { data: remote, stateAt } = await supa.pullWithMeta();
      data = mergeKeepingMyLive(data, remote);
      saveData();
      if (!push) break;

      const remoteIds = await supa.fetchSessionIds();
      // 消した記録の行がサーバーに残っていれば消す（古い版の端末が送り直した分も）
      const tomb = data.deletedSessions || {};
      const stale = remoteIds.filter(id => tomb[id]);
      if (stale.length) await supa.deleteSessionRows(stale);
      // 送信漏れの拾い直し。
      // 送信待ちキューに入った分しか送っていなかったので、ログインする前に記録した
      // セッションが永久に上がらなかった。サーバーにあるIDと突き合わせて、
      // 足りないものを毎回送り直す。同じIDは上書きされるだけなので重複しない。
      const missing = missingSessions(data, remoteIds.filter(id => !tomb[id]));
      const have = new Set(missing.map(x => x.id));
      const edits = editedSessions(data, settings.pendingEdits).filter(x => !have.has(x.id));
      await supa.uploadSessions(missing.concat(edits));
      // 送り終えた修正は印を外す（以後はサーバーの値と同じなので、別の端末の新しい修正を受け入れられる）
      if (edits.length) {
        const sent = new Set(edits.map(x => x.id));
        Object.values(data.fields).forEach(f => f.sessions.forEach(x => { if (sent.has(x.id)) delete x.editedAt; }));
      }
      settings.pending = [];
      settings.pendingEdits = [];
      saveSettings();
      saveData();

      if (await supa.pushState(data, stateAt)) break;
      if (tries >= 2) throw new Error('他の端末と同時に更新されました。少し待ってもう一度同期してください');
    }
    if (push) await supa.upsertLive(me(), settings.deviceName, (data.live || {})[me()]);

    if (!data.fields[settings.currentField]) {
      settings.currentField = orderedFieldNames(data)[0] || '';
    }
    saveSettings();
    saveData();
    renderAll();
    renderSettingsInputs();
    setSyncUI('ok', '同期済み ' + formatDate(Date.now()));
    return { ok: true };
  } catch (e) {
    saveSettings();
    setSyncUI('error', String(e.message || e));
    return { ok: false, error: String(e.message || e) };
  } finally {
    syncing = false;
  }
}

let pushTimer = null;
function schedulePush() {
  if (!syncEnabled() || !settings.autoSync) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => doSync(true), 1500);
}

function startSyncLoops() {
  // 画面を見ている間は定期的に取りに行く
  setInterval(() => {
    if (document.visibilityState === 'visible' && syncEnabled() && settings.autoSync && !syncing) doSync(false);
  }, 60 * 1000);

  // 記録中は生存を知らせる（送るのは1行だけなので軽い）
  setInterval(async () => {
    if (!iAmRunning()) return;
    heartbeat(data, me());
    saveData();
    if (!syncEnabled() || !settings.autoSync || syncing) return;
    try { await supa.upsertLive(me(), settings.deviceName, data.live[me()]); }
    catch (e) { setSyncUI('error', String(e.message || e)); }
  }, 45 * 1000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && syncEnabled() && settings.autoSync) doSync(false);
  });
}

/* ── 描画 ────────────────────────────────────────────────────────────── */
function devChip(devId) {
  return `<span class="chip-d ${devId === me() ? 'me' : 'other'}">${esc(deviceName(data, devId))}</span>`;
}
/* 端末別の内訳。
   合計は呼び出し側がすでに出しているので、ここは内訳だけを畳んで持つ。
   端末を2台以上使うと、チップが横に並んで時間が読み取りづらくなっていた。
   1台しか記録が無いときは畳む意味がないのでそのまま出す。 */
function devFoldHTML(byDev) {
  const ids = Object.keys(byDev).sort((a, b) => byDev[b] - byDev[a]);
  if (!ids.length) return '<div class="devfold-none">記録なし</div>';
  if (ids.length === 1) {
    return `<div class="devfold-flat">${devChip(ids[0])} <b>${formatHours(byDev[ids[0]])}</b></div>`;
  }
  const total = ids.reduce((t, id) => t + byDev[id], 0);
  return `<details class="devfold">
    <summary>端末別の内訳（${ids.length}台）</summary>
    <div class="devfold-body">${ids.map(id => {
      const pct = total > 0 ? Math.round((byDev[id] / total) * 100) : 0;
      return `<div class="devfold-row">${devChip(id)}<b>${formatHours(byDev[id])}</b><span class="devfold-pct">${pct}%</span></div>`;
    }).join('')}</div>
  </details>`;
}

function renderAll() {
  if (!data || !settings) return;
  renderChips('field-chips');
  renderChips('hist-chips');
  renderLevel();
  renderTimer();
  renderLive();
  renderSummary();
  renderHistory();
  renderFieldsList();
  renderStats();
  renderDeviceList();
}

function renderChips(containerId) {
  const c = $(containerId);
  c.innerHTML = '';
  const running = {};
  Object.values(data.live || {}).forEach(l => { if (l.active) running[l.field] = true; });
  const forHistory = containerId === 'hist-chips';
  if (forHistory) {
    // 履歴タブだけ「全分野」。選んでも記録する分野は変わらない
    const b = document.createElement('button');
    b.className = 'chip-f all' + (histAll ? ' on' : '');
    b.textContent = '全分野';
    b.addEventListener('click', () => { histAll = true; histLimit = 200; renderChips('hist-chips'); renderHistory(); });
    c.appendChild(b);
  }
  orderedFieldNames(data).forEach(name => {
    const b = document.createElement('button');
    const on = name === curField() && !(forHistory && histAll);
    b.className = 'chip-f' + (on ? ' on' : '') + (iAmRunning() && name !== curField() ? ' locked' : '');
    b.innerHTML = (running[name] ? '<span class="dot">●</span>' : '') + esc(name);
    b.addEventListener('click', () => {
      if (forHistory && histAll) {
        if (name !== curField() && iAmRunning()) return;
        histAll = false;
        if (name === curField()) { renderChips('hist-chips'); renderHistory(); return; }
      }
      switchField(name);
    });
    c.appendChild(b);
  });
}

function renderLevel() {
  const name = curField();
  if (!data.fields[name]) return;
  const h = fieldLiveHours(data, name);
  const li = getLevelInfo(h);
  $('m-level').textContent     = li.level;
  $('m-title').textContent     = getTitle(li.level);
  $('m-field-sub').textContent = `${name} — Lv.${li.level} / 100`;
  $('m-xp').style.width        = `${li.progress * 100}%`;
  $('m-total').textContent     = `累計 ${formatHours(h)}`;
  $('m-pct').textContent       = `${(li.progress * 100).toFixed(1)}%`;
  $('m-next').textContent      = `次Lv ${formatHours(li.hoursToNext)}`;
  $('m-devline').innerHTML     = devFoldHTML(fieldLiveByDevice(data, name));
}

function renderTimer() {
  const el = $('m-timer-area');
  if (iAmRunning()) {
    const sec = Math.max(0, Math.floor((Date.now() - data.live[me()].startedAt) / 1000));
    el.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:center;gap:10px;margin-bottom:6px;">
        <span class="pulse-dot"></span><span class="elapsed">${formatDuration(sec)}</span>
      </div>
      <div style="font-size:10px;color:var(--dim);margin-bottom:16px;letter-spacing:2px;">
        ＋${(sec/3600).toFixed(5)} h — ${esc(curField())}
      </div>
      <button class="btn-big btn-stop" id="btn-toggle">■ STOP</button>`;
  } else {
    el.innerHTML = `
      <div style="font-size:11px;color:var(--dim);margin-bottom:18px;letter-spacing:2px;">作業を開始してください</div>
      <button class="btn-big btn-start" id="btn-toggle">▶ START</button>`;
  }
  $('btn-toggle').addEventListener('click', () => { iAmRunning() ? handleStop() : handleStart(); });
}

function renderLive() {
  const entries = liveEntries(data).filter(e => e.dev !== me());
  const panel = $('live-panel');
  if (!entries.length) { panel.style.display = 'none'; return; }
  panel.style.display = '';
  $('m-live').innerHTML = entries.map(e => `
    <div class="live-box">
      <div class="top">
        <div>
          <span class="pulse-dot blue" style="${e.stale ? 'animation:none;opacity:.3;' : ''}"></span>
          <span style="color:var(--blue);margin-left:6px;">${esc(e.name)}</span>
          <span style="color:var(--dim);"> が </span>
          <span style="color:var(--text);">${esc(e.field)}</span>
        </div>
        <span class="t">${formatDuration(e.seconds)}</span>
      </div>
      <div class="sub">開始 ${formatDate(e.startedAt)}${e.stale ? ' — <span style="color:var(--red)">しばらく応答がありません</span>' : ''}</div>
    </div>`).join('');
}

function renderSummary() {
  $('m-summary').innerHTML = orderedFieldNames(data).map(name => {
    const h = fieldLiveHours(data, name);
    const li = getLevelInfo(h);
    return `
      <div style="margin-bottom:14px;">
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:5px;gap:8px;">
          <span style="font-family:'Cinzel',serif;color:${name === curField() ? 'var(--goldb)' : 'var(--text)'};">${esc(name)}</span>
          <span style="color:var(--dim);font-size:10px;">Lv.${li.level} ${getTitle(li.level)} — ${formatHours(h)}</span>
        </div>
        <div class="xp-track"><div class="xp-fill" style="width:${li.progress*100}%"></div></div>
        ${devFoldHTML(fieldLiveByDevice(data, name))}
      </div>`;
  }).join('');
}

function renderHistory() {
  let sessions, shown;
  if (histAll) {
    sessions = [];
    Object.entries(data.fields).forEach(([name, f]) => f.sessions.forEach(s => sessions.push({ s, name })));
    sessions.sort((a, b) => b.s.start - a.s.start);
    $('hist-title').textContent = `全分野 — ${sessions.length}件`;
    $('hist-devline').innerHTML = devFoldHTML(totalByDevice(data));
    shown = sessions.slice(0, histLimit);
  } else {
    const name = curField();
    const f = data.fields[name];
    if (!f) return;
    sessions = [...f.sessions].sort((a, b) => b.start - a.start).map(s => ({ s, name }));
    $('hist-title').textContent = `${name} — ${sessions.length}件`;
    $('hist-devline').innerHTML = devFoldHTML(fieldByDevice(f));
    shown = sessions;
  }
  const list = $('hist-list');
  list.innerHTML = sessions.length
    ? shown.map(({ s, name }) => `
        <div class="srow" data-id="${esc(s.id)}">
          <div class="srow-top">
            <span>${histAll ? `<span class="srow-field">${esc(name)}</span>` : ''}${formatDate(s.start)} ${devChip(s.dev)}</span>
            <span style="color:var(--gold);">${formatDuration(Math.round(s.hours * 3600))}</span>
          </div>
          <div class="srow-actions">
            <button class="btn btn-sm" data-a="edit-session">時間を直す</button>
            <button class="btn btn-red" data-a="delete-session">削除</button>
          </div>
        </div>`).join('') +
      (shown.length < sessions.length ? `<button class="btn btn-sm hist-more" id="hist-more">さらに表示（残り${sessions.length - shown.length}件）</button>` : '')
    : '<div style="color:var(--dim);text-align:center;padding:20px 0;">履歴なし</div>';
  list.querySelectorAll('[data-a]').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.closest('.srow').dataset.id;
      if (btn.dataset.a === 'edit-session') doEditSession(id);
      else doDeleteSession(id);
    });
  });
  const more = $('hist-more');
  if (more) more.addEventListener('click', () => { histLimit += 200; renderHistory(); });
}

function findSession(id) {
  for (const [name, f] of Object.entries(data.fields)) {
    const s = f.sessions.find(x => x.id === id);
    if (s) return { s, name };
  }
  return null;
}

const SYNC_NOTE = () => syncEnabled() ? '\n\n同期中なので、PC など同じアカウントのすべての端末とクラウドからも消えます。' : '';

function doDeleteSession(id) {
  const hit = findSession(id);
  if (!hit) return;
  const { s, name } = hit;
  if (!confirm(`この記録を削除しますか？\n\n${name}　${formatDate(s.start)} から ${formatDuration(Math.round(s.hours * 3600))}（${deviceName(data, s.dev)}）${SYNC_NOTE()}`)) return;
  const r = deleteSessionFrom(data, id);
  if (!r.ok) { toast(r.error); return; }
  settings.pending = settings.pending.filter(x => x.id !== id);
  settings.pendingEdits = settings.pendingEdits.filter(x => x !== id);
  saveSettings(); saveData(); renderAll(); schedulePush();
  toast('削除しました');
}

/* 分で聞いて、0より大きい値を時間で返す。やめたら null */
function askMinutes(message, defMin) {
  for (;;) {
    const v = prompt(message, String(defMin));
    if (v === null) return null;
    const m = Number(String(v).replace(/[^\d.]/g, ''));
    if (Number.isFinite(m) && m > 0) return m;
    alert('1以上の分数を数字で入れてください');
  }
}

function doEditSession(id) {
  const hit = findSession(id);
  if (!hit) return;
  const { s, name } = hit;
  const cur = Math.max(1, Math.round(s.hours * 60));
  const m = askMinutes(`${name}　${formatDate(s.start)} からの記録\n実際に作業した時間を「分」で入れてください（今は ${cur}分）`, cur);
  if (m === null) return;
  const r = editSessionHours(data, id, m / 60);
  if (!r.ok) { toast(r.error); return; }
  if (!settings.pendingEdits.includes(id)) settings.pendingEdits.push(id);
  settings.pending.forEach(x => { if (x.id === id) { x.hours = r.session.hours; x.end = r.session.end; } });
  saveSettings(); saveData(); renderAll(); schedulePush();
  toast(`${formatDuration(Math.round(r.session.hours * 3600))} に直しました`);
}

function renderFieldsList() {
  const c = $('fields-list');
  c.innerHTML = '';
  const names = orderedFieldNames(data);
  const gTotal = grandTotal(data);   // 「全体の何%か」を出すため
  names.forEach(name => {
    const f = data.fields[name];
    const h = fieldTotal(f);
    const li = getLevelInfo(h);
    const share = gTotal > 0 ? Math.round((h / gTotal) * 100) : 0;
    const isCur  = name === curField();
    const isConf = confirmDeleteField === name;
    const isEdit = editingField === name;
    const running = Object.values(data.live || {}).some(l => l.active && l.field === name);

    let actions = '';
    if (!iAmRunning() && !isCur) actions += `<button class="btn btn-sm" data-a="select">選択</button>`;
    actions += `<button class="btn btn-sm" data-a="edit">名前</button>`;
    if (!isCur && !running && names.length > 1) actions += `<button class="btn btn-red" data-a="delete">削除</button>`;

    let extra = '';
    if (isEdit) {
      extra = `<div class="edit-row">
        <input class="inp" id="edit-inp" value="${esc(name)}" placeholder="新しい名前">
        <button class="btn btn-sm" data-a="save-edit">保存</button>
        <button class="btn btn-sm" data-a="cancel-edit">✕</button></div>`;
    }
    if (isConf) {
      extra = `<div class="confirm-zone">
        <span>削除すると「${esc(name)}」の記録 ${fieldSessionCount(f)}件・${formatHours(h)} がすべて消えます。${syncEnabled() ? 'ログイン中なので、PC など同じアカウントのすべての端末とクラウドからも消えます。' : ''}元に戻せないので、心配なら先に控えを取ってください。</span>
        <button class="btn btn-sm" data-a="export-before-delete">控えを取る（JSON）</button>
        <button class="btn btn-red" data-a="confirm-delete">削除する</button>
        <button class="btn btn-sm" data-a="cancel-delete">やめる</button></div>`;
    }

    const card = document.createElement('div');
    card.className = `fcard${isCur ? ' sel' : ''}`;
    card.innerHTML = `
      <div class="fcard-top">
        <span class="fcard-name ${isCur ? 'cur' : ''}">${esc(name)}${isCur ? ' <span style="font-size:9px;color:var(--goldd);">◆</span>' : ''}${running ? ' <span style="font-size:9px;color:var(--green);">●</span>' : ''}</span>
        <div class="fcard-actions">${actions}</div>
      </div>
      <div class="fcard-meta">Lv.${li.level} — ${esc(getTitle(li.level))} — ${formatHours(h)} — ${fieldSessionCount(f)}回 — 全体の${share}%</div>
      <div class="xp-track"><div class="xp-fill" style="width:${li.progress*100}%"></div></div>
      ${devFoldHTML(fieldByDevice(f))}
      ${extra}`;

    card.querySelectorAll('[data-a]').forEach(btn => {
      btn.addEventListener('click', () => {
        const a = btn.dataset.a;
        if (a === 'select')             switchField(name);
        else if (a === 'edit')          { editingField = name; confirmDeleteField = null; renderFieldsList(); }
        else if (a === 'delete')        { confirmDeleteField = name; editingField = null; renderFieldsList(); }
        else if (a === 'cancel-delete') { confirmDeleteField = null; renderFieldsList(); }
        else if (a === 'cancel-edit')   { editingField = null; renderFieldsList(); }
        else if (a === 'confirm-delete') doDeleteField(name);
        else if (a === 'export-before-delete') exportJson();
        else if (a === 'save-edit')     { const i = $('edit-inp'); if (i) doRenameField(name, i.value.trim()); }
      });
    });
    c.appendChild(card);
  });
}

function renderStats() {
  const total = grandTotal(data);
  $('data-stats').innerHTML =
    orderedFieldNames(data).map(name => {
      const h = fieldTotal(data.fields[name]);
      return `<div style="display:flex;justify-content:space-between;font-size:11px;color:var(--dim);margin-bottom:5px;gap:8px;">
        <span style="font-family:'Cinzel',serif;color:var(--text);">${esc(name)}</span>
        <span>${formatHours(h)} / Lv.${getLevel(h)}</span></div>`;
    }).join('') +
    `<hr class="divider">
     ${devFoldHTML(totalByDevice(data))}
     <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--gold);margin-top:9px;">
       <span>総計</span><span>${formatHours(total)}</span></div>`;
}

function renderDeviceList() {
  const ids = activeDeviceIds(data);
  const totals = totalByDevice(data);
  $('device-list').innerHTML = ids.length
    ? ids.map(id => {
        const d = (data.devices || {})[id] || {};
        return `<div style="display:flex;justify-content:space-between;font-size:11px;margin-bottom:8px;gap:8px;">
          <span>${devChip(id)} ${id === me() ? '<span style="font-size:9px;color:var(--goldd)">この端末</span>' : ''}</span>
          <span style="color:var(--dim);text-align:right;">${formatHours(totals[id] || 0)}${d.lastSeen ? '<br>最終 ' + formatDate(d.lastSeen) : ''}</span>
        </div>`;
      }).join('')
    : '<div class="note">まだ記録がありません。</div>';
}

/* ── 操作 ────────────────────────────────────────────────────────────── */
function handleStart() {
  if (iAmRunning()) return;
  startSession(data, me(), curField());
  touchDevice(data, me(), settings.deviceName);
  saveData(); renderAll(); schedulePush();
}

const LONG_SESSION_H = 4;   // これより長いと止め忘れを疑って聞く

function handleStop() {
  if (!iAmRunning()) return;
  const field = data.live[me()].field;
  const elapsedH = (Date.now() - data.live[me()].startedAt) / 3_600_000;
  let fixMin = null;
  if (elapsedH > LONG_SESSION_H) {
    // 止め忘れたまま何時間も経つと、そのまま記録されて消せなかった
    const full = Math.round(elapsedH * 60);
    fixMin = askMinutes(`${formatDuration(Math.round(elapsedH * 3600))} 経っています。止め忘れていませんか？\n\n実際に作業した時間を「分」で入れてください。そのままでよければ OK。\nキャンセルすると記録を続けます。`, full);
    if (fixMin === null) return;
    if (fixMin >= full) fixMin = null;
  }
  const s = stopSession(data, me());
  if (s && fixMin !== null) {
    s.hours = fixMin / 60;
    s.end = s.start + Math.round(fixMin * 60000);
  }
  if (s) queueSession(field, s);
  saveData(); renderAll(); schedulePush();
  if (s) toast(`${formatDuration(Math.round(s.hours * 3600))} 記録しました`);
}

function switchField(name) {
  if (iAmRunning() || name === curField() || !data.fields[name]) return;
  settings.currentField = name;
  saveSettings();
  confirmDeleteField = null; editingField = null;
  renderAll();
}

function doDeleteField(name) {
  const r = deleteFieldFrom(data, name);
  confirmDeleteField = null;
  if (!r.ok) { toast(r.error); renderFieldsList(); return; }
  queueOp({ type: 'delete', field: name });
  settings.pending = settings.pending.filter(s => s.field !== name);
  if (curField() === name) { settings.currentField = orderedFieldNames(data)[0] || ''; }
  saveSettings();
  saveData(); renderAll(); schedulePush();
}

function doRenameField(oldName, newName) {
  const r = renameFieldIn(data, oldName, newName);
  if (!r.ok) { toast(r.error); return; }
  editingField = null;
  queueOp({ type: 'rename', from: oldName, to: newName });
  settings.pending.forEach(s => { if (s.field === oldName) s.field = newName; });
  if (curField() === oldName) { settings.currentField = newName; }
  saveSettings();
  saveData(); renderAll(); schedulePush();
}

$('btn-add-field').addEventListener('click', () => {
  const inp = $('new-field-inp');
  const r = addFieldTo(data, inp.value);
  if (!r.ok) { msg('add-field-msg', r.error, false); return; }
  $('add-field-msg').style.display = 'none';
  inp.value = '';
  saveData(); renderAll(); schedulePush();
  toast('追加しました');
});

/* ── Obsidian 書き出し ───────────────────────────────────────────────── */
function notesNow() {
  return buildObsidianNotes(data, { deviceLabel: settings.deviceName });
}
function stamp() { return isoDate(new Date()); }

$('btn-obs-zip').addEventListener('click', async () => {
  const enc = new TextEncoder();
  const files = notesNow().map(n => ({ name: `${OBS_FOLDER}/${n.path}`, data: enc.encode(n.text) }));
  const r = await shareOrDownload(buildZip(files), `達人への道_obsidian_${stamp()}.zip`);
  if (r !== 'cancelled') msg('obs-msg', `${files.length}件のノートを書き出しました`, true);
});

$('btn-obs-single').addEventListener('click', async () => {
  const notes = notesNow();
  const parts = [notes[0].text];
  notes.slice(1).forEach(n => {
    parts.push('\n---\n');
    parts.push(n.text.replace(/^---[\s\S]*?\n---\n/, ''));   // frontmatter は先頭だけ有効
  });
  const blob = new Blob([parts.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const r = await shareOrDownload(blob, `達人への道_${stamp()}.md`);
  if (r !== 'cancelled') msg('obs-msg', '1ファイルにまとめて書き出しました', true);
});

$('btn-obs-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(notesNow()[0].text);
    msg('obs-msg', 'サマリーをコピーしました。Obsidianで貼り付けてください。', true);
  } catch (e) {
    msg('obs-msg', 'コピーできませんでした: ' + (e.message || e), false);
  }
});

/* ── JSON ────────────────────────────────────────────────────────────── */
async function exportJson() {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  await shareOrDownload(blob, `tatsujin_${stamp()}.json`);
}
$('btn-json-export').addEventListener('click', exportJson);

$('btn-json-import').addEventListener('click', () => $('json-file').click());
$('json-file').addEventListener('change', async e => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const imported = JSON.parse(await file.text());
    if (!imported.fields) throw new Error('無効なフォーマットです');
    const before = grandTotal(data);
    const had = new Set();
    Object.values(data.fields).forEach(f => f.sessions.forEach(s => had.add(s.id)));
    data = mergeData(data, migrateData(imported, 'imported'));
    // 増えた分は未送信として積んでおく
    Object.entries(data.fields).forEach(([name, f]) =>
      f.sessions.forEach(s => { if (!had.has(s.id)) queueSession(name, s); }));
    saveData(); renderAll(); schedulePush();
    msg('json-msg', `合流しました（${formatHours(before)} → ${formatHours(grandTotal(data))}）`, true);
  } catch (err) {
    msg('json-msg', String(err.message || err), false);
  }
  e.target.value = '';
});

/* ── 設定 ────────────────────────────────────────────────────────────── */
function renderSettingsInputs() {
  $('device-name').value = settings.deviceName || '';
  $('device-id').textContent = settings.deviceId;
  $('auto-sync').checked = settings.autoSync !== false;
  const user = supa.currentUser();
  $('auth-out').style.display = supa.signedIn() ? 'none' : '';
  $('auth-in').style.display  = supa.signedIn() ? '' : 'none';
  $('auth-who').textContent   = user ? user.email : '';
  // 前に使ったアドレスを入れておく（打ち直さなくて済むように）
  if (!supa.signedIn() && !$('auth-email').value) {
    $('auth-email').value = localStorage.getItem(LAST_EMAIL_KEY) || '';
  }
  $('pending-count').textContent = settings.pending.length + settings.pendingOps.length + settings.pendingEdits.length;
}

$('btn-save-device').addEventListener('click', () => {
  settings.deviceName = $('device-name').value.trim() || 'スマホ';
  saveSettings();
  touchDevice(data, me(), settings.deviceName);
  saveData(); renderAll(); schedulePush();
  toast('保存しました');
});

$('auto-sync').addEventListener('change', () => { settings.autoSync = $('auto-sync').checked; saveSettings(); });

function authInputs() {
  return { email: $('auth-email').value.trim(), password: $('auth-pass').value };
}

/* click ではなく submit で受ける。iPhoneのパスワード保存はフォームの送信を合図に
   「保存しますか？」を出すので、ここを click にすると候補に載らない。 */
$('auth-out').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const { email, password } = authInputs();
  if (!email || !password) { msg('sync-msg', 'メールアドレスとパスワードを入力してください', false); return; }
  msg('sync-msg', 'ログイン中…', true);
  try {
    const user = await supa.signIn(email, password);
    localStorage.setItem(LAST_EMAIL_KEY, email);
    $('auth-pass').value = '';
    renderSettingsInputs();
    msg('sync-msg', `ログインしました（${user.email}）`, true);
    await doSync(true);
  } catch (e) {
    $('auth-pass').value = '';
    msg('sync-msg', String(e.message || e), false);
  }
});

$('btn-signup').addEventListener('click', async () => {
  const { email, password } = authInputs();
  if (!email || !password) { msg('sync-msg', 'メールアドレスとパスワードを入力してください', false); return; }
  msg('sync-msg', '登録中…', true);
  try {
    const r = await supa.signUp(email, password);
    localStorage.setItem(LAST_EMAIL_KEY, email);
    $('auth-pass').value = '';
    renderSettingsInputs();
    if (r.confirmed) { msg('sync-msg', '登録してログインしました', true); await doSync(true); }
    else msg('sync-msg', '確認メールを送りました。メール内のリンクを開いてから、もう一度ログインしてください', true);
  } catch (e) {
    $('auth-pass').value = '';
    msg('sync-msg', String(e.message || e), false);
  }
});

$('btn-signout').addEventListener('click', () => {
  supa.signOut();
  renderSettingsInputs();
  setSyncUI('off', '未ログイン（設定タブから）');
  msg('sync-msg', 'ログアウトしました（この端末の記録は消えません）', true);
});

$('btn-sync-now').addEventListener('click', async () => {
  msg('sync-msg', '同期中…', true);
  const r = await doSync(true);
  msg('sync-msg', r.ok ? '同期しました' : r.error, r.ok);
});

$('sync-btn').addEventListener('click', () => doSync(true));

/* ── タブ ────────────────────────────────────────────────────────────── */
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const s = btn.dataset.screen;
    document.querySelectorAll('.screen').forEach(el => el.classList.toggle('active', el.id === 'screen-' + s));
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b === btn));
    if (s === 'fields') { confirmDeleteField = null; editingField = null; }
    renderAll();
    document.querySelector('main').scrollTop = 0;
  });
});

/* ── 起動 ────────────────────────────────────────────────────────────── */
function init() {
  loadSettings();
  loadData();
  if (!data.fields[settings.currentField]) {
    settings.currentField = orderedFieldNames(data)[0] || '';
    saveSettings();
  }
  saveData();
  renderSettingsInputs();
  renderAll();
  setSyncUI(syncEnabled() ? 'idle' : 'off', syncEnabled() ? '同期の準備ができています' : '未ログイン（設定タブから）');

  clearInterval(tickTimer);
  tickTimer = setInterval(() => {
    if (Object.values(data.live || {}).some(l => l.active)) { renderLevel(); renderTimer(); renderLive(); }
  }, 1000);

  startSyncLoops();
  if (syncEnabled()) doSync(true);
}

init();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}

// ========== 新しい版への自動切り替え ==========
// ホーム画面のアプリは開きっぱなしで何日も読み直されないことがあり、新しい版を配っても
// 古い画面のまま同期し続けていた（古い版は他の端末の変更を上書きしてしまう）。
//   - 画面に戻るたびに新しい版が無いか確認する
//   - 新しい版が引き継いだら1回だけ読み直す。ただし入力中（文字の入力欄にカーソルがある、
//     入力画面やダイアログが開いている）の間は、書きかけが消えないよう閉じるまで待つ
(function autoUpdate() {
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;   // 初めて入るときは読み直さない
  let pending = false;

  function busy() {
    const a = document.activeElement;
    if (a && (a.isContentEditable || /^(TEXTAREA|SELECT)$/.test(a.tagName) ||
        (a.tagName === 'INPUT' && !/^(button|submit|reset|checkbox|radio|range|color|file)$/i.test(a.type)))) return true;
    return [...document.querySelectorAll('dialog[open]')].some(el => {
      if (!el.getClientRects().length) return false;
      const cs = getComputedStyle(el);
      // 透明度は開く動きの途中の値になるので見ない。押せる状態かどうかで判断する
      return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.pointerEvents !== 'none';
    });
  }
  function tryReload() {
    if (busy()) { setTimeout(tryReload, 2000); return; }
    location.reload();
  }
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || pending) return;
    pending = true;
    tryReload();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    navigator.serviceWorker.getRegistration().then(r => r && r.update()).catch(() => {});
  });
})();
