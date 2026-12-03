// Primopredaja i slike dokumenata (server + web, bez emulatora):
//  1) dok se kolega iz prethodne smene ne odjavi, novi radnik ne može da se prijavi. Dolazak mu se pamti, pa posle
//     odjave kolege nije zakasnio. Admin dobija MASTER ALARM sa objašnjenjem, radnik ne dobija ni alarm ni dosije;
//  2) dva radnika u smeni: mesto se oslobađa odjavom jednog kolege;
//  3) slike pre odjave: admin na sajtu zada papire, smena u toku odmah dobija zadatak; zadatak se ne zatvara bez
//     slika; prva odjava bez slika samo upozori; slike se vide u detalju smene, u izveštaju i u mejlu;
//  4) odjava bez slika: drugo očitavanje odjavljuje i to ostaje zabeleženo; izmena spiska menja zadatak u toku.
const { test, expect } = require('@playwright/test');
const S = require('../helpers/scenarios');
const api = require('../helpers/api');
const db = require('../helpers/db');
const mail = require('../helpers/mailpit');
const { webLogin } = require('../helpers/web');
const { makeSite, dropSites, taskDone, paper, docsTaskOf } = require('../helpers/site');

test.describe.configure({ mode: 'default', timeout: 5 * 60 * 1000 });
test.use({ timezoneId: 'Europe/Belgrade', viewport: { width: 1440, height: 900 }, contextOptions: { reducedMotion: 'reduce' } });

const MIN = api.MIN;
const DOCS = ['Dnevnik rada', 'Ček-lista obilaska', 'Sveska'];
let base;

// prijava "pre 5 min" (bez interneta), da odjava istim tagom ne bude dupli dodir u 20 s
const clockIn = (w, uid) => api.scanAs(w.api, uid, { offline: true, deviceAt: new Date(Date.now() - 5 * MIN).toISOString() });
const engineAt = (at, afterMs) => base.api.post('/_test/run-engine', { at: new Date(new Date(at).getTime() + afterMs) });
const kinds = async (shiftId) => (await db.alarms(shiftId)).map((a) => a.kind);
const tokenOf = (w) => api.login(w.name);

test.beforeAll(async () => { base = await S.fresh(); await dropSites(); });
test.afterAll(async () => { await dropSites(); });

test('primopredaja: novi radnik se ne prijavljuje dok se kolega ne odjavi, i ne vodi se kao da je zakasnio', async ({ page }) => {
  const site = await makeSite(base);
  const [a, b] = site.people;
  const uid = site.workplace.uid;
  const rules = (await base.api.get('/settings')).alarms;

  // A je u smeni koja se završava za 10 min; B počinje za 10 min
  const shA = await api.createShiftNow(a.ctx, { startMin: -710, endMin: 10 });
  expect((await clockIn(a, uid)).result).toBe('clock_in');
  const shB = await api.createShiftNow(b.ctx, { startMin: 10, endMin: 730 });

  // B prisloni telefon: prijava ne prolazi, aplikacija dobija poruku ko se nije odjavio, dolazak se pamti
  const r1 = await api.scanAs(b.api, uid);
  expect(r1.result).toBe('error'); // aplikacija 1.0.7 ovo prikazuje kao crveni znak sa porukom
  expect(r1.message).toContain(`${a.name} se još nije odjavio`);
  expect(r1.message).toContain('Tvoj dolazak je upisan u');
  let cur = await db.shift(shB._id);
  expect(cur.status).toBe('planned');
  const arrived = cur.arrivedAt;
  expect(arrived).toBeTruthy();
  // drugi pokušaj ne pomera vreme dolaska
  expect((await api.scanAs(b.api, uid)).result).toBe('error');
  expect((await db.shift(shB._id)).arrivedAt.getTime()).toBe(arrived.getTime());

  // Smena je počela, B i dalje čeka: nema alarma radniku za kašnjenje
  await engineAt(shB.plannedStart, (rules.lateMin + 1) * MIN);
  expect(await kinds(shB._id)).not.toContain('late');
  // MASTER ALARM ide adminu, sa objašnjenjem; radnik ne dobija upis u dosije
  await engineAt(shB.plannedStart, rules.masterMin * MIN + 1000);
  const master = (await db.alarms(shB._id)).find((x) => x.kind === 'master');
  expect(master.message).toContain('čeka da se kolega iz prethodne smene odjavi');
  expect(await db.dossier(b.name, 'master')).toHaveLength(0);

  // Sajt: admin u detalju smene vidi da je radnik došao i da čeka
  await webLogin(page);
  await page.goto(`/security/raspored?objekat=${site.facility._id}&smena=${shB._id}`);
  await expect(page.getByTestId('shift-times')).toContainText('čeka da se kolega iz prethodne smene odjavi');

  // A se odjavi, B prisloni ponovo: prijavljen, računa se dolazak, nema kašnjenja
  expect((await api.scanAs(a.api, uid)).result).toBe('clock_out');
  const r2 = await api.scanAs(b.api, uid);
  expect(r2.result).toBe('clock_in');
  expect(r2.message).toContain('Računa se dolazak');
  cur = await db.shift(shB._id);
  expect(cur.status).toBe('active');
  expect(cur.clockIn.at.getTime()).toBe(arrived.getTime());
  expect(cur.lateMin).toBe(0);
  expect(await db.dossier(b.name, 'late')).toHaveLength(0);
  expect((await db.alarms(shB._id)).every((x) => x.state === 'resolved')).toBe(true);
  expect((await db.shift(shA._id)).receivedBy.name).toBe(b.name);
});

test('dva radnika u smeni: mesto se oslobađa kad se jedan kolega odjavi', async () => {
  const site = await makeSite(base, { workers: 4 });
  const [a1, a2, b1, b2] = site.people;
  const uid = site.workplace.uid;
  for (const a of [a1, a2]) {
    await api.createShiftNow(a.ctx, { startMin: -710, endMin: 10 });
    expect((await clockIn(a, uid)).result).toBe('clock_in');
  }
  for (const b of [b1, b2]) await api.createShiftNow(b.ctx, { startMin: 10, endMin: 730 });

  expect((await api.scanAs(b1.api, uid)).result).toBe('error');   // oba kolege su još u smeni
  expect((await api.scanAs(a1.api, uid)).result).toBe('clock_out');
  expect((await api.scanAs(b1.api, uid)).result).toBe('clock_in'); // jedno mesto je slobodno
  const r = await api.scanAs(b2.api, uid);
  expect(r.result).toBe('error');                                  // drugo još nije
  expect(r.message).toContain(a2.name);
  expect((await api.scanAs(a2.api, uid)).result).toBe('clock_out');
  expect((await api.scanAs(b2.api, uid)).result).toBe('clock_in');
});

test('slike pre odjave: admin zada papire, radnik ih slika, vide se u smeni, izveštaju i mejlu', async ({ page }) => {
  const site = await makeSite(base, { workers: 1 });
  const [a] = site.people;
  const uid = site.workplace.uid;
  const since = Date.now();
  const photos = [];
  for (const d of DOCS) photos.push(await paper(page, d));

  // Radnik je već u smeni (do kraja 20 min) kad admin na sajtu zada šta se slika
  const sh = await api.createShiftNow(a.ctx, { startMin: -700, endMin: 20 });
  expect((await clockIn(a, uid)).result).toBe('clock_in');
  expect(await docsTaskOf(sh._id)).toBeNull();

  await webLogin(page);
  await page.goto(`/security/objekti/${site.facility._id}?tab=zadaci`);
  const panel = page.getByTestId('shift-docs');
  for (let i = 0; i < DOCS.length; i++) {
    await panel.getByTestId('shift-doc-add').click();
    await panel.getByTestId('shift-doc-name').nth(i).fill(DOCS[i]);
  }
  await panel.getByTestId('shift-docs-save').click();
  await expect(page.getByTestId('toast').filter({ hasText: 'Slike pre odjave su sačuvane' })).toContainText('odmah dobio zadatak');

  // Smena u toku je odmah dobila zadatak; aplikacija ga vidi među zadacima
  const task = await docsTaskOf(sh._id);
  expect(task.text).toBe(`Slikaj pre odjave: ${DOCS.join(', ')}`);
  const me = await a.api.get('/me/current');
  expect(me.shift.occasional.map((t) => t.text)).toContain(task.text);

  // Bez slika (ili sa manje slika nego papira) zadatak se ne zatvara
  const token = await tokenOf(a);
  const none = await taskDone(token, task._id, { comment: 'slikano' });
  expect(none.status).toBe(400);
  expect(none.data.error).toContain('Dodaj slike (3)');
  expect((await taskDone(token, task._id, { comment: 'slikano', photos: photos.slice(0, 2) })).status).toBe(400);

  // Odjava bez slika: prvo očitavanje samo upozori, smena ostaje u toku
  const warn = await api.scanAs(a.api, uid);
  expect(warn.result).toBe('error');
  expect(warn.message).toContain(`Nisi slikao: ${DOCS.join(', ')}`);
  expect((await db.shift(sh._id)).status).toBe('active');

  // Radnik slika sva tri papira i odjavi se
  const ok = await taskDone(token, task._id, { comment: 'slikano', photos });
  expect(ok.status).toBe(200);
  expect(ok.data.photos).toHaveLength(3);
  expect((await api.scanAs(a.api, uid)).result).toBe('clock_out');
  expect(await db.dossier(a.name, 'note')).toHaveLength(0);

  // Sajt: slike su u detalju smene i otvaraju se
  await page.goto(`/security/raspored?objekat=${site.facility._id}&smena=${sh._id}`);
  const thumbs = page.getByTestId('shift-drawer').getByTestId('task-photos').locator('img');
  await expect(thumbs).toHaveCount(3);
  await expect.poll(() => thumbs.first().evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);

  // Izveštaj smene (sajt i mejl)
  const rep = await base.api.get(`/reports/${sh._id}`);
  expect(rep.docs).toMatchObject({ names: DOCS.join(', '), done: true });
  expect(rep.docs.photos).toHaveLength(3);
  await page.getByTestId('open-report').click();
  await expect(page.getByTestId('report-docs').locator('img')).toHaveCount(3);
  const msg = await mail.waitForSubject(['Dnevnik rada', site.facility.name], { since });
  const body = await (await fetch(`${mail.MAILPIT_URL}/api/v1/message/${msg.ID}`)).json();
  expect(body.HTML).toContain('Slike dokumenata');
  expect((body.HTML.match(/<img /g) || []).length).toBe(3);

  // Koordinator spisak samo gleda
  const c = api.client(await api.login('E2E Koordinator'));
  await expect(c.put(`/facilities/${site.facility._id}/shift-docs`, { docs: [] })).rejects.toMatchObject({ status: 403 });
});

test('odjava bez slika prolazi iz drugog pokušaja i ostaje zabeležena; izmena spiska menja zadatak u toku', async () => {
  const site = await makeSite(base, { workers: 1 });
  const [a] = site.people;
  const uid = site.workplace.uid;
  const setDocs = (docs) => base.api.put(`/facilities/${site.facility._id}/shift-docs`, { docs });
  await expect(setDocs(['1a', '2a', '3a', '4a', '5a'])).rejects.toMatchObject({ status: 400 }); // najviše 4

  // Spisak postoji pre prijave: zadatak nastaje prijavom na smenu
  await setDocs(DOCS);
  const sh = await api.createShiftNow(a.ctx, { startMin: -700, endMin: 20 });
  expect((await clockIn(a, uid)).result).toBe('clock_in');
  let task = await docsTaskOf(sh._id);
  expect(task.status).toBe('open');
  expect(task.docs).toEqual(DOCS);

  // Admin skine sve papire: zadatak nestaje. Vrati dva: isti zadatak, novi spisak.
  await setDocs([]);
  expect((await docsTaskOf(sh._id)).status).toBe('cancelled');
  expect((await a.api.get('/me/current')).shift.occasional).toHaveLength(0);
  await setDocs(DOCS.slice(0, 2));
  task = await docsTaskOf(sh._id);
  expect(task).toMatchObject({ status: 'open', text: `Slikaj pre odjave: ${DOCS.slice(0, 2).join(', ')}` });

  // Prvo očitavanje upozori, drugo odjavljuje bez slika
  expect((await api.scanAs(a.api, uid)).result).toBe('error');
  const out = await api.scanAs(a.api, uid);
  expect(out.result).toBe('clock_out');
  expect((await db.shift(sh._id)).status).toBe('done');
  const notes = await db.dossier(a.name, 'note');
  expect(notes.map((n) => n.text).join(' ')).toContain('Odjava bez slika dokumenata');
  const rep = await base.api.get(`/reports/${sh._id}`);
  expect(rep.docs).toMatchObject({ done: false, names: DOCS.slice(0, 2).join(', ') });
});
