// Smene: plan obilaska, provera preklapanja i odmora, nazivi
const SecurityShift = require('../../models/SecurityShift');
const SecurityTask = require('../../models/SecurityTask');
const NfcTag = require('../../models/NfcTag');
const { claimOnce } = require('./events');
const { planTimeInShift, instantToLocal, fmtDateSr } = require('./time');

const REST_MIN = 12 * 60; // Zakon o radu, čl. 66: najmanje 12 h odmora u toku 24 časa

const TYPE_LABEL = { day: 'Dnevna', night: 'Noćna' };

function shiftLabel(shift, settings) {
  const a = instantToLocal(shift.plannedStart).hhmm.slice(0, 2);
  const b = instantToLocal(shift.plannedEnd).hhmm.slice(0, 2);
  return `${TYPE_LABEL[shift.type] || 'Smena'} ${a}-${b}`;
}

function shiftSpanText(shift) {
  const a = instantToLocal(shift.plannedStart);
  const b = instantToLocal(shift.plannedEnd);
  return `${fmtDateSr(a.ymd)} ${a.hhmm} - ${b.ymd !== a.ymd ? fmtDateSr(b.ymd) + ' ' : ''}${b.hhmm}`;
}

// Plan obilaska objekta pretvoren u konkretne tačke za ovu smenu.
// notBefore: tačke čije je vreme pre tog trenutka se preskaču (radnik koji se prijavi kasno ne dobija alarme
// za tačke kojima je rok istekao pre nego što je došao; kašnjenje se već vodi kao kašnjenje na smenu).
async function buildRounds(shift, facility, settings, notBefore) {
  const plan = ((facility && facility.roundPlan && facility.roundPlan[shift.type]) || []).slice();
  if (!plan.length) return [];
  const tags = await NfcTag.find({ _id: { $in: plan.map((p) => p.tagId) }, status: 'active' }).select('name');
  const byId = new Map(tags.map((t) => [t._id.toString(), t]));
  const rounds = [];
  for (const p of plan) {
    const tag = byId.get(String(p.tagId));
    if (!tag) continue;
    const dueAt = planTimeInShift(shift.date, shift.type, p.time, settings);
    if (dueAt < shift.plannedStart || dueAt > shift.plannedEnd) continue;
    if (notBefore && dueAt < notBefore) continue;
    rounds.push({ tagId: tag._id, tagName: tag.name, dueAt });
  }
  rounds.sort((x, y) => x.dueAt - y.dueAt);
  return rounds;
}

// Izmena plana obilaska važi i za smenu koja je u toku. Tačke čije je vreme prošlo ostaju kakve jesu i na
// istom mestu u nizu (alarmi, odlaganje i očitavanje ih gađaju po indeksu), kao i tačke očitane unapred.
// Neočitane tačke čije vreme tek dolazi zamenjuju se novim planom. Vraća smene koje su promenjene.
async function syncActiveRounds(facility, settings, now = new Date()) {
  const same = (a, b) => String(a.tagId) === String(b.tagId) && a.dueAt.getTime() === b.dueAt.getTime();
  const ids = await SecurityShift.find({ facilityId: facility._id, status: 'active' }).distinct('_id');
  const changed = [];
  for (const id of ids) {
    // do 3 pokušaja: ako radnik baš tada očita tačku (ili mehanizam upiše alarm), računa se iz svežeg stanja
    for (let attempt = 0; attempt < 3; attempt++) {
      const sh = await SecurityShift.findOne({ _id: id, status: 'active' });
      if (!sh) break;
      const past = sh.rounds.filter((r) => r.dueAt <= now);
      const doneAhead = sh.rounds.filter((r) => r.dueAt > now && r.scannedAt);
      const fresh = (await buildRounds(sh, facility, settings, now)).filter((n) => n.dueAt > now && !doneAhead.some((k) => same(k, n)));
      const ahead = [...doneAhead.map((r) => r.toObject()), ...fresh].sort((a, b) => a.dueAt - b.dueAt);
      const next = [...past.map((r) => r.toObject()), ...ahead];
      if (next.length === sh.rounds.length && next.every((r, i) => same(r, sh.rounds[i]))) break;
      const upd = await SecurityShift.updateOne({ _id: sh._id, status: 'active', updatedAt: sh.updatedAt }, { $set: { rounds: next } });
      if (upd.modifiedCount) { changed.push({ shiftId: sh._id, workerId: sh.workerId, points: ahead.length }); break; }
    }
  }
  return changed;
}

// Primopredaja: radnik prethodne smene koji se još nije odjavio, a čije mesto ova smena preuzima (ili null).
// Objekat može imati više radnika u smeni, pa se broje mesta: slobodno je mesto svakog ko se odjavio i svako
// mesto kog u prethodnoj smeni nije bilo, a zauzimaju ih radnici ove smene koji su se već prijavili.
async function handoverBlocker(shift) {
  const near = (d) => ({ $gte: new Date(d.getTime() - 3600000), $lte: new Date(d.getTime() + 3600000) });
  const others = { facilityId: shift.facilityId, _id: { $ne: shift._id }, workerId: { $ne: shift.workerId } };
  const [prev, mine] = await Promise.all([
    SecurityShift.find({ ...others, status: { $in: ['active', 'done'] }, plannedEnd: near(shift.plannedStart) }).select('status workerId').populate('workerId', 'name'),
    SecurityShift.find({ ...others, published: true, status: { $in: ['planned', 'active', 'done'] }, plannedStart: near(shift.plannedStart) }).select('status')
  ]);
  const staying = prev.filter((x) => x.status === 'active');
  const free = prev.length - staying.length + Math.max(0, mine.length + 1 - prev.length);
  const taken = mine.filter((m) => m.status !== 'planned').length;
  return staying.length && taken >= free ? staying[0] : null;
}

const docsText = (docs) => `Slikaj pre odjave: ${docs.join(', ')}`;

// Zadatak "slikaj pre odjave" (dnevnik rada, liste, sveska) za smenu u toku, po spisku sa objekta. Radnik ga vidi
// među zadacima i zatvara slikama. Zovu ga prijava na smenu i izmena spiska na objektu; urađen se više ne dira.
async function syncDocsTask(shift, facility) {
  const docs = ((facility && facility.shiftDocs) || []).filter(Boolean);
  const cur = await SecurityTask.findOne({ shiftId: shift._id, 'docs.0': { $exists: true } });
  if (cur) {
    await SecurityTask.updateOne({ _id: cur._id, status: { $ne: 'done' } }, { $set: docs.length ? { docs, text: docsText(docs), status: 'open' } : { status: 'cancelled' } });
    return;
  }
  // claimOnce: prijava i izmena spiska u istoj sekundi ne prave dva zadatka
  if (docs.length && await claimOnce(`docs:${shift._id}`)) {
    await SecurityTask.create({ facilityId: shift.facilityId, shiftId: shift._id, dueAt: new Date(shift.plannedEnd.getTime() - 30 * 60000), text: docsText(docs), docs, createdByName: 'Automatski' });
  }
}

// Uslov nad jednom tačkom obilaska (po indeksu) za atomske upise u bazu.
// NE koristiti { 'rounds.3.scannedAt': null }: MongoDB za putanju sa brojem kroz niz proverava i polje "3" u
// svakom elementu niza; ono ne postoji, a null odgovara i polju koje ne postoji, pa je takav uslov UVEK tačan
// (dva očitavanja su upisala istu tačku, odlaganje je prolazilo i posle eskalacije).
// conds: { polje: null } = polje je prazno, { polje: Date } = baš ta vrednost, { polje: { sizeLt: n } } = niz kraći od n
function roundIs(i, conds) {
  const parts = Object.entries(conds).map(([field, v]) => {
    const cur = { $ifNull: [`$$r.${field}`, null] };
    if (v && typeof v === 'object' && !(v instanceof Date) && v.sizeLt != null) {
      return { $lt: [{ $size: { $ifNull: [`$$r.${field}`, []] } }, v.sizeLt] };
    }
    return { $eq: [cur, v === undefined ? null : v] };
  });
  return { $expr: { $let: { vars: { r: { $arrayElemAt: ['$rounds', i] } }, in: parts.length === 1 ? parts[0] : { $and: parts } } } };
}

// Da li radnik u tom periodu već ima smenu (na bilo kom objektu) i koliko odmora ostaje
async function checkConflicts({ workerId, start, end, excludeId }) {
  const q = { workerId, status: { $ne: 'cancelled' } };
  if (excludeId) q._id = { $ne: excludeId };
  const around = await SecurityShift.find({
    ...q,
    plannedStart: { $lt: new Date(end.getTime() + REST_MIN * 60000) },
    plannedEnd: { $gt: new Date(start.getTime() - REST_MIN * 60000) }
  }).populate('facilityId', 'name');

  const overlap = around.find((s) => s.plannedStart < end && start < s.plannedEnd) || null;
  const rest = [];
  for (const s of around) {
    if (overlap && s._id.equals(overlap._id)) continue;
    if (s.plannedEnd <= start) {
      const gap = Math.round((start - s.plannedEnd) / 60000);
      if (gap < REST_MIN) rest.push({ shift: s, gapMin: gap, side: 'before' });
    } else if (s.plannedStart >= end) {
      const gap = Math.round((s.plannedStart - end) / 60000);
      if (gap < REST_MIN) rest.push({ shift: s, gapMin: gap, side: 'after' });
    }
  }
  return { overlap, rest };
}

function describeConflict(conf, workerName) {
  if (conf.overlap) {
    const o = conf.overlap;
    return {
      code: 'overlap',
      message: `${workerName} je u to vreme na objektu ${o.facilityId ? o.facilityId.name : ''} (${shiftSpanText(o)}). Radnik ne može biti na dva objekta u isto vreme.`
    };
  }
  if (conf.rest.length) {
    const parts = conf.rest.map((r) => {
      const h = Math.floor(r.gapMin / 60), m = r.gapMin % 60;
      const gap = h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
      return `${r.side === 'before' ? 'posle smene' : 'pre smene'} ${shiftSpanText(r.shift)} ostaje samo ${gap} odmora`;
    });
    return { code: 'rest', message: `${workerName}: ${parts.join(', a ')}. Zakon traži najmanje 12 h odmora.` };
  }
  return null;
}

module.exports = { REST_MIN, TYPE_LABEL, shiftLabel, shiftSpanText, buildRounds, syncActiveRounds, handoverBlocker, syncDocsTask, checkConflicts, describeConflict, roundIs };
