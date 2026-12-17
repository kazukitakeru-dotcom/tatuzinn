'use strict';
/* ============================================================================
   達人への道 — Supabase 同期
   Electron版（達人への道/supa.js）とスマホ版（tatsujin/supa.js）は同一内容。

   わんにゃんメモリーと同じプロジェクトに相乗りしている。
   テーブルは supabase.sql を参照（tatsujin_state / tatsujin_sessions / tatsujin_live）。

   設計
     - セッションは1件1行の追記のみ  → 端末間で衝突しない
     - 「いま記録中」は端末ごとに1行 → 上書き競合しない
     - 分野の構造（改名・削除）だけ小さな JSON を last-write-wins ＋ core.js のマージで扱う
   ========================================================================== */

const SUPA_URL = 'https://kafaarlosuvqxxlxpvgg.supabase.co';
/* publishable key は公開前提のもの。これ単体では何も読めない（anon は revoke 済み）。 */
const SUPA_KEY = 'sb_publishable_nSwOQo-YbEtDN_KTjBf80w_D6o0iLoA';

const _SK = (typeof module !== 'undefined' && module.exports)
  ? require('./core.js')
  : (typeof globalThis !== 'undefined' ? globalThis : window);

/* 日本語にしておくと原因が分かりやすいものだけ翻訳する */
function supaMessage(raw) {
  const s = String(raw || '');
  if (/invalid login credentials/i.test(s)) return 'メールアドレスかパスワードが違います';
  if (/email not confirmed/i.test(s))       return 'メールの確認がまだです。届いた確認メールのリンクを開いてください';
  if (/user already registered/i.test(s))   return 'このメールアドレスは登録済みです。ログインしてください';
  if (/password should be at least/i.test(s)) return 'パスワードが短すぎます（6文字以上）';
  if (/rate limit|too many/i.test(s))       return '試行が多すぎます。少し待ってからやり直してください';
  if (/schema cache|does not exist/i.test(s)) return 'テーブルがまだ作られていません（supabase.sql を実行してください）';
  if (/permission denied/i.test(s))         return 'テーブルの権限設定が足りません（supabase.sql を実行してください）';
  return s;
}

/* store: { load(): session|null, save(session|null): void } */
function createSupa(store) {
  let session = store.load() || null;

  function setSession(s) {
    session = s || null;
    store.save(session);
  }

  function normalizeSession(j) {
    if (!j || !j.access_token) return null;
    return {
      access_token:  j.access_token,
      refresh_token: j.refresh_token,
      expires_at:    j.expires_at || (Math.floor(Date.now() / 1000) + (j.expires_in || 3600)),
      user:          j.user ? { id: j.user.id, email: j.user.email } : (session && session.user) || null,
    };
  }

  async function request(url, opts) {
    let res;
    try {
      res = await fetch(url, opts);
    } catch (e) {
      // 「サーバーに届かなかった」のか「サーバーに断られた」のかを、
      // 呼び出し側が区別できるようにしておく。混同するとログイン情報を捨ててしまう。
      const err = new Error('ネットワークに接続できません');
      err.offline = true;
      throw err;
    }
    const text = await res.text();
    let body = null;
    if (text) { try { body = JSON.parse(text); } catch (e) { body = { message: text }; } }
    if (!res.ok) {
      const m = body && (body.error_description || body.msg || body.message || body.error);
      const err = new Error(supaMessage(m || `${res.status} ${res.statusText}`));
      err.status = res.status;
      throw err;
    }
    return body;
  }

  /* ── 認証 ── */
  async function authPost(path, body) {
    return request(SUPA_URL + '/auth/v1/' + path, {
      method: 'POST',
      headers: { 'apikey': SUPA_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function signUp(email, password) {
    const j = await authPost('signup', { email, password });
    if (j && j.access_token) { setSession(normalizeSession(j)); return { confirmed: true }; }
    return { confirmed: false };   // 確認メール待ち
  }

  async function signIn(email, password) {
    const j = await authPost('token?grant_type=password', { email, password });
    setSession(normalizeSession(j));
    return session.user;
  }

  /* 更新トークンは1回使うたびにサーバー側で作り替えられる（使い終わったものは無効になる）。
     つまり同じトークンで2回叩くと、2回目は必ず「無効」と言われる。
     pull() は3つのテーブルを Promise.all で同時に取りに行くので、対策が無いと
     3本が同時に「期限が近いから更新しよう」と判断して同じトークンを3回使い、
     1本だけ成功して残り2本が400 → ログイン情報を捨てる、が毎回起きていた。
     ＝1時間以上あけて開くたびにログインし直し。updating で1本にまとめる。 */
  let updating = null;

  async function refresh() {
    if (updating) return updating;                       // 先行している更新に相乗りする
    updating = withRefreshLock(doRefresh).finally(() => { updating = null; });
    return updating;
  }

  /* スマホ版は github.io の6アプリで保存先（sb_session_v1）を共有している。
     別のアプリやタブが同時に同じ更新トークンを使うと、Supabase が使い回しとみなして
     ログインごと無効にすることがあるので、Web Locks でオリジン全体の更新を1本ずつに並べる。
     PC版はこのファイルを Node（main.js）で動かしていて navigator が無いので、そのまま実行する。 */
  function withRefreshLock(fn) {
    const locks = (typeof navigator !== 'undefined' && navigator.locks && navigator.locks.request) ? navigator.locks : null;
    return locks ? locks.request('sb-token-refresh', fn) : fn();
  }

  async function doRefresh() {
    // 保存先を読み直す。別のアプリ／別のタブが先に更新していれば、そちらが今の正しいトークン。
    const stored = store.load();
    if (stored && stored.refresh_token) {
      if (!session || stored.refresh_token !== session.refresh_token) session = stored;
    }
    if (!session || !session.refresh_token) throw new Error('ログインが必要です');
    // 鍵を待っている間に、別のアプリ／タブが更新を済ませていれば、それをそのまま使う
    if (session.access_token && session.expires_at - Math.floor(Date.now() / 1000) >= 90) return;

    const used = session.refresh_token;
    try {
      const j = await authPost('token?grant_type=refresh_token', { refresh_token: used });
      setSession(normalizeSession(j));
    } catch (e) {
      // 通信できなかっただけならログイン情報は捨てない。
      // ここで捨てていたので、電波の悪い場所や機内モードで開くたびにログインし直しになっていた。
      if (e.offline) throw new Error('オフラインのため同期できません');
      // サーバーが「その更新トークンは無効」と答えたときだけログアウト扱いにする
      if (e.status === 400 || e.status === 401) {
        // ただし「他の誰かが先に使ったので無効」なだけかもしれない。
        // もう一度保存先を見て、新しいトークンに入れ替わっていたらそれで1回だけやり直す。
        const now = store.load();
        if (now && now.refresh_token && now.refresh_token !== used) {
          session = now;
          try {
            const j = await authPost('token?grant_type=refresh_token', { refresh_token: now.refresh_token });
            setSession(normalizeSession(j));
            return;
          } catch (e2) {
            // やり直しまで断られたら、下でログインし直しにする。
            // 以前はここで投げっぱなしになり、使えないログイン情報が残ったまま
            // Invalid Refresh Token: Already Used が出続けていた。
            if (e2.offline) throw new Error('オフラインのため同期できません');
            if (e2.status !== 400 && e2.status !== 401) throw e2;
          }
        }
        setSession(null);
        throw new Error('ログインの有効期限が切れました。もう一度ログインしてください');
      }
      throw e;   // サーバー側の一時的な不調（5xxなど）はそのまま伝える
    }
  }

  async function accessToken() {
    if (!session) throw new Error('ログインが必要です');
    if (session.expires_at - Math.floor(Date.now() / 1000) < 90) await refresh();
    return session.access_token;
  }

  function signOut() { setSession(null); }
  function signedIn() { return !!(session && session.access_token); }
  function currentUser() { return session ? session.user : null; }

  /* ── PostgREST ── */
  async function rest(path, opts) {
    opts = opts || {};
    const token = await accessToken();
    const headers = {
      'apikey': SUPA_KEY,
      'Authorization': 'Bearer ' + token,
      'Accept': 'application/json',
    };
    if (opts.body) headers['Content-Type'] = 'application/json';
    if (opts.prefer) headers['Prefer'] = opts.prefer;
    return request(SUPA_URL + '/rest/v1/' + path, {
      method: opts.method || 'GET',
      headers,
      body: opts.body,
    });
  }

  // 1回のGETには件数上限（1000件）がある。超えたぶんは静かに落ちるだけで
  // エラーにならないので、全部取れるまでページを送る。
  // 積み上げを続けるとセッションはいくらでも増えるため、これが無いと古い記録が消えて見える。
  const PAGE_SIZE = 1000;
  async function restAll(path) {
    const out = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = await rest(`${path}&limit=${PAGE_SIZE}&offset=${offset}`);
      out.push(...(page || []));
      if (!page || page.length < PAGE_SIZE) return out;
    }
  }

  const uid = () => (session && session.user ? session.user.id : null);
  const ts  = ms => new Date(ms).toISOString();
  const ms  = s  => (s ? Date.parse(s) : 0);

  /* ── 取得: 3つのテーブルを v2 データ構造に組み立てる ──
     pullWithMeta は、分野の構造の行を読んだ時刻（stateAt）も返す。
     pushState に渡すと「読んでから書くまでに他の端末が書いていたら書かない」になる。 */
  async function pull() { return (await pullWithMeta()).data; }

  async function pullWithMeta() {
    const [stateRows, sessionRows, liveRows] = await Promise.all([
      rest('tatsujin_state?select=doc,updated_at&limit=1'),
      restAll('tatsujin_sessions?select=id,field,started_at,ended_at,hours,device_id&order=started_at.desc,id.asc'),
      rest('tatsujin_live?select=device_id,device_name,field,started_at,active,updated_at'),
    ]);

    const stateAt = (stateRows && stateRows[0] && stateRows[0].updated_at) || null;
    const doc = (stateRows && stateRows[0] && stateRows[0].doc) || {};
    const d = _SK.normalizeData(doc);

    (sessionRows || []).forEach(r => {
      if (d.deletedSessions[r.id]) return;  // 消した記録（行の削除がまだ届いていないもの）
      // 行には保存当時の分野名が入っているので、改名をたどって今の名前に直す
      const name = _SK.resolveFieldName(d, r.field);
      const f = name ? d.fields[name] : null;
      if (!f) return;                       // 消された分野の残骸は取り込まない
      f.sessions.push({
        id: r.id, start: ms(r.started_at), end: ms(r.ended_at),
        hours: Number(r.hours), dev: r.device_id,
      });
    });

    (liveRows || []).forEach(r => {
      if (r.device_name) {
        d.devices[r.device_id] = { name: r.device_name, lastSeen: ms(r.updated_at) };
      }
      if (!r.field || !r.started_at) return;
      d.live[r.device_id] = {
        field: r.field,
        startedAt: ms(r.started_at),
        updatedAt: ms(r.updated_at),
        active: !!r.active,
      };
    });

    return { data: _SK.normalizeData(d), stateAt };
  }

  /* ── 送信: 分野の構造（セッションは含めない小さな箱） ──
     expectedAt を渡さなければ今までどおり丸ごと上書き。
     渡すと（pullWithMeta の stateAt）、その時刻のままの行だけを書き換え、
     他の端末が先に書いていたら何もせず false を返す（呼び出し側で読み直して合わせ直す）。
     null は「まだ行が無かった」の意味で、行が無いときだけ作る。 */
  async function pushState(data, expectedAt) {
    const fields = {};
    Object.entries(data.fields || {}).forEach(([name, f]) => {
      fields[name] = { created: f.created, order: f.order, legacy: f.legacy, sessions: [] };
    });
    const doc = {
      schema: data.schema,
      devices: data.devices,
      fields,
      deletedFields: data.deletedFields,
      deletedSessions: data.deletedSessions || {},
      renames: data.renames,
      updatedAt: data.updatedAt,
    };
    if (expectedAt === null) {
      const rows = await rest('tatsujin_state?on_conflict=user_id&select=user_id', {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=representation',
        body: JSON.stringify([{ user_id: uid(), doc }]),
      });
      return Array.isArray(rows) && rows.length > 0;
    }
    if (expectedAt !== undefined) {
      const rows = await rest(`tatsujin_state?user_id=eq.${uid()}&updated_at=eq.${encodeURIComponent(expectedAt)}&select=user_id`, {
        method: 'PATCH',
        prefer: 'return=representation',
        body: JSON.stringify({ doc }),
      });
      return Array.isArray(rows) && rows.length > 0;
    }
    await rest('tatsujin_state?on_conflict=user_id', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=minimal',
      // updated_at は送らない。サーバー側のトリガが now() を入れる。
      // 端末の時計で入れると、時計がずれた端末の「最後に見た時刻」が狂う。
      body: JSON.stringify([{ user_id: uid(), doc }]),
    });
    return true;
  }

  /* ── 送信: セッション（同じIDは上書きされるだけなので何度送っても安全） ── */
  async function uploadSessions(list) {
    if (!list || !list.length) return;
    const rows = list.map(s => ({
      user_id: uid(), id: s.id, field: s.field,
      started_at: ts(s.start), ended_at: ts(s.end),
      hours: s.hours, device_id: s.dev,
    }));
    for (let i = 0; i < rows.length; i += 200) {
      await rest('tatsujin_sessions?on_conflict=user_id,id', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: JSON.stringify(rows.slice(i, i + 200)),
      });
    }
  }

  /* ── 送信: この端末の「いま記録中」 ── */
  async function upsertLive(deviceId, deviceName, live) {
    await rest('tatsujin_live?on_conflict=user_id,device_id', {
      method: 'POST',
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: JSON.stringify([{
        user_id: uid(),
        device_id: deviceId,
        device_name: deviceName || '',
        field:      live ? live.field : null,
        started_at: live ? ts(live.startedAt) : null,
        active:     !!(live && live.active),
        // updated_at は送らない。サーバー側のトリガが now() を入れる。
      }]),
    });
  }

  /* ── サーバーに既にあるセッションIDの一覧 ──
     送信待ちキュー（settings.pending）だけに頼ると、ログインする前に記録した分や、
     キューを取りこぼしたときの分が永久に上がらない。
     毎回これと突き合わせて、足りないものを送り直す。 */
  async function fetchSessionIds() {
    const rows = await restAll('tatsujin_sessions?select=id&order=id.asc');
    return (rows || []).map(r => r.id);
  }

  /* ── 消した記録の行をサーバーから消す（墓標 deletedSessions に載っているID） ── */
  async function deleteSessionRows(ids) {
    for (let i = 0; i < (ids || []).length; i += 100) {
      const list = ids.slice(i, i + 100).map(id => `"${String(id).replace(/"/g, '')}"`).join(',');
      await rest(`tatsujin_sessions?user_id=eq.${uid()}&id=in.(${encodeURIComponent(list)})`, {
        method: 'DELETE', prefer: 'return=minimal',
      });
    }
  }

  /* ── 分野の削除・改名をセッション行にも反映 ── */
  async function deleteFieldRows(field) {
    await rest(`tatsujin_sessions?user_id=eq.${uid()}&field=eq.${encodeURIComponent(field)}`, {
      method: 'DELETE', prefer: 'return=minimal',
    });
  }

  async function renameFieldRows(oldName, newName) {
    await rest(`tatsujin_sessions?user_id=eq.${uid()}&field=eq.${encodeURIComponent(oldName)}`, {
      method: 'PATCH', prefer: 'return=minimal',
      body: JSON.stringify({ field: newName }),
    });
  }

  return {
    signUp, signIn, signOut, signedIn, currentUser, refresh,
    pull, pullWithMeta, pushState, uploadSessions, upsertLive, deleteFieldRows, renameFieldRows,
    fetchSessionIds, deleteSessionRows,
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { SUPA_URL, SUPA_KEY, createSupa, supaMessage };
}
