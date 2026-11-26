const mongoose = require('mongoose');
const Schema = mongoose.Schema;
const { normalizeSerial, serialSetter, NON_CANONICAL_SERIAL } = require('../utils/serialNumber');

const EquipmentSchema = new Schema({
  category: {
    type: String,
    required: true
  },
  description: {
    type: String,
    required: true
  },
  // Uvek u kanonskom obliku (bez belina, mala slova), pa unique indeks važi
  // i za "ABC123" / "abc123" / "abc123 " - to je isti uređaj.
  serialNumber: {
    type: String,
    required: true,
    unique: true,
    set: serialSetter
  },
  location: {
    type: String,
    default: 'magacin'
  },
  status: {
    type: String,
    enum: ['available', 'assigned', 'installed', 'defective', 'pending_confirmation'],
    default: 'available'
  },
  assignedTo: {
    type: Schema.Types.ObjectId,
    ref: 'Technician'
  },
  // Kada i ko je zadužio opremu tehničaru (postavlja se pri zaduženju, briše pri razduženju)
  assignedAt: {
    type: Date,
    default: null
  },
  assignedBy: {
    type: Schema.Types.ObjectId,
    ref: 'Technician',
    default: null
  },
  assignedByName: {
    type: String,
    default: ''
  },
  previousAssignedTo: {
    type: Schema.Types.ObjectId,
    ref: 'Technician'
  },
  movedToVirtualWarehouseAt: {
    type: Date
  },
  assignedToUser: {
    type: String,
    ref: 'User'
  },
  installedAt: {
    type: Date
  },
  removedAt: {
    type: Date
  },
  awaitingConfirmation: {
    type: Boolean,
    default: false
  },
  confirmationStatus: {
    type: String,
    enum: ['pending', 'confirmed', 'rejected'],
    default: 'pending'
  },
  rejectionReason: {
    type: String,
    default: ''
  },
  confirmationDate: {
    type: Date
  }
}, { timestamps: true });

// Dodavanje indeksa za optimizaciju performansi
// (serialNumber već ima unique indeks sa polja; drugi, običan indeks istog imena se sudarao sa njim)
EquipmentSchema.index({ status: 1 });
EquipmentSchema.index({ location: 1 });
EquipmentSchema.index({ assignedTo: 1 });
EquipmentSchema.index({ status: 1, location: 1 }); // Kompozitni indeks za česte kombinovane upite

// Pretraga opreme po serijskim brojevima, bez obzira na velika/mala slova i razmake.
// Prvo ide tačan upit po kanonskom obliku (koristi unique indeks). Za brojeve koji se tako
// ne nađu pregledaju se zapisi uneti pre ovog pravila, koji u bazi još stoje sa velikim
// slovima ili razmakom. Uvek koristiti ovo umesto { serialNumber: unos }.
//   extraFilter - dodatni uslovi (npr. { location: 'magacin' })
//   options     - { select, lean } za velike upite (select mora da sadrži serialNumber)
EquipmentSchema.statics.findManyBySerials = async function(rawSerials, extraFilter = {}, options = {}) {
  const serials = [...new Set((rawSerials || []).map(normalizeSerial).filter(Boolean))];
  if (serials.length === 0) return [];

  const run = (serialCondition) => {
    let query = this.find({ ...extraFilter, serialNumber: serialCondition });
    if (options.select) query = query.select(options.select);
    if (options.lean) query = query.lean();
    return query;
  };

  const docs = await run({ $in: serials });
  const found = new Set(docs.map(doc => normalizeSerial(doc.serialNumber)));
  const missing = new Set(serials.filter(serial => !found.has(serial)));
  if (missing.size === 0) return docs;

  const legacyDocs = await run(NON_CANONICAL_SERIAL);
  return docs.concat(legacyDocs.filter(doc => missing.has(normalizeSerial(doc.serialNumber))));
};

EquipmentSchema.statics.findBySerial = async function(rawSerial, extraFilter = {}) {
  const docs = await this.findManyBySerials([rawSerial], extraFilter);
  return docs[0] || null;
};

module.exports = mongoose.model('Equipment', EquipmentSchema); 