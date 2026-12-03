// Zaseban objekat za test (tag radnog mesta + svoji radnici), da smene iz rasporeda drugih objekata ne utiču na
// primopredaju. Sve se briše u dropSites(). Slike "papira" su nacrtane u testu, bez pravih dokumenata.
const crypto = require('crypto');
const api = require('./api');
const db = require('./db');
const { API_URL, PASSWORD, BACKEND_DIR } = require('./env');

const { ObjectId } = require(require.resolve('mongodb', { paths: [BACKEND_DIR] }));
const FAC = /^E2E Primopredaja /;
const WORKER = /^E2E Kolega /;

// base: S.fresh(). extraGuards: postojeći radnici (npr. E2E Cuvar) koji se dodaju na objekat.
async function makeSite(base, { workers = 2, extraGuards = [], emails = ['e2e-izvestaj@example.com'] } = {}) {
  const tag = Date.now().toString(36);
  const facility = await base.api.post('/facilities', { name: `E2E Primopredaja ${tag}`, address: 'Test 1', city: 'Beograd' });
  if (emails.length) await base.api.put(`/facilities/${facility._id}/report-emails`, { emails });
  const workplace = await base.api.post('/tags', { facilityId: facility._id, name: 'Portirnica', category: 'workplace', uid: `04${crypto.randomBytes(6).toString('hex')}` });
  const people = [];
  for (let i = 0; i < workers; i++) {
    const w = await base.api.post('/workers', { name: `E2E Kolega ${'ABCD'[i]} ${tag}`, password: PASSWORD, role: 'guard', facilityIds: [facility._id] });
    people.push({ ...w, ctx: { ...base, facility, guard: w }, api: await api.guardApi(w.name) });
  }
  if (extraGuards.length) await base.api.put(`/facilities/${facility._id}/people`, { role: 'guard', add: extraGuards.map((g) => g._id) });
  return { facility, workplace, people, ctx: (guard) => ({ ...base, facility, guard }) };
}

async function dropSites() {
  await db.withDb(async (d) => {
    const facs = await d.collection('securityfacilities').find({ name: FAC }).project({ _id: 1 }).toArray();
    const fids = facs.map((f) => f._id);
    const ws = await d.collection('securityworkers').find({ name: WORKER }).project({ _id: 1 }).toArray();
    const wids = ws.map((w) => w._id);
    const shifts = await d.collection('securityshifts').find({ $or: [{ facilityId: { $in: fids } }, { workerId: { $in: wids } }] }).project({ _id: 1 }).toArray();
    const sids = shifts.map((s) => s._id);
    await d.collection('securityshifts').deleteMany({ _id: { $in: sids } });
    await d.collection('securityalarms').deleteMany({ $or: [{ shiftId: { $in: sids } }, { workerId: { $in: wids } }] });
    await d.collection('securityscans').deleteMany({ $or: [{ facilityId: { $in: fids } }, { workerId: { $in: wids } }] });
    await d.collection('securitytasks').deleteMany({ facilityId: { $in: fids } });
    await d.collection('securitydossiers').deleteMany({ $or: [{ workerId: { $in: wids } }, { shiftId: { $in: sids } }] });
    await d.collection('nfctags').deleteMany({ facilityId: { $in: fids } });
    await d.collection('securityworkers').deleteMany({ _id: { $in: wids } });
    await d.collection('securityworkers').updateMany({}, { $pull: { facilityIds: { $in: fids } } });
    await d.collection('securityfacilities').deleteMany({ _id: { $in: fids } });
  });
}

// Zatvaranje zadatka kao iz aplikacije (multipart: komentar + slike)
async function taskDone(token, taskId, { comment = '', photos = [] } = {}) {
  const form = new FormData();
  form.append('comment', comment);
  photos.forEach((buf, i) => form.append('photos', new Blob([buf], { type: 'image/png' }), `papir-${i + 1}.png`));
  const res = await fetch(`${API_URL}/api/security/me/tasks/${taskId}/done`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// Slika "papira" sa naslovom (nacrtana u pregledaču testa)
async function paper(page, title) {
  await page.setContent(`<body style="margin:0;background:#f7f5ee;font:22px Georgia,serif;color:#1c1c1c"><div style="padding:36px 40px">
    <div style="font-size:30px;font-weight:bold;border-bottom:2px solid #1c1c1c;padding-bottom:10px">${title}</div>
    ${Array.from({ length: 11 }, (_, i) => `<div style="border-bottom:1px solid #b9b4a5;height:44px;line-height:52px;color:#2b4a8b;font-style:italic">${i === 1 ? 'Smena preuzeta u 19:00' : i === 2 ? 'Redovan obilazak objekta' : i === 3 ? 'Smena predata u 07:00' : ''}</div>`).join('')}
  </div></body>`);
  return page.screenshot({ clip: { x: 0, y: 0, width: 620, height: 640 } });
}

const docsTaskOf = (shiftId) => db.withDb((d) => d.collection('securitytasks').findOne({ shiftId: new ObjectId(String(shiftId)), 'docs.0': { $exists: true } }));

module.exports = { makeSite, dropSites, taskDone, paper, docsTaskOf };
