/**
 * Dovodi serijske brojeve u bazi u kanonski oblik (bez razmaka, mala slova) i prijavljuje duplikate.
 *
 * Zašto: isti uređaj je isti bez obzira na velika/mala slova i razmake (utils/serialNumber.js).
 * Novi unosi to već poštuju kroz model. Ova skripta sređuje zapise unete pre tog pravila.
 *
 * Pregled:  node scripts/normalizeSerialNumbers.js           (samo čita, ništa ne upisuje)
 * Primena:  node scripts/normalizeSerialNumbers.js --apply   (prvo pravi backup, pa upisuje)
 * Izuzeci:  --skip=vrednost1,vrednost2   vrednosti koje se ne diraju ni u opremi ni u evidenciji
 *           (npr. beleška ili prefiks umesto čistog serijskog broja, o čemu odlučuje čovek)
 *
 * Šta radi:
 *   1. Oprema: zapis čiji serijski broj nije u kanonskom obliku se ispravlja, ali samo ako ne
 *      postoji drugi zapis sa istim brojem.
 *   2. Duplikati (isti uređaj upisan dva puta, razlika je samo u slovima ili razmaku) se NE diraju,
 *      samo se ispisuju sa svim podacima. Koji zapis ostaje odlučuje čovek, jer zapisi nose
 *      različito stanje (lokacija, korisnik, tehničar).
 *   3. Evidencija radnih naloga (ugrađena i demontirana oprema): serijski brojevi u kanonski oblik.
 *
 * Može da se pokrene više puta: drugi put nema šta da menja. updatedAt se ne dira.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { normalizeSerial } = require('../utils/serialNumber');

const APPLY = process.argv.includes('--apply');
const BATCH = 500;
const skipArg = process.argv.find(arg => arg.startsWith('--skip='));
const SKIP = new Set((skipArg ? skipArg.slice('--skip='.length).split(',') : []).map(normalizeSerial).filter(Boolean));

const describeTarget = (uri) => {
  try {
    const url = new URL(uri);
    return `${url.hostname}${url.pathname}`;
  } catch (error) {
    return '(nepoznata adresa)';
  }
};

const formatDate = (value) => (value ? new Date(value).toISOString().slice(0, 16).replace('T', ' ') : '-');

async function run() {
  await mongoose.connect(process.env.MONGODB_URI);
  const db = mongoose.connection.db;
  console.log(`Baza: ${describeTarget(process.env.MONGODB_URI)}`);
  console.log(`Režim: ${APPLY ? 'PRIMENA (upisuje)' : 'PREGLED (ništa se ne upisuje)'}\n`);

  const equipmentCol = db.collection('equipment');
  const evidenceCol = db.collection('workorderevidences');
  const workOrderCol = db.collection('workorders');

  // ---------- 1. Oprema ----------
  const equipment = await equipmentCol
    .find({}, { projection: { serialNumber: 1, category: 1, description: 1, location: 1, status: 1, assignedTo: 1, assignedToUser: 1, assignedAt: 1, assignedByName: 1, createdAt: 1, updatedAt: 1 } })
    .toArray();

  const groups = new Map(); // kanonski broj -> zapisi
  const unusable = []; // serijski broj koji posle čišćenja ostane prazan ili nije tekst
  for (const doc of equipment) {
    const canonical = normalizeSerial(doc.serialNumber);
    if (!canonical) { unusable.push(doc); continue; }
    if (!groups.has(canonical)) groups.set(canonical, []);
    groups.get(canonical).push(doc);
  }

  const toFix = [];
  const duplicates = [];
  const skippedOnRequest = [];
  for (const [canonical, docs] of groups) {
    if (docs.length > 1) { duplicates.push({ canonical, docs }); continue; }
    if (docs[0].serialNumber === canonical) continue;
    if (SKIP.has(canonical)) { skippedOnRequest.push(docs[0]); continue; }
    toFix.push({ _id: docs[0]._id, from: docs[0].serialNumber, to: canonical });
  }

  const onlyCase = toFix.filter(item => item.from.trim() === item.from && !/\s/.test(item.from)).length;
  console.log(`OPREMA: ${equipment.length} zapisa`);
  const canonicalCount = equipment.filter(doc => doc.serialNumber && doc.serialNumber === normalizeSerial(doc.serialNumber)).length;
  console.log(`  već u kanonskom obliku: ${canonicalCount}`);
  console.log(`  za ispravku: ${toFix.length} (samo velika slova: ${onlyCase}, sa razmakom: ${toFix.length - onlyCase})`);
  toFix.slice(0, 15).forEach(item => console.log(`    ${JSON.stringify(item.from)} -> ${JSON.stringify(item.to)}`));
  if (toFix.length > 15) console.log(`    ... i još ${toFix.length - 15}`);

  if (SKIP.size) {
    console.log(`\n  PRESKOČENO PO ZAHTEVU (--skip, ne dira se): ${skippedOnRequest.length}`);
    skippedOnRequest.forEach(doc => console.log(`    _id ${doc._id} ${JSON.stringify(doc.serialNumber)} | ${doc.category} | ${doc.location}`));
  }

  if (unusable.length) {
    console.log(`\n  BEZ UPOTREBLJIVOG SERIJSKOG BROJA (ne dira se): ${unusable.length}`);
    unusable.forEach(doc => console.log(`    _id ${doc._id} serijski ${JSON.stringify(doc.serialNumber)}`));
  }

  const nonAscii = equipment.filter(doc => typeof doc.serialNumber === 'string' && /[^\x00-\x7F]/.test(doc.serialNumber));
  if (nonAscii.length) {
    console.log(`\n  SERIJSKI SA ZNAKOVIMA VAN LATINICE (npr. otkucano ćirilicom, proveriti ručno): ${nonAscii.length}`);
    nonAscii.forEach(doc => console.log(`    _id ${doc._id} ${JSON.stringify(doc.serialNumber)} | ${doc.category} | ${doc.location}`));
  }

  console.log(`\n  DUPLIKATI - isti uređaj upisan više puta (NE diraju se, treba odluka): ${duplicates.length}`);
  for (const group of duplicates) {
    console.log(`\n   * ${group.canonical}`);
    for (const doc of group.docs) {
      const references = await workOrderCol.countDocuments({
        $or: [{ equipment: doc._id }, { 'installedEquipment.equipmentId': doc._id }]
      });
      console.log(`     _id ${doc._id} | upisan kao ${JSON.stringify(doc.serialNumber)} | ${doc.category} / ${doc.description}`);
      console.log(`         status ${doc.status} | lokacija ${doc.location} | korisnik ${doc.assignedToUser || '-'} | tehničar ${doc.assignedTo || '-'}`);
      console.log(`         unet ${formatDate(doc.createdAt)} | menjan ${formatDate(doc.updatedAt)} | zadužen ${formatDate(doc.assignedAt)} ${doc.assignedByName || ''} | na ${references} naloga`);
    }
  }

  // ---------- 2. Evidencija radnih naloga ----------
  const evidenceDocs = await evidenceCol
    .find(
      { $or: [{ 'installedEquipment.serialNumber': { $regex: '[A-Z\\s]' } }, { 'removedEquipment.serialNumber': { $regex: '[A-Z\\s]' } }] },
      { projection: { 'installedEquipment.serialNumber': 1, 'removedEquipment.serialNumber': 1 } }
    )
    .toArray();

  const evidenceFixes = []; // { _id, filter, set, changes }
  let evidenceSerialCount = 0;
  let evidenceSkipped = 0;
  let evidenceSkippedOnRequest = 0;
  for (const doc of evidenceDocs) {
    const filter = { _id: doc._id };
    const set = {};
    const changes = [];
    for (const field of ['installedEquipment', 'removedEquipment']) {
      (doc[field] || []).forEach((item, index) => {
        if (typeof item.serialNumber !== 'string') return;
        const canonical = normalizeSerial(item.serialNumber);
        if (canonical === item.serialNumber) return;
        if (!canonical) { evidenceSkipped++; return; } // samo razmaci: ne praviti prazan obavezan podatak
        if (SKIP.has(canonical)) { evidenceSkippedOnRequest++; return; }
        const fieldPath = `${field}.${index}.serialNumber`;
        filter[fieldPath] = item.serialNumber; // menjaj samo ako je vrednost i dalje ista
        set[fieldPath] = canonical;
        changes.push({ path: fieldPath, from: item.serialNumber, to: canonical });
      });
    }
    if (changes.length) { evidenceFixes.push({ _id: doc._id, filter, set, changes }); evidenceSerialCount += changes.length; }
  }

  console.log(`\nEVIDENCIJA NALOGA: ${evidenceFixes.length} evidencija, ${evidenceSerialCount} serijskih brojeva za ispravku`);
  if (evidenceSkipped) console.log(`  preskočeno (serijski je samo razmak): ${evidenceSkipped}`);
  if (evidenceSkippedOnRequest) console.log(`  preskočeno po zahtevu (--skip): ${evidenceSkippedOnRequest}`);

  // ---------- 3. Primena ----------
  if (!APPLY) {
    console.log('\nPREGLED - ništa nije upisano. Za upis pokreni ponovo sa --apply.');
    await mongoose.disconnect();
    return;
  }

  const backupPath = path.join(__dirname, `backup_serial_normalize_${Date.now()}.json`);
  fs.writeFileSync(backupPath, JSON.stringify({
    createdAt: new Date().toISOString(),
    database: describeTarget(process.env.MONGODB_URI),
    equipment: toFix,
    evidence: evidenceFixes.map(item => ({ _id: item._id, changes: item.changes }))
  }, null, 2));
  console.log(`\nBackup (stare i nove vrednosti): ${backupPath}`);

  let equipmentModified = 0;
  const equipmentFailed = [];
  for (let i = 0; i < toFix.length; i += BATCH) {
    const batch = toFix.slice(i, i + BATCH);
    try {
      const result = await equipmentCol.bulkWrite(
        batch.map(item => ({ updateOne: { filter: { _id: item._id, serialNumber: item.from }, update: { $set: { serialNumber: item.to } } } })),
        { ordered: false }
      );
      equipmentModified += result.modifiedCount;
    } catch (error) {
      // Neko je u međuvremenu uneo isti broj: unique indeks odbija baš taj zapis, ostali prolaze
      equipmentModified += error.result?.modifiedCount || 0;
      (error.writeErrors || []).forEach(writeError => equipmentFailed.push({ ...batch[writeError.index], reason: writeError.errmsg }));
      if (!error.writeErrors) throw error;
    }
  }

  let evidenceModified = 0;
  for (let i = 0; i < evidenceFixes.length; i += BATCH) {
    const batch = evidenceFixes.slice(i, i + BATCH);
    const result = await evidenceCol.bulkWrite(
      batch.map(item => ({ updateOne: { filter: item.filter, update: { $set: item.set } } })),
      { ordered: false }
    );
    evidenceModified += result.modifiedCount;
  }

  console.log(`\nOprema: ispravljeno ${equipmentModified} od ${toFix.length}`);
  if (equipmentFailed.length) {
    console.log(`  nije ispravljeno ${equipmentFailed.length} (pokreni pregled ponovo, pojaviće se među duplikatima):`);
    equipmentFailed.forEach(item => console.log(`    ${JSON.stringify(item.from)}: ${item.reason}`));
  }
  console.log(`Evidencija: ispravljeno ${evidenceModified} od ${evidenceFixes.length} evidencija`);
  console.log(`Duplikati koji čekaju odluku: ${duplicates.length}`);

  await mongoose.disconnect();
}

run().catch(async (error) => {
  console.error('Greška:', error);
  try { await mongoose.disconnect(); } catch (disconnectError) { /* veza već zatvorena */ }
  process.exit(1);
});
