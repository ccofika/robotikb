// Plan obilaska i koordinator (server + web, bez emulatora):
//  1) slučaj sa produkcije 3.12.2026: plan obilaska napravljen POSLE prijave radnika. Smena u toku sada odmah
//     dobija tačke čije vreme tek dolazi, alarm radi, a prošle tačke se ne dodaju naknadno;
//  2) radnik koji se prijavi kasno ne dobija alarme za tačke kojima je rok istekao pre prijave;
//  3) koordinator: vidi svoje objekte, pravi raspored, dodaje radnika (ne menja ga i ne isključuje), ne dira
//     plan, tagove, pravila ni satnicu;
//  4) koordinator radi smenu kao radnik (aplikacija ga vidi kao radnika, sajt kao koordinatora).
const { test, expect } = require('@playwright/test');
const S = require('../helpers/scenarios');
const api = require('../helpers/api');
const db = require('../helpers/db');
const { webLogin } = require('../helpers/web');
const { GUARD, PASSWORD, API_URL, WEB_URL, BACKEND_DIR } = require('../helpers/env');

const { ObjectId } = require(require.resolve('mongodb', { paths: [BACKEND_DIR] }));
const oid = (x) => new ObjectId(String(x));

test.describe.configure({ mode: 'default', timeout: 5 * 60 * 1000 });
// Kao ostali testovi sajta: bez animacija (traka za čuvanje se inače pomera i klik čeka da se smiri), zona Srbije
test.use({ timezoneId: 'Europe/Belgrade', viewport: { width: 1440, height: 900 }, contextOptions: { reducedMotion: 'reduce' } });

const COORD = 'E2E Koordinator';
const MIN = api.MIN;
const NEW_NAME = /^E2E Novi /;

let base;
let planSnapshot;

// Tačka plana "za min minuta od sada" (ili pre, ako je min negativan). null ako to vreme nije u smeni koja traje.
function point(tag, min) {
  const at = new Date(Date.now() + min * MIN);
  const win = api.currentWindow();
  const w = api.currentWindow(at);
  return w.date === win.date && w.type === win.type ? { tagId: tag._id, time: api.hhmm(at) } : null;
}
const planOf = (...points) => {
  const win = api.currentWindow();
  const list = points.filter(Boolean);
  return win.type === 'day' ? { day: list, night: [] } : { day: [], night: list };
};
const setPlan = (...points) => base.api.put(`/facilities/${base.facility._id}/round-plan`, planOf(...points));
const roundsOf = async (shiftId) => (await db.shift(shiftId)).rounds.map((r) => ({ tag: String(r.tagId), time: api.hhmm(r.dueAt), scanned: !!r.scannedAt }));
const engineAt = (due, afterMs) => base.api.post('/_test/run-engine', { at: new Date(new Date(due).getTime() + afterMs) });
const cpAlarms = async (shiftId) => (await db.alarms(shiftId)).filter((a) => /^checkpoint/.test(a.kind));

async function loginRaw(name, headers = {}) {
  const res = await fetch(`${API_URL}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ name, password: PASSWORD }) });
  return res.json();
}
const status = async (p) => { try { await p; return 200; } catch (e) { return e.status; } };

test.beforeAll(async () => {
  base = await S.fresh();
  planSnapshot = (await db.withDb((d) => d.collection('securityfacilities').findOne({ _id: oid(base.facility._id) }))).roundPlan;
});

test.afterEach(async () => {
  await db.withDb(async (d) => {
    await d.collection('securityfacilities').updateOne({ _id: oid(base.facility._id) }, { $set: { roundPlan: planSnapshot } });
    await d.collection('securityworkers').deleteMany({ name: NEW_NAME });
  });
  await db.resetGuard(COORD);
  await db.resetGuard();
});

test('plan obilaska napravljen posle prijave: smena u toku dobija tačke, alarm radi', async ({ page }) => {
  const [cpA, cpB, cpC] = base.checkpoints;
  const win = api.currentWindow();

  // Kao na produkciji: objekat bez plana, radnik se prijavi, pa admin tek onda pravi plan
  await setPlan();
  const sh = await api.createShiftNow(base);
  const g = await api.guardApi();
  expect((await api.scanAs(g, base.workplace.uid)).result).toBe('clock_in');
  expect(await roundsOf(sh._id)).toHaveLength(0);

  // Admin na sajtu dodaje tačku za 3 minuta i čuva plan
  const p1 = point(cpA, 3);
  test.skip(!p1, 'smena se završava za manje od 3 minuta');
  await webLogin(page);
  await page.goto(`/security/objekti/${base.facility._id}?tab=obilazak`);
  await expect(page.getByTestId('plan-live-note')).toContainText('važi odmah i za smenu koja je u toku');
  const panel = page.getByTestId(`plan-${win.type}`);
  await page.getByTestId(`plan-add-${win.type}`).click();
  await expect(panel.getByTestId('plan-row')).toHaveCount(1);
  await panel.getByTestId('plan-time').fill(p1.time);
  await panel.getByTestId('plan-time').press('Enter');
  await panel.getByTestId('plan-tag').selectOption(String(cpA._id));
  await page.getByTestId('plan-savebar-save').click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Plan obilaska je sačuvan' })).toContainText('Smena koja je u toku');

  // Smena u toku je dobila tačku, i radnik je vidi (isti odgovor čita aplikacija)
  expect(await roundsOf(sh._id)).toEqual([{ tag: String(cpA._id), time: p1.time, scanned: false }]);
  const cur = await g.get('/me/current');
  expect(cur.shift.rounds.map((r) => r.tagName)).toEqual([cpA.name]);

  // Tačka čije je vreme već prošlo se ne dodaje naknadno; buduća se dodaje
  const p2 = point(cpB, 20);
  await setPlan(point(cpC, -30), p1, p2);
  expect((await roundsOf(sh._id)).map((r) => r.time)).toEqual([p1.time, ...(p2 ? [p2.time] : [])]);

  // Mehanizam alarma: tačka nije očitana 5 min posle plana -> prvi alarm radniku
  const due = (await db.shift(sh._id)).rounds[0].dueAt;
  // (brojač koji vraća mehanizam važi za sve smene u bazi, pa se gleda alarm baš ove smene)
  await engineAt(due, 4 * MIN);
  expect(await cpAlarms(sh._id)).toHaveLength(0);
  await engineAt(due, 5 * MIN + 1000);
  expect((await cpAlarms(sh._id)).map((a) => `${a.kind}:${a.tagName}:${a.state}`)).toEqual([`checkpoint1:${cpA.name}:open`]);

  // Očitavanje se vodi kao tačka plana (ne "van plana") i zatvara alarm
  expect((await api.scanAs(g, cpA.uid)).result).toBe('checkpoint');
  expect((await cpAlarms(sh._id)).every((a) => a.state === 'resolved')).toBe(true);

  // Nova izmena plana ne dira očitanu tačku: neočitana buduća (p2) se menja novom (p3)
  const p3 = point(cpC, 25);
  await setPlan(p1, p3);
  const after = await roundsOf(sh._id);
  expect(after.find((r) => r.time === p1.time)).toEqual({ tag: String(cpA._id), time: p1.time, scanned: true });
  if (p2 && p3) expect(after.map((r) => r.tag)).toEqual([String(cpA._id), String(cpC._id)]);
});

test('kasna prijava: nema alarma za tačke kojima je rok istekao pre prijave', async () => {
  const [cpA, cpB, cpC] = base.checkpoints;
  const old1 = point(cpA, -40), old2 = point(cpB, -20), fresh = point(cpC, -3), next = point(cpA, 20);
  test.skip(!old2 || !fresh, 'smena je počela pre manje od 20 minuta');
  await setPlan(old1, old2, fresh, next);
  // smena je počela pre sat vremena, radnik se prijavljuje tek sada
  const sh = await S.plannedLate(base, 60);
  const g = await api.guardApi();
  const r = await api.scanAs(g, base.workplace.uid);
  expect(r.result).toBe('clock_in');
  expect(r.lateMin).toBeGreaterThanOrEqual(59);

  // U smenu ulaze samo tačka u toleranciji (pre 3 min) i buduća; one od pre 40 i 20 min ne
  expect((await roundsOf(sh._id)).map((x) => x.time)).toEqual([fresh.time, ...(next ? [next.time] : [])]);
  await api.runEngine(base);
  expect(await cpAlarms(sh._id)).toHaveLength(0);
  // Kašnjenje ostaje zabeleženo kao kašnjenje na smenu
  expect((await db.dossier(GUARD, 'late')).length).toBeGreaterThan(0);

  // Tačka u toleranciji i dalje daje alarm ako se ne očita
  const due = (await db.shift(sh._id)).rounds[0].dueAt;
  await engineAt(due, 5 * MIN + 1000);
  expect((await cpAlarms(sh._id)).map((a) => `${a.kind}:${a.tagName}`)).toEqual([`checkpoint1:${cpC.name}`]);
});

test('koordinator na sajtu: dodaje radnika, pravi raspored, ostalo samo gleda', async ({ page }) => {
  const c = api.client(await api.login(COORD));
  const all = await base.api.get('/facilities');
  const foreign = all.find((f) => f.name !== base.facility.name);
  const win = api.currentWindow();

  // Sajt: dugme Novi radnik, bez izbora uloge i satnice, obavezan objekat
  await webLogin(page, COORD);
  await page.goto('/security/radnici');
  await page.getByTestId('add-worker').click();
  const modal = page.getByTestId('worker-modal');
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('role-coordinator')).toHaveCount(0);
  await expect(modal.getByLabel('Satnica')).toHaveCount(0);
  const name = `E2E Novi ${Date.now().toString(36)}`;
  await modal.getByTestId('worker-name').fill(name);
  await expect(modal.getByTestId('worker-save')).toBeDisabled();
  await modal.getByTestId('worker-fac').filter({ hasText: base.facility.name }).click();
  await modal.getByTestId('worker-save').click();
  await expect(page.getByTestId('worker-created')).toContainText('Radnik obezbeđenja');
  const made = await db.withDb((d) => d.collection('securityworkers').findOne({ name }));
  expect(made.role).toBe('guard');
  expect(made.facilityIds.map(String)).toEqual([String(base.facility._id)]);

  // Server: koordinator ne može da napravi koordinatora, da zada satnicu, ni da doda radnika na tuđ objekat
  const viaApi = await c.post('/workers', { name: `E2E Novi ${Date.now().toString(36)}b`, password: PASSWORD, role: 'coordinator', hourlyRate: 9999, facilityIds: [base.facility._id, foreign._id] });
  expect(viaApi.role).toBe('guard');
  expect(viaApi.hourlyRate == null).toBe(true);
  expect(viaApi.facilityIds.map(String)).toEqual([String(base.facility._id)]);
  expect(await status(c.post('/workers', { name: `E2E Novi ${Date.now().toString(36)}c`, password: PASSWORD, facilityIds: [foreign._id] }))).toBe(400);

  // Ne menja i ne isključuje radnika, ne dira plan, tagove, pravila ni satnicu
  expect(await status(c.put(`/workers/${made._id}`, { phone: '060 111 222' }))).toBe(403);
  expect(await status(c.put(`/workers/${made._id}/active`, { isActive: false }))).toBe(403);
  expect(await status(c.put(`/facilities/${base.facility._id}/round-plan`, { day: [], night: [] }))).toBe(403);
  expect(await status(c.post('/tags', { facilityId: base.facility._id, name: 'E2E tag', category: 'checkpoint', uid: 'AA:BB:CC:DD' }))).toBe(403);
  expect(await status(c.put('/settings', {}))).toBe(403);
  expect(await status(c.get('/timesheets'))).toBe(403);
  expect(await status(c.get(`/facilities/${foreign._id}`))).toBe(403);

  // Raspored: pravi smenu novom radniku na svom objektu, na tuđem ne može
  const sh = await c.post('/shifts', { facilityId: base.facility._id, workerId: made._id, date: api.addDays(win.date, 2), type: 'day' });
  expect(sh._id).toBeTruthy();
  expect(await status(c.post('/shifts', { facilityId: foreign._id, workerId: made._id, date: api.addDays(win.date, 3), type: 'day' }))).toBe(403);
  await db.resetGuard(name);
});

test('koordinator radi smenu kao radnik: aplikacija ga vidi kao radnika, sajt kao koordinatora', async ({ page }) => {
  // Aplikacija na telefonu ne šalje Origin, pregledač ga šalje
  const phone = await loginRaw(COORD);
  expect(phone.user.role).toBe('guard');
  const web = await loginRaw(COORD, { Origin: WEB_URL });
  expect(web.user.role).toBe('coordinator');
  const refreshed = await (await fetch(`${API_URL}/api/auth/refresh-token`, { method: 'POST', headers: { Authorization: `Bearer ${phone.token}` } })).json();
  expect(refreshed.user.role).toBe('guard');
  // radnik ostaje radnik, admin admin
  expect((await loginRaw(GUARD, { Origin: WEB_URL })).user.role).toBe('guard');
  expect((await loginRaw('E2E Admin')).user.role).toBe('admin');

  // Admin mu pravi smenu (smenu radi radnik, a može i koordinator objekta)
  const coord = (await base.api.get('/workers?role=coordinator')).find((w) => w.name === COORD);
  const asCoord = { ...base, guard: coord };
  await setPlan(point(base.checkpoints[0], 10));
  const sh = await S.plannedSoon(asCoord, 20);
  expect(String(sh.workerId._id || sh.workerId)).toBe(String(coord._id));

  // Kao iz aplikacije: vidi svoju smenu, prijavljuje se tagom, dobija obilazak
  const me = api.client(phone.token);
  const cur = await me.get('/me/current');
  expect(cur.shift._id).toBe(String(sh._id));
  expect((await api.scanAs(me, base.workplace.uid)).result).toBe('clock_in');
  const active = await db.shift(sh._id);
  expect(active.status).toBe('active');
  expect((await me.get('/me/shifts')).some((s) => s._id === String(sh._id))).toBe(true);

  // Sajt: admin ga vidi u rasporedu objekta kao koordinatora koji radi smenu
  await webLogin(page);
  await page.goto(`/security/raspored?objekat=${base.facility._id}`);
  const row = page.getByTestId('sched-grid').getByRole('row').filter({ hasText: COORD });
  await expect(row).toContainText('koordinator');
});
