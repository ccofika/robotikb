// Primopredaja i slike pre odjave u Android aplikaciji (emulator, Maestro), verzija 1.0.9: zabrana prijave i
// upozorenje pri odjavi imaju svoj naslov, a papiri se slikaju kroz zadatak "Slikaj pre odjave" (galerija telefona,
// sistemski izbor fotografija; slike su obavezne, komentar nije). Starije verzije (do 1.0.8) za iste slučajeve
// dobijaju "error" i poruku sa servera: to pokriva web-primopredaja-i-slike.spec.js.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { runFlow, adb } = require('../helpers/maestro');
const S = require('../helpers/scenarios');
const api = require('../helpers/api');
const db = require('../helpers/db');
const { makeSite, dropSites, paper, docsTaskOf } = require('../helpers/site');
const { GUARD, PASSWORD } = require('../helpers/env');

const MIN = api.MIN;
const DOCS = ['Dnevnik rada', 'Ček-lista obilaska', 'Sveska'];
// Maestro na Windows-u ne prenosi slova sa kvačicama kroz -e: zamenjuju se sa "." (regex bilo koji znak)
const rx = (v) => String(v).replace(/[^\x20-\x7e]/g, '.');
const flow = (file, vars = {}) => runFlow(file, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, rx(v)])));

// Stare slike se brišu i iz galerije, ne samo sa diska: zapis bez fajla ostaje u izboru fotografija i aplikacija
// na njemu javlja "Fotografija nije dodata" (Uri lacks 'file' scheme).
function clearPhotos() {
  adb('shell', `content delete --uri content://media/external/images/media --where "_display_name LIKE '%papir%'"`);
  adb('shell', 'rm -f /sdcard/Pictures/*papir*');
}

// Tri slike u galeriju emulatora (samo one, pod novim imenima, da izbor u aplikaciji uvek uzme baš njih)
async function pushPhotos(page) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-papiri-'));
  clearPhotos();
  const stamp = Date.now().toString(36);
  for (let i = 0; i < DOCS.length; i++) {
    const name = `e2e-papir-${stamp}-${i + 1}.png`;
    fs.writeFileSync(path.join(dir, name), await paper(page, DOCS[i]));
    adb('push', path.join(dir, name), '/sdcard/Pictures/');
    adb('shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file:///sdcard/Pictures/${name}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

test.afterAll(async () => {
  await db.resetGuard();
  await dropSites();
  clearPhotos();
});

test('zabrana prijave dok se kolega ne odjavi, slike pre odjave i odjava, u aplikaciji', async ({ page }) => {
  const base = await S.fresh();
  await dropSites();
  await pushPhotos(page);
  const site = await makeSite(base, { workers: 1, extraGuards: [base.guard] });
  const [a] = site.people;
  const uid = site.workplace.uid;
  const me = site.ctx(base.guard);

  // Kolega je u smeni koja se završava za 15 min, E2E Cuvar počinje za 15 min
  await api.createShiftNow(a.ctx, { startMin: -705, endMin: 15 });
  expect((await api.scanAs(a.api, uid, { offline: true, deviceAt: new Date(Date.now() - 5 * MIN).toISOString() })).result).toBe('clock_in');
  const sh = await api.createShiftNow(me, { startMin: 15, endMin: 735 });
  runFlow('guard-login.yaml', { GUARD_NAME: GUARD, GUARD_PASSWORD: PASSWORD });

  // 1) Prijava ne prolazi dok se kolega ne odjavi: aplikacija prikazuje poruku sa imenom kolege
  flow('t-scan.yaml', { SIM_INDEX: '0', RESULT: 'Kolega se još nije odjavio', MSG: `.*${a.name} se još nije odjavio.*`, SHOT: 'p01-ceka-odjavu-kolege' });
  let cur = await db.shift(sh._id);
  expect(cur.status).toBe('planned');
  expect(cur.arrivedAt).toBeTruthy();

  // 2) Kolega se odjavi (admin u međuvremenu zada šta se slika), radnik prisloni ponovo: prijavljen, bez kašnjenja
  expect((await api.scanAs(a.api, uid)).result).toBe('clock_out');
  await base.api.put(`/facilities/${site.facility._id}/shift-docs`, { docs: DOCS });
  flow('t-scan.yaml', { SIM_INDEX: '0', RESULT: 'Prijavljen na smenu', MSG: '.*Računa se dolazak u .*', SHOT: 'p02-prijavljen' });
  cur = await db.shift(sh._id);
  expect(cur.status).toBe('active');
  expect(cur.lateMin).toBe(0);
  expect(cur.clockIn.at.getTime()).toBe(cur.arrivedAt.getTime());
  const task = await docsTaskOf(sh._id);
  expect(task.status).toBe('open');

  // kraj smene je blizu (odjava bez pitanja za ranu odjavu), zadatak je za 20 min
  await api.moveShift(me, sh._id, { endMin: 25 });
  await db.withDb((d) => d.collection('securitytasks').updateOne({ _id: task._id }, { $set: { dueAt: new Date(Date.now() + 20 * MIN) } }));

  // 3) Odjava bez slika: aplikacija upozori, smena ostaje u toku
  flow('t-scan.yaml', { SIM_INDEX: '0', RESULT: 'Prvo slikaj papire', MSG: '.*Nisi slikao: Dnevnik rada.*', SHOT: 'p03-odjava-bez-slika' });
  expect((await db.shift(sh._id)).status).toBe('active');

  // 4) Zadatak se ne zatvara bez slika; sa tri slike iz galerije se zatvara
  flow('p-docs-refused.yaml', { SHOT: 'p04-bez-slika-ne-moze' });
  expect((await db.task(task._id)).status).toBe('open');
  flow('p-docs-open.yaml', { SHOT_TASK: 'p05-zadatak' });
  flow('p-docs-pick.yaml', { SHOT_PICK: 'p06-izbor-slika', SHOT_READY: 'p07-slike-dodate', SHOT_DONE: 'p08-zadatak-zatvoren' });
  const done = await db.task(task._id);
  expect(done.status).toBe('done');
  expect(done.photos).toHaveLength(3);

  // 5) Odjava sada prolazi
  runFlow('g10-clock-out.yaml');
  expect((await db.shift(sh._id)).status).toBe('done');
  expect(await db.dossier(GUARD, 'note')).toHaveLength(0);
  runFlow('g12-logout.yaml');
});
