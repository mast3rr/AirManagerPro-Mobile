/* Verbindung zur Cloud (Supabase): Anmeldung, Lesen (durch die Rechte in der Datenbank geschützt), Schreiben über apply_operation
   (derselbe Weg wie am Computer: Versionsprüfung, nie stilles Überschreiben), Belege, Chat. Keine Fremd-Bibliothek. */
(function () {
  const C = window.AM_CONFIG, BASE = C.url.replace(/\/+$/, '');
  const K_SES = 'am_m_session', K_DEV = 'am_m_device';
  const ls = (k, v) => { try { return v === undefined ? localStorage.getItem(k) : (v === null ? localStorage.removeItem(k) : localStorage.setItem(k, v)); } catch (e) { return null; } };

  class ApiError extends Error {
    constructor(kind, code, message) { super(message || code || kind); this.kind = kind; this.code = code || ''; }
  }

  let session = null;
  try { session = JSON.parse(ls(K_SES) || 'null'); } catch (e) { session = null; }
  let onSignedOut = () => {};
  const keep = s => { session = s; ls(K_SES, s ? JSON.stringify(s) : null); };

  const uuid = () => {
    if (crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16)); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const h = [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  /* Nummer dieses Handys. Eine eigene je Konto entsteht nur, wenn das Handy schon einem anderen Konto gehört oder nach einer Sperre neu angemeldet wird. */
  const ownKey = () => K_DEV + '_' + (session ? session.user.id : '');
  const deviceId = () => {
    for (const k of [ownKey(), K_DEV]) { const d = ls(k); if (/^[0-9a-f-]{36}$/.test(d || '')) return d; }
    const d = uuid(); ls(K_DEV, d); return d;
  };
  const newDevice = () => ls(ownKey(), uuid());

  /* limit: nach so vielen Millisekunden ohne vollständige Antwort gilt die Verbindung als weg (Funkloch). Nur beim Lesen und Anmelden, nie beim Speichern:
     Dort darf eine Anfrage nicht abbrechen, die vielleicht gerade ankommt. */
  const LIMIT = 20000;
  async function raw(path, opt = {}) {
    const headers = {apikey: C.key, ...(opt.headers || {})};
    if (opt.auth !== false && session) headers.Authorization = 'Bearer ' + session.access_token;
    const stop = opt.limit ? new AbortController() : null, timer = stop && setTimeout(() => stop.abort(), opt.limit);
    try {
      const r = await fetch(BASE + path, {method: opt.method || 'GET', headers, body: opt.body, cache: 'no-store', ...(stop ? {signal: stop.signal} : {})});
      r.timer = timer; return r;
    } catch (e) { clearTimeout(timer); throw new ApiError('offline', 'network'); }
  }
  /* Jede An- und Abmeldung beginnt eine neue Runde. Antworten auf Anfragen aus einer früheren Runde gelten nicht mehr: Eine späte Antwort meldet
     niemanden wieder an, öffnet nichts auf der Anmeldeseite und zeigt der nächsten Person nichts. */
  let turn = 0, refreshing = null;
  const newTurn = () => { turn++; refreshing = null; };
  const still = my => { if (my !== undefined && my !== turn) throw new ApiError('auth', 'signed_out'); };
  async function send(my, path, opt) { try { const r = await raw(path, opt); r.turn = my; return r; } finally { still(my); } }
  const read = async (r, how) => {
    try { return await r[how](); } catch (e) { throw new ApiError('offline', 'network'); }       // mitten in der Antwort abgebrochen
    finally { clearTimeout(r.timer); still(r.turn); }
  };
  const body = async r => { const tx = await read(r, 'text'); try { return tx ? JSON.parse(tx) : null; } catch (e) { return null; } };

  /* link: 'invite' | 'recovery' = Die Anmeldung stammt aus einem Einladungs-Link (siehe needsPassword) */
  function take(d, link) {
    if (!d || !d.access_token || !d.user) throw new ApiError('server', 'bad_session');
    keep({access_token: d.access_token, refresh_token: d.refresh_token, expires_at: Math.floor(Date.now() / 1000) + (d.expires_in || 3600),
          user: {id: d.user.id, email: d.user.email || ''}, ...(link ? {link} : {})});
  }

  /* Ein Einladungs-Link meldet nur an, damit man sein Passwort festlegen kann. Bis dahin hat das Konto ein zufälliges, das niemand kennt: Die App darf
     vorher nicht aufgehen, sonst merkt es niemand, und nach dem Abmelden kommt keiner mehr hinein. -> '' | 'invite' | 'recovery'
     Neben dem eigenen Vermerk zählt auch das Zugriffstoken: Darin steht („amr“), womit die Anmeldung entstanden ist, beim Link nie „password“. */
  function needsPassword() {
    if (!session) return '';
    if (session.link) return session.link;
    try {
      const how = JSON.parse(atob(session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).amr.map(x => x.method || x);
      return how.length && !how.includes('password') ? 'invite' : '';
    } catch (e) { return ''; }                                              // anderes Format: wie eine normale Anmeldung
  }

  /* Einladungs-Link aus der App des Administrators: …/#invite=<token>&t=invite|recovery. Der Link wird einmal eingelöst (Supabase prüft
     Gültigkeit und Ablauf), die Adresse sofort bereinigt; danach legt die Person ihr Passwort fest (setPassword). -> 'busy' = nicht eingelöst */
  async function takeLinkSession() {
    const h = new URLSearchParams(String(location.hash || '').replace(/^#/, ''));
    const tok = h.get('invite'), type = h.get('t') === 'recovery' ? 'recovery' : 'invite';
    if (!tok && !h.get('error_code')) return '';
    history.replaceState(null, '', location.pathname + location.search);
    const open = needsPassword(), before = session;
    if (session && !open) return 'busy';                                // schon angemeldet: Link wird NICHT eingelöst
    try {
      if (!/^[0-9a-f]{20,200}$/i.test(tok || '')) throw new ApiError('rejected', 'link_invalid');
      const r = await raw('/auth/v1/verify', {auth: false, method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({type, token_hash: tok})});
      const d = await body(r);
      if (r.status >= 500 || r.status === 429) throw new ApiError('server', 'busy');
      if (!r.ok) throw new ApiError('rejected', 'link_invalid');
      newTurn(); take(d, type);
    } catch (e) { if (open) return ''; throw e; }                       // denselben Link noch einmal geöffnet: mit der angefangenen Anmeldung weiter
    if (before) endOf(before.access_token);
    return '';
  }

  /* Regeln für ein neues Passwort, gleich am Computer (services/auth/account.py). Symbole: genau die, die auch Supabase als Symbol zählt. */
  const PW_RULES = {length: p => [...p].length >= 10, upper: p => /[A-Z]/.test(p), digit: p => /[0-9]/.test(p), symbol: p => /[!@#$%^&*()_+\-=[\]{};'\\:"|<>?,./`~]/.test(p)};
  /* -> was noch fehlt */
  const pwMissing = p => Object.keys(PW_RULES).filter(k => !PW_RULES[k](p));
  function checkNew(pw) {
    if (pwMissing(pw).length) refuse('rules');
    if (new TextEncoder().encode(pw).length > 72) refuse('long');             // mehr nimmt Supabase nicht an (ä, ë, ç zählen doppelt)
  }
  /* Eigenes Passwort nach einem Einladungs-Link. Danach sind alle Anmeldungen dieses Kontos beendet, auch diese: Man meldet sich normal an. */
  async function setPassword(pw) {
    checkNew(pw);
    try { await own('PUT', '/auth/v1/user', {password: pw}); }
    catch (e) { if (e.code !== 'same') throw e; }                           // gilt schon: Nur die Antwort auf den ersten Versuch kam nicht an
    await signOut('global');
  }

  async function signIn(email, password) {
    let timer = 0;                                                          // erst zu Ende abmelden (höchstens 3 Sekunden): Sonst träfe es die Mitteilungen der neuen Anmeldung
    await Promise.race([leaving, new Promise(ok => { timer = setTimeout(ok, 3000); })]); clearTimeout(timer);
    const r = await raw('/auth/v1/token?grant_type=password', {method: 'POST', auth: false, headers: {'Content-Type': 'application/json'},
                                                               body: JSON.stringify({email, password})});
    const d = await body(r);
    if (r.status === 429) throw new ApiError('rejected', 'too_many');
    if (!r.ok) throw new ApiError(r.status >= 500 ? 'server' : 'rejected', r.status >= 500 ? 'server' : 'bad_login');
    newTurn(); take(d);
  }

  function refresh() {
    if (refreshing) return refreshing;
    const my = turn, run = (async () => {
      if (!session || !session.refresh_token) throw new ApiError('auth', 'no_session');
      const r = await send(my, '/auth/v1/token?grant_type=refresh_token', {method: 'POST', auth: false, limit: LIMIT, headers: {'Content-Type': 'application/json'},
                                                                    body: JSON.stringify({refresh_token: session.refresh_token})});
      if (r.status >= 500 || r.status === 429) throw new ApiError('server', 'busy');
      if (!r.ok) { signedOut(); throw new ApiError('auth', 'expired'); }
      take(await body(r), session.link);
    })().finally(() => { if (refreshing === run) refreshing = null; });
    return refreshing = run;
  }
  function signedOut() { newTurn(); keep(null); onSignedOut(); }
  /* Abmelden gilt auf dem Handy sofort, auch im Funkloch. Die Cloud erfährt es danach, noch mit der alten Anmeldung: Darauf wartet nur, wer das Ergebnis abwartet.
     scope: 'local' = nur diese Anmeldung, 'global' = alle dieses Kontos. first(melden): was vorher noch zu tun ist; melden(endpoint) = keine Mitteilungen mehr */
  let leaving = Promise.resolve();
  function signOut(scope = 'local', first) {
    const old = session; newTurn(); keep(null);
    if (old) leaving = farewell(old, scope, first).catch(() => {});          // ohne Verbindung: Die Anmeldung läuft ungenutzt aus
    return leaving;
  }
  async function farewell(old, scope, first) {
    const headers = {'Content-Type': 'application/json', Authorization: 'Bearer ' + old.access_token}, ask = {method: 'POST', auth: false, limit: LIMIT, headers};
    if (old.expires_at - Date.now() / 1000 < 60) {                          // abgelaufenes Zugriffstoken: Damit nimmt die Cloud auch das Abmelden nicht an
      const d = await body(await raw('/auth/v1/token?grant_type=refresh_token', {...ask, headers: {'Content-Type': 'application/json'}, body: JSON.stringify({refresh_token: old.refresh_token})}));
      if (d && d.access_token) headers.Authorization = 'Bearer ' + d.access_token;
    }
    if (first) await first(async endpoint => body(await raw('/rest/v1/rpc/push_unsubscribe', {...ask, body: JSON.stringify({p_endpoint: endpoint})})));
    await body(await raw('/auth/v1/logout?scope=' + scope, ask));
  }
  /* Eine andere Anmeldung nebenbei beenden. Klappt das nicht, läuft sie ungenutzt aus: Ihr Token kennt niemand mehr. */
  const endOf = token => raw('/auth/v1/logout?scope=local', {method: 'POST', auth: false, headers: {Authorization: 'Bearer ' + token}}).catch(() => {});

  /* Anfrage mit gültiger Anmeldung; läuft sie ab, wird sie einmal erneuert und die Anfrage wiederholt. */
  async function call(path, opt = {}) {
    if (!session) { signedOut(); throw new ApiError('auth', 'no_session'); }
    const my = turn;
    if (session.expires_at - Date.now() / 1000 < 60) await refresh();
    let r = await send(my, path, opt);
    if (r.status === 401) { await refresh(); r = await send(my, path, opt); }
    if (r.status === 401 || r.status === 403) throw new ApiError('rejected', 'access_denied');
    return r;
  }

  /* ---- Eigenes Passwort und andere Geräte. Gleiche Regeln wie am Computer (services/auth/account.py):
     Eine kurze Extra-Anmeldung prüft das aktuelle Passwort (Supabase vergleicht es von sich aus nicht), dann setzt die Anmeldung DIESES Handys das neue.
     Alle anderen Anmeldungen beendet Supabase dabei selbst; verlangt wird es danach trotzdem noch einmal ausdrücklich.
     Passwörter stehen nur im Inhalt der Anfrage, nie in einer Adresse oder im Speicher des Handys. */
  const JSON_BODY = {'Content-Type': 'application/json'};
  const REASONS = {reauthentication_needed: 'reauth', same_password: 'same', weak_password: 'weak', invalid_credentials: 'wrong_password',
                   current_password_invalid: 'wrong_password', current_password_required: 'wrong_password'};
  const refuse = code => { throw new ApiError('rejected', code); };
  const reason = d => { const c = d && (d.error_code || d.code); return typeof c === 'string' ? c : ''; };
  function check(r, code) {
    if (r.ok) return;
    if (r.status > 500) throw new ApiError('server', 'gateway');              // 502, 504 …: Da antwortet eine Zwischenstation, nicht Supabase
    throw new ApiError(r.status === 500 ? 'server' : 'rejected', r.status === 429 ? 'too_many' : REASONS[code] || 'auth_' + r.status);
  }

  /* Anmeldung nur zum Prüfen eines Passworts: wird nie gespeichert, die des Handys bleibt unberührt. */
  async function trial(password) {
    const r = await raw('/auth/v1/token?grant_type=password', {method: 'POST', auth: false, headers: JSON_BODY, body: JSON.stringify({email: session.user.email, password})});
    const d = await body(r);
    check(r, reason(d));
    return {userId: d.user.id, end: () => endOf(d.access_token)};
  }

  /* Anfrage an den Anmelde-Dienst mit der Anmeldung dieses Handys. Anders als bei call() bleibt der Grund einer Ablehnung erhalten;
     zur Anmeldeseite geht es nur, wenn die Cloud diese Anmeldung nicht mehr kennt. */
  async function own(method, path, data) {
    if (!session) { signedOut(); throw new ApiError('auth', 'no_session'); }
    const my = turn, go = async () => {
      const r = await send(my, path, {method, headers: JSON_BODY, body: data && JSON.stringify(data)});
      return [r, r.ok ? '' : reason(await body(r))];
    };
    if (session.expires_at - Date.now() / 1000 < 60) await refresh();
    let [r, code] = await go();
    if (code === 'bad_jwt') { await refresh(); [r, code] = await go(); }
    if (['bad_jwt', 'session_not_found', 'session_expired', 'user_not_found'].includes(code)) { signedOut(); throw new ApiError('auth', 'expired'); }
    check(r, code);
  }

  /* -> {others: alle anderen Geräte sind abgemeldet} */
  async function changePassword(current, pw) {
    if (!current || !pw) refuse('missing');
    checkNew(pw);
    if (pw === current) refuse('same');
    const extra = await trial(current);
    try {
      if (extra.userId !== session.user.id) refuse('other_account');          // niemals das Passwort eines anderen Kontos ändern
      try { await own('PUT', '/auth/v1/user', {password: pw, current_password: current}); }
      catch (e) {
        if (e.code === 'same') { /* gilt schon: Der Browser hat die Anfrage nach einem Abbruch von selbst wiederholt */ }
        else if (e.code !== 'network' && e.code !== 'gateway') throw e;
        else if (!await trial(pw).then(() => true, () => false)) refuse('unclear');     // Antwort fehlt: Nimmt die Cloud das neue Passwort schon an?
      }
    } catch (e) { extra.end(); throw e; }
    return {others: await signOutOthers().then(() => true, () => false)};
  }
  /* Beendet alle anderen Anmeldungen dieses Kontos. Diese hier und die Freigabe der Geräte bleiben. */
  const signOutOthers = () => own('POST', '/auth/v1/logout?scope=others');

  async function rpc(fn, params, limit) {
    const r = await call('/rest/v1/rpc/' + fn, {method: 'POST', limit, headers: {'Content-Type': 'application/json'}, body: JSON.stringify(params || {})});
    const d = await body(r);
    if (!r.ok) throw new ApiError(r.status >= 500 ? 'server' : 'rejected', (d && d.code) || 'http_' + r.status, d && d.message);
    if (d && d.status === 'REJECTED') throw new ApiError(d.retryable ? 'server' : 'rejected', d.code, d.message);
    return d || {};
  }

  async function select(table, query) {
    const r = await call(`/rest/v1/${table}?${query}`, {limit: LIMIT});
    const d = await body(r);
    if (!r.ok) throw new ApiError(r.status >= 500 ? 'server' : 'rejected', (d && d.code) || 'http_' + r.status);
    return d || [];
  }

  /* ---- Lesen */
  const P_COLS = 'id,name,city,units,status', B_COLS = 'id,property_id,guest_name,check_in,check_out,amount,status,notes,version',
        E_COLS = 'id,property_id,title,category,amount,date,receipt_number,paid_by,status,itemized_positions,version';
  const properties = () => select('properties', `select=${P_COLS}&deleted_at=is.null&order=name.asc`);
  const bookingsByCheckIn = (from, to) => select('bookings', `select=${B_COLS}&deleted_at=is.null&check_in=gte.${from}&check_in=lte.${to}&order=check_in.asc,guest_name.asc`);
  /* Buchungen, die den Zeitraum berühren (für „Heute“): Anreise <= to und Abreise >= from */
  const bookingsTouching = (from, to) => select('bookings', `select=${B_COLS}&deleted_at=is.null&status=neq.cancelled&check_in=lte.${to}&check_out=gte.${from}&order=check_in.asc`);
  /* Überschneidung wie am Computer: Anreise < neue Abreise und Abreise > neue Anreise */
  const bookingsOverlapping = (pid, ci, co) => select('bookings', `select=id&deleted_at=is.null&status=neq.cancelled&property_id=eq.${pid}&check_in=lt.${co}&check_out=gt.${ci}`);
  const expensesByDate = (from, to) => select('expenses', `select=${E_COLS}&deleted_at=is.null&date=gte.${from}&date=lte.${to}&order=date.desc,title.asc`);
  /* Alle Zeilen einer Abfrage, seitenweise (die Cloud liefert höchstens 1000 auf einmal) */
  async function selectAll(table, query) {
    const out = [];
    for (let off = 0; ; off += 1000) {
      const page = await select(table, `${query}&order=id.asc&limit=1000&offset=${off}`);
      out.push(...page);
      if (page.length < 1000) return out;
    }
  }
  const docs = async kind => { const d = await rpc('docs_list', {p_kind: kind}), out = {}; for (const x of d.docs || []) out[x.key] = x.data; return out; };
  /* Rohdaten für die Abrechnung (mobile/statement.js): alle Buchungen (ohne Stornos), alle Ausgaben, Eigentum, Auszahlungen */
  const statementData = () => Promise.all([
    select('properties', 'select=id,name,description&deleted_at=is.null'),
    selectAll('bookings', 'select=property_id,check_in,amount,notes&deleted_at=is.null&status=neq.cancelled'),
    selectAll('expenses', 'select=property_id,date,amount,paid_by&deleted_at=is.null'),
    docs('ownership'), docs('payout')]).then(([props, bookings, expenses, ownership, payouts]) => ({props, bookings, expenses, ownership, payouts}));
  /* Monat des zuletzt eingetragenen Eintrags (für den Sprung aus einer Mitteilung, die keinen Monat nennt) */
  const latestMonth = async kind => {
    const r = kind === 'bookings' ? await select('bookings', 'select=check_in&deleted_at=is.null&order=created_at.desc&limit=1')
                                  : await select('expenses', 'select=date&deleted_at=is.null&order=created_at.desc&limit=1');
    const d = r[0] && (r[0].check_in || r[0].date);
    return d ? String(d).slice(0, 7) : '';
  };
  const one = async (table, cols, id) => (await select(table, `select=${cols}&id=eq.${id}`))[0] || null;
  const booking = id => one('bookings', B_COLS + ',deleted_at', id);
  const expense = id => one('expenses', E_COLS + ',deleted_at', id);

  /* ---- Gerät: Diese Anmeldung läuft auf diesem Handy. Vorher (und ohne Freigabe) gibt die Cloud keine Daten heraus (Migration 0025).
     -> 'ok' | 'pending' (wartet auf die Freigabe) | 'revoked' (gesperrt) */
  async function registerDevice(name) {
    const send = () => rpc('register_device', {p_device_id: deviceId(), p_name: name}, LIMIT);
    try {
      let d;
      try { d = await send(); }
      catch (e) { if (e.code !== 'device_unavailable') throw e; newDevice(); d = await send(); }        // gehört einem anderen Konto: eigene Nummer
      return d.pending ? 'pending' : 'ok';
    } catch (e) { if (e.code === 'device_revoked') return 'revoked'; throw e; }
  }

  /* ---- Schreiben: eine Operation, vom Server geprüft. Bei einem Unterschied (CONFLICT) wird nichts überschrieben. */
  async function apply(entity, id, operation, baseVersion, fields) {
    const d = await rpc('apply_operation', {p_op_id: uuid(), p_device_id: deviceId(), p_entity_type: entity, p_entity_id: id,
                                            p_operation: operation, p_base_version: baseVersion, p_payload: {schema: 1, fields}});
    if (d.status === 'CONFLICT') throw new ApiError('rejected', 'conflict');
    if (d.status !== 'ACCEPTED') throw new ApiError('server', 'unexpected');
    return d;
  }

  /* ---- Belege (Bucket „files“, Pfad wie am Computer: expense/<id>/<sha256>.jpg) */
  const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
  async function uploadReceipt(expenseId, blob) {
    const buf = await blob.arrayBuffer(), sha = hex(await crypto.subtle.digest('SHA-256', buf));
    const path = `expense/${expenseId}/${sha}.jpg`;
    const r = await call(`/storage/v1/object/files/${path}`, {method: 'POST', body: blob,
                         headers: {'Content-Type': 'image/jpeg', 'x-upsert': 'false', 'cache-control': 'max-age=31536000'}});
    if (!r.ok) {
      const d = await body(r), txt = JSON.stringify(d || '');
      if (!(r.status === 409 || /Duplicate|already exists/i.test(txt))) throw new ApiError(r.status >= 500 ? 'server' : 'rejected', 'upload');
    }
    const m = await call('/rest/v1/files', {method: 'POST', headers: {'Content-Type': 'application/json', Prefer: 'return=minimal'},
                         body: JSON.stringify({entity_type: 'expense', entity_id: expenseId, sha256: sha, mime: 'image/jpeg', size: blob.size,
                                               storage_path: path, created_by: session.user.id})});
    if (!m.ok && m.status !== 409) throw new ApiError(m.status >= 500 ? 'server' : 'rejected', 'upload_meta');
  }
  const receiptsOf = ids => ids.length ? select('files', `select=entity_id,mime,storage_path,created_at&entity_type=eq.expense&entity_id=in.(${ids.join(',')})&order=created_at.desc`) : Promise.resolve([]);
  async function fileBlob(path) {
    const r = await call(`/storage/v1/object/authenticated/files/${path}`);
    if (!r.ok) throw new ApiError(r.status >= 500 ? 'server' : 'rejected', 'download');
    return read(r, 'blob');
  }

  /* Rechte je Art, gleich wie am PC (services/access.py) und in der Cloud (private.perm_default): Ein Manager darf alles, ein Privat-Konto sieht nur an. */
  const OWNER_ON = ['reports', 'exports', 'fixed', 'chat'], OWNER_NEVER = ['props_edit', 'props_delete', 'ical'];
  const std = (role, key) => role !== 'owner' || OWNER_ON.includes(key), never = (role, key) => role === 'owner' && OWNER_NEVER.includes(key);
  const LINK = /^https:\/\/[^\s#]+#invite=[0-9a-f]+&t=(invite|recovery)$/i;
  async function inviteFn(payload) {                                          // Cloud-Funktion „invite“: neues Konto oder Link für ein neues Passwort
    const r = await call('/functions/v1/invite', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)});
    const d = await body(r);
    if (!r.ok || !d || !d.ok) throw new ApiError(r.status >= 500 && r.status !== 502 ? 'server' : 'rejected', r.status === 404 ? 'http_404' : (d && d.code) || 'http_' + r.status, d && d.message);
    return d;
  }

  window.AM_API = {
    ApiError, uuid, deviceId,
    get user() { return session ? session.user : null; },
    set onSignedOut(fn) { onSignedOut = fn; },
    signIn, signOut, registerDevice, newDevice, takeLinkSession, needsPassword, pwMissing, setPassword, changePassword, signOutOthers,
    access: () => rpc('my_access', {}, LIMIT),
    profile: async () => (await select('profiles', `select=display_name,role,active&id=eq.${session.user.id}`))[0] || null,
    properties, bookingsByCheckIn, bookingsTouching, bookingsOverlapping, expensesByDate, booking, expense,
    apply, uploadReceipt, receiptsOf, fileBlob, statementData, latestMonth,
    push: {                                                                  // Mitteilungen (Migration 0023)
      status: () => rpc('push_status', {}),
      setup: (pub, priv) => rpc('push_setup', {p_url: BASE + '/functions/v1/push', p_public: pub, p_private: priv}),
      subscribe: (endpoint, p256dh, auth, lang) => rpc('push_subscribe', {p_endpoint: endpoint, p_p256dh: p256dh, p_auth: auth, p_lang: lang}),
      unsubscribe: endpoint => rpc('push_unsubscribe', {p_endpoint: endpoint}),
    },
    admin: {                                                                 // nur Administratoren; die Cloud prüft das selbst
      devices: async () => (await rpc('list_devices', {})).devices || [],
      approve: id => rpc('approve_device', {p_device_id: id}),
      revoke: id => rpc('revoke_device', {p_device_id: id}),
      staff: async () => (await rpc('list_staff', {})).users || [],
      setActive: (id, active) => rpc('set_user_active', {p_user_id: id, p_active: active}),
      invite: async (email, name, role) => {                                // neues Konto: Einladungs-Link + Profil. Ohne Link gab es die Anmeldung schon
        const d = await inviteFn({email, display_name: name, role});
        return {...d, link: LINK.test(d.link || '') ? d.link : null};
      },
      passwordLink: async id => {                                           // Link, mit dem eine Person selbst ein neues Passwort festlegt; ihr altes gilt bis dahin weiter
        let d;
        try { d = await inviteFn({action: 'link', user_id: id}); } catch (e) {   // „invalid_argument“: Hochgeladen ist noch die Fassung ohne diese Aufgabe
          e.code = {http_404: 'link_not_ready', invalid_argument: 'link_not_ready', invite_failed: 'link_failed'}[e.code] || e.code; throw e;
        }
        if (d.user_id !== id || !LINK.test(d.link || '')) throw new ApiError('rejected', 'link_failed');
        return d.link;
      },
      overview: () => rpc('access_overview', {}), std, never,
      setRole: (id, role) => rpc('set_user_role', {p_user_id: id, p_role: role}),
      setAccess: (id, properties, auto, permissions) => rpc('set_user_access', {p_user_id: id, p_properties: properties, p_auto_access: auto, p_permissions: permissions}),
      /* Die Knöpfe „Privat“, „Manager“ und „Administrator“, gleich wie am PC (services/admin_cloud.set_preset). Manager: alle Wohnungen, neue von selbst. Privat: nur die über
         die E-Mail verbundenen; zusätzlich angehakte bleiben, wenn das Konto schon Privat war. Zwei Schritte: Bricht es dazwischen ab, darf das Konto zu wenig, nie zu viel. */
      setPreset: async (id, role) => {
        const A = window.AM_API.admin, [staff, ov, all] = await Promise.all([A.staff(), A.overview(), properties()]);
        const was = (staff.find(u => u.user_id === id) || {}).role, had = ((ov.users || []).find(u => u.user_id === id) || {}).properties || [];
        if (!was || id === session.user.id) throw new ApiError('rejected', was ? 'own_account' : 'user_not_found');
        const change = () => was === role || A.setRole(id, role);
        const give = () => A.setAccess(id, role === 'manager' ? all.map(p => p.id) : was === 'owner' ? had : [], role === 'manager', Object.fromEntries((ov.keys || []).map(k => [k, std(role, k)])));
        for (const step of role === 'admin' ? [change] : was === 'manager' && role === 'owner' ? [give, change] : [change, give]) await step();
      },
    },
    chat: {
      contacts: () => rpc('chat_contacts', {}),
      history: peer => rpc('chat_history', {p_peer: peer, p_limit: 100}),
      post: (peer, text) => rpc('chat_post', {p_peer: peer, p_body: text, p_kind: 'text'}),
      postFile: (peer, name, type, b64, text) => rpc('chat_post', {p_peer: peer, p_body: text || '', p_kind: 'file', p_att_name: name, p_att_type: type, p_att_data: b64}),
      nudge: peer => rpc('chat_post', {p_peer: peer, p_body: '', p_kind: 'nudge'}),
      read: peer => rpc('chat_read', {p_peer: peer}),
      badge: () => rpc('chat_badge', {}),
      file: id => rpc('chat_file', {p_message_id: id}),
    },
  };
})();
