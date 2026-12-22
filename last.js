/* Letzter Stand für unterwegs: Was „Heute“, „Buchungen“ und „Ausgaben“ zuletzt aus der Cloud bekommen haben, liegt zum Lesen auf dem Handy.
   Nur diese Felder, nur der laufende Monat, die nächsten 7 Tage und höchstens ein weiterer Monat; keine Belege, kein Chat, keine E-Mail-Adressen.
   Er gehört genau einem Konto und verschwindet beim Abmelden, wenn die Cloud dieses Handy oder die Anmeldung ablehnt, und nach 7 Tagen ohne Verbindung.
   Anlegen darf ihn nur me(): direkt nachdem die Cloud das Gerät bestätigt hat. Alles andere ändert nur einen vorhandenen. */
(function () {
  const KEY = 'am_m_last', V = 1, MAX = 7 * 86400000, BACK = 300000;         // BACK: So weit darf die Uhr des Handys zurückgehen
  const FIELDS = {bookings: ['id', 'property_id', 'guest_name', 'check_in', 'check_out', 'amount', 'status', 'notes'],
                  expenses: ['id', 'property_id', 'title', 'category', 'amount', 'date', 'receipt_number', 'paid_by', 'status']};
  const pick = (row, keys) => Object.fromEntries(keys.map(k => [k, row[k]]));
  const young = at => { const age = Date.now() - at; return age < MAX && age > -BACK; };
  const drop = () => { try { localStorage.removeItem(KEY); } catch (e) { /* kein Speicher: dann liegt auch nichts da */ } };
  const write = box => { try { localStorage.setItem(KEY, JSON.stringify(box)); } catch (e) { drop(); } };      // kein Platz: lieber keinen Stand als einen alten

  /* Der Stand dieses Kontos. Ein fremder, zu alter oder unlesbarer wird gelöscht. */
  function open(user) {
    let b = null; try { b = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { /* unlesbar */ }
    if (b && b.v === V && user && b.user === user && b.access && b.props && b.parts && young(b.seen)) return b;
    drop(); return null;
  }
  const rights = b => JSON.stringify([b.access, b.props.map(p => p.id)]);
  /* Die Cloud hat Gerät, Rechte und Wohnungen bestätigt. Haben sich Rechte oder Wohnungen geändert, gilt nichts mehr von dem, was vorher da lag. */
  function me(user, {access, profile, props}) {
    const old = open(user), now = {access: pick(access, ['role', 'permissions', 'private_properties']), profile: {display_name: (profile && profile.display_name) || ''},
                                   props: props.map(p => pick(p, ['id', 'name', 'units', 'status']))};
    write({v: V, user, seen: Date.now(), ...now, parts: old && rights(old) === rights(now) ? old.parts : {}});
  }
  /* Das Gerät ist weiter freigegeben: Die 7 Tage beginnen neu. */
  function seen(user) { const b = open(user); if (b) { b.seen = Date.now(); write(b); } }
  /* name: 'today' | 'bookings:JJJJ-MM' | 'expenses:JJJJ-MM' */
  function put(user, name, data) {
    const b = open(user); if (!b) return;
    const kind = name.startsWith('expenses') ? 'expenses' : 'bookings';
    b.parts[name] = {at: Date.now(), rows: data.rows.map(r => pick(r, FIELDS[kind])), ...(data.to ? {to: data.to} : {}), ...(data.clips ? {clips: data.clips} : {})};
    const d = new Date(), now = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, month = k => k.split(':')[1] || now;
    const others = Object.keys(b.parts).filter(k => month(k) !== now).sort((x, y) => b.parts[y].at - b.parts[x].at);
    others.filter(k => month(k) !== month(others[0])).forEach(k => delete b.parts[k]);                         // neben dem laufenden bleibt nur der zuletzt angesehene Monat
    write(b);
  }
  function get(user, name) { const b = open(user), p = b && b.parts[name]; return p && young(p.at) ? p : null; }

  window.AM_LAST = {me, seen, put, get, open, drop, young};
})();
