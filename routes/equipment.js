const express = require('express');
const router = express.Router();
const multer = require('multer');
const xlsx = require('xlsx');
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const { Equipment, Log, Technician } = require('../models');
const emailService = require('../services/emailService');
const { createInventorySummary } = require('../utils/emailTemplates');
const { logActivity } = require('../middleware/activityLogger');
const { auth, isAdmin } = require('../middleware/auth');
const { normalizeSerial } = require('../utils/serialNumber');

// Excel ćelija sa serijskim brojem (kolona "SN" ili "Fabrički broj"), onako kako je otkucana
const rawSerialFromRow = (item) => {
  const value = [item.SN, item["Fabrički broj"]]
    .find(cell => cell !== undefined && cell !== null && String(cell).trim() !== '');
  return value === undefined ? '' : String(value);
};

const DUPLICATE_KEY = 11000;

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Konfiguracija za multer (upload fajlova)
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, path.join(__dirname, '../uploads'));
  },
  filename: (req, file, cb) => {
    cb(null, `${Date.now()}-${file.originalname}`);
  }
});

const upload = multer({ 
  storage,
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || 
        file.mimetype === 'application/vnd.ms-excel') {
      cb(null, true);
    } else {
      cb(new Error('Samo Excel fajlovi su dozvoljeni!'), false);
    }
  }
});

// Kreiranje uploads direktorijuma ako ne postoji
const uploadsDir = path.join(__dirname, '../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir);
}

// Lista validnih kategorija
const VALID_CATEGORIES = [
  'STB', 'Cam Modul', 'Hybrid', 'OTT tv po tvom', 'Smart Card',
  'HFC Modem', 'GPON Modem', 'ATV', 'PON',
  'M-Cam Modul', 'M-Smart Card', 'M-HFC Modem', 'M-GPON Modem',
  'M-ATV', 'M-STB', 'M-OTT tv po tvom', 'M-Hybrid', 'M-PON',
  'Astra Modem', 'Astra Stb', 'Astra Antena', 'Astra Ruter', 'Astra Poe napajanje'
];

// Funkcija za normalizaciju kategorija - mapiranje starih naziva na nove standardizovane
const normalizeCategory = (category) => {
  if (!category) return '';

  const lowerCategory = category.toLowerCase().trim();

  // Mapiranje starih kategorija na nove standardizovane
  const categoryMappings = {
    // STB
    'box': 'STB',
    'dtv': 'STB',
    'stb': 'STB',
    'skaymaster': 'STB',
    'sky': 'STB',
    'sky master': 'STB',
    'skymaster': 'STB',

    // Cam Modul
    'c modul': 'Cam Modul',
    'c-modul': 'Cam Modul',
    'cmodul': 'Cam Modul',
    'cam': 'Cam Modul',
    'cam cmodul': 'Cam Modul',
    'can': 'Cam Modul',
    'ci': 'Cam Modul',
    'crypto': 'Cam Modul',
    'crypto gard': 'Cam Modul',
    'kam': 'Cam Modul',
    'cam modul': 'Cam Modul',

    // Hybrid
    'hibrid': 'Hybrid',
    'move': 'Hybrid',
    'move stb': 'Hybrid',
    'hybrid': 'Hybrid',

    // OTT tv po tvom
    'ott': 'OTT tv po tvom',
    'ott media': 'OTT tv po tvom',
    'ott tv po tvom': 'OTT tv po tvom',
    'ip stb': 'OTT tv po tvom',
    'tv po tvom': 'OTT tv po tvom',

    // Smart Card
    'kartica': 'Smart Card',
    'sim': 'Smart Card',
    'smart': 'Smart Card',
    'smart kartica': 'Smart Card',
    'smart card': 'Smart Card',
    'sim kartica': 'Smart Card',
    'sim karticu': 'Smart Card',

    // HFC Modem
    'modem hfc': 'HFC Modem',
    'hfc modem': 'HFC Modem',
    'hfc mode': 'HFC Modem',
    'modem': 'HFC Modem',

    // GPON Modem
    'gpon modem': 'GPON Modem',

    // ATV
    'atv': 'ATV',

    // PON
    'pon': 'PON',

    // M- prefixed categories
    'm cam': 'M-Cam Modul',
    'm-cam': 'M-Cam Modul',
    'm cam modul': 'M-Cam Modul',
    'm-cam modul': 'M-Cam Modul',

    'm sim': 'M-Smart Card',
    'm-sim': 'M-Smart Card',
    'm smart card': 'M-Smart Card',
    'm-smart card': 'M-Smart Card',

    'm hfc modem': 'M-HFC Modem',
    'm-hfc modem': 'M-HFC Modem',
    'm hfc': 'M-HFC Modem',
    'm-hfc': 'M-HFC Modem',

    'm gpon modem': 'M-GPON Modem',
    'm-gpon modem': 'M-GPON Modem',
    'm gpon': 'M-GPON Modem',
    'm-gpon': 'M-GPON Modem',

    'm atv': 'M-ATV',
    'm-atv': 'M-ATV',

    'm stb': 'M-STB',
    'm-stb': 'M-STB',

    'm ott': 'M-OTT tv po tvom',
    'm-ott': 'M-OTT tv po tvom',
    'm ott tv po tvom': 'M-OTT tv po tvom',
    'm-ott tv po tvom': 'M-OTT tv po tvom',

    'm hybrid': 'M-Hybrid',
    'm-hybrid': 'M-Hybrid',
    'm hibrid': 'M-Hybrid',
    'm-hibrid': 'M-Hybrid',

    'm pon': 'M-PON',
    'm-pon': 'M-PON',

    // Astra kategorije
    'astra modem': 'Astra Modem',
    'astra stb': 'Astra Stb',
    'astra antena': 'Astra Antena',
    'astra ruter': 'Astra Ruter',
    'astra poe napajanje': 'Astra Poe napajanje',
    'astra poe': 'Astra Poe napajanje'
  };

  // Direktno mapiranje
  if (categoryMappings[lowerCategory]) {
    return categoryMappings[lowerCategory];
  }

  // Ako kategorija već ima ispravan format, vrati je
  const validCategories = [
    'STB', 'Cam Modul', 'Hybrid', 'OTT tv po tvom', 'Smart Card',
    'HFC Modem', 'GPON Modem', 'ATV', 'PON',
    'M-Cam Modul', 'M-Smart Card', 'M-HFC Modem', 'M-GPON Modem',
    'M-ATV', 'M-STB', 'M-OTT tv po tvom', 'M-Hybrid', 'M-PON',
    'Astra Modem', 'Astra Stb', 'Astra Antena', 'Astra Ruter', 'Astra Poe napajanje'
  ];

  const matchedCategory = validCategories.find(
    vc => vc.toLowerCase() === lowerCategory
  );

  if (matchedCategory) {
    return matchedCategory;
  }

  // Ako nije pronađeno mapiranje, vrati null da označimo da je nevalidna kategorija
  return null;
};

// Funkcija za proveru da li je kategorija validna
const isValidCategory = (category) => {
  if (!category) return false;
  const normalized = normalizeCategory(category);
  return normalized !== null;
};

// GET - Dohvati sve komade opreme (optimized)
router.get('/', auth, isAdmin, async (req, res) => {
  try {
    const { statsOnly } = req.query;

    // Za dashboard, vraćaj samo broj elemenata
    if (statsOnly === 'true') {
      const count = await Equipment.countDocuments();
      return res.json({ total: count });
    }

    // Za punu listu, dodaj index i lean za performance
    const equipment = await Equipment.find()
      .lean() // Vratiti plain JS objekte umesto Mongoose dokumenata
      .sort({ createdAt: -1 }); // Dodaj indeks na createdAt

    res.json(equipment);
  } catch (error) {
    console.error('Greška pri dohvatanju opreme:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju opreme' });
  }
});

// GET - Dohvati opremu za prikaz (samo magacin i tehničari) with server-side pagination
router.get('/display', auth, isAdmin, async (req, res) => {
  try {
    const startTime = Date.now();

    const {
      statsOnly,
      page = 1,
      limit = 50,
      search = '',
      category = '',
      location = '',
      all = ''
    } = req.query;

    // Za dashboard/stats, vrati samo brojeve
    if (statsOnly === 'true') {
      const filterObj = {
        $or: [
          { location: 'magacin' },
          { location: { $regex: /^tehnicar-/ } }
        ]
      };

      // Add category filter if specified
      if (category && category !== 'all') {
        filterObj.category = category;
      }

      const [totalCount, inWarehouse] = await Promise.all([
        Equipment.countDocuments(filterObj),
        Equipment.countDocuments({
          ...filterObj,
          location: 'magacin'
        })
      ]);

      const assigned = totalCount - inWarehouse;

      return res.json({
        total: totalCount,
        inWarehouse,
        assigned
      });
    }

    // Build filter object
    let filterObj = {
      $or: [
        { location: 'magacin' },
        { location: { $regex: /^tehnicar-/ } }
      ]
    };

    // Add search filter
    const searchTerm = String(search || '').trim();
    if (searchTerm) {
      // Unos se traži kao običan tekst (zagrada ili tačka u pretrazi ne sme da obori upit).
      // Serijski broj se traži bez razmaka, jer se tako i čuva ("abc123 " nalazi "abc123").
      const textRegex = escapeRegex(searchTerm);
      const serialRegex = escapeRegex(normalizeSerial(searchTerm));
      filterObj.$and = filterObj.$and || [];
      filterObj.$and.push({
        $or: [
          { serialNumber: { $regex: serialRegex, $options: 'i' } },
          { description: { $regex: textRegex, $options: 'i' } },
          { category: { $regex: textRegex, $options: 'i' } }
        ]
      });
    }

    // Add category filter
    if (category && category !== 'all') {
      filterObj.category = category;
    }

    // Add location filter
    if (location) {
      filterObj.location = location;
    }

    // Export mode - return all results without pagination (used for Excel export)
    if (all === 'true') {
      const equipment = await Equipment.find(filterObj)
        .sort({ createdAt: -1 })
        .lean();

      const endTime = Date.now();
      const queryTime = endTime - startTime;

      return res.json({
        data: equipment,
        pagination: {
          currentPage: 1,
          totalPages: 1,
          totalCount: equipment.length,
          limit: equipment.length,
          hasNextPage: false,
          hasPreviousPage: false
        },
        performance: {
          queryTime,
          resultsPerPage: equipment.length
        }
      });
    }

    // Server-side pagination setup
    const pageNum = parseInt(page, 10) || 1;
    const limitNum = Math.min(parseInt(limit, 10) || 50, 100); // Max 100 per page
    const skip = (pageNum - 1) * limitNum;

    // Execute queries in parallel
    const [equipment, totalCount] = await Promise.all([
      Equipment.find(filterObj)
        .skip(skip)
        .limit(limitNum)
        .sort({ createdAt: -1 })
        .lean(),
      Equipment.countDocuments(filterObj)
    ]);

    const endTime = Date.now();
    const queryTime = endTime - startTime;

    res.json({
      data: equipment,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(totalCount / limitNum),
        totalCount,
        limit: limitNum,
        hasNextPage: pageNum < Math.ceil(totalCount / limitNum),
        hasPreviousPage: pageNum > 1
      },
      performance: {
        queryTime,
        resultsPerPage: equipment.length
      }
    });

  } catch (error) {
    console.error('Greška pri dohvatanju opreme za prikaz:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju opreme za prikaz' });
  }
});

// GET - Dohvati sve kategorije opreme sa brojem elemenata
router.get('/categories', auth, isAdmin, async (req, res) => {
  try {
    const { withCounts } = req.query;

    if (withCounts === 'true') {
      // Aggregation pipeline za dobijanje kategorija sa brojem elemenata
      const categoriesWithCounts = await Equipment.aggregate([
        {
          $match: {
            $or: [
              { location: 'magacin' },
              { location: { $regex: /^tehnicar-/ } }
            ]
          }
        },
        {
          $group: {
            _id: '$category',
            count: { $sum: 1 }
          }
        },
        {
          $sort: { _id: 1 }
        }
      ]);

      // Dodaj ukupan broj za "all" kategoriju
      const totalCount = await Equipment.countDocuments({
        $or: [
          { location: 'magacin' },
          { location: { $regex: /^tehnicar-/ } }
        ]
      });

      const result = {
        all: totalCount,
        ...categoriesWithCounts.reduce((acc, item) => {
          acc[item._id] = item.count;
          return acc;
        }, {})
      };

      return res.json(result);
    }

    // Default behavior - samo lista kategorija
    const categories = await Equipment.distinct('category');
    res.json(categories);
  } catch (error) {
    console.error('Greška pri dohvatanju kategorija opreme:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju kategorija opreme' });
  }
});

// GET - Dohvati sve moguće lokacije (magacin + svi tehničari)
router.get('/locations', auth, isAdmin, async (req, res) => {
  try {
    // Dobij sve tehničare i lokacije na kojima zaista ima opreme
    const [technicians, usedLocations] = await Promise.all([
      require('../models').Technician.find().select('_id name deletedAt isActive').lean(),
      Equipment.distinct('location', { location: { $regex: '^tehnicar-' } })
    ]);
    const hasEquipment = new Set(usedLocations);

    // Kreiraj lokacije array sa magacinom i svim tehničarima
    const locations = [
      { value: 'magacin', label: 'Magacin' }
    ];

    // Dodaj tehničare. Neaktivan (ne radi više) je u spisku samo dok još drži opremu, uz oznaku.
    technicians.forEach(tech => {
      const value = `tehnicar-${tech._id}`;
      const inactive = !tech.deletedAt && tech.isActive === false;
      if (inactive && !hasEquipment.has(value)) return;
      locations.push({
        value,
        label: `Tehničar: ${tech.name}${tech.deletedAt ? ' (obrisan)' : inactive ? ' (neaktivan)' : ''}`
      });
    });

    res.json(locations);
  } catch (error) {
    console.error('Greška pri dohvatanju lokacija:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju lokacija' });
  }
});

// GET - Dohvati opremu grupisanu po OPIS-u (description)
router.get('/grouped', auth, isAdmin, async (req, res) => {
  try {
    const { location, groupBy = 'description' } = req.query;

    if (!location) {
      return res.status(400).json({ error: 'Lokacija je obavezna' });
    }

    // Build aggregation pipeline
    const pipeline = [
      {
        $match: { location }
      },
      {
        $group: {
          _id: `$${groupBy}`,
          count: { $sum: 1 }
        }
      },
      {
        $project: {
          _id: 0,
          description: '$_id',
          count: 1
        }
      },
      {
        $sort: { description: 1 }
      }
    ];

    const groupedEquipment = await Equipment.aggregate(pipeline);
    res.json(groupedEquipment);
  } catch (error) {
    console.error('Greška pri dohvatanju grupisane opreme:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju grupisane opreme' });
  }
});

// GET - Dohvati opremu po kategoriji
router.get('/category/:category', auth, isAdmin, async (req, res) => {
  try {
    const { category } = req.params;
    const filteredEquipment = await Equipment.find({ category });
    res.json(filteredEquipment);
  } catch (error) {
    console.error('Greška pri dohvatanju opreme po kategoriji:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju opreme po kategoriji' });
  }
});

// GET - Dohvati opremu po serijskom broju
router.get('/serial/:serialNumber', auth, isAdmin, async (req, res) => {
  try {
    const { serialNumber } = req.params;

    // Traži po serijskom broju (velika/mala slova i razmaci ne prave razliku)
    const item = await Equipment.findBySerial(serialNumber);
    
    if (!item) {
      return res.status(404).json({ error: 'Oprema nije pronađena' });
    }
    
    res.json(item);
  } catch (error) {
    console.error('Greška pri dohvatanju opreme:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju opreme' });
  }
});

// GET - Preuzimanje šablona za opremu (mora biti pre /:id rute)
router.get('/template', auth, isAdmin, (req, res) => {
  const templatePath = path.join(__dirname, '../templates/equipment-template.xlsx');

  // Ako šablon ne postoji, kreiramo ga
  if (!fs.existsSync(templatePath)) {
    const workbook = xlsx.utils.book_new();
    const data = [
      {
        "Kategorija": "CAM",
        "MODEL": "DGM3212 GM3212C",
        "SN": "GM32120000001"
      },
      {
        "Kategorija": "modem",
        "MODEL": "DGM3212",
        "SN": "DGM32120000001"
      },
      {
        "Kategorija": "STB",
        "MODEL": "9820T2",
        "SN": "STB98200000001"
      }
    ];

    const worksheet = xlsx.utils.json_to_sheet(data);
    xlsx.utils.book_append_sheet(workbook, worksheet, "Oprema");

    // Kreiramo direktorijum ako ne postoji
    const dir = path.dirname(templatePath);
    if (!fs.existsSync(dir)){
      fs.mkdirSync(dir, { recursive: true });
    }

    xlsx.writeFile(workbook, templatePath);
  }

  res.download(templatePath, 'oprema-sablon.xlsx');
});

// GET - Dohvati jedan komad opreme po ID-u
router.get('/:id', auth, isAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    const item = await Equipment.findById(id);
    
    if (!item) {
      return res.status(404).json({ error: 'Oprema nije pronađena' });
    }
    
    res.json(item);
  } catch (error) {
    console.error('Greška pri dohvatanju opreme:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju opreme' });
  }
});

// POST - Dodaj novu opremu putem Excel fajla
router.post('/upload', auth, isAdmin, logActivity('equipment', 'equipment_bulk_add', {
  getEntityName: (req, responseData) => `${responseData?.addedCount || 0} komada opreme`,
  getDetails: async (req, responseData) => {
    return {
      action: 'bulk_created',
      summary: {
        totalProcessed: responseData?.totalProcessed || 0,
        addedCount: responseData?.addedCount || 0,
        duplicatesCount: responseData?.duplicates?.length || 0,
        errorsCount: responseData?.errors?.length || 0
      },
      addedItems: responseData?.addedItems || [],
      duplicates: responseData?.duplicates || [],
      errors: responseData?.errors || []
    };
  }
}), upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Niste priložili fajl' });
    }

    const workbook = xlsx.readFile(req.file.path);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const data = xlsx.utils.sheet_to_json(worksheet);

    if (data.length === 0) {
      return res.status(400).json({ error: 'Excel fajl ne sadrži podatke' });
    }

    // Prvo proveri sve kategorije da li su validne
    const invalidCategories = [];
    const rowsWithInvalidCategories = [];

    data.forEach((item, index) => {
      const rawCategory = item.Kategorija || item.kategorija || '';
      const normalizedCategory = normalizeCategory(rawCategory);

      if (rawCategory && normalizedCategory === null) {
        if (!invalidCategories.includes(rawCategory)) {
          invalidCategories.push(rawCategory);
        }
        rowsWithInvalidCategories.push({
          row: index + 2, // Excel rows start from 1, plus header row
          category: rawCategory,
          serialNumber: rawSerialFromRow(item).trim() || 'N/A'
        });
      }
    });

    // Ako postoje nevalidne kategorije, vrati grešku
    if (invalidCategories.length > 0) {
      fs.unlinkSync(req.file.path); // Obriši privremeni fajl

      return res.status(400).json({
        error: `Pronađene nevalidne kategorije: ${invalidCategories.join(', ')}`,
        invalidCategories: invalidCategories,
        invalidRows: rowsWithInvalidCategories,
        validCategories: VALID_CATEGORIES,
        message: `Upload nije uspeo. Sledeće kategorije nisu validne: ${invalidCategories.join(', ')}. Molimo koristite samo validne kategorije.`
      });
    }

    const newEquipmentItems = data.map((item, index) => ({
      category: normalizeCategory(item.Kategorija || item.kategorija || ''),
      description: item.MODEL || item.Opis || '',
      // Kanonski oblik: bez razmaka, mala slova ("ABC123 " i "abc123" su isti uređaj)
      serialNumber: normalizeSerial(rawSerialFromRow(item)),
      location: 'magacin',
      status: 'available',
      _rowNumber: index + 2, // Excel red (1-based + header)
      _rawCategory: item.Kategorija || item.kategorija || '',
      _rawModel: item.MODEL || item.Opis || '',
      _rawSN: rawSerialFromRow(item).trim()
    }));

    // Provera duplikata i kreiranje liste za dodavanje
    const filteredNewEquipment = [];
    const duplicates = [];
    const errors = [];
    const seenSerialNumbers = new Set(); // Serijski brojevi već viđeni u ovom fajlu (kanonski oblik)

    // Sva oprema iz baze koja se poklapa sa brojevima iz fajla, jednim upitom umesto po redu
    const existingEquipment = await Equipment.findManyBySerials(
      newEquipmentItems.map(item => item.serialNumber)
    );
    const existingBySerial = new Map(
      existingEquipment.map(doc => [normalizeSerial(doc.serialNumber), doc])
    );

    for (const newItem of newEquipmentItems) {
      try {
        const missingFields = [];
        if (!newItem.serialNumber) missingFields.push('SN (serijski broj)');
        if (!newItem.category) missingFields.push(`Kategorija${newItem._rawCategory ? ` ("${newItem._rawCategory}" nije prepoznata)` : ''}`);
        if (!newItem.description) missingFields.push('MODEL');

        if (missingFields.length > 0) {
          errors.push({
            row: newItem._rowNumber,
            message: `Nedostaju podaci: ${missingFields.join(', ')}`,
            missingFields,
            rawData: {
              kategorija: newItem._rawCategory || '(prazno)',
              model: newItem._rawModel || '(prazno)',
              sn: newItem._rawSN || '(prazno)'
            }
          });
          continue;
        }

        // Serijski broj je već u kanonskom obliku (bez razmaka, mala slova)
        const normalizedSerial = newItem.serialNumber;

        // Provera internih duplikata unutar Excel fajla (velika/mala slova i razmaci ne prave razliku)
        if (seenSerialNumbers.has(normalizedSerial)) {
          duplicates.push({
            category: newItem.category,
            model: newItem.description,
            serialNumber: newItem.serialNumber,
            status: 'N/A',
            location: 'N/A',
            assignedTo: null,
            assignedToUser: null,
            reason: `Duplikat unutar Excel fajla - serijski broj ${newItem.serialNumber} se pojavljuje više puta`
          });
          continue;
        }

        // Provera postojećih duplikata u bazi (velika/mala slova i razmaci ne prave razliku)
        const existingItem = existingBySerial.get(normalizedSerial);
        if (existingItem) {
          duplicates.push({
            category: existingItem.category,
            model: existingItem.description,
            serialNumber: existingItem.serialNumber,
            status: existingItem.status,
            location: existingItem.location,
            assignedTo: existingItem.assignedTo,
            assignedToUser: existingItem.assignedToUser,
            reason: `Oprema sa serijskim brojem ${newItem.serialNumber} već postoji u sistemu`
          });
        } else {
          // Dodaj u set za tracking (lowercase) i u listu za insert (original)
          seenSerialNumbers.add(normalizedSerial);
          filteredNewEquipment.push(newItem);
        }
      } catch (error) {
        errors.push({
          row: newItem._rowNumber,
          message: `Greška pri obradi: ${error.message}`,
          missingFields: [],
          rawData: {
            kategorija: newItem._rawCategory || '(prazno)',
            model: newItem._rawModel || '(prazno)',
            sn: newItem._rawSN || '(prazno)'
          }
        });
      }
    }

    // Ukloni helper polja pre insertovanja u bazu
    filteredNewEquipment.forEach(item => {
      delete item._rowNumber;
      delete item._rawCategory;
      delete item._rawModel;
      delete item._rawSN;
    });

    // Dodavanje nove opreme u bazu sa ordered: false za bolje rukovanje greškama
    let insertedEquipment = [];
    if (filteredNewEquipment.length > 0) {
      try {
        insertedEquipment = await Equipment.insertMany(filteredNewEquipment, { ordered: false });
      } catch (error) {
        // Ako je bulk write error, neki items su možda uspešno insertovani
        if (error.name === 'MongoBulkWriteError' || error.code === 11000) {
          // Uzmi uspešno insertovane items
          if (error.insertedDocs) {
            insertedEquipment = error.insertedDocs;
          }
          // Dodaj greške u errors array
          if (error.writeErrors) {
            error.writeErrors.forEach(writeError => {
              const failedItem = filteredNewEquipment[writeError.index];
              errors.push({
                row: null,
                message: `Greška pri unosu u bazu za SN ${failedItem?.serialNumber}: ${writeError.errmsg || writeError.err?.errmsg || 'Nepoznata greška'}`,
                missingFields: [],
                rawData: {
                  kategorija: failedItem?.category || 'N/A',
                  model: failedItem?.description || 'N/A',
                  sn: failedItem?.serialNumber || 'N/A'
                }
              });
            });
          }
        } else {
          throw error; // Re-throw ako nije bulk write error
        }
      }
    }

    // Brisanje privremenog fajla
    fs.unlinkSync(req.file.path);

    const totalProcessed = data.length;
    const actualInserted = insertedEquipment.length;

    res.status(201).json({
      message: `Uspešno dodato ${actualInserted} komada opreme`,
      totalProcessed,
      addedCount: actualInserted,
      addedItems: insertedEquipment.map(item => ({
        category: item.category,
        description: item.description,
        serialNumber: item.serialNumber,
        location: item.location,
        status: item.status
      })),
      duplicates,
      errors
    });
  } catch (error) {
    console.error('Greška pri učitavanju Excel fajla:', error);
    res.status(500).json({ error: 'Greška pri učitavanju Excel fajla' });
  }
});

// POST - Dodaj pojedinačnu opremu
router.post('/', auth, isAdmin, logActivity('equipment', 'equipment_add', {
  getEntityName: (req, responseData) => `${responseData?.category} - ${responseData?.serialNumber}`
}), async (req, res) => {
  try {
    const equipmentData = req.body;
    // Kanonski oblik: bez razmaka, mala slova
    const serialNumber = normalizeSerial(equipmentData.serialNumber);

    // Validacija podataka
    if (!equipmentData.category || !equipmentData.description || !serialNumber) {
      return res.status(400).json({ error: 'Nedostaju obavezni podaci' });
    }

    // Provera da li već postoji oprema sa istim serijskim brojem (velika/mala slova i razmaci ne prave razliku)
    const existingEquipment = await Equipment.findBySerial(serialNumber);
    if (existingEquipment) {
      return res.status(400).json({ error: 'Oprema sa istim serijskim brojem već postoji' });
    }

    const newEquipment = new Equipment({
      category: equipmentData.category,
      description: equipmentData.description,
      serialNumber,
      location: equipmentData.location || 'magacin',
      status: equipmentData.status || 'available'
    });

    const savedEquipment = await newEquipment.save();
    res.status(201).json(savedEquipment);
  } catch (error) {
    // Dva istovremena unosa istog broja: drugi zaustavlja unique indeks
    if (error.code === DUPLICATE_KEY) {
      return res.status(400).json({ error: 'Oprema sa istim serijskim brojem već postoji' });
    }
    console.error('Greška pri dodavanju opreme:', error);
    res.status(500).json({ error: 'Greška pri dodavanju opreme' });
  }
});

// PUT - Ažuriranje opreme
router.put('/:id', auth, isAdmin, logActivity('equipment', 'equipment_edit', {
  getEntityId: (req) => req.params.id,
  getEntityName: (req, responseData) => `${responseData?.category} - ${responseData?.serialNumber}`
}), async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = req.body;
    
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    const equipment = await Equipment.findById(id);
    
    if (!equipment) {
      return res.status(404).json({ error: 'Oprema nije pronađena' });
    }
    
    // Sačuvaj stari status da možemo proveriti da li se menja
    const oldStatus = equipment.status;
    
    // Serijski broj se menja samo ako je stvarno drugi uređaj: razlika u velikim/malim
    // slovima ili razmaku nije promena, pa se u tom slučaju postojeći zapis ne dira.
    const newSerial = normalizeSerial(updateData.serialNumber);
    const serialChanged = newSerial !== '' && newSerial !== normalizeSerial(equipment.serialNumber);

    // Provera da li drugi komad opreme već koristi ovaj serijski broj
    if (serialChanged) {
      const duplicateSerial = await Equipment.findBySerial(newSerial, { _id: { $ne: id } });

      if (duplicateSerial) {
        return res.status(400).json({ error: 'Oprema sa ovim serijskim brojem već postoji' });
      }
    }

    // Ažuriranje polja
    if (updateData.category) equipment.category = updateData.category;
    if (updateData.description) equipment.description = updateData.description;
    if (serialChanged) equipment.serialNumber = newSerial;
    if (updateData.location) equipment.location = updateData.location;
    if (updateData.status) equipment.status = updateData.status;
    if (updateData.assignedTo !== undefined) {
      const oldAssignedTo = equipment.assignedTo ? equipment.assignedTo.toString() : null;
      const newAssignedTo = updateData.assignedTo ? updateData.assignedTo.toString() : null;
      equipment.assignedTo = updateData.assignedTo;
      if (!newAssignedTo) {
        // Razduženo (vraćeno u magacin kroz edit)
        equipment.assignedAt = null;
        equipment.assignedBy = null;
        equipment.assignedByName = '';
      } else if (newAssignedTo !== oldAssignedTo) {
        // Zaduženo drugom tehničaru kroz edit stranicu (obrisani i neaktivni se ne zadužuju)
        const tech = await Technician.findById(newAssignedTo).select('isActive deletedAt').lean();
        if (!tech || tech.deletedAt || tech.isActive === false) {
          return res.status(400).json({ error: 'Tehničar nije pronađen ili je neaktivan' });
        }
        equipment.assignedAt = new Date();
        equipment.assignedBy = req.user?._id || null;
        equipment.assignedByName = req.user?.name || '';
      }
    }
    
    // Specijalna logika za defektnu opremu
    if (updateData.status === 'defective' && oldStatus !== 'defective') {
      console.log('🔧 Equipment status changed to defective - applying automatic transition');
      
      // Automatski postavi potrebne vrednosti za defektnu opremu
      equipment.location = 'defective';
      equipment.removedAt = updateData.removedAt || new Date();
      equipment.assignedTo = null;
      equipment.assignedToUser = null;
      equipment.assignedAt = null;
      equipment.assignedBy = null;
      equipment.assignedByName = '';
      
      console.log('📅 Equipment marked as defective:', {
        id: equipment._id,
        serialNumber: equipment.serialNumber,
        category: equipment.category,
        removedAt: equipment.removedAt
      });
      
      // Kreiraj log entry za označavanje kao defektno
      try {
        await new Log({
          action: 'equipment_marked_defective',
          equipmentDetails: {
            equipmentId: equipment._id,
            serialNumber: equipment.serialNumber,
            category: equipment.category,
            description: equipment.description,
            reason: 'Manually marked as defective',
            isWorking: false
          },
          performedByName: 'System (Equipment Edit)',
          timestamp: new Date()
        }).save();
        
        console.log('📝 Log entry created for defective equipment');
      } catch (logError) {
        console.error('⚠️ Failed to create log entry:', logError);
        // Ne prekidamo proces ako log ne uspe
      }
    }
    
    // Send email notification if equipment is assigned to technician
    try {
      // Check if location changed to a technician
      if (updateData.location && updateData.location.startsWith('tehnicar-')) {
        const technicianId = updateData.location.replace('tehnicar-', '');
        const technician = await Technician.findById(technicianId);
        
        if (technician) {
          // Kreiranje Android notifikacije za dodjeljivanje opreme (nezavisno od email-a)
          setImmediate(async () => {
            try {
              const androidNotificationService = require('../services/androidNotificationService');
              const equipmentDetails = [{
                _id: equipment._id,
                name: equipment.description || equipment.category || 'Nepoznato',
                serialNumber: equipment.serialNumber,
                serial: equipment.serialNumber,
                category: equipment.category,
                equipmentName: equipment.description,
                equipmentCategory: equipment.category
              }];

              await androidNotificationService.createEquipmentAddNotification(technicianId, equipmentDetails);
            } catch (notifError) {
              console.error(`❌ Error creating Android notification for equipment assignment:`, notifError.message);
            }
          });
        }
      }
    } catch (emailError) {
      console.error('Error sending equipment assignment email:', emailError);
      // Ne prekidamo proces ako email ne uspe
    }

    const updatedEquipment = await equipment.save();
    
    console.log('✅ Equipment updated successfully:', {
      id: updatedEquipment._id,
      status: updatedEquipment.status,
      location: updatedEquipment.location
    });
    
    res.json(updatedEquipment);
  } catch (error) {
    if (error.code === DUPLICATE_KEY) {
      return res.status(400).json({ error: 'Oprema sa ovim serijskim brojem već postoji' });
    }
    console.error('❌ Greška pri ažuriranju opreme:', error);
    res.status(500).json({ error: 'Greška pri ažuriranju opreme' });
  }
});

// DELETE - Brisanje opreme
router.delete('/:id', auth, isAdmin, logActivity('equipment', 'equipment_delete', {
  getEntityId: (req) => req.params.id,
  getEntityName: (req, responseData) => `${responseData?.deletedData?.category} - ${responseData?.deletedData?.serialNumber}` || 'Equipment'
}), async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }

    const deletedEquipment = await Equipment.findByIdAndDelete(id);

    if (!deletedEquipment) {
      return res.status(404).json({ error: 'Oprema nije pronađena' });
    }

    // Vrati podatke o obrisanoj opremi za logovanje
    res.json({
      message: 'Oprema uspešno obrisana',
      deletedData: {
        category: deletedEquipment.category,
        description: deletedEquipment.description,
        serialNumber: deletedEquipment.serialNumber,
        location: deletedEquipment.location,
        status: deletedEquipment.status,
        _id: deletedEquipment._id
      }
    });
  } catch (error) {
    console.error('Greška pri brisanju opreme:', error);
    res.status(500).json({ error: 'Greška pri brisanju opreme' });
  }
});

// POST - Dodeli opremu tehničaru
router.post('/assign-to-technician/:technicianId', auth, isAdmin, logActivity('equipment', 'equipment_assign_to_tech'), async (req, res) => {
  try {
    const { technicianId } = req.params;
    const { equipmentIds } = req.body;
    
    if (!mongoose.Types.ObjectId.isValid(technicianId)) {
      return res.status(400).json({ error: 'Neispravan ID tehničara' });
    }
    
    if (!equipmentIds || !Array.isArray(equipmentIds) || equipmentIds.length === 0) {
      return res.status(400).json({ error: 'Lista ID-jeva opreme je obavezna' });
    }
    
    const results = {
      successful: 0,
      failed: 0,
      failedItems: []
    };
    
    // Ažuriranje svakog komada opreme
    for (const equipmentId of equipmentIds) {
      if (!mongoose.Types.ObjectId.isValid(equipmentId)) {
        results.failed++;
        results.failedItems.push({
          id: equipmentId,
          error: 'Neispravan ID opreme'
        });
        continue;
      }
      
      const equipment = await Equipment.findById(equipmentId);
      
      if (!equipment) {
        results.failed++;
        results.failedItems.push({
          id: equipmentId,
          error: 'Oprema nije pronađena'
        });
        continue;
      }
      
      if (equipment.location !== 'magacin' || equipment.status !== 'available') {
        results.failed++;
        results.failedItems.push({
          id: equipmentId,
          error: `Oprema nije dostupna, trenutni status: ${equipment.status}, lokacija: ${equipment.location}`
        });
        continue;
      }
      
      // Ažuriranje opreme
      equipment.assignedTo = technicianId;
      equipment.location = 'tehnicar';
      equipment.status = 'assigned';
      equipment.assignedAt = new Date();
      equipment.assignedBy = req.user?._id || null;
      equipment.assignedByName = req.user?.name || '';

      await equipment.save();
      results.successful++;
    }
    
    res.json({
      message: `${results.successful} komada opreme uspešno dodeljeno tehničaru`,
      ...results
    });
  } catch (error) {
    console.error('Greška pri dodeljivanju opreme tehničaru:', error);
    res.status(500).json({ error: 'Greška pri dodeljivanju opreme tehničaru' });
  }
});

// POST - Vrati opremu u magacin
router.post('/return-to-warehouse', auth, isAdmin, async (req, res) => {
  try {
    const { equipmentIds } = req.body;
    
    if (!equipmentIds || !Array.isArray(equipmentIds) || equipmentIds.length === 0) {
      return res.status(400).json({ error: 'Lista ID-jeva opreme je obavezna' });
    }
    
    const results = {
      successful: 0,
      failed: 0,
      failedItems: []
    };
    
    // Ažuriranje svakog komada opreme
    for (const equipmentId of equipmentIds) {
      if (!mongoose.Types.ObjectId.isValid(equipmentId)) {
        results.failed++;
        results.failedItems.push({
          id: equipmentId,
          error: 'Neispravan ID opreme'
        });
        continue;
      }
      
      const equipment = await Equipment.findById(equipmentId);
      
      if (!equipment) {
        results.failed++;
        results.failedItems.push({
          id: equipmentId,
          error: 'Oprema nije pronađena'
        });
        continue;
      }
      
      // Ažuriranje opreme
      equipment.assignedTo = null;
      equipment.assignedToUser = null;
      equipment.location = 'magacin';
      equipment.status = 'available';
      equipment.assignedAt = null;
      equipment.assignedBy = null;
      equipment.assignedByName = '';

      await equipment.save();
      results.successful++;
    }
    
    res.json({
      message: `${results.successful} komada opreme uspešno vraćeno u magacin`,
      ...results
    });
  } catch (error) {
    console.error('Greška pri vraćanju opreme u magacin:', error);
    res.status(500).json({ error: 'Greška pri vraćanju opreme u magacin' });
  }
});

module.exports = router;