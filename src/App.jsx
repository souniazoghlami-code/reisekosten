import React, { useState, useEffect, useCallback } from 'react';
import { Plane, Plus, Check, X, Download, FileText, ChevronLeft, Trash2, LogOut, Clock, Euro, Calendar, User, ChevronRight, AlertCircle, Camera, Image as ImageIcon, Pencil } from 'lucide-react';
import { storage, receiptStorage, supabase } from './storage.js';
import { downloadReport, makeArchive, makeReport, makeSpreadsheet } from './monthlyExport.js';

// ---------- BMF Verpflegungsmehraufwand (Inland, gültig 2026) ----------
const RATE_FULL_DAY = 28;
const RATE_HALF_DAY = 14; // An-/Abreisetag, oder 8-24h Abwesenheit
const CUT_BREAKFAST = 5.6;   // 20% von 28€
const CUT_LUNCH = 11.2;      // 40% von 28€
const CUT_DINNER = 11.2;     // 40% von 28€

function calcDays(startDate, endDate, startTime = '', endTime = '') {
  const s = new Date(startDate + 'T00:00:00');
  const e = new Date(endDate + 'T00:00:00');
  const diffDays = Math.round((e - s) / (1000 * 60 * 60 * 24));
  const days = [];

  let singleDayHours = null;
  if (diffDays === 0 && startTime && endTime) {
    const start = new Date(`${startDate}T${startTime}:00`);
    const end = new Date(`${endDate}T${endTime}:00`);
    singleDayHours = Math.max(0, (end - start) / (1000 * 60 * 60));
  }

  for (let i = 0; i <= diffDays; i++) {
    const d = new Date(s);
    d.setDate(d.getDate() + i);
    const iso = toLocalISODate(d);
    let type = 'full';
    if (diffDays === 0) type = 'single';
    else if (i === 0) type = 'arrival';
    else if (i === diffDays) type = 'departure';
    days.push({ date: iso, type, singleDayHours });
  }
  return days;
}

function dayBaseRate(day) {
  if (day.type === 'full') return RATE_FULL_DAY;
  if (day.type === 'single') {
    // Eintägige Dienstreise: 14 € nur bei mehr als 8 Stunden Abwesenheit.
    return day.singleDayHours !== null && day.singleDayHours > 8 ? RATE_HALF_DAY : 0;
  }
  // Mehrtägige Reise mit Übernachtung: An- und Abreisetag jeweils 14 €,
  // unabhängig von der konkreten Abwesenheitsdauer an diesen Tagen.
  return RATE_HALF_DAY;
}

function calcPerDiem(days, meals) {
  // meals: { [date]: { breakfast: bool, lunch: bool, dinner: bool } }
  return days.map(d => {
    const base = dayBaseRate(d);
    const m = meals[d.date] || { breakfast: false, lunch: false, dinner: false };
    let cut = 0;
    if (m.breakfast) cut += CUT_BREAKFAST;
    if (m.lunch) cut += CUT_LUNCH;
    if (m.dinner) cut += CUT_DINNER;
    const amount = Math.max(0, base - cut);
    return { ...d, base, cut, amount, meals: m };
  });
}

function fmtEUR(n) {
  return new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(n);
}
function fmtDate(iso) {
  return new Date(iso + 'T00:00:00').toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}
function fmtDateShort(iso) {
  return new Date(iso + 'T00:00:00').toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });
}
function fmtDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
}

function toLocalISODate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function businessMonth(date = new Date()) {
  const parts = new Intl.DateTimeFormat('de-DE', {
    timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit',
  }).formatToParts(date);
  return parts.find(part => part.type === 'year').value + '-' + parts.find(part => part.type === 'month').value;
}

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function isTestTrip(trip) {
  if (!trip) return false;
  return [trip.employee, trip.destination, trip.purpose]
    .filter(Boolean)
    .some(value => String(value).toLowerCase().includes('test'));
}

function compressImage(file, maxWidth = 1000, quality = 0.65) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxWidth / Math.max(img.width, img.height));
        const canvas = document.createElement('canvas');
        canvas.width = img.width * scale;
        canvas.height = img.height * scale;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = reject;
      img.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

const PRIVATE_MILEAGE_CATEGORY = 'PKW (Kilometergeld)';
const expenseCategoryLabel = category =>
  category === PRIVATE_MILEAGE_CATEGORY ? 'Kilometergeld (Privat-PKW)' : category;

const EXPENSE_CATEGORIES = [
  'Bahn/ÖPNV', PRIVATE_MILEAGE_CATEGORY, 'Tanken/Kraftstoff', 'Taxi/Mietwagen', 'Übernachtung', 'Parken', 'Bewirtung (Geschäftsessen)', 'Sonstiges'
];

const PAID_BY_OPTIONS = [
  { value: 'employee', label: 'Vom Mitarbeiter bezahlt' },
  { value: 'companyCard', label: 'Mit Firmenkarte bezahlt' },
];

const KM_RATE = 0.30; // gesetzliches Kilometergeld PKW

// ---------- Storage helpers ----------
async function saveReceiptImage(expenseId, dataUrl) {
  return await receiptStorage.upload(expenseId, dataUrl);
}

async function loadReceiptImage(expenseId) {
  return await receiptStorage.download(expenseId);
}

export default function App() {
  const [profile, setProfile] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [session, setSession] = useState(null);
  const [recovery, setRecovery] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [reload, setReload] = useState(0);
  const writeInProgress = React.useRef(false);
  const [nameInput, setNameInput] = useState('');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState('');
  const [trips, setTrips] = useState([]);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState('list'); // list | new | detail | admin
  const [activeTripId, setActiveTripId] = useState(null);
  const activeTrip = trips.find(trip => trip.id === activeTripId);
  const [toast, setToast] = useState(null);

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, nextSession) => {
      setSession(nextSession);
      if (event === 'PASSWORD_RECOVERY') setRecovery(true);
    });
    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    const restoreView = () => {
      const route = window.history.state?.reisekosten;
      setView(route?.view === 'detail' || route?.view === 'new' ? route.view : 'list');
      setActiveTripId(route?.tripId ?? null);
    };
    restoreView();
    window.addEventListener('popstate', restoreView);
    return () => window.removeEventListener('popstate', restoreView);
  }, []);

  const navigate = (nextView, tripId = null, replace = false) => {
    const method = replace ? 'replaceState' : 'pushState';
    window.history[method]({ ...window.history.state, reisekosten: { view: nextView, tripId } }, '');
    setView(nextView);
    setActiveTripId(tripId);
  };

  const returnToList = () => {
    if (window.history.state?.reisekosten?.view === 'list' || !window.history.state?.reisekosten) {
      navigate('list', null, true);
    } else {
      window.history.back();
    }
  };

  const identity = session?.user?.email;
  useEffect(() => {
    let active = true;
    setProfile(null);
    setAccounts([]);
    setTrips([]);
    setLoadError('');
    if (!identity || recovery) {
      setLoading(false);
      return;
    }
    setLoading(true);
    Promise.all([storage.profiles(), storage.list()]).then(([profiles, trips]) => {
      if (!active) return;
      const matched = profiles.find(row => row.email === identity.toLowerCase() && row.active);
      if (!matched) {
        setLoginError('Dieses Firmenkonto ist noch nicht freigeschaltet.');
        return;
      }
      setProfile(matched);
      setAccounts(profiles);
      setTrips(trips);
    }).catch(() => {
      if (active) setLoadError('Abrechnungen konnten nicht geladen werden.');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [identity, recovery, reload]);

  const persist = useCallback(async (next) => {
    if (writeInProgress.current) throw new Error('Ein Speichervorgang läuft bereits.');
    writeInProgress.current = true;
    try {
      setTrips(await storage.save(trips, next));
    } catch (error) {
      window.alert(error.code === '40001'
        ? 'Die Abrechnung wurde inzwischen geändert. Bitte lade die Seite neu.'
        : 'Speichern fehlgeschlagen. Bitte erneut versuchen.');
      throw error;
    } finally {
      writeInProgress.current = false;
    }
  }, [trips]);

  const showToast = (msg) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2500);
  };

  const login = async (action = 'signIn') => {
    const email = nameInput.trim().toLowerCase();
    setLoginError('');
    if (action === 'admin') {
      try {
        const response = await fetch('/api/admin-login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: password }),
        });
        if (!response.ok) {
          setLoginError(response.status === 429 ? 'Zu viele Anmeldungen. Warte bitte fünf Minuten.'
            : response.status === 401 ? 'Die Admin-PIN ist ungültig.' : 'Der Admin-Zugang ist gerade nicht verfügbar.');
          return;
        }
        const { access_token, refresh_token } = await response.json();
        const { error } = await supabase.auth.setSession({ access_token, refresh_token });
        if (error) throw error;
        setPassword('');
      } catch {
        setLoginError('Der Admin-Zugang ist gerade nicht verfügbar.');
      }
      return;
    }
    if (action !== 'recover' && !/^[^@\s]+@lade-zeit\.de$/.test(email)) {
      setLoginError('Bitte gib deine LADE.ZEIT-Firmenadresse ein.');
      return;
    }
    try {
      if (action === 'recover') {
        if (password.length < 12) throw new Error('Mindestens zwölf Zeichen erforderlich.');
        const { error } = await supabase.auth.updateUser({ password });
        if (error) throw error;
        setRecovery(false);
      } else if (action === 'reset') {
        const { error } = await supabase.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin });
        if (error) throw error;
        setLoginError('Wenn die Adresse registriert ist, erhältst du einen Link.');
      } else if (action === 'register') {
        if (password.length < 12) throw new Error('Mindestens zwölf Zeichen erforderlich.');
        const { error } = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: window.location.origin } });
        if (error) throw error;
        setLoginError('Bitte bestätige deine Firmenadresse über den Link in deinem Postfach.');
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
      }
      setPassword('');
    } catch (error) {
      setLoginError(password.length < 12 && ['register', 'recover'].includes(action)
        ? 'Bitte verwende mindestens zwölf Zeichen.'
        : 'Anmeldung oder Kontoverwaltung fehlgeschlagen. Bitte versuche es erneut.');
    }
  };

  const logout = async () => {
    await supabase.auth.signOut({ scope: 'local' });
    setProfile(null);
    setSession(null);
    setNameInput('');
    setPassword('');
    setLoginError('');
    navigate('list', null, true);
  };

  if (loading) {
    return <div style={styles.centerScreen}><div style={styles.loadingSpinner} /></div>;
  }
  if (loadError) {
    return <div style={styles.centerScreen}>
      <p role="alert">{loadError}</p>
      <button style={styles.secondaryBtn} onClick={() => setReload(count => count + 1)}>Erneut laden</button>
    </div>;
  }
  if (!profile || recovery) {
    return <LoginScreen nameInput={nameInput} setNameInput={setNameInput} password={password} setPassword={setPassword} loginError={loginError} onLogin={login} recovery={recovery} />;
  }

  const user = profile.name;
  const isAdmin = profile.administrator;
  const currentView = view === 'detail' && !activeTrip ? 'list' : view;

  return (
    <div style={styles.app}>
      <TopBar user={user} isAdmin={isAdmin} view={currentView} onBack={returnToList} onLogout={logout} />
      <div style={styles.content}>
        {currentView === 'list' && (
          <TripList
            trips={trips}
            accounts={accounts}
            onAddEmployee={async (email, name) => {
              await storage.addEmployee(email, name);
              setAccounts(await storage.profiles());
            }}
            isAdmin={isAdmin}
            onSelect={trip => navigate('detail', trip.id)}
            onNew={() => navigate('new')}
            onUpdateMany={async (updates) => {
              const byId = new Map(updates.map(item => [item.id, item]));
              const next = trips.map(t => byId.get(t.id) || t);
              await persist(next);
            }}
            showToast={showToast}
            onDismissFeedback={async (tripId) => {
              const next = trips.map(t => t.id === tripId ? { ...t, employeeFeedbackSeen: true } : t);
              await persist(next);
            }}
          />
        )}
        {currentView === 'new' && (
          <NewTrip
            user={user}
            onCancel={returnToList}
            onSave={async (trip) => {
              trip = { ...trip, employeeEmail: profile.email };
              const next = [trip, ...trips];
              await persist(next);
              navigate('detail', trip.id, true);
              showToast('Reise gespeichert');
            }}
          />
        )}
        {currentView === 'detail' && activeTrip && (
          <TripDetail
            trip={activeTrip}
            isAdmin={isAdmin}
            reviewer={user}
            isOwner={trips.find(t => t.id === activeTrip.id)?.employeeEmail?.trim().toLowerCase() === profile.email}
            onBack={returnToList}
            onUpdate={async (updated) => {
              const original = trips.find(t => t.id === updated.id);
              if (!isAdmin && original && ['pending', 'approved'].includes(original.status)) {
                throw new Error('Diese Abrechnung ist gesperrt.');
              }
              const next = trips.map(t => t.id === updated.id ? updated : t);
              await persist(next);
            }}
            onDelete={async (id) => {
              const original = trips.find(t => t.id === id);
              const adminMayDeleteTest = isAdmin && isTestTrip(original);
              const employeeMayDeleteDraft = original?.employeeEmail?.trim().toLowerCase() === profile.email
                && ['draft', 'rejected'].includes(original.status);
              if (!original || (!adminMayDeleteTest && !employeeMayDeleteDraft)) {
                showToast('Diese Abrechnung kann nicht gelöscht werden');
                return;
              }
              const next = trips.filter(t => t.id !== id);
              await persist(next);
              returnToList();
              showToast('Reise gelöscht');
            }}
            showToast={showToast}
          />
        )}
      </div>
      {toast && <div style={styles.toast}>{toast}</div>}
    </div>
  );
}

// ================= LOGIN =================
function LoginScreen({ nameInput, setNameInput, password, setPassword, loginError, onLogin, recovery }) {
  const [busy, setBusy] = useState(false);
  const [adminMode, setAdminMode] = useState(false);
  const usePin = adminMode && !recovery;
  const run = async action => {
    setBusy(true);
    try { await onLogin(action); } finally { setBusy(false); }
  };
  return (
    <div style={styles.loginScreen}>
      <form style={styles.loginCard} onSubmit={event => {
        event.preventDefault();
        run(recovery ? 'recover' : usePin ? 'admin' : 'signIn');
      }}>
        <div style={styles.loginIcon}><Plane size={28} color="#F7F5F0" /></div>
        <h1 style={styles.loginTitle}>Reisekosten</h1>
        <p style={styles.loginSub}>{recovery ? 'Neues Passwort festlegen' : 'Erfassung & Abrechnung für unterwegs'}</p>
        {!recovery && !usePin && <input style={styles.loginInput} type="email" placeholder="Firmen-E-Mail"
          aria-label="Firmen-E-Mail" autoComplete="username" value={nameInput} onChange={e => setNameInput(e.target.value)} required />}
        <input style={styles.loginInput} type="password" placeholder={usePin ? 'Admin-PIN' : 'Passwort'}
          aria-label={usePin ? 'Admin-PIN' : 'Passwort'} inputMode={usePin ? 'numeric' : undefined}
          autoComplete={recovery ? 'new-password' : 'current-password'} value={password}
          onChange={e => setPassword(e.target.value)} required />
        {loginError && <p role="status" style={styles.loginError}>{loginError}</p>}
        <button style={styles.loginBtn} disabled={busy}>{recovery ? 'Passwort setzen' : 'Anmelden'}</button>
        {!recovery && !usePin && <div style={styles.formActions}>
          <button type="button" style={styles.secondaryBtn} disabled={busy} onClick={() => run('register')}>Konto aktivieren</button>
          <button type="button" style={styles.secondaryBtn} disabled={busy} onClick={() => run('reset')}>Passwort vergessen</button>
        </div>}
        {!recovery && <button type="button" style={styles.secondaryBtn} disabled={busy} onClick={() => {
          setPassword('');
          setAdminMode(!usePin);
        }}>{usePin ? 'Mitarbeiter anmelden' : 'Admin'}</button>}
      </form>
    </div>
  );
}

// ================= TOP BAR =================
function TopBar({ user, isAdmin, view, onBack, onLogout }) {
  return (
    <div style={styles.topBar}>
      <div style={styles.topBarLeft}>
        {view !== 'list' ? (
          <button style={styles.iconBtn} onClick={onBack} aria-label="Zurück zur Übersicht"><ChevronLeft size={22} color="#1A2332" /></button>
        ) : (
          <div style={styles.topBarIcon}><Plane size={16} color="#F7F5F0" /></div>
        )}
        <div>
          <div style={styles.topBarTitle}>{view === 'new' ? 'Neue Reise' : view === 'detail' ? 'Details' : 'Reisekosten'}</div>
          <div style={styles.topBarSub}>{isAdmin ? 'Admin-Ansicht · alle Mitarbeiter' : user}</div>
        </div>
      </div>
      <button style={styles.iconBtn} onClick={onLogout}><LogOut size={19} color="#8A8F98" /></button>
    </div>
  );
}

// ================= TRIP LIST =================
function TripList({ trips, accounts, onAddEmployee, isAdmin, onSelect, onNew, onUpdateMany, showToast, onDismissFeedback }) {
  const [employee, setEmployee] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState('');
  const sorted = trips.filter(trip => !isAdmin || (
    (!employee || (trip.employeeEmail || 'unassigned').trim().toLowerCase() === employee) &&
    (!status || trip.status === status) &&
    [trip.employee, trip.employeeEmail, trip.destination, trip.purpose].join(' ').toLowerCase().includes(query.trim().toLowerCase())
  )).sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  const historicalAccounts = new Map(trips.filter(trip => trip.employeeEmail)
    .map(trip => [trip.employeeEmail.trim().toLowerCase(), trip.employee]));
  accounts.forEach(account => historicalAccounts.set(account.email, account.name));
  const pending = trips.filter(t => t.status === 'pending').length;
  const feedbackTrip = !isAdmin
    ? sorted.find(t => !t.employeeFeedbackSeen && employeeFeedbackMeta(t))
    : null;
  const feedback = feedbackTrip ? employeeFeedbackMeta(feedbackTrip) : null;

  return (
    <div style={styles.listWrap}>
      {feedbackTrip && feedback && (
        <div style={{ ...styles.employeeFeedbackBanner, background: feedback.bg, color: feedback.fg }}>
          <div style={styles.employeeFeedbackText}>
            <strong>{feedback.title}</strong>
            <span>{feedback.text}</span>
          </div>
          <button
            style={{ ...styles.feedbackCloseBtn, color: feedback.fg }}
            onClick={() => onDismissFeedback(feedbackTrip.id)}
            aria-label="Hinweis schließen"
          >
            <X size={17} />
          </button>
        </div>
      )}
      {isAdmin && pending > 0 && (
        <div style={styles.pendingBanner}>
          <AlertCircle size={16} color="#C9A24B" />
          <span>{pending} {pending === 1 ? 'Antrag wartet' : 'Anträge warten'} auf Freigabe</span>
        </div>
      )}

      {isAdmin && (
        <PayrollPanel trips={trips} onUpdateMany={onUpdateMany} showToast={showToast} onSelect={onSelect} />
      )}

      {isAdmin && <section style={styles.payrollPanel}>
        <h2>Mitarbeiterakten</h2>
        <Field label="Mitarbeiterakte"><select style={styles.input} value={employee} onChange={e => setEmployee(e.target.value)}>
          <option value="">Alle Mitarbeiter</option>
          <option value="unassigned">Ohne Firmenadresse</option>
          {[...historicalAccounts].sort((a, b) => a[1].localeCompare(b[1], 'de')).map(([address, display]) =>
            <option key={address} value={address}>{display} ({address})</option>)}
        </select></Field>
        <Field label="Suche"><input style={styles.input} type="search" value={query} onChange={e => setQuery(e.target.value)} /></Field>
        <Field label="Status"><select style={styles.input} value={status} onChange={e => setStatus(e.target.value)}>
          <option value="">Alle Status</option>
          {['draft', 'pending', 'approved', 'rejected'].map(value => <option key={value} value={value}>{statusMeta(value).label}</option>)}
        </select></Field>
        <details>
          <summary>Mitarbeiterakte anlegen</summary>
          <form onSubmit={async e => {
            e.preventDefault();
            setAdding(true);
            setError('');
            try {
              await onAddEmployee(email, name);
              setEmployee(email.trim().toLowerCase());
              setEmail('');
              setName('');
            } catch {
              setError('Die Mitarbeiterakte konnte nicht angelegt werden.');
            } finally { setAdding(false); }
          }}>
            <Field label="Name"><input style={styles.input} required value={name} onChange={e => setName(e.target.value)} /></Field>
            <Field label="Firmen-E-Mail"><input style={styles.input} type="email" required value={email} onChange={e => setEmail(e.target.value)} /></Field>
            {error && <p role="alert">{error}</p>}
            <button style={styles.secondaryBtn} disabled={adding}>Akte anlegen</button>
          </form>
        </details>
      </section>}

      {sorted.length === 0 ? (
        <div style={styles.emptyState}>
          <Plane size={40} color="#D8DCE3" />
          <p style={styles.emptyText}>Noch keine Reisen erfasst</p>
          {!isAdmin && <p style={styles.emptySub}>Tippe unten auf + für deine erste Reisekostenabrechnung</p>}
        </div>
      ) : (
        <div style={styles.tripCards}>
          {sorted.map(t => <TripCard key={t.id} trip={t} isAdmin={isAdmin} onClick={() => onSelect(t)} />)}
        </div>
      )}

      <button style={styles.fab} aria-label="Neue Reise" onClick={onNew}><Plus size={26} color="#F7F5F0" /></button>
    </div>
  );
}

function PayrollPanel({ trips, onUpdateMany, showToast, onSelect }) {
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState('');
  const [month, setMonth] = useState(businessMonth);
  const monthTrips = trips.filter(t => t.status === 'approved' && payrollMonthForTrip(t) === month);
  const ready = monthTrips.filter(t => !t.payrollStatus || t.payrollStatus === 'ready');
  const submitted = monthTrips.filter(t => t.payrollStatus === 'submitted' || t.payrollStatus === 'paid');
  const amount = monthTrips.reduce((sum, trip) => sum + employeeReimbursementTotal(trip), 0);
  const unclassifiedItems = monthTrips.flatMap(trip =>
    (trip.expenses || [])
      .filter(expense => !expense.paidBy)
      .map(expense => ({ trip, expense }))
  );
  const unclassifiedExpenses = unclassifiedItems.length;

  const exportMonth = async type => {
    setExporting(true);
    setExportError('');
    try {
      const base = 'Reisekosten_' + month;
      if (type === 'pdf') {
        downloadReport(await makeReport(monthTrips, 'LADE.ZEIT · Reisekosten ' + month), base + '.pdf', 'application/pdf');
      } else if (type === 'xlsx') {
        downloadReport(await makeSpreadsheet(monthTrips, month), base + '.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      } else {
        const archive = await makeArchive(monthTrips, month, reference => receiptStorage.downloadBlob(reference));
        downloadReport(archive, base + '.zip', 'application/zip');
      }
    } catch (error) {
      setExportError(error.message.startsWith('Fehlende Belege') ? error.message : 'Der Monatsabschluss konnte nicht exportiert werden.');
    } finally { setExporting(false); }
  };

  const markSubmitted = async () => {
    if (ready.length === 0 || unclassifiedExpenses > 0) return;
    const now = new Date().toISOString();
    try { await onUpdateMany(ready.map(trip => ({
      ...trip,
      payrollMonth: month,
      payrollStatus: 'submitted',
      payrollSubmittedAt: now,
      payrollStatusChangedAt: now,
      employeeFeedbackSeen: false,
    }))); } catch { return; }
    showToast(`${ready.length} Abrechnung${ready.length === 1 ? '' : 'en'} als übermittelt markiert`);
  };

  return (
    <section style={styles.payrollPanel}>
      <div style={styles.payrollHeader}>
        <div>
          <div style={styles.payrollEyebrow}>Gehaltsabrechnung</div>
          <div style={styles.payrollAmount}>{fmtEUR(amount)}</div>
        </div>
        <input
          type="month"
          value={month}
          onChange={e => setMonth(e.target.value)}
          style={styles.monthInput}
          aria-label="Abrechnungsmonat"
        />
      </div>
      <div style={styles.payrollStats}>
        <span>{ready.length} vorgemerkt</span>
        <span>{submitted.length} übermittelt</span>
      </div>
      {unclassifiedExpenses > 0 && (
        <div style={styles.payrollWarning}>
          {unclassifiedExpenses === 1 ? 'Bei einer älteren Ausgabe fehlt' : `Bei ${unclassifiedExpenses} älteren Ausgaben fehlt`} die Zahlungsart. Bitte unter „Belege“ jeweils „Vom Mitarbeiter bezahlt“ oder „Mit Firmenkarte bezahlt“ auswählen.
          <div style={styles.payrollMissingList}>
            {unclassifiedItems.map(({ trip, expense }) => (
              <button
                key={`${trip.id}-${expense.id}`}
                type="button"
                style={styles.payrollMissingItem}
                onClick={() => onSelect(trip)}
              >
                <span style={styles.payrollMissingText}>
                  <strong>{trip.employee} · {trip.destination}</strong>
                  <small>{expenseCategoryLabel(expense.category)} · {fmtDate(expense.date)}{expense.description ? ` · ${expense.description}` : ''}</small>
                </span>
                <ChevronRight size={15} />
              </button>
            ))}
          </div>
        </div>
      )}
      {monthTrips.length === 0 ? (
        <div style={styles.payrollEmpty}>Für diesen Monat liegen noch keine genehmigten Abrechnungen vor.</div>
      ) : (
        <div style={styles.payrollActions}>
          <button
            style={{ ...styles.payrollSecondaryBtn, opacity: unclassifiedExpenses > 0 ? 0.45 : 1 }}
            disabled={unclassifiedExpenses > 0}
            onClick={() => exportMonthlyPayrollCSV(monthTrips, month)}
          >
            <Download size={15} /> Monats-CSV
          </button>
          {[['pdf', 'Sammel-PDF'], ['xlsx', 'Excel'], ['zip', 'ZIP mit Belegen']].map(([type, label]) => (
            <button key={type} type="button" style={styles.payrollSecondaryBtn}
              disabled={exporting || unclassifiedExpenses > 0} onClick={() => exportMonth(type)}>{label}</button>
          ))}
          {exportError && <p role="alert">{exportError}</p>}
          {ready.length > 0 && (
            <button
              style={{ ...styles.payrollPrimaryBtn, opacity: unclassifiedExpenses > 0 ? 0.45 : 1 }}
              disabled={unclassifiedExpenses > 0}
              onClick={markSubmitted}
            >Übergabe bestätigen</button>
          )}
        </div>
      )}
    </section>
  );
}

function statusMeta(status) {
  switch (status) {
    case 'draft': return { label: 'Entwurf', bg: '#ECEFF3', fg: '#5B6270' };
    case 'approved': return { label: 'Genehmigt', bg: '#EAF4EC', fg: '#2E7D4F' };
    case 'rejected': return { label: 'Korrektur erforderlich', bg: '#FBEAEA', fg: '#C0392B' };
    default: return { label: 'Zur Genehmigung', bg: '#FBF3E3', fg: '#B8862F' };
  }
}

function employeeFeedbackMeta(trip) {
  if (!trip) return null;
  if ((trip.payrollStatus === 'submitted' || trip.payrollStatus === 'paid') && trip.payrollStatusChangedAt) {
    return {
      title: 'An Gehaltsabrechnung übermittelt',
      text: `${trip.destination}: ${fmtEUR(employeeReimbursementTotal(trip))} sind für ${formatPayrollMonth(payrollMonthForTrip(trip))} übermittelt.`,
      bg: '#E9EFF8',
      fg: '#315D8A'
    };
  }
  if (!trip.statusChangedAt) return null;
  if (trip.status === 'approved') {
    return {
      title: 'RKA genehmigt',
      text: `${trip.destination}: Deine Reisekostenabrechnung wurde genehmigt.`,
      bg: '#EAF4EC',
      fg: '#2E7D4F'
    };
  }
  if (trip.status === 'rejected') {
    return {
      title: 'RKA abgelehnt',
      text: trip.adminNote
        ? `${trip.destination}: ${trip.adminNote}`
        : `${trip.destination}: Deine Reisekostenabrechnung wurde abgelehnt.`,
      bg: '#FBEAEA',
      fg: '#C0392B'
    };
  }
  return null;
}

function formatPayrollMonth(month) {
  if (!month) return '—';
  const [year, monthNumber] = month.split('-').map(Number);
  return new Date(year, monthNumber - 1, 1).toLocaleDateString('de-DE', { month: 'long', year: 'numeric' });
}

function TripCard({ trip, isAdmin, onClick }) {
  const total = tripTotal(trip);
  const sm = statusMeta(trip.status);
  return (
    <button style={styles.tripCard} onClick={onClick}>
      <div style={styles.tripCardTop}>
        <div>
          <div style={styles.tripCardDest}>{trip.destination}</div>
          <div style={styles.tripCardDate}>{fmtDate(trip.startDate)} – {fmtDate(trip.endDate)}</div>
          {isAdmin && <div style={styles.tripCardEmployee}><User size={11} /> {trip.employee}</div>}
        </div>
        <div style={styles.tripCardAmount}>{fmtEUR(total)}</div>
      </div>
      <div style={styles.tripCardBottom}>
        <span style={{ ...styles.statusPill, background: sm.bg, color: sm.fg }}>{sm.label}</span>
        <ChevronRight size={16} color="#C4C9D1" />
      </div>
    </button>
  );
}

function tripTotal(trip) {
  const perDiemTotal = (trip.perDiemDays || []).reduce((s, d) => s + d.amount, 0);
  const expTotal = (trip.expenses || []).reduce((s, e) => s + e.amount, 0);
  return perDiemTotal + expTotal;
}

function employeeReimbursementTotal(trip) {
  const perDiemTotal = (trip.perDiemDays || []).reduce((s, d) => s + d.amount, 0);
  const employeePaidExpenses = (trip.expenses || [])
    .filter(e => !e.paidBy || e.paidBy === 'employee')
    .reduce((s, e) => s + e.amount, 0);
  return perDiemTotal + employeePaidExpenses;
}

function paidByLabel(value) {
  return PAID_BY_OPTIONS.find(option => option.value === value)?.label || 'Zahlungsart noch nicht geprüft';
}

function payrollMonthForTrip(trip) {
  if (trip.payrollMonth) return trip.payrollMonth;
  const reference = trip.reviewedAt || trip.statusChangedAt || trip.endDate || new Date().toISOString();
  return String(reference).slice(0, 7);
}

function payrollMeta(status) {
  switch (status) {
    case 'submitted': return { label: 'An Gehaltsabrechnung übermittelt', bg: '#E9EFF8', fg: '#315D8A' };
    case 'paid': return { label: 'An Gehaltsabrechnung übermittelt', bg: '#E9EFF8', fg: '#315D8A' };
    default: return { label: 'Für Gehaltsabrechnung vorgemerkt', bg: '#FBF3E3', fg: '#8A6A1F' };
  }
}

// ================= NEW TRIP =================
function NewTrip({ user, onCancel, onSave }) {
  const [destination, setDestination] = useState('');
  const [purpose, setPurpose] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [startDate, setStartDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endDate, setEndDate] = useState('');
  const [endTime, setEndTime] = useState('');

  const sameDay = startDate && endDate && startDate === endDate;

  const canContinue =
    destination.trim() &&
    startDate &&
    startTime &&
    endDate &&
    endTime &&
    startDate <= endDate &&
    !(sameDay && endTime <= startTime);

  const handleCreate = async () => {
    if (!canContinue || submitting) return;
    setSubmitting(true);
    const days = calcDays(startDate, endDate, startTime, endTime);

    const meals = {};
    days.forEach(d => {
      meals[d.date] = {
        breakfast: false,
        lunch: false,
        dinner: false
      };
    });

    const perDiemDays = calcPerDiem(days, meals);

    const trip = {
      id: uid(),
      employee: user,
      destination: destination.trim(),
      purpose: purpose.trim(),
      startDate,
      startTime,
      endDate,
      endTime,
      perDiemDays,
      expenses: [],
      status: 'draft',
      createdAt: new Date().toISOString(),
    };

    try { await onSave(trip); } catch { /* The form stays open for retry. */ }
    finally { setSubmitting(false); }
  };

  let durationText = '';
  if (sameDay && startTime && endTime && endTime > startTime) {
    const start = new Date(`${startDate}T${startTime}:00`);
    const end = new Date(`${endDate}T${endTime}:00`);
    const minutes = Math.round((end - start) / 60000);
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    durationText = `${hours} Std.${mins ? ` ${mins} Min.` : ''}`;
  }

  return (
    <div style={styles.formWrap}>
      <Field label="Reiseziel">
        <input
          style={styles.input}
          placeholder="z. B. München"
          value={destination}
          onChange={e => setDestination(e.target.value)}
        />
      </Field>

      <Field label="Anlass der Reise">
        <input
          style={styles.input}
          placeholder="z. B. Kundentermin, Messe..."
          value={purpose}
          onChange={e => setPurpose(e.target.value)}
        />
      </Field>

      <div style={styles.row2}>
        <Field label="Losgefahren am" style={{ flex: 1 }}>
          <input
            style={styles.input}
            type="date"
            value={startDate}
            onChange={e => setStartDate(e.target.value)}
          />
        </Field>

        <Field label="Uhrzeit" style={{ flex: 1 }}>
          <input
            style={styles.input}
            type="time"
            value={startTime}
            onChange={e => setStartTime(e.target.value)}
          />
        </Field>
      </div>

      <div style={styles.row2}>
        <Field label="Zurück am" style={{ flex: 1 }}>
          <input
            style={styles.input}
            type="date"
            value={endDate}
            onChange={e => setEndDate(e.target.value)}
          />
        </Field>

        <Field label="Uhrzeit" style={{ flex: 1 }}>
          <input
            style={styles.input}
            type="time"
            value={endTime}
            onChange={e => setEndTime(e.target.value)}
          />
        </Field>
      </div>

      {durationText && (
        <div style={styles.durationBox}>
          Abwesenheit: <strong>{durationText}</strong>
        </div>
      )}

      <p style={styles.helpText}>
        Bitte tatsächliche Abfahrts- und Rückkehrzeit eintragen.
        Bei einer eintägigen Reise wird die Verpflegungspauschale automatisch
        anhand der Abwesenheitsdauer berechnet.
      </p>

      <div style={styles.formActions}>
        <button style={styles.secondaryBtn} onClick={onCancel}>Abbrechen</button>
        <button
          style={{ ...styles.primaryBtn, opacity: canContinue ? 1 : 0.4 }}
          disabled={!canContinue || submitting}
          onClick={handleCreate}
        >
          Weiter
        </button>
      </div>
    </div>
  );
}

function Field({ label, children, style }) {
  return (
    <div style={{ ...styles.field, ...style }}>
      <label style={styles.fieldLabel}>{label}</label>
      {children}
    </div>
  );
}

// ================= TRIP DETAIL =================
function TripDetail({ trip, isAdmin, isOwner, reviewer, onBack, onUpdate, onDelete, showToast }) {
  const [tab, setTab] = useState('perdiem'); // perdiem | expenses
  const [showAddExpense, setShowAddExpense] = useState(false);
  const [showEditTrip, setShowEditTrip] = useState(false);
  const [showRejectModal, setShowRejectModal] = useState(false);
  const [employeeConfirmed, setEmployeeConfirmed] = useState(false);
  const [viewPhoto, setViewPhoto] = useState(null); // expenseId currently viewed full-screen
  const sm = statusMeta(trip.status);
  const total = tripTotal(trip);
  const canEdit = isOwner && (trip.status === 'draft' || trip.status === 'rejected');
  const canDeleteTest = isAdmin && isTestTrip(trip);
  const canClassifyPayment = isAdmin && (
    trip.status === 'pending' ||
    (trip.status === 'approved' && (!trip.payrollStatus || trip.payrollStatus === 'ready'))
  );

  const toggleMeal = (date, mealKey) => {
    if (!canEdit) return;
    const days = trip.perDiemDays.map(d => d.date === date
      ? { ...d, meals: { ...d.meals, [mealKey]: !d.meals[mealKey] } }
      : d);
    const rawDays = days.map(d => ({ date: d.date, type: d.type, singleDayHours: d.singleDayHours ?? null }));
    const mealsMap = {};
    days.forEach(d => { mealsMap[d.date] = d.meals; });
    const recalced = calcPerDiem(rawDays, mealsMap);
    onUpdate({ ...trip, perDiemDays: recalced }).catch(() => {});
  };

  const addExpense = async (expense) => {
    if (!canEdit) throw new Error('Diese Abrechnung ist gesperrt.');
    await onUpdate({ ...trip, expenses: [...(trip.expenses || []), expense] });
    setShowAddExpense(false);
  };

  const removeExpense = async (id) => {
    if (!canEdit) return;
    try {
      await onUpdate({ ...trip, expenses: trip.expenses.filter(e => e.id !== id) });
    } catch {
      return;
    }
  };

  const updateExpensePaidBy = async (expenseId, paidBy) => {
    if (!canClassifyPayment) return;
    try { await onUpdate({
      ...trip,
      expenses: (trip.expenses || []).map(expense => expense.id === expenseId ? { ...expense, paidBy } : expense),
    }); } catch { return; }
    showToast('Zahlungsart gespeichert');
  };

  const reviewTrip = async (status, note = '') => {
    const now = new Date().toISOString();
    const payrollFields = status === 'approved'
      ? {
          payrollStatus: 'ready',
          payrollMonth: businessMonth(),
          payrollStatusChangedAt: now,
        }
      : {
          payrollStatus: undefined,
          payrollMonth: undefined,
          payrollStatusChangedAt: undefined,
        };
    try { await onUpdate({
      ...trip,
      status,
      ...payrollFields,
      adminNote: status === 'rejected' ? note.trim() : '',
      reviewedAt: now,
      reviewedBy: reviewer,
      statusChangedAt: now,
      employeeFeedbackSeen: false,
      reviewHistory: [
        ...(trip.reviewHistory || []),
        { status, note: note.trim(), reviewedAt: now, reviewedBy: reviewer }
      ]
    }); } catch { return; }
    setShowRejectModal(false);
    showToast(status === 'approved' ? 'Reise genehmigt und gesperrt' : 'Zur Korrektur zurückgegeben');
  };

  const submitForApproval = async () => {
    if (!employeeConfirmed) return;
    const now = new Date().toISOString();
    try { await onUpdate({
      ...trip,
      status: 'pending',
      submittedAt: now,
      employeeConfirmedAt: now,
      employeeConfirmedBy: trip.employee,
      adminNote: ''
    }); } catch { return; }
    setEmployeeConfirmed(false);
    showToast('Zur Genehmigung eingereicht');
  };

  const perDiemTotal = (trip.perDiemDays || []).reduce((s, d) => s + d.amount, 0);
  const expTotal = (trip.expenses || []).reduce((s, e) => s + e.amount, 0);

  return (
    <div style={styles.detailWrap}>
      <div style={styles.detailHeader}>
        <div>
          <div style={styles.detailDest}>{trip.destination}</div>
          <div style={styles.detailMeta}>
            {fmtDate(trip.startDate)}{trip.startTime ? ` · ${trip.startTime} Uhr` : ''}
            {' – '}
            {fmtDate(trip.endDate)}{trip.endTime ? ` · ${trip.endTime} Uhr` : ''}
          </div>
          {trip.purpose && <div style={styles.detailPurpose}>{trip.purpose}</div>}
          {isAdmin && <div style={styles.detailEmployee}><User size={12} /> {trip.employee}</div>}
        </div>
        <div style={{ textAlign: 'right' }}>
          <span style={{ ...styles.statusPill, background: sm.bg, color: sm.fg }}>{sm.label}</span>
          {trip.statusChangedAt && (
            <div style={styles.statusChangedAt}>
              {new Date(trip.statusChangedAt).toLocaleString('de-DE', {
                day: '2-digit',
                month: '2-digit',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit'
              })}
            </div>
          )}
        </div>
      </div>

      <div style={styles.totalBanner}>
        <div>
          <div style={styles.totalLabel}>Gesamtsumme</div>
          <div style={styles.totalAmount}>{fmtEUR(total)}</div>
        </div>
        <div style={styles.totalBreakdown}>
          <div>Verpflegung: {fmtEUR(perDiemTotal)}</div>
          <div>Belege: {fmtEUR(expTotal)}</div>
        </div>
      </div>

      {trip.status === 'approved' && (
        <div style={styles.lockedNotice}><Check size={16} /> Genehmigt – diese Abrechnung ist endgültig gesperrt.</div>
      )}

      {!isAdmin && trip.status === 'pending' && (
        <div style={styles.pendingNotice}><Clock size={16} /> Eingereicht – Änderungen sind während der Prüfung gesperrt.</div>
      )}

      {trip.status === 'rejected' && trip.adminNote && (
        <div style={styles.adminNoteBox}>
          <div style={styles.adminNoteTitle}>Hinweis der Freigabe</div>
          <div style={styles.adminNoteText}>{trip.adminNote}</div>
          {trip.reviewedAt && <div style={styles.adminNoteMeta}>{trip.reviewedBy || 'Verwaltung'} · {fmtDateTime(trip.reviewedAt)}</div>}
        </div>
      )}

      {trip.employeeConfirmedAt && (
        <div style={styles.auditInfo}>Vom Mitarbeiter bestätigt: {trip.employeeConfirmedBy || trip.employee} · {fmtDateTime(trip.employeeConfirmedAt)}</div>
      )}

      {trip.status === 'approved' && (
        <PayrollStatusBox trip={trip} isAdmin={isAdmin} onUpdate={onUpdate} showToast={showToast} />
      )}

      {isAdmin && trip.status === 'pending' && (
        <div style={styles.approveRow}>
          <button style={styles.rejectBtn} onClick={() => setShowRejectModal(true)}><X size={16} /> Ablehnen mit Notiz</button>
          <button style={styles.approveBtn} onClick={() => reviewTrip('approved')}><Check size={16} /> Genehmigen</button>
        </div>
      )}

      <div style={styles.tabs}>
        <button style={{ ...styles.tab, ...(tab === 'perdiem' ? styles.tabActive : {}) }} onClick={() => setTab('perdiem')}>Verpflegung</button>
        <button style={{ ...styles.tab, ...(tab === 'expenses' ? styles.tabActive : {}) }} onClick={() => setTab('expenses')}>Belege ({(trip.expenses || []).length})</button>
      </div>

      {tab === 'perdiem' && (
        <div style={styles.perDiemList}>
          {trip.perDiemDays.map(d => (
            <div key={d.date} style={styles.perDiemCard}>
              <div style={styles.perDiemTop}>
                <div>
                  <div style={styles.perDiemDate}>{fmtDateShort(d.date)}</div>
                  <div style={styles.perDiemType}>
                    {d.type === 'arrival' ? 'Anreisetag' : d.type === 'departure' ? 'Abreisetag' : d.type === 'single' ? `Eintägige Reise${d.singleDayHours !== null && d.singleDayHours !== undefined ? ` · ${d.singleDayHours.toFixed(1)} Std.` : ''}` : 'Voller Tag'}
                    {' · '}{fmtEUR(d.base)}
                  </div>
                </div>
                <div style={styles.perDiemAmount}>{fmtEUR(d.amount)}</div>
              </div>
              <div style={styles.mealRow}>
                <MealChip label="Frühstück gestellt" active={d.meals.breakfast} disabled={!canEdit} onClick={() => toggleMeal(d.date, 'breakfast')} />
                <MealChip label="Mittag gestellt" active={d.meals.lunch} disabled={!canEdit} onClick={() => toggleMeal(d.date, 'lunch')} />
                <MealChip label="Abend gestellt" active={d.meals.dinner} disabled={!canEdit} onClick={() => toggleMeal(d.date, 'dinner')} />
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === 'expenses' && (
        <div style={styles.expenseList}>
          {(trip.expenses || []).length === 0 && <p style={styles.emptySub}>Noch keine Belege hinzugefügt.</p>}
          {(trip.expenses || []).map(e => (
            <div key={e.id} style={styles.expenseCard}>
              <div>
                <div style={styles.expenseCategory}>{expenseCategoryLabel(e.category)}</div>
                <div style={styles.expenseDesc}>{e.description || '—'}</div>
                {e.occasion && <div style={styles.expenseDesc}>Anlass: {e.occasion}</div>}
                {e.attendees && <div style={styles.expenseDesc}>Teilnehmer: {e.attendees}</div>}
                {canClassifyPayment ? (
                  <select
                    style={styles.paidBySelect}
                    value={e.paidBy || ''}
                    onChange={event => updateExpensePaidBy(e.id, event.target.value)}
                    aria-label={`Zahlungsart für ${expenseCategoryLabel(e.category)}`}
                  >
                    <option value="" disabled>Zahlungsart prüfen</option>
                    {PAID_BY_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                  </select>
                ) : (
                  <div style={styles.paidByLabel}>{paidByLabel(e.paidBy)}</div>
                )}
                <div style={styles.expenseDate}>
                  {e.checkoutDate ? `${fmtDate(e.date)} – ${fmtDate(e.checkoutDate)} · ${e.nights} ${e.nights === 1 ? 'Nacht' : 'Nächte'}` : fmtDate(e.date)}
                </div>
              </div>
              <div style={styles.expenseRight}>
                <div style={styles.expenseAmount}>{fmtEUR(e.amount)}</div>
                {e.hasReceipt && (
                  <button style={styles.photoIconBtn} onClick={() => setViewPhoto(e.receiptPath || e.id)}><ImageIcon size={15} color="#5B6270" /></button>
                )}
                {canEdit && <button style={styles.trashBtn} onClick={() => removeExpense(e.id)}><Trash2 size={15} color="#C4C9D1" /></button>}
              </div>
            </div>
          ))}
          {canEdit && <button style={styles.addExpenseBtn} onClick={() => setShowAddExpense(true)}><Plus size={16} /> Beleg hinzufügen</button>}
        </div>
      )}

      {canEdit && (
        <div style={styles.confirmBox}>
          <label style={styles.confirmLabel}>
            <input type="checkbox" checked={employeeConfirmed} onChange={e => setEmployeeConfirmed(e.target.checked)} />
            <span>Ich bestätige, dass meine Angaben vollständig und richtig sind, die Kosten dienstlich veranlasst wurden und die Belege den tatsächlichen Ausgaben entsprechen.</span>
          </label>
          <button
            style={{ ...styles.submitBtn, opacity: employeeConfirmed ? 1 : 0.4 }}
            disabled={!employeeConfirmed}
            onClick={submitForApproval}
          >
            <Check size={16} /> Zur Genehmigung einreichen
          </button>
        </div>
      )}

      <div style={styles.exportRow}>
        {canEdit && (
          <button style={styles.exportBtn} onClick={() => setShowEditTrip(true)}><Pencil size={15} /> Bearbeiten</button>
        )}
        <button style={styles.exportBtn} onClick={() => exportTripPDF(trip)}><FileText size={15} /> PDF</button>
        <button style={styles.exportBtn} onClick={() => exportTripCSV(trip)}><Download size={15} /> CSV</button>
        {canEdit && <button style={styles.deleteBtn} onClick={() => { if (confirm('Reise wirklich löschen?')) onDelete(trip.id).catch(() => {}); }}><Trash2 size={15} /></button>}
      </div>

      {canDeleteTest && (
        <button
          style={styles.testDeleteBtn}
          onClick={() => {
            if (confirm('Testantrag aus der Übersicht entfernen?')) onDelete(trip.id).catch(() => {});
          }}
        >
          <Trash2 size={15} /> Testantrag löschen
        </button>
      )}

      {showEditTrip && (
        <EditTripModal
          trip={trip}
          onClose={() => setShowEditTrip(false)}
          onSave={async updatedTrip => {
            try { await onUpdate(updatedTrip); } catch { return; }
            setShowEditTrip(false);
            showToast('Reise aktualisiert');
          }}
        />
      )}
      {showAddExpense && (
        <AddExpenseModal onClose={() => setShowAddExpense(false)} onAdd={addExpense} />
      )}
      {showRejectModal && (
        <RejectModal onClose={() => setShowRejectModal(false)} onReject={(note) => reviewTrip('rejected', note)} />
      )}
      {viewPhoto && (
        <PhotoViewerModal expenseId={viewPhoto} onClose={() => setViewPhoto(null)} />
      )}
    </div>
  );
}

function PayrollStatusBox({ trip, isAdmin, onUpdate, showToast }) {
  const payrollStatus = trip.payrollStatus === 'paid' ? 'submitted' : (trip.payrollStatus || 'ready');
  const meta = payrollMeta(payrollStatus);
  const month = payrollMonthForTrip(trip);
  const reimbursement = employeeReimbursementTotal(trip);
  const companyPaid = Math.max(0, tripTotal(trip) - reimbursement);
  const unclassifiedExpenses = (trip.expenses || []).filter(expense => !expense.paidBy).length;

  const updatePayroll = async () => {
    if (unclassifiedExpenses > 0) return;
    const now = new Date().toISOString();
    try { await onUpdate({
      ...trip,
      payrollStatus: 'submitted',
      payrollMonth: month,
      payrollSubmittedAt: now,
      payrollStatusChangedAt: now,
      employeeFeedbackSeen: false,
    }); } catch { return; }
    showToast('An Gehaltsabrechnung übermittelt');
  };

  return (
    <div style={styles.payrollStatusBox}>
      <div style={styles.payrollStatusTop}>
        <div>
          <div style={styles.payrollEyebrow}>Auszahlung an Mitarbeiter</div>
          <div style={styles.payrollDetailAmount}>{fmtEUR(reimbursement)}</div>
        </div>
        <span style={{ ...styles.statusPill, background: meta.bg, color: meta.fg }}>{meta.label}</span>
      </div>
      <div style={styles.payrollStatusInfo}>
        Abrechnungsmonat: <strong>{formatPayrollMonth(month)}</strong>
        {companyPaid > 0 && <> · Bereits vom Unternehmen bezahlt: <strong>{fmtEUR(companyPaid)}</strong></>}
      </div>
      {unclassifiedExpenses > 0 && isAdmin && (
        <div style={styles.payrollDetailWarning}>
          {unclassifiedExpenses === 1 ? 'Bei einer älteren Ausgabe fehlt' : `Bei ${unclassifiedExpenses} älteren Ausgaben fehlt`} die Zahlungsart. Bitte unter „Belege“ die Zahlungsart auswählen.
        </div>
      )}
      {isAdmin && (
        <div style={styles.payrollDetailActions}>
          <input
            type="month"
            value={month}
            onChange={e => {
              if (e.target.value) onUpdate({ ...trip, payrollMonth: e.target.value }).catch(() => {});
            }}
            style={styles.monthInput}
            aria-label="Abrechnungsmonat ändern"
          />
          {payrollStatus === 'ready' && (
            <button style={styles.payrollPrimaryBtn} onClick={updatePayroll} disabled={unclassifiedExpenses > 0}>Als übermittelt markieren</button>
          )}
        </div>
      )}
      {trip.payrollSubmittedAt && <div style={styles.payrollAudit}>Übermittelt: {fmtDateTime(trip.payrollSubmittedAt)}</div>}
    </div>
  );
}

function RejectModal({ onClose, onReject }) {
  const [note, setNote] = useState('');
  const canReject = note.trim().length >= 3;

  return (
    <div style={styles.modalOverlay} onClick={onClose}>
      <div style={styles.modalCard} onClick={e => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span style={styles.modalTitle}>Ablehnung begründen</span>
          <button style={styles.iconBtn} onClick={onClose}><X size={20} color="#8A8F98" /></button>
        </div>
        <Field label="Notiz für den Mitarbeiter *">
          <textarea
            style={{ ...styles.input, minHeight: 110, resize: 'vertical' }}
            placeholder="z. B. Bitte den fehlenden Hotelbeleg hochladen und erneut einreichen."
            value={note}
            onChange={e => setNote(e.target.value)}
            autoFocus
          />
        </Field>
        <p style={styles.helpText}>Der Mitarbeiter sieht diese Begründung direkt in seiner Abrechnung und kann anschließend korrigieren.</p>
        <div style={styles.formActions}>
          <button style={styles.secondaryBtn} onClick={onClose}>Abbrechen</button>
          <button
            style={{ ...styles.rejectConfirmBtn, opacity: canReject ? 1 : 0.4 }}
            disabled={!canReject}
            onClick={() => onReject(note)}
          >
            Mit Notiz ablehnen
          </button>
        </div>
      </div>
    </div>
  );
}

function PhotoViewerModal({ expenseId, onClose }) {
  const [src, setSrc] = useState(null);
  const [failed, setFailed] = useState(false);
  const isPdf = expenseId.endsWith('.pdf');
  useEffect(() => {
    let active = true;
    let url;
    loadReceiptImage(expenseId).then(result => {
      url = result;
      if (active) setSrc(url);
      else URL.revokeObjectURL(url);
    }).catch(() => { if (active) setFailed(true); });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [expenseId]);

  return (
    <div style={styles.photoViewerOverlay} onClick={onClose}>
      {src && !isPdf && <img src={src} alt="Beleg" style={styles.photoViewerImg} onClick={e => e.stopPropagation()} />}
      {src && (
        <a
          href={src}
          download={expenseId.includes('.') ? expenseId : expenseId + '.jpg'}
          onClick={e => e.stopPropagation()}
          style={{ ...styles.secondaryBtn, position: 'absolute', bottom: 24 }}
        >{isPdf ? 'Beleg als PDF herunterladen' : 'Beleg herunterladen'}</a>
      )}
      {failed && <p role="alert" style={{ color: 'white' }}>Beleg konnte nicht geladen werden.</p>}
      {!src && !failed && <div style={styles.loadingSpinner} />}
      <button style={styles.photoViewerClose} aria-label="Schließen" onClick={onClose}><X size={22} color="#fff" /></button>
    </div>
  );
}

function MealChip({ label, active, disabled, onClick }) {
  return (
    <button
      disabled={disabled}
      style={{ ...styles.mealChip, ...(active ? styles.mealChipActive : {}), ...(disabled ? styles.mealChipDisabled : {}) }}
      onClick={onClick}
    >
      {label}
    </button>
  );
}


// ================= EDIT TRIP MODAL =================
function EditTripModal({ trip, onClose, onSave }) {
  const [destination, setDestination] = useState(trip.destination || '');
  const [purpose, setPurpose] = useState(trip.purpose || '');
  const [startDate, setStartDate] = useState(trip.startDate || '');
  const [startTime, setStartTime] = useState(trip.startTime || '');
  const [endDate, setEndDate] = useState(trip.endDate || '');
  const [endTime, setEndTime] = useState(trip.endTime || '');

  const canSave =
    destination.trim() &&
    startDate &&
    startTime &&
    endDate &&
    endTime &&
    startDate <= endDate &&
    !(startDate === endDate && endTime <= startTime);

  const handleSave = () => {
    const oldMeals = {};
    (trip.perDiemDays || []).forEach(d => {
      oldMeals[d.date] = d.meals || { breakfast: false, lunch: false, dinner: false };
    });

    const days = calcDays(startDate, endDate, startTime, endTime);
    const meals = {};
    days.forEach(d => {
      meals[d.date] = oldMeals[d.date] || {
        breakfast: false,
        lunch: false,
        dinner: false
      };
    });

    const perDiemDays = calcPerDiem(days, meals);

    onSave({
      ...trip,
      destination: destination.trim(),
      purpose: purpose.trim(),
      startDate,
      startTime,
      endDate,
      endTime,
      perDiemDays,
      status: trip.status,
      updatedAt: new Date().toISOString()
    });
  };

  return (
    <div style={styles.modalOverlay} onClick={onClose}>
      <div style={styles.modalCard} onClick={e => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span style={styles.modalTitle}>Reise bearbeiten</span>
          <button style={styles.iconBtn} onClick={onClose}>
            <X size={20} color="#8A8F98" />
          </button>
        </div>

        <Field label="Reiseziel">
          <input
            style={styles.input}
            value={destination}
            onChange={e => setDestination(e.target.value)}
          />
        </Field>

        <Field label="Anlass der Reise">
          <input
            style={styles.input}
            value={purpose}
            onChange={e => setPurpose(e.target.value)}
          />
        </Field>

        <div style={styles.row2}>
          <Field label="Losgefahren am" style={{ flex: 1 }}>
            <input
              style={styles.input}
              type="date"
              value={startDate}
              onChange={e => setStartDate(e.target.value)}
            />
          </Field>

          <Field label="Uhrzeit" style={{ flex: 1 }}>
            <input
              style={styles.input}
              type="time"
              value={startTime}
              onChange={e => setStartTime(e.target.value)}
            />
          </Field>
        </div>

        <div style={styles.row2}>
          <Field label="Zurück am" style={{ flex: 1 }}>
            <input
              style={styles.input}
              type="date"
              value={endDate}
              onChange={e => setEndDate(e.target.value)}
            />
          </Field>

          <Field label="Uhrzeit" style={{ flex: 1 }}>
            <input
              style={styles.input}
              type="time"
              value={endTime}
              onChange={e => setEndTime(e.target.value)}
            />
          </Field>
        </div>

        <p style={styles.helpText}>
          Die Verpflegung wird anhand deiner tatsächlichen Abfahrts- und Rückkehrzeit berechnet.
          Hotel-Check-in und Check-out werden separat beim Hotelbeleg erfasst.
          Bereits erfasste Belege bleiben erhalten. Eingereichte und genehmigte
          Abrechnungen können nicht mehr bearbeitet werden.
        </p>

        <div style={styles.formActions}>
          <button style={styles.secondaryBtn} onClick={onClose}>Abbrechen</button>
          <button
            style={{ ...styles.primaryBtn, opacity: canSave ? 1 : 0.4 }}
            disabled={!canSave}
            onClick={handleSave}
          >
            Änderungen speichern
          </button>
        </div>
      </div>
    </div>
  );
}

// ================= ADD EXPENSE MODAL =================
function AddExpenseModal({ onClose, onAdd }) {
  const [category, setCategory] = useState(EXPENSE_CATEGORIES[0]);
  const [description, setDescription] = useState('');
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [amount, setAmount] = useState('');
  const [km, setKm] = useState('');
  const [attachment, setAttachment] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const pendingExpenseId = React.useRef(crypto.randomUUID());
  const uploadedAttachment = React.useRef(null);
  const [paidBy, setPaidBy] = useState('employee');

  const handlePhotoSelect = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setUploading(true);
    setError('');
    try {
      if (file.size === 0 || file.size > 20 * 1024 * 1024) {
        throw new Error('Wähle eine Datei zwischen 1 Byte und 20 MB.');
      }
      const signature = await file.slice(0, 5).text();
      if (signature === '%PDF-') {
        setAttachment({ file: new Blob([file], { type: 'application/pdf' }), name: file.name });
      } else if (file.type.startsWith('image/')) {
        const preview = await compressImage(file, 1800, 0.85);
        setAttachment({ file: await (await fetch(preview)).blob(), preview, name: file.name });
      } else {
        throw new Error('Bitte wähle ein Foto oder eine PDF-Datei.');
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Das Foto konnte nicht gelesen werden.');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const isKm = category === PRIVATE_MILEAGE_CATEGORY;
  const isBewirtung = category === 'Bewirtung (Geschäftsessen)';
  const isHotel = category === 'Übernachtung';
  const [attendees, setAttendees] = useState('');
  const [occasion, setOccasion] = useState('');
  const [checkoutDate, setCheckoutDate] = useState('');
  const nights = isHotel && checkoutDate && date ? Math.max(1, Math.round((new Date(checkoutDate) - new Date(date)) / 86400000)) : null;
  const computedAmount = isKm ? (parseFloat(km || 0) * KM_RATE) : parseFloat(amount || 0);
  const canSave = computedAmount > 0 && date && (!isBewirtung || (attendees.trim() && occasion.trim()));

  const handleSave = async () => {
    if (!canSave || uploading || saving) return;
    setSaving(true);
    setError('');
    try {
      let receiptPath;
      if (attachment) {
        if (uploadedAttachment.current?.attachment !== attachment) {
          const path = await saveReceiptImage(crypto.randomUUID(), attachment.file);
          uploadedAttachment.current = { attachment, path };
        }
        receiptPath = uploadedAttachment.current.path;
      }
      await onAdd({
        id: pendingExpenseId.current,
        category,
        description: description.trim(),
        date,
        amount: Math.round(computedAmount * 100) / 100,
        paidBy,
        km: isKm ? parseFloat(km || 0) : undefined,
        attendees: isBewirtung ? attendees.trim() : undefined,
        occasion: isBewirtung ? occasion.trim() : undefined,
        hasReceipt: Boolean(receiptPath),
        receiptPath,
        checkoutDate: isHotel && checkoutDate ? checkoutDate : undefined,
        nights: isHotel ? nights : undefined,
      });
    } catch {
      setError('Beleg oder Ausgabe konnte nicht gespeichert werden. Bitte erneut versuchen.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={styles.modalOverlay} onClick={saving ? undefined : onClose}>
      <div style={styles.modalCard} onClick={e => e.stopPropagation()}>
        <div style={styles.modalHeader}>
          <span style={styles.modalTitle}>Beleg hinzufügen</span>
          <button style={styles.iconBtn} onClick={saving ? undefined : onClose}><X size={20} color="#8A8F98" /></button>
        </div>
        <Field label="Kategorie">
          <select style={styles.input} value={category} onChange={e => setCategory(e.target.value)}>
            {EXPENSE_CATEGORIES.map(c => <option key={c} value={c}>{expenseCategoryLabel(c)}</option>)}
          </select>
        </Field>
        <Field label="Beschreibung">
          <input style={styles.input} placeholder="z. B. ICE Berlin–München" value={description} onChange={e => setDescription(e.target.value)} />
        </Field>
        <Field label={isHotel ? 'Anreise (Check-in)' : 'Datum'}>
          <input style={styles.input} type="date" value={date} onChange={e => setDate(e.target.value)} />
        </Field>
        {isHotel && (
          <Field label="Abreise (Check-out)">
            <input style={styles.input} type="date" value={checkoutDate} onChange={e => setCheckoutDate(e.target.value)} />
          </Field>
        )}
        {isHotel && nights && (
          <p style={styles.helpText}>{nights} {nights === 1 ? 'Nacht' : 'Nächte'} · Trage den Gesamtbetrag der Hotelrechnung unten ein — nicht pro Nacht einzeln.</p>
        )}
        {isBewirtung && (
          <>
            <Field label="Anlass der Bewirtung">
              <input style={styles.input} placeholder="z. B. Vertragsverhandlung Projekt X" value={occasion} onChange={e => setOccasion(e.target.value)} />
            </Field>
            <Field label="Teilnehmer">
              <input style={styles.input} placeholder="z. B. Max Muster (Kunde), du selbst" value={attendees} onChange={e => setAttendees(e.target.value)} />
            </Field>
            <p style={styles.helpText}>Pflichtangaben fürs Finanzamt: Anlass und Teilnehmer der Bewirtung. Beleg (Rechnung) bitte zusätzlich aufbewahren.</p>
          </>
        )}
        {isKm ? (
          <Field label={`Gefahrene Kilometer (${KM_RATE.toFixed(2)} €/km)`}>
            <input style={styles.input} type="number" placeholder="0" value={km} onChange={e => setKm(e.target.value)} />
          </Field>
        ) : (
          <Field label="Betrag (€)">
            <input style={styles.input} type="number" step="0.01" placeholder="0,00" value={amount} onChange={e => setAmount(e.target.value)} />
          </Field>
        )}
        {computedAmount > 0 && (
          <div style={styles.computedAmount}>Betrag: {fmtEUR(computedAmount)}</div>
        )}
        <Field label="Bezahlt durch">
          <select style={styles.input} value={paidBy} onChange={e => setPaidBy(e.target.value)}>
            {PAID_BY_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </Field>
        {paidBy !== 'employee' && (
          <p style={styles.companyPaidHint}>Dieser Betrag wird dokumentiert, aber nicht an den Mitarbeiter ausgezahlt.</p>
        )}
        <Field label="Beleg">
          {attachment ? (
            <div style={styles.photoPreviewWrap}>
              {attachment.preview ? <img src={attachment.preview} alt="Beleg" style={styles.photoPreview} /> : <p>{attachment.name}</p>}
              <button style={styles.photoRemoveBtn} disabled={saving} onClick={() => setAttachment(null)}><X size={14} color="#fff" /></button>
            </div>
          ) : (
            <div style={styles.photoSourceRow}>
              <label style={styles.photoChoiceBtn}>
                <Camera size={18} color="#5B6270" />
                <span>{uploading ? 'Wird verarbeitet…' : 'Kamera'}</span>
                <input type="file" accept="image/*" capture="environment" onChange={handlePhotoSelect} style={{ display: 'none' }} />
              </label>
              <label style={styles.photoChoiceBtn}>
                <ImageIcon size={18} color="#5B6270" />
                <span>Foto oder PDF wählen</span>
                <input type="file" accept="image/*,application/pdf,.pdf" onChange={handlePhotoSelect} style={{ display: 'none' }} />
              </label>
            </div>
          )}
        </Field>
        {error && <p role="alert" style={styles.loginError}>{error}</p>}
        <div style={styles.formActions}>
          <button style={styles.secondaryBtn} onClick={saving ? undefined : onClose}>Abbrechen</button>
          <button style={{ ...styles.primaryBtn, opacity: canSave ? 1 : 0.4 }} disabled={!canSave || saving || uploading} onClick={handleSave}>{saving ? 'Wird gespeichert…' : 'Speichern'}</button>
        </div>
      </div>
    </div>
  );
}

// ================= EXPORT =================
function downloadCSV(lines, filename) {
  const csv = lines.map(row => row.map(cell => {
    const raw = String(cell ?? '');
    const safe = /^[\s]*[=+@-]/.test(raw) && !/^-?\d+([.,]\d+)?$/.test(raw) ? "'" + raw : raw;
    return '"' + safe.replace(/"/g, '""') + '"';
  }).join(';')).join('\n');
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function csvAmount(value) {
  return Number(value || 0).toFixed(2).replace('.', ',');
}

function exportMonthlyPayrollCSV(trips, month) {
  const lines = [[
    'Abrechnungsmonat', 'Antragsnummer', 'Mitarbeiter', 'Reiseziel', 'Reisezeitraum',
    'Verpflegung', 'Vom Mitarbeiter bezahlte Belege', 'Auszahlungsbetrag',
    'Firmenkarte/Unternehmen', 'Freigabestatus', 'Übergabestatus', 'Genehmigt am'
  ]];

  const employeeTotals = new Map();

  trips.forEach(trip => {
    const perDiem = (trip.perDiemDays || []).reduce((sum, day) => sum + day.amount, 0);
    const employeeExpenses = (trip.expenses || [])
      .filter(expense => !expense.paidBy || expense.paidBy === 'employee')
      .reduce((sum, expense) => sum + expense.amount, 0);
    const companyPaid = (trip.expenses || [])
      .filter(expense => expense.paidBy === 'companyCard' || expense.paidBy === 'company')
      .reduce((sum, expense) => sum + expense.amount, 0);
    const currentEmployeeTotal = employeeTotals.get(trip.employee) || {
      perDiem: 0,
      employeeExpenses: 0,
      reimbursement: 0,
      companyPaid: 0,
    };
    employeeTotals.set(trip.employee, {
      perDiem: currentEmployeeTotal.perDiem + perDiem,
      employeeExpenses: currentEmployeeTotal.employeeExpenses + employeeExpenses,
      reimbursement: currentEmployeeTotal.reimbursement + perDiem + employeeExpenses,
      companyPaid: currentEmployeeTotal.companyPaid + companyPaid,
    });
    lines.push([
      month,
      trip.id,
      trip.employee,
      trip.destination,
      `${fmtDate(trip.startDate)} - ${fmtDate(trip.endDate)}`,
      csvAmount(perDiem),
      csvAmount(employeeExpenses),
      csvAmount(perDiem + employeeExpenses),
      csvAmount(companyPaid),
      statusMeta(trip.status).label,
      payrollMeta(trip.payrollStatus || 'ready').label,
      fmtDateTime(trip.reviewedAt),
    ]);
  });

  lines.push([]);
  lines.push(['Summen je Mitarbeiter']);
  lines.push(['Abrechnungsmonat', 'Mitarbeiter', 'Verpflegung gesamt', 'Vom Mitarbeiter bezahlte Belege gesamt', 'Auszahlungsbetrag gesamt', 'Firmenkarte gesamt']);
  [...employeeTotals.entries()]
    .sort(([employeeA], [employeeB]) => employeeA.localeCompare(employeeB, 'de'))
    .forEach(([employee, totals]) => {
      lines.push([
        month,
        employee,
        csvAmount(totals.perDiem),
        csvAmount(totals.employeeExpenses),
        csvAmount(totals.reimbursement),
        csvAmount(totals.companyPaid),
      ]);
    });
  lines.push([]);
  lines.push(['Gesamtauszahlung', '', '', '', '', '', '', csvAmount(trips.reduce((sum, trip) => sum + employeeReimbursementTotal(trip), 0))]);
  downloadCSV(lines, `Reisekosten_Gehaltsabrechnung_${month}.csv`);
}

function exportTripCSV(trip) {
  const lines = [];
  lines.push(['Reisekostenabrechnung']);
  lines.push(['Mitarbeiter', trip.employee]);
  lines.push(['Ziel', trip.destination]);
  lines.push(['Anlass', trip.purpose || '']);
  lines.push(['Zeitraum', `${fmtDate(trip.startDate)}${trip.startTime ? ' ' + trip.startTime + ' Uhr' : ''} - ${fmtDate(trip.endDate)}${trip.endTime ? ' ' + trip.endTime + ' Uhr' : ''}`]);
  lines.push(['Status', statusMeta(trip.status).label]);
  lines.push(['Vom Mitarbeiter bestätigt', trip.employeeConfirmedAt ? `${trip.employeeConfirmedBy || trip.employee}, ${fmtDateTime(trip.employeeConfirmedAt)}` : 'Nicht dokumentiert']);
  lines.push(['Geprüft von', trip.reviewedAt ? `${trip.reviewedBy || 'Verwaltung'}, ${fmtDateTime(trip.reviewedAt)}` : '']);
  if (trip.status === 'approved') {
    lines.push(['Auszahlungsbetrag Mitarbeiter', employeeReimbursementTotal(trip).toFixed(2)]);
    lines.push(['Abrechnungsmonat', payrollMonthForTrip(trip)]);
    lines.push(['Übergabestatus', payrollMeta(trip.payrollStatus || 'ready').label]);
  }
  if (trip.adminNote) lines.push(['Hinweis der Freigabe', trip.adminNote]);
  lines.push([]);
  lines.push(['Verpflegungsmehraufwand']);
  lines.push(['Datum', 'Typ', 'Grundbetrag', 'Kürzung', 'Betrag']);
  trip.perDiemDays.forEach(d => {
    lines.push([fmtDate(d.date), d.type, d.base.toFixed(2), d.cut.toFixed(2), d.amount.toFixed(2)]);
  });
  lines.push([]);
  lines.push(['Belege']);
  lines.push(['Datum', 'Kategorie', 'Beschreibung', 'Anlass', 'Teilnehmer', 'Bezahlt durch', 'Betrag']);
  (trip.expenses || []).forEach(e => {
    const dateStr = e.checkoutDate ? `${fmtDate(e.date)} - ${fmtDate(e.checkoutDate)} (${e.nights} Nächte)` : fmtDate(e.date);
    lines.push([dateStr, expenseCategoryLabel(e.category), e.description || '', e.occasion || '', e.attendees || '', paidByLabel(e.paidBy), e.amount.toFixed(2)]);
  });
  lines.push([]);
  lines.push(['Gesamtsumme', '', '', '', tripTotal(trip).toFixed(2)]);

  downloadCSV(lines, `Reisekosten_${trip.employee}_${trip.destination}_${trip.startDate}.csv`);
}

async function exportTripPDF(trip) {
  try {
    const bytes = await makeReport([trip], 'LADE.ZEIT · Reisekostenabrechnung');
    downloadReport(bytes, 'Reisekosten_' + trip.id + '.pdf', 'application/pdf');
  } catch {
    window.alert('Die PDF konnte nicht erstellt werden.');
  }
}

// ================= STYLES =================
const NAVY = '#1A2332';
const GOLD = '#C9A24B';
const OFFWHITE = '#F7F5F0';

const styles = {
  app: { fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif', background: OFFWHITE, minHeight: '100vh', maxWidth: 960, margin: '0 auto', position: 'relative', color: NAVY },
  centerScreen: { display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100vh', background: OFFWHITE },
  loadingSpinner: { width: 32, height: 32, border: `3px solid ${GOLD}33`, borderTopColor: GOLD, borderRadius: '50%', animation: 'spin 0.8s linear infinite' },

  loginScreen: { display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '100vh', background: NAVY, padding: 20 },
  loginCard: { background: OFFWHITE, borderRadius: 20, padding: '40px 28px', width: '100%', maxWidth: 360, textAlign: 'center', boxShadow: '0 20px 60px rgba(0,0,0,0.3)' },
  loginIcon: { width: 56, height: 56, background: NAVY, borderRadius: 14, display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 18px', transform: 'rotate(-45deg)' },
  loginTitle: { fontSize: 24, fontWeight: 700, margin: '0 0 4px', letterSpacing: '-0.02em' },
  loginSub: { fontSize: 14, color: '#8A8F98', margin: '0 0 28px' },
  loginInput: { width: '100%', padding: '14px 16px', borderRadius: 12, border: '1.5px solid #E2E4E8', fontSize: 16, marginBottom: 14, boxSizing: 'border-box', outline: 'none' },
  loginBtn: { width: '100%', padding: '14px', borderRadius: 12, border: 'none', background: NAVY, color: OFFWHITE, fontSize: 16, fontWeight: 600, cursor: 'pointer' },
  loginHint: { fontSize: 12, color: '#B4B8C0', marginTop: 18 },
  loginError: { fontSize: 12.5, color: '#C0392B', margin: '-4px 0 12px', textAlign: 'left' },

  topBar: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 18px', background: OFFWHITE, borderBottom: '1px solid #E8E6E0', position: 'sticky', top: 0, zIndex: 10 },
  topBarLeft: { display: 'flex', alignItems: 'center', gap: 10 },
  topBarIcon: { width: 32, height: 32, background: NAVY, borderRadius: 9, display: 'flex', alignItems: 'center', justifyContent: 'center' },
  topBarTitle: { fontSize: 16, fontWeight: 700 },
  topBarSub: { fontSize: 12, color: '#8A8F98' },
  iconBtn: { background: 'none', border: 'none', cursor: 'pointer', padding: 6, display: 'flex', alignItems: 'center' },

  content: { paddingBottom: 40 },

  listWrap: { padding: '16px 16px 100px', position: 'relative', minHeight: 'calc(100vh - 70px)' },
  pendingBanner: { display: 'flex', alignItems: 'center', gap: 8, background: '#FBF3E3', color: '#8A6A1F', padding: '10px 14px', borderRadius: 10, fontSize: 13, marginBottom: 14, fontWeight: 500 },
  payrollPanel: { background: NAVY, color: OFFWHITE, borderRadius: 16, padding: 16, marginBottom: 16, boxShadow: '0 8px 22px rgba(26,35,50,0.12)' },
  payrollHeader: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
  payrollEyebrow: { fontSize: 11.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.06em', opacity: 0.72 },
  payrollAmount: { fontSize: 24, fontWeight: 750, marginTop: 3 },
  monthInput: { border: '1px solid #D8DCE3', borderRadius: 9, padding: '8px 9px', background: '#fff', color: NAVY, fontSize: 12.5, boxSizing: 'border-box' },
  payrollStats: { display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 12, fontSize: 11.5, color: '#D8DCE3' },
  payrollWarning: { fontSize: 12, color: '#FFE1A3', background: 'rgba(201,162,75,0.16)', border: '1px solid rgba(201,162,75,0.35)', padding: '9px 10px', borderRadius: 9, marginTop: 12, lineHeight: 1.4 },
  payrollMissingList: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 9, maxHeight: 220, overflowY: 'auto' },
  payrollMissingItem: { width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '8px 9px', borderRadius: 8, border: '1px solid rgba(255,225,163,0.28)', background: 'rgba(255,255,255,0.08)', color: '#FFF4D6', textAlign: 'left', cursor: 'pointer', fontFamily: 'inherit' },
  payrollMissingText: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
  payrollEmpty: { marginTop: 13, fontSize: 12.5, color: '#D8DCE3', lineHeight: 1.4 },
  payrollActions: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 14 },
  payrollSecondaryBtn: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '10px 12px', borderRadius: 9, border: '1px solid #596274', background: 'transparent', color: OFFWHITE, fontSize: 12.5, fontWeight: 650, cursor: 'pointer' },
  payrollPrimaryBtn: { display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '10px 12px', borderRadius: 9, border: 'none', background: GOLD, color: NAVY, fontSize: 12.5, fontWeight: 700, cursor: 'pointer' },
  employeeFeedbackBanner: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, padding: '12px 14px', borderRadius: 12, marginBottom: 14, fontSize: 13, lineHeight: 1.4 },
  employeeFeedbackText: { display: 'flex', flexDirection: 'column', gap: 3 },
  feedbackCloseBtn: { background: 'none', border: 'none', cursor: 'pointer', padding: 2, display: 'flex', alignItems: 'center' },
  emptyState: { textAlign: 'center', padding: '80px 20px' },
  emptyText: { fontSize: 15, fontWeight: 600, marginTop: 14 },
  emptySub: { fontSize: 13, color: '#8A8F98', marginTop: 4 },

  tripCards: { display: 'flex', flexDirection: 'column', gap: 10 },
  tripCard: { background: '#FFFFFF', border: '1px solid #ECE9E3', borderRadius: 14, padding: '14px 16px', textAlign: 'left', cursor: 'pointer', width: '100%', boxSizing: 'border-box' },
  tripCardTop: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' },
  tripCardDest: { fontSize: 15, fontWeight: 700 },
  tripCardDate: { fontSize: 12.5, color: '#8A8F98', marginTop: 2 },
  tripCardEmployee: { fontSize: 12, color: GOLD, marginTop: 4, display: 'flex', alignItems: 'center', gap: 4, fontWeight: 600 },
  tripCardAmount: { fontSize: 16, fontWeight: 700 },
  tripCardBottom: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 },
  statusPill: { fontSize: 11.5, fontWeight: 700, padding: '4px 10px', borderRadius: 20 },

  fab: { position: 'fixed', bottom: 28, right: '50%', transform: 'translateX(190px)', width: 56, height: 56, borderRadius: '50%', background: NAVY, border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', boxShadow: '0 8px 24px rgba(26,35,50,0.35)' },

  formWrap: { padding: 18 },
  field: { marginBottom: 16 },
  fieldLabel: { display: 'block', fontSize: 12.5, fontWeight: 600, color: '#5B6270', marginBottom: 6 },
  input: { width: '100%', padding: '12px 14px', borderRadius: 10, border: '1.5px solid #E2E4E8', fontSize: 15, boxSizing: 'border-box', background: '#fff', outline: 'none', fontFamily: 'inherit' },
  row2: { display: 'flex', gap: 12 },
  helpText: { fontSize: 12.5, color: '#8A8F98', lineHeight: 1.5, background: '#F1EFEA', padding: 12, borderRadius: 10, marginBottom: 20 },
  durationBox: { fontSize: 13, color: NAVY, background: '#FFFFFF', border: '1px solid #ECE9E3', padding: '10px 12px', borderRadius: 10, marginBottom: 12 },
  formActions: { display: 'flex', gap: 10, marginTop: 8 },
  secondaryBtn: { flex: 1, padding: '13px', borderRadius: 10, border: '1.5px solid #E2E4E8', background: '#fff', fontSize: 14.5, fontWeight: 600, cursor: 'pointer', color: NAVY },
  primaryBtn: { flex: 1, padding: '13px', borderRadius: 10, border: 'none', background: NAVY, color: OFFWHITE, fontSize: 14.5, fontWeight: 600, cursor: 'pointer' },

  detailWrap: { padding: '16px 16px 60px' },
  detailHeader: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 16 },
  detailDest: { fontSize: 19, fontWeight: 700 },
  detailMeta: { fontSize: 13, color: '#8A8F98', marginTop: 2 },
  detailPurpose: { fontSize: 13, color: '#5B6270', marginTop: 4 },
  detailEmployee: { fontSize: 12, color: GOLD, marginTop: 6, display: 'flex', alignItems: 'center', gap: 4, fontWeight: 600 },
  statusChangedAt: { fontSize: 10.5, color: '#8A8F98', marginTop: 6 },

  totalBanner: { background: NAVY, borderRadius: 14, padding: '16px 18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 },
  totalLabel: { fontSize: 11.5, color: '#B8BEC9', textTransform: 'uppercase', letterSpacing: '0.05em' },
  totalAmount: { fontSize: 26, fontWeight: 700, color: OFFWHITE },
  totalBreakdown: { fontSize: 11.5, color: '#B8BEC9', textAlign: 'right', lineHeight: 1.6 },

  approveRow: { display: 'flex', gap: 10, marginBottom: 16 },
  approveBtn: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '11px', borderRadius: 10, border: 'none', background: '#2E7D4F', color: '#fff', fontSize: 13.5, fontWeight: 600, cursor: 'pointer' },
  rejectBtn: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '11px', borderRadius: 10, border: '1.5px solid #E8B4B0', background: '#fff', color: '#C0392B', fontSize: 13.5, fontWeight: 600, cursor: 'pointer' },
  rejectConfirmBtn: { flex: 1, padding: '13px', borderRadius: 10, border: 'none', background: '#C0392B', color: '#fff', fontSize: 14, fontWeight: 600, cursor: 'pointer' },
  lockedNotice: { display: 'flex', alignItems: 'center', gap: 8, background: '#EAF4EC', color: '#2E7D4F', padding: '11px 13px', borderRadius: 10, fontSize: 12.5, fontWeight: 600, marginBottom: 14 },
  pendingNotice: { display: 'flex', alignItems: 'center', gap: 8, background: '#FBF3E3', color: '#8A6A1F', padding: '11px 13px', borderRadius: 10, fontSize: 12.5, fontWeight: 600, marginBottom: 14 },
  adminNoteBox: { background: '#FBEAEA', border: '1px solid #E8B4B0', borderRadius: 12, padding: '13px 14px', marginBottom: 14 },
  adminNoteTitle: { fontSize: 12.5, fontWeight: 700, color: '#C0392B', marginBottom: 5 },
  adminNoteText: { fontSize: 13.5, color: NAVY, lineHeight: 1.45 },
  adminNoteMeta: { fontSize: 11.5, color: '#8A8F98', marginTop: 8 },
  auditInfo: { fontSize: 11.5, color: '#5B6270', background: '#F1EFEA', padding: '9px 11px', borderRadius: 9, marginBottom: 14 },
  payrollStatusBox: { background: '#fff', border: '1.5px solid #E2E4E8', borderRadius: 13, padding: 14, marginBottom: 14 },
  payrollStatusTop: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 },
  payrollDetailAmount: { fontSize: 21, fontWeight: 750, marginTop: 3 },
  payrollStatusInfo: { fontSize: 12, color: '#5B6270', lineHeight: 1.45, marginTop: 10 },
  payrollDetailWarning: { fontSize: 12, color: '#8A6A1F', background: '#FBF3E3', padding: '9px 10px', borderRadius: 9, marginTop: 10, lineHeight: 1.4 },
  payrollDetailActions: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginTop: 12 },
  payrollAudit: { fontSize: 11.5, color: '#8A8F98', marginTop: 7 },

  tabs: { display: 'flex', gap: 4, background: '#ECE9E3', borderRadius: 10, padding: 4, marginBottom: 14 },
  tab: { flex: 1, padding: '9px', border: 'none', background: 'transparent', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer', color: '#5B6270' },
  tabActive: { background: '#fff', color: NAVY, boxShadow: '0 1px 4px rgba(0,0,0,0.08)' },

  perDiemList: { display: 'flex', flexDirection: 'column', gap: 8 },
  perDiemCard: { background: '#fff', border: '1px solid #ECE9E3', borderRadius: 12, padding: 12 },
  perDiemTop: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' },
  perDiemDate: { fontSize: 14, fontWeight: 700 },
  perDiemType: { fontSize: 11.5, color: '#8A8F98', marginTop: 2 },
  perDiemAmount: { fontSize: 15, fontWeight: 700, color: GOLD },
  mealRow: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' },
  mealChip: { fontSize: 11, padding: '6px 10px', borderRadius: 20, border: '1.5px solid #E2E4E8', background: '#fff', cursor: 'pointer', color: '#5B6270', fontWeight: 500 },
  mealChipActive: { background: NAVY, borderColor: NAVY, color: OFFWHITE },
  mealChipDisabled: { cursor: 'default', opacity: 0.72 },

  expenseList: { display: 'flex', flexDirection: 'column', gap: 8 },
  expenseCard: { background: '#fff', border: '1px solid #ECE9E3', borderRadius: 12, padding: '12px 14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' },
  expenseCategory: { fontSize: 13.5, fontWeight: 700 },
  expenseDesc: { fontSize: 12.5, color: '#5B6270', marginTop: 2 },
  paidByLabel: { display: 'inline-block', fontSize: 10.5, color: '#315D8A', background: '#E9EFF8', padding: '3px 7px', borderRadius: 12, marginTop: 6, fontWeight: 650 },
  paidBySelect: { display: 'block', maxWidth: 220, marginTop: 7, border: '1px solid #C8D5E3', borderRadius: 8, padding: '6px 8px', background: '#F7FAFD', color: NAVY, fontSize: 11.5 },
  expenseDate: { fontSize: 11.5, color: '#8A8F98', marginTop: 2 },
  expenseRight: { display: 'flex', alignItems: 'center', gap: 10 },
  expenseAmount: { fontSize: 14.5, fontWeight: 700 },
  trashBtn: { background: 'none', border: 'none', cursor: 'pointer', padding: 4, display: 'flex' },
  addExpenseBtn: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '12px', borderRadius: 10, border: `1.5px dashed ${GOLD}`, background: 'transparent', color: GOLD, fontSize: 13.5, fontWeight: 600, cursor: 'pointer', marginTop: 4 },
  confirmBox: { background: '#fff', border: '1.5px solid #E2E4E8', borderRadius: 12, padding: 14, marginTop: 18 },
  confirmLabel: { display: 'flex', alignItems: 'flex-start', gap: 10, fontSize: 12.5, lineHeight: 1.45, color: '#5B6270', cursor: 'pointer' },
  submitBtn: { width: '100%', marginTop: 13, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: '12px', borderRadius: 10, border: 'none', background: NAVY, color: OFFWHITE, fontSize: 13.5, fontWeight: 600, cursor: 'pointer' },

  exportRow: { display: 'flex', gap: 10, marginTop: 24 },
  exportBtn: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, padding: '11px', borderRadius: 10, border: '1.5px solid #E2E4E8', background: '#fff', fontSize: 13, fontWeight: 600, cursor: 'pointer', color: NAVY },
  deleteBtn: { display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '11px 14px', borderRadius: 10, border: '1.5px solid #F0D4D2', background: '#fff', color: '#C0392B', cursor: 'pointer' },
  testDeleteBtn: { width: '100%', marginTop: 12, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: '11px 13px', borderRadius: 10, border: '1.5px solid #E8B4B0', background: '#FFF7F6', color: '#C0392B', fontSize: 13, fontWeight: 650, cursor: 'pointer' },

  modalOverlay: { position: 'fixed', inset: 0, background: 'rgba(26,35,50,0.5)', display: 'flex', alignItems: 'flex-end', zIndex: 100 },
  modalCard: { background: OFFWHITE, borderRadius: '20px 20px 0 0', padding: '20px 18px 30px', width: '100%', maxWidth: 480, margin: '0 auto', maxHeight: '85vh', overflowY: 'auto', boxSizing: 'border-box' },
  modalHeader: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18 },
  modalTitle: { fontSize: 16, fontWeight: 700 },
  computedAmount: { fontSize: 13.5, fontWeight: 600, color: GOLD, marginBottom: 16 },
  companyPaidHint: { fontSize: 12, color: '#315D8A', background: '#E9EFF8', padding: '9px 10px', borderRadius: 9, margin: '-6px 0 16px', lineHeight: 1.4 },
  photoSourceRow: { display: 'flex', gap: 10 },
  photoChoiceBtn: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7, padding: '14px 10px', borderRadius: 10, border: '1.5px dashed #C4C9D1', background: '#fff', color: '#5B6270', fontSize: 13, fontWeight: 500, cursor: 'pointer' },
  photoPreviewWrap: { position: 'relative', width: 100, height: 100 },
  photoPreview: { width: 100, height: 100, objectFit: 'cover', borderRadius: 10, border: '1.5px solid #E2E4E8' },
  photoRemoveBtn: { position: 'absolute', top: -6, right: -6, width: 22, height: 22, borderRadius: '50%', background: '#C0392B', border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' },
  photoIconBtn: { background: 'none', border: 'none', cursor: 'pointer', padding: 4, display: 'flex' },
  photoViewerOverlay: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.9)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 200, padding: 20 },
  photoViewerImg: { maxWidth: '100%', maxHeight: '90vh', borderRadius: 8, boxShadow: '0 10px 40px rgba(0,0,0,0.5)' },
  photoViewerClose: { position: 'fixed', top: 20, right: 20, background: 'rgba(255,255,255,0.15)', border: 'none', borderRadius: '50%', width: 40, height: 40, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' },

  toast: { position: 'fixed', bottom: 100, left: '50%', transform: 'translateX(-50%)', background: NAVY, color: OFFWHITE, padding: '10px 20px', borderRadius: 20, fontSize: 13, fontWeight: 600, boxShadow: '0 8px 24px rgba(0,0,0,0.25)', zIndex: 200 },
};
