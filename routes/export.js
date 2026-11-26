// C:\Users\stefa\OneDrive\Desktop\transfer\server\routes\export.js
const express = require('express');
const router = express.Router();
const { auth, isAdmin } = require('../middleware/auth');

// Izvozi (evidencija, specifikacije, oprema korisnika) - samo admin/supervisor/superadmin
router.use(auth, isAdmin);

const fs = require('fs');
const path = require('path');
const xlsx = require('xlsx');
const mongoose = require('mongoose');
const { belgradeDayRange, belgradeYmd } = require('../utils/belgradeTime');
const WorkOrderEvidence = require('../models/WorkOrderEvidence');
const WorkOrder = require('../models/WorkOrder');
const Equipment = require('../models/Equipment');
const SupportCall = require('../models/SupportCall');
const { normalizeSerial, sameSerial } = require('../utils/serialNumber');

// Tim radnog naloga (WorkOrder.tim) - iste labele kao routes/workorders.js
const TIM_LABELS = { robotik: 'Robotik', mtel: 'mtel' };

// Prikazne labele za tipove poziva podršci u exportu
const SUPPORT_TYPE_LABELS = {
  administrative: 'Administrativna podrška',
  super: 'Superpodrška',
  marko: 'Marko',
  ana: 'Ana'
};

// DD.MM.YYYY. HH:mm format za datume zaduženja opreme.
// Zona je eksplicitno Europe/Belgrade jer server radi u UTC — bez toga bi se
// prikazano vreme (i datum za zaduženja posle 22h) razlikovalo od onoga što
// administrator vidi u aplikaciji.
const formatAssignedAt = (date) => {
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('sr-RS', {
    timeZone: 'Europe/Belgrade',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
};

// Merge technician comment with the most recent cancel/postpone history entry.
// `comment` empty + history empty -> ''
// `comment` empty + history has text -> history text
// `comment` has text + history empty -> comment
// both equal -> comment (avoid duplicate)
// both differ -> "comment | label: history text"
const mergeStatusNote = (comment, historyArray, label) => {
  const c = (comment || '').trim();
  const arr = Array.isArray(historyArray) ? historyArray : [];
  const last = arr.length > 0 ? arr[arr.length - 1] : null;
  const h = last ? (last.comment || '').trim() : '';

  if (!c && !h) return '';
  if (c && !h) return c;
  if (!c && h) return h;
  if (c === h) return c;
  return `${c} | ${label}: ${h}`;
};

// Cache for evidence preview (5 minute TTL)
let evidencePreviewCache = new Map();
const EVIDENCE_PREVIEW_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// Function to generate cache key
const generateEvidenceCacheKey = (startDate, endDate) => {
  return `evidence_preview_${startDate}_${endDate}`;
};

// Function to invalidate evidence preview cache
const invalidateEvidencePreviewCache = () => {
  console.log('🗑️ Invalidating evidence preview cache due to work order evidence change');
  evidencePreviewCache.clear();
};

const workordersFilePath = path.join(__dirname, '../data/workorders.json');
const techniciansFilePath = path.join(__dirname, '../data/technicians.json');
const materialsFilePath = path.join(__dirname, '../data/materials.json');
const equipmentFilePath = path.join(__dirname, '../data/equipment.json');
const userEquipmentFilePath = path.join(__dirname, '../data/userEquipment.json');

// Helper funkcije za čitanje JSON fajlova
const readJSONFile = (filePath) => {
  try {
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf8');
      return JSON.parse(data);
    }
    return [];
  } catch (error) {
    console.error(`Greška pri čitanju fajla ${filePath}:`, error);
    return [];
  }
};

// Helper funkcija za filtriranje po datumu
const filterByDateRange = (items, startDate, endDate, dateField = 'date') => {
  // Celi dani po srpskom vremenu, uključujući krajnji dan (server radi u UTC-u)
  const { start, end } = belgradeDayRange(startDate, endDate);
  
  return items.filter(item => {
    const itemDate = new Date(item[dateField]);
    return itemDate >= start && itemDate <= end;
  });
};

// GET - Dohvati statistiku za izabrani period
router.get('/preview', (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    
    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'Start date i end date su obavezni' });
    }

    const workOrders = readJSONFile(workordersFilePath);
    const userEquipment = readJSONFile(userEquipmentFilePath);
    
    // Filtriranje po datumu
    const filteredWorkOrders = filterByDateRange(workOrders, startDate, endDate);
    const filteredEquipment = userEquipment.filter(item => {
      const installDate = new Date(item.installedAt);
      const { start, end } = belgradeDayRange(startDate, endDate);
      
      return installDate >= start && installDate <= end;
    });

    // Brojanje jedinstvenih tehničara
    const technicians = new Set(filteredWorkOrders.map(wo => wo.technicianId).filter(Boolean)).size;
    
    // Skupljanje materijala
    const materialsCount = filteredWorkOrders.reduce((acc, wo) => {
      if (wo.usedMaterials && Array.isArray(wo.usedMaterials)) {
        return acc + wo.usedMaterials.length;
      }
      return acc;
    }, 0);

    res.json({
      workOrders: filteredWorkOrders.length,
      technicians: technicians,
      materials: materialsCount,
      equipment: filteredEquipment.length
    });
    
  } catch (error) {
    console.error('Greška pri generisanju statistike:', error);
    res.status(500).json({ error: 'Greška pri generisanju statistike' });
  }
});

// GET - Eksport korisničke opreme
router.get('/userequipment', (req, res) => {
  try {
    const equipmentData = readJSONFile(userEquipmentFilePath);
    
    // Kreiranje Workbook objekta
    const wb = xlsx.utils.book_new();
    
    // Priprema podataka za Excel
    const excelData = equipmentData.map(item => ({
      'ID Korisnika': item.userId,
      'Tip opreme': item.equipmentType,
      'Opis opreme': item.equipmentDescription,
      'Serijski broj': item.serialNumber,
      'Status': item.status === 'active' ? 'Aktivno' : 'Uklonjeno',
      'Stanje': item.condition === 'working' ? 'Ispravno' : 
                item.condition === 'defective' ? 'Neispravno' : '-',
      'Datum instalacije': new Date(item.installedAt).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' }),
      'Datum uklanjanja': item.removedAt ? new Date(item.removedAt).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' }) : '-',
      'ID Radnog naloga': item.workOrderId,
      'ID Tehničara': item.technicianId,
      'ID Tehničara uklanjanja': item.removalTechnicianId || '-',
      'Razlog uklanjanja': item.removalReason || '-'
    }));
    
    // Kreiranje worksheeta
    const ws = xlsx.utils.json_to_sheet(excelData);
    
    // Dodavanje worksheeta u workbook
    xlsx.utils.book_append_sheet(wb, ws, 'Oprema Korisnika');
    
    // Generisanje Excel fajla i slanje kao response
    const excelBuffer = xlsx.write(wb, { bookType: 'xlsx', type: 'buffer' });
    
    res.setHeader('Content-Disposition', 'attachment; filename=oprema-korisnika.xlsx');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(excelBuffer);
    
  } catch (error) {
    console.error('Greška pri eksportovanju korisničke opreme:', error);
    res.status(500).json({ error: 'Greška pri eksportovanju korisničke opreme' });
  }
});

// POST - Kreiranje Excel specifikacije
router.post('/specifikacija', (req, res) => {
  try {
    const { startDate, endDate } = req.body;
    
    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'Start date i end date su obavezni' });
    }

    const workOrders = readJSONFile(workordersFilePath);
    const technicians = readJSONFile(techniciansFilePath);
    const materials = readJSONFile(materialsFilePath);
    const equipment = readJSONFile(equipmentFilePath);

    // Filtriramo radne naloge po datumu
    const filteredWorkOrders = filterByDateRange(workOrders, startDate, endDate);

    if (filteredWorkOrders.length === 0) {
      return res.status(400).json({ error: 'Nema radnih naloga u izabranom periodu' });
    }

    // Kreiramo novi workbook
    const workbook = xlsx.utils.book_new();

    // ===== SHEET 1: Specifikacija radova =====
    const specRadovaData = [];
    
        // Header
    specRadovaData.push([]);
    specRadovaData.push([null, "Specifikacija radova:", `Instalacije L4 faza - Regija Beograd - Robotik montaža - ${new Date(startDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })} do ${new Date(endDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })}`]);
    specRadovaData.push([]);
    specRadovaData.push(["SAP Br. Usluge", "VRSTA RADA", "Jed. mere", "Količina", "Jed. cena (DIN)", "Ukupno (DIN)", "Napomena"]);
    
    // Grupišemo radne naloge po tipu
    const workOrdersByType = {};
    filteredWorkOrders.forEach(wo => {
      if (!workOrdersByType[wo.type]) {
        workOrdersByType[wo.type] = {
          count: 1,
          sapId: `S${Math.floor(1000 + Math.random() * 9000)}` // Simulacija SAP broja
        };
      } else {
        workOrdersByType[wo.type].count++;
      }
    });
    
    Object.entries(workOrdersByType).forEach(([type, data]) => {
      specRadovaData.push([
        data.sapId,
        type,
        "kom",
        data.count,
        1200.00, // Simulacija cene
        1200.00 * data.count,
        ""
      ]);
    });

    const wsSpecRadova = xlsx.utils.aoa_to_sheet(specRadovaData);
    xlsx.utils.book_append_sheet(workbook, wsSpecRadova, "Specifikacija radova");

    // ===== SHEET 2: Specifikacija instalacija =====
    const specInstalacijaData = [];
    
    // Header
    specInstalacijaData.push(["Specifikacija instalacija:", null, null, null, null, `Instalacije L4 faza - Regija Beograd - Robotik montaža - ${new Date(startDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })} do ${new Date(endDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })}`]);
    specInstalacijaData.push(["Instalater/izvođač:"]);
    specInstalacijaData.push([]);
    specInstalacijaData.push(["ID zahteva", "ID korisnika", "Korisnik", "Adresa", "Vrsta naloga", "Datum instalacije", "Mesto"]);
    
    // Dodajemo radne naloge
    filteredWorkOrders.forEach(wo => {
      const techName = wo.technicianId ? 
        technicians.find(t => t.id === wo.technicianId)?.name || wo.technicianId : '';
      
      specInstalacijaData.push([
        wo.tisJobId || wo.id,
        wo.tisId || '',
        wo.userName || '',
        wo.address || '',
        wo.type || '',
        new Date(wo.date).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' }),
        wo.municipality || ''
      ]);
    });

    const wsSpecInstalacija = xlsx.utils.aoa_to_sheet(specInstalacijaData);
    xlsx.utils.book_append_sheet(workbook, wsSpecInstalacija, "Specifikacija instalacija");

    // ===== SHEET 3: Spec. korisničke opreme =====
    const specKorisnickeOpremeData = [];
    
    // Header
    specKorisnickeOpremeData.push(["Specifikacija korisničke opreme:", null, null, `Instalacije L4 faza - Regija Beograd - Robotik montaža - ${new Date(startDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })} do ${new Date(endDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })}`]);
    specKorisnickeOpremeData.push(["Instalater/izvođač:"]);
    specKorisnickeOpremeData.push([]);
    specKorisnickeOpremeData.push([null, null, "ONT/HFC", "Hybrid", "Hybrid", "STB/CAM"]);
    specKorisnickeOpremeData.push(["ID korisnika", "Napomena", "Serijski broj", "Serijski broj", "Serijski broj", "Serijski broj"]);
    
    // Dodajemo opremu po korisniku
    filteredWorkOrders.forEach(wo => {
      if (wo.usedEquipment && Array.isArray(wo.usedEquipment)) {
        // Grupisanje opreme po kategorijama
        let ontSerial = '';
        let hybridSerial = '';
        let stbSerial = '';
        
        wo.usedEquipment.forEach(serialNumber => {
          const equip = equipment.find(e => sameSerial(e.serialNumber, serialNumber));
          if (equip) {
            if (equip.category === 'modem') {
              ontSerial = serialNumber;
            } else if (equip.category === 'hybrid') {
              hybridSerial = serialNumber;
            } else if (equip.category === 'stb' || equip.category === 'cam') {
              stbSerial = serialNumber;
            }
          }
        });
        
        specKorisnickeOpremeData.push([
          wo.tisId || '',
          wo.comment || '',
          ontSerial,
          'N/R',
          hybridSerial,
          stbSerial
        ]);
      }
    });

    const wsSpecKorisnickeOpreme = xlsx.utils.aoa_to_sheet(specKorisnickeOpremeData);
    xlsx.utils.book_append_sheet(workbook, wsSpecKorisnickeOpreme, "Specifikacija korisničke opreme");

    // ===== SHEET 4: Spec. demontirane opreme =====
    const specDemontiraneOpremeData = [];
    
    // Header
    specDemontiraneOpremeData.push(["Specifikacija demontirane korisničke opreme:", null, null, `Instalacije L4 faza - Regija Beograd - Robotik montaža - ${new Date(startDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })} do ${new Date(endDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })}`]);
    specDemontiraneOpremeData.push(["Instalater/izvođač:"]);
    specDemontiraneOpremeData.push([]);
    specDemontiraneOpremeData.push([null, null, "ONT/HFC", "Hybrid", "Hybrid", "STB/CAM"]);
    specDemontiraneOpremeData.push(["ID korisnika", "Napomena", "Serijski broj", "Serijski broj", "Serijski broj", "Serijski broj"]);
    
    // Dodajemo demontiranu opremu (simulacija - radni nalozi sa statusom zamene)
    filteredWorkOrders.filter(wo => wo.details && wo.details.includes('Zamena')).forEach(wo => {
      specDemontiraneOpremeData.push([
        wo.tisId || '',
        wo.comment || 'Demontirana oprema',
        'ONT_OLD_' + (wo.tisId || ''),
        'HYB_OLD_' + (wo.tisId || ''),
        '',
        'STB_OLD_' + (wo.tisId || '')
      ]);
    });

    const wsSpecDemontiraneOpreme = xlsx.utils.aoa_to_sheet(specDemontiraneOpremeData);
    xlsx.utils.book_append_sheet(workbook, wsSpecDemontiraneOpreme, "Spec. demontirane opreme");

        // ===== SHEET 5: Spec. materijala =====
    const specMaterijalaData = [];
    
    // Header
    specMaterijalaData.push([]);
    specMaterijalaData.push([null, null, "Specifikacija materijala:", `Instalacije L4 faza - Regija Beograd - Robotik montaža - ${new Date(startDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })} do ${new Date(endDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' })}`]);
    specMaterijalaData.push([]);
    specMaterijalaData.push([null, "Šifra", "Naziv", "Jedinica mere", "Količina", "Napomena"]);
    
    // Skupljamo sve utrošene materijale
    const materijalStats = {};
    filteredWorkOrders.forEach(wo => {
      if (wo.usedMaterials && Array.isArray(wo.usedMaterials)) {
        wo.usedMaterials.forEach(usedMat => {
          const material = materials.find(m => m.id === usedMat.materialId);
          if (material) {
            const key = material.id;
            if (!materijalStats[key]) {
              materijalStats[key] = {
                sifra: `40${material.id.padStart(5, '0')}`,
                naziv: material.type,
                jedinicaMere: 'kom',
                kolicina: 0
              };
            }
            materijalStats[key].kolicina += usedMat.quantity || 1;
          }
        });
      }
    });

    // Dodajemo materijale u sheet
    Object.values(materijalStats).forEach(mat => {
      specMaterijalaData.push([
        null,
        mat.sifra,
        mat.naziv,
        mat.jedinicaMere,
        mat.kolicina,
        ''
      ]);
    });

    const wsSpecMaterijala = xlsx.utils.aoa_to_sheet(specMaterijalaData);
    xlsx.utils.book_append_sheet(workbook, wsSpecMaterijala, "Spec.materijala");

    // Generišemo Excel fajl
    const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    
    // Postavljamo headere za download
    const startDateStr = new Date(startDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' }).replace(/\./g, '-');
    const endDateStr = new Date(endDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' }).replace(/\./g, '-');
    const filename = `Specifikacija_${startDateStr}_do_${endDateStr}.xlsx`;
    
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);

  } catch (error) {
    console.error('Greška pri kreiranju Excel fajla:', error);
    res.status(500).json({ error: 'Greška pri kreiranju Excel fajla: ' + error.message });
  }
});

// POST - Kreiranje Excel tabele sa radnim nalozima
router.post('/tabela', async (req, res) => {
  try {
    const { startDate, endDate } = req.body;
    
    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'Start date i end date su obavezni' });
    }

    // Učitavanje podataka
    const workOrders = readJSONFile(workordersFilePath);
    const technicians = readJSONFile(techniciansFilePath);
    const equipment = readJSONFile(equipmentFilePath);
    const userEquipment = readJSONFile(userEquipmentFilePath);

    // Filtriramo radne naloge po datumu
    const filteredWorkOrders = filterByDateRange(workOrders, startDate, endDate);

    if (filteredWorkOrders.length === 0) {
      return res.status(400).json({ error: 'Nema radnih naloga u izabranom periodu' });
    }

    // Kreiramo novi workbook
    const workbook = xlsx.utils.book_new();

    // Kreiranje tabelarnog prikaza
    const tabelaData = [];
    
    // Dodajemo header
    tabelaData.push(["Datum", "STATUS", "Napomena", "ID zahteva", "ID korisnika", "Vrsta Naloga", "Mesto", "Adresa", "Korisnik", "Napomena", "Status korisnika", "Tehničar 1", "Tehničar 2"]);

    // Za svaki radni nalog, dodajemo red u tabelu
    for (const workOrder of filteredWorkOrders) {
      // Formatiranje datuma
      let dateStr = '';
      try {
        const woDate = new Date(workOrder.date);
        if (!isNaN(woDate.getTime())) {
          const day = woDate.getDate().toString().padStart(2, '0');
          const month = (woDate.getMonth() + 1).toString().padStart(2, '0');
          const year = woDate.getFullYear();
          dateStr = `${day}.${month}.${year}`;
        }
      } catch (error) {
        console.error('Greška pri formatiranju datuma:', error);
        dateStr = workOrder.date || '';
      }
      
      // Nalazimo imena tehničara umesto ID-ova
      let tehnicar1 = '';
      if (workOrder.technicianId) {
        const tech = technicians.find(t => t.id === workOrder.technicianId);
        tehnicar1 = tech ? tech.name : workOrder.technicianId;
      }
      
      // Osnovne informacije o radnom nalogu
      const row = [
        dateStr,
        workOrder.status || '',
        workOrder.comment || '',
        workOrder.tisJobId || '',
        workOrder.tisId || '',
        workOrder.type || '',
        workOrder.municipality || '',
        workOrder.address || '',
        workOrder.userName || '',
        workOrder.additionalJobs || '',
        workOrder.details || '',
        tehnicar1,
        '' // Tehničar 2 (trenutno nemamo podatke)
      ];
      
            // Dodavanje opreme - koristimo funkciju za proveru trenutnog statusa
      // Povezujemo svaki radni nalog sa opremom koja je instalirana kroz njega
      const installedEquipment = userEquipment.filter(ue => ue.workOrderId === workOrder.id);
      
      // Definisanje kategorija opreme koje ćemo prikazati u tabelarnom pregledu
      const categories = ['modem', 'hybrid', 'stb', 'kartica', 'fiksni telefon'];
      
      // Za svaku kategoriju dodajemo kolone za serijski broj i N/R (ispravno/neispravno)
      for (const category of categories) {
        // Filtriramo opremu po kategoriji
        const categoryEquipment = installedEquipment.filter(ue => ue.equipmentType === category);
        
        if (categoryEquipment.length > 0) {
          // Pronalazimo prvi uređaj u ovoj kategoriji
          const item = categoryEquipment[0];
          
          // Proveravamo aktuelni status ovog uređaja
          const currentStatus = getEquipmentCurrentStatus(userEquipment, workOrder.tisId, item.serialNumber);
          
          // Dodajemo podatke u red samo ako je uređaj trenutno aktivan
          if (currentStatus && currentStatus.status === 'active') {
            row.push(item.serialNumber); // Serijski broj
            row.push(item.condition === 'working' ? 'N' : 'R'); // N/R (ispravno/neispravno)
          } else {
            row.push(''); // Nema serijskog broja
            row.push(''); // Nema statusa
          }
        } else {
          row.push(''); // Nema serijskog broja za ovu kategoriju
          row.push(''); // Nema statusa za ovu kategoriju
        }
      }
      
      // Dodavanje demontirane opreme
      // Oprema uklonjena kroz ovaj radni nalog
      const removedEquipment = userEquipment.filter(ue => ue.removalWorkOrderId === workOrder.id);
      
      // Pronalazimo prvi uklonjeni uređaj koji je STVARNO uklonjen (nije kasnije ponovo instaliran)
      let showRemovedItem = false;
      let removedItem = null;
      
      for (const item of removedEquipment) {
        // Proveravamo aktuelno stanje ovog uređaja
        const currentStatus = getEquipmentCurrentStatus(userEquipment, workOrder.tisId, item.serialNumber);
        
        // Ako je uređaj stvarno uklonjen (nema novijeg zapisa sa 'active' statusom)
        if (currentStatus && currentStatus.status === 'removed') {
          removedItem = item;
          showRemovedItem = true;
          break; // Uzimamo samo prvi koji je stvarno uklonjen
        }
      }
      
      // Dodajemo demontiranu opremu samo ako je stvarno uklonjena
      if (showRemovedItem && removedItem) {
        row.push(removedItem.serialNumber); // Serijski broj
        row.push(removedItem.condition === 'working' ? 'N' : 'R'); // N/R (ispravno/neispravno)
      } else {
        row.push(''); // Nema demontirane opreme
        row.push(''); // Nema statusa demontirane opreme
      }
      
      // Dodajemo red u tabelu
      tabelaData.push(row);
    }

    // Kreiranje worksheeta i dodavanje podataka
    const wsTabelarni = xlsx.utils.aoa_to_sheet([]);
    
    // Dodavanje praznih redova za specifikaciju i header-e
    xlsx.utils.sheet_add_aoa(wsTabelarni, [[]], { origin: "A1" });
    xlsx.utils.sheet_add_aoa(wsTabelarni, [[null, null, null, null, null, null, null, "Specifikacija instalala"]], { origin: "A2" });
    xlsx.utils.sheet_add_aoa(wsTabelarni, [[null, null, null, null, null, null, null, "#REF!"]], { origin: "A3" });
    
    // Dodavanje header-a za kategorije opreme
    xlsx.utils.sheet_add_aoa(wsTabelarni, [[null, null, null, null, null, null, null, null, null, null, null, null, null, "ONT/HFC", null, "Hybrid", null, "STB/CAM", null, "STB/CAM", null, "STB/CAM", null, "Kartica", null, "Kartica", null, "DEMONT. N-ispravno,R-neispravno", null]], { origin: "A4" });
    
    // Dodavanje podheader-a za serijske brojeve i N/R
    const subHeader = [null, null, null, null, null, null, null, null, null, null, null, null, null, "Serijski broj", "N/R", "Serijski broj", "N/R", "Serijski broj", "N/R", "Serijski broj", "N/R", "Serijski broj", "N/R", "Serijski broj", "N/R", "Serijski broj", "N/R"];
    xlsx.utils.sheet_add_aoa(wsTabelarni, [subHeader], { origin: "A5" });
    
    // Dodavanje glavnih podataka
    xlsx.utils.sheet_add_aoa(wsTabelarni, tabelaData, { origin: "A6" });

    // Spajanje ćelija za zaglavlje kategorija
    if (!wsTabelarni['!merges']) wsTabelarni['!merges'] = [];
    
    // Spajanje ćelija za kategorije opreme
    // ONT/HFC
    wsTabelarni['!merges'].push({ s: { r: 3, c: 13 }, e: { r: 3, c: 14 } });
    // Hybrid
    wsTabelarni['!merges'].push({ s: { r: 3, c: 15 }, e: { r: 3, c: 16 } });
    // STB/CAM (3 kolone)
    wsTabelarni['!merges'].push({ s: { r: 3, c: 17 }, e: { r: 3, c: 18 } });
    wsTabelarni['!merges'].push({ s: { r: 3, c: 19 }, e: { r: 3, c: 20 } });
    wsTabelarni['!merges'].push({ s: { r: 3, c: 21 }, e: { r: 3, c: 22 } });
    // Kartica (2 kolone)
    wsTabelarni['!merges'].push({ s: { r: 3, c: 23 }, e: { r: 3, c: 24 } });
    wsTabelarni['!merges'].push({ s: { r: 3, c: 25 }, e: { r: 3, c: 26 } });
    // Demontirana oprema
        // Demontirana oprema
    wsTabelarni['!merges'].push({ s: { r: 3, c: 27 }, e: { r: 3, c: 28 } });
    
    // Dodajemo boje redovima prema statusu
    const colsInRow = 30; // Procenjeni broj kolona u redu
    
    for (let i = 0; i < tabelaData.length; i++) {
      const rowIndex = i + 6; // Redovi podataka počinju od A6
      const status = tabelaData[i][1]; // STATUS je druga kolona
      
      if (status === 'ZAVRŠENO' || status === 'zavrsen') {
        // Zelena boja za završene naloge
        for (let j = 0; j < colsInRow; j++) {
          const cellAddress = xlsx.utils.encode_cell({ r: rowIndex - 1, c: j });
          if (!wsTabelarni[cellAddress]) wsTabelarni[cellAddress] = { v: '' };
          if (!wsTabelarni[cellAddress].s) wsTabelarni[cellAddress].s = {};
          wsTabelarni[cellAddress].s.fill = { fgColor: { rgb: '90EE90' } }; // Svetlo zelena
        }
      }
      else if (status === 'NIJE ZAVRŠENO' || status === 'nezavrsen') {
        // Crvena boja za nezavršene naloge
        for (let j = 0; j < colsInRow; j++) {
          const cellAddress = xlsx.utils.encode_cell({ r: rowIndex - 1, c: j });
          if (!wsTabelarni[cellAddress]) wsTabelarni[cellAddress] = { v: '' };
          if (!wsTabelarni[cellAddress].s) wsTabelarni[cellAddress].s = {};
          wsTabelarni[cellAddress].s.fill = { fgColor: { rgb: 'FF6347' } }; // Tomato crvena
        }
      }
    }

    // Postavljanje širine kolona
    const defaultColWidth = 15;
    wsTabelarni['!cols'] = Array(colsInRow).fill({ width: defaultColWidth });
    
    // Dodavanje worksheeta u workbook
    xlsx.utils.book_append_sheet(workbook, wsTabelarni, "Tabelarni pregled");

    // Generisanje Excel fajla
    const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    
    // Postavljamo headere za download
    const startDateStr = new Date(startDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' }).replace(/\./g, '-');
    const endDateStr = new Date(endDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' }).replace(/\./g, '-');
    const filename = `Tabela_${startDateStr}_do_${endDateStr}.xlsx`;
    
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
    
  } catch (error) {
    console.error('Greška pri generisanju tabelarnog prikaza:', error);
    res.status(500).json({ 
      error: 'Greška pri generisanju tabelarnog prikaza: ' + error.message
    });
  }
});

// GET - Preuzimanje šablona za upload radnih naloga
router.get('/template', (req, res) => {
  try {
    const templatePath = path.join(__dirname, '../templates/workorders-template.xlsx');
    
    // Ako šablon ne postoji, kreiramo ga
    if (!fs.existsSync(templatePath)) {
      const workbook = xlsx.utils.book_new();
      const data = [
        {
          "Tehnicar 1": "Ime tehničara",
          "Tehnicar 2": "",
          "Područje": "BORČA",
          "Početak instalacije": "31/05/2023 12:00",
          "Tehnologija": "HFC",
          "TIS ID korisnika": "904317",
          "Adresa korisnika": "Beograd,BORČA,OBROVAČKA 9",
          "Ime korisnika": "PETAR ĐUKIĆ",
          "Kontakt telefon 1": "0642395394",
          "TIS Posao ID": "629841530",
          "Paket": "Dodatni STB/CA - Kabl TV",
          "Dodatni poslovi": "629841530,Dodatni STB/CA - Kabl TV",
          "Tip zahteva": "Zamena uređaja"
        }
      ];
      
      const worksheet = xlsx.utils.json_to_sheet(data);
      xlsx.utils.book_append_sheet(workbook, worksheet, "Radni Nalozi");
      
      // Kreiramo direktorijum ako ne postoji
      const dir = path.dirname(templatePath);
      if (!fs.existsSync(dir)){
        fs.mkdirSync(dir, { recursive: true });
      }
      
      xlsx.writeFile(workbook, templatePath);
    }
    
    res.download(templatePath, 'radni-nalozi-sablon.xlsx');
  } catch (error) {
    console.error('Greška pri preuzimanju šablona:', error);
    res.status(500).json({ error: 'Greška pri preuzimanju šablona: ' + error.message });
  }
});

// POST - Kreiranje Excel evidencije (na osnovu primera evidencija.xlsx)
router.post('/evidencija', (req, res) => {
  try {
    const { startDate, endDate } = req.body;
    
    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'Start date i end date su obavezni' });
    }

    const workOrders = readJSONFile(workordersFilePath);
    const technicians = readJSONFile(techniciansFilePath);
    const equipment = readJSONFile(equipmentFilePath);
    const userEquipment = readJSONFile(userEquipmentFilePath);

    // Filtriramo radne naloge po datumu
    const filteredWorkOrders = filterByDateRange(workOrders, startDate, endDate);

    if (filteredWorkOrders.length === 0) {
      return res.status(400).json({ error: 'Nema radnih naloga u izabranom periodu' });
    }

    // Kreiramo novi workbook
    const workbook = xlsx.utils.book_new();

    // Priprema podataka za evidenciju
    const evidencijaData = [];
    
    // Header red 1 - prazan
    evidencijaData.push([]);
    
    // Header red 2 - naslov i kategorije opreme
    evidencijaData.push([
      null, null, null, null, null, null,
      'Spcifikacija instalacija:',
      'Instalacije - Regija Beograd',
      null, null, null, null, null,
      'ONT/HFC', null,
      'Hybrid', null,
      'STB/CAM', null,
      'STB/CAM', null,
      'STB/CAM', null,
      'Kartica', null,
      'Kartica', null,
      'Kartica', null,
      'Mini node', null,
      'DEMONT, N-ispravno,R-neispravno'
    ]);
    
    // Header red 3 - prazan
    evidencijaData.push([]);
    
    // Header red 4 - kolone
    evidencijaData.push([
      'Datum', 'STATUS', 'Napomena', 'ID zahteva', 'ID korisnika', 'Vrsta Naloga',
      'Mesto', 'Adresa', 'Korisnik', 'Napomena', 'Status korisnika',
      'Tehnicar 1', 'Tehnicar 2',
      'Serijski broj', 'N/R',  // ONT/HFC
      'Serijski broj', 'N/R',  // Hybrid
      'Serijski broj', 'N/R',  // STB/CAM 1
      'Serijski broj', 'N/R',  // STB/CAM 2
      'Serijski broj', 'N/R',  // STB/CAM 3
      'Serijski broj', 'N/R',  // Kartica 1
      'Serijski broj', 'N/R',  // Kartica 2
      'Serijski broj', 'N/R',  // Kartica 3
      'Serijski broj', 'N/R',  // Mini node
      'Serijski broj', 'N/R'   // Demontaža
    ]);

    // Dodavanje podataka za svaki radni nalog
    filteredWorkOrders.forEach(workOrder => {
      // Konvertujemo datum u Excel format (broj dana od 1900-01-01)
      const excelDate = Math.floor((new Date(workOrder.date) - new Date('1900-01-01')) / (24 * 60 * 60 * 1000)) + 1;
      
      // Pronalaženje tehničara po ID-u
      const technician1 = workOrder.technicianId ? technicians.find(t => t.id === workOrder.technicianId) : null;
      const technician2 = workOrder.technicianId2 ? technicians.find(t => t.id === workOrder.technicianId2) : null;
      
      // Izvlačenje prvе reči iz adrese za mesto
      const mesto = workOrder.address ? workOrder.address.split(' ')[0] : '';
      
      // Osnovni podaci
      const row = [
        excelDate,                                    // Datum
        workOrder.status === 'completed' ? 'ZAVRŠENO' : 'NIJE ZAVRŠENO', // STATUS
        workOrder.comment || '',                     // Napomena (workOrder.comment)
        workOrder.tisId || '',                       // ID zahteva (workOrder.tisId) 
        workOrder.tisId || '',                       // ID korisnika (workOrder.tisId)
        '',                                          // Vrsta Naloga (prazno)
        mesto,                                       // Mesto (prva reč iz address)
        workOrder.address || '',                     // Adresa
        workOrder.userName || '',                    // Korisnik (workOrder.userName)
        workOrder.type || '',                        // Napomena (workOrder.type)
        workOrder.details || '',                     // Status korisnika (workOrder.details)
        technician1 ? technician1.name : '',         // Tehnicar 1 (iz technicians tabele)
        technician2 ? technician2.name : ''          // Tehnicar 2 (iz technicians tabele)
      ];

      // Pronalaženje instalirane opreme za ovaj radni nalog
      const installedEquipment = userEquipment.filter(ue => 
        ue.workOrderId === workOrder.id && ue.status === 'active'
      );

      // Mapiranje kategorija opreme prema evidenciji
      const equipmentCategories = {
        'modem': { columns: [13, 14], name: 'ONT/HFC' },
        'hybrid': { columns: [15, 16], name: 'Hybrid' },
        'stb': { columns: [[17, 18], [19, 20], [21, 22]], name: 'STB/CAM' },
        'cam': { columns: [[23, 24], [25, 26], [27, 28]], name: 'Kartica' },
        'mini nod': { columns: [29, 30], name: 'Mini node' }
      };

      // Dodavanje opreme u odgovarajuće kolone
      Object.keys(equipmentCategories).forEach(category => {
        const categoryEquipment = installedEquipment.filter(ue => ue.equipmentType === category);

        const categoryConfig = equipmentCategories[category];
        
        if (Array.isArray(categoryConfig.columns[0])) {
          // Više kolona za kategoriju (STB/CAM, Kartica)
          categoryConfig.columns.forEach((colPair, index) => {
            if (categoryEquipment[index]) {
              row[colPair[0]] = categoryEquipment[index].serialNumber || '';
              row[colPair[1]] = categoryEquipment[index].condition === 'working' ? 'N' : 'R';
            } else {
              row[colPair[0]] = '';
              row[colPair[1]] = '';
            }
          });
        } else {
          // Jedna kolona za kategoriju (ONT/HFC, Hybrid, Mini node)
          if (categoryEquipment[0]) {
            row[categoryConfig.columns[0]] = categoryEquipment[0].serialNumber || '';
            row[categoryConfig.columns[1]] = categoryEquipment[0].condition === 'working' ? 'N' : 'R';
          } else {
            row[categoryConfig.columns[0]] = '';
            row[categoryConfig.columns[1]] = '';
          }
        }
      });

      // Dodavanje demontirane opreme
      const removedEquipment = userEquipment.filter(ue => 
        ue.removalWorkOrderId === workOrder.id && ue.status === 'removed'
      );
      
      if (removedEquipment[0]) {
        row[31] = removedEquipment[0].serialNumber || '';
        row[32] = removedEquipment[0].condition === 'working' ? 'N' : 'R';
      } else {
        row[31] = '';
        row[32] = '';
      }

      evidencijaData.push(row);
    });

    // Kreiranje worksheeta
    const ws = xlsx.utils.aoa_to_sheet(evidencijaData);

    // Spajanje ćelija za zaglavlje
    if (!ws['!merges']) ws['!merges'] = [];
    
    // Spajanje ćelija za "Specifikacija instalacija"
    ws['!merges'].push({ s: { r: 1, c: 6 }, e: { r: 1, c: 7 } });
    
    // Spajanje ćelija za kategorije opreme
    ws['!merges'].push({ s: { r: 1, c: 13 }, e: { r: 1, c: 14 } }); // ONT/HFC
    ws['!merges'].push({ s: { r: 1, c: 15 }, e: { r: 1, c: 16 } }); // Hybrid
    ws['!merges'].push({ s: { r: 1, c: 17 }, e: { r: 1, c: 18 } }); // STB/CAM 1
    ws['!merges'].push({ s: { r: 1, c: 19 }, e: { r: 1, c: 20 } }); // STB/CAM 2
    ws['!merges'].push({ s: { r: 1, c: 21 }, e: { r: 1, c: 22 } }); // STB/CAM 3
    ws['!merges'].push({ s: { r: 1, c: 23 }, e: { r: 1, c: 24 } }); // Kartica 1
    ws['!merges'].push({ s: { r: 1, c: 25 }, e: { r: 1, c: 26 } }); // Kartica 2
    ws['!merges'].push({ s: { r: 1, c: 27 }, e: { r: 1, c: 28 } }); // Kartica 3
    ws['!merges'].push({ s: { r: 1, c: 29 }, e: { r: 1, c: 30 } }); // Mini node
    ws['!merges'].push({ s: { r: 1, c: 31 }, e: { r: 1, c: 32 } }); // Demontaža

    // Postavljanje širine kolona
    const colWidths = [
      { width: 12 }, // Datum
      { width: 15 }, // STATUS
      { width: 30 }, // Napomena
      { width: 12 }, // ID zahteva
      { width: 12 }, // ID korisnika
      { width: 15 }, // Vrsta Naloga
      { width: 15 }, // Mesto
      { width: 40 }, // Adresa
      { width: 25 }, // Korisnik
      { width: 40 }, // Napomena
      { width: 15 }, // Status korisnika
      { width: 15 }, // Tehnicar 1
      { width: 15 }, // Tehnicar 2
      // Oprema kolone
      ...Array(20).fill({ width: 18 }) // 20 kolona za opremu
    ];
    ws['!cols'] = colWidths;

    // Dodavanje worksheeta u workbook
    xlsx.utils.book_append_sheet(workbook, ws, "SPECIFIKACIJA RADOVA");

    // Generisanje Excel fajla
    const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    
    // Postavljamo headere za download
    const startDateStr = new Date(startDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' });
    const filename = `${startDateStr}.evidencija.xlsx`;
    
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);
    
  } catch (error) {
    console.error('Greška pri generisanju evidencije:', error);
    res.status(500).json({ 
      error: 'Greška pri generisanju evidencije: ' + error.message
    });
  }
});

// Funkcija koja proverava aktuelni status opreme kod korisnika
const getEquipmentCurrentStatus = (userEquipment, userId, serialNumber) => {
  if (!userId || !serialNumber) return null;
  
  // Pronalazimo sve zapise za ovaj uređaj kod korisnika
  const equipmentHistory = userEquipment
    .filter(ue => ue.userId === userId && sameSerial(ue.serialNumber, serialNumber))
    .sort((a, b) => {
      // Za aktivne uređaje koristimo installedAt, za uklonjene removedAt
      const dateA = a.status === 'active' ? new Date(a.installedAt) : new Date(a.removedAt || 0);
      const dateB = b.status === 'active' ? new Date(b.installedAt) : new Date(b.removedAt || 0);
      return dateB - dateA; // Sortiranje po datumu, najnoviji prvi
    });
  
  // Ako nema istorije, vraćamo null
  if (equipmentHistory.length === 0) return null;
  
  // Vraćamo najnoviji zapis
  return equipmentHistory[0];
};

// GET - Dohvati statistiku za izabrani period iz WorkOrderEvidence (optimized)
router.get('/evidence-preview', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const now = Date.now();

    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'Start date i end date su obavezni' });
    }

    console.log('📊 Fetching evidence preview stats...');
    const perfStart = Date.now();

    // Check cache first
    const cacheKey = generateEvidenceCacheKey(startDate, endDate);
    const cachedData = evidencePreviewCache.get(cacheKey);
    if (cachedData && (now - cachedData.timestamp) < EVIDENCE_PREVIEW_CACHE_TTL) {
      console.log(`📦 Returning cached evidence preview data (${Date.now() - perfStart}ms)`);
      return res.json(cachedData.data);
    }

    // Celi dani po srpskom vremenu, uključujući krajnji dan. Browser šalje lokalnu ponoć
    // (npr. 31.10. kao 30.10. 23:00Z), pa je ranije setHours na UTC serveru gubio poslednji dan.
    const { start, end } = belgradeDayRange(startDate, endDate);

    // Optimized aggregation pipeline instead of client-side processing
    const stats = await WorkOrderEvidence.aggregate([
      {
        $match: {
          executionDate: {
            $gte: start,
            $lte: end
          }
        }
      },
      {
        $group: {
          _id: null,
          workOrdersCount: { $sum: 1 },
          technicians: {
            $addToSet: {
              $concatArrays: [
                { $cond: [{ $ne: ["$technician1", null] }, ["$technician1"], []] },
                { $cond: [{ $ne: ["$technician2", null] }, ["$technician2"], []] }
              ]
            }
          },
          totalInstalledEquipment: {
            $sum: { $size: { $ifNull: ["$installedEquipment", []] } }
          },
          totalRemovedEquipment: {
            $sum: { $size: { $ifNull: ["$removedEquipment", []] } }
          }
        }
      },
      {
        $project: {
          workOrders: "$workOrdersCount",
          technicians: { $size: { $reduce: {
            input: "$technicians",
            initialValue: [],
            in: { $setUnion: ["$$value", "$$this"] }
          }}},
          materials: { $literal: 0 }, // No direct materials in WorkOrderEvidence
          equipment: { $add: ["$totalInstalledEquipment", "$totalRemovedEquipment"] }
        }
      }
    ]);

    const result = stats[0] || {
      workOrders: 0,
      technicians: 0,
      materials: 0,
      equipment: 0
    };

    // Cache the result
    evidencePreviewCache.set(cacheKey, {
      data: result,
      timestamp: now
    });

    const perfEnd = Date.now();
    console.log(`📊 Evidence preview stats calculated in ${perfEnd - perfStart}ms`);

    res.json(result);
    
  } catch (error) {
    console.error('Greška pri generisanju WorkOrderEvidence statistike:', error);
    res.status(500).json({ error: 'Greška pri generisanju statistike' });
  }
});

// POST - Kreiranje Excel evidencije iz WorkOrderEvidence podataka (optimized)
router.post('/evidencija-new', async (req, res) => {
  try {
    const { startDate, endDate } = req.body;

    if (!startDate || !endDate) {
      return res.status(400).json({ error: 'Start date i end date su obavezni' });
    }

    console.log('📊 Starting evidencija export generation...');
    const perfStart = Date.now();

    // Celi dani po srpskom vremenu, uključujući krajnji dan. Browser šalje lokalnu ponoć
    // (npr. 31.10. kao 30.10. 23:00Z), pa je ranije setHours na UTC serveru gubio poslednji dan.
    const { start, end } = belgradeDayRange(startDate, endDate);

    // Optimized data fetching with lean()
    const evidenceRecords = await WorkOrderEvidence.find({
      executionDate: {
        $gte: start,
        $lte: end
      }
    })
    .sort({ executionDate: 1 })
    .lean(); // Performance optimization

    const dataFetchTime = Date.now();
    console.log(`📊 Evidence records fetched in ${dataFetchTime - perfStart}ms (${evidenceRecords.length} records)`);

    if (evidenceRecords.length === 0) {
      return res.status(400).json({ error: 'Nema radnih naloga u izabranom periodu' });
    }

    // For cancelled/postponed orders, the technician's reason lives in
    // cancelHistory/postponeHistory on the source WorkOrder — not in
    // evidence.notes. Pull those arrays so we can merge them into Napomena.
    const cancelledOrPostponedIds = evidenceRecords
      .filter(ev => ev.status === 'OTKAZANO' || ev.status === 'ODLOŽENO')
      .map(ev => ev.workOrderId)
      .filter(Boolean);

    const historyByWorkOrderId = new Map();
    if (cancelledOrPostponedIds.length > 0) {
      const sourceWorkOrders = await WorkOrder.find({
        _id: { $in: cancelledOrPostponedIds }
      })
      .select('cancelHistory postponeHistory')
      .lean();
      for (const wo of sourceWorkOrders) {
        historyByWorkOrderId.set(wo._id.toString(), {
          cancelHistory: wo.cancelHistory || [],
          postponeHistory: wo.postponeHistory || []
        });
      }
    }

    // Zaduženje opreme: batch lookup pečata (assignedAt/assignedByName) po serijskim brojevima
    // instalirane opreme. Poredi se kanonski oblik (bez razmaka, mala slova), jer stariji
    // zapisi u evidenciji i u opremi nisu svi tako upisani.
    const allInstalledSerials = new Set();
    evidenceRecords.forEach(ev => {
      (ev.installedEquipment || []).forEach(eq => {
        const serial = normalizeSerial(eq.serialNumber);
        if (serial) allInstalledSerials.add(serial);
      });
    });

    const stampBySerial = {};
    if (allInstalledSerials.size > 0) {
      const equipmentDocs = await Equipment.findManyBySerials(
        [...allInstalledSerials],
        {},
        { select: 'serialNumber assignedAt assignedByName', lean: true }
      );
      equipmentDocs.forEach(doc => {
        stampBySerial[normalizeSerial(doc.serialNumber)] = {
          at: doc.assignedAt || null,
          by: doc.assignedByName || ''
        };
      });
    }

    // Pozivi podršci: batch lookup celog timeline-a po radnom nalogu
    const allWorkOrderIds = [...new Set(
      evidenceRecords.map(ev => ev.workOrderId).filter(Boolean).map(id => id.toString())
    )];

    const supportCallsByWorkOrderId = new Map();
    if (allWorkOrderIds.length > 0) {
      const supportCallDocs = await SupportCall.find({ workOrderId: { $in: allWorkOrderIds } })
        .sort({ calledAt: 1 })
        .select('workOrderId supportType phoneNumber technicianName calledAt')
        .lean();
      supportCallDocs.forEach(call => {
        const key = call.workOrderId.toString();
        if (!supportCallsByWorkOrderId.has(key)) supportCallsByWorkOrderId.set(key, []);
        supportCallsByWorkOrderId.get(key).push(call);
      });
    }

    // Tim (robotik | mtel) je na radnom nalogu, ne na evidenciji
    const timByWorkOrderId = new Map();
    if (allWorkOrderIds.length > 0) {
      const timDocs = await WorkOrder.find({ _id: { $in: allWorkOrderIds } })
        .select('tim')
        .lean();
      timDocs.forEach(wo => timByWorkOrderId.set(wo._id.toString(), wo.tim));
    }

    // Kreiramo novi workbook
    const workbook = xlsx.utils.book_new();

    // Priprema podataka za evidenciju
    const evidencijaData = [];

    // Header red 1 - prazan
    evidencijaData.push([]);

    // Header red 2 - naslov i kategorije opreme
    const headerRow2 = [
      null, null, null, null, null, null, null,
      'Spcifikacija instalacija:',
      'Instalacije - Regija Beograd',
      // 6 praznih: naslovi opreme moraju stajati na pocetku svog merge-a ispod
      // (kada je dodata kolona Telefon ovde je falio jedan null, pa je svaki
      // naslov stajao kolonu levo od svojih podataka - ONT/HFC iznad Tehnicar 2)
      null, null, null, null, null, null,
      'ONT/HFC', null,
      'Hybrid', null,
      'STB/CAM', null,
      'STB/CAM', null,
      'STB/CAM', null,
      'Kartica', null,
      'Kartica', null,
      'Kartica', null,
      'Mini node', null,
      'DEMONT, N-ispravno,R-neispravno'
    ];
    while (headerRow2.length < 35) headerRow2.push(null);
    headerRow2.push('Zaduženje opreme', null); // kolone 35-36
    headerRow2.push('Pozivi podršci');         // kolona 37
    evidencijaData.push(headerRow2);
    
    // Header red 3 - prazan
    evidencijaData.push([]);

    // Header red 4 - kolone
    evidencijaData.push([
      'Datum', 'STATUS', 'Tim', 'Napomena', 'ID zahteva', 'ID korisnika', 'Telefon', 'Vrsta Naloga',
      'Mesto', 'Adresa', 'Korisnik', 'Napomena', 'Status korisnika',
      'Tehnicar 1', 'Tehnicar 2',
      'Serijski broj', 'N/R',  // ONT/HFC
      'Serijski broj', 'N/R',  // Hybrid
      'Serijski broj', 'N/R',  // STB/CAM 1
      'Serijski broj', 'N/R',  // STB/CAM 2
      'Serijski broj', 'N/R',  // STB/CAM 3
      'Serijski broj', 'N/R',  // Kartica 1
      'Serijski broj', 'N/R',  // Kartica 2
      'Serijski broj', 'N/R',  // Kartica 3
      'Serijski broj', 'N/R',  // Mini node
      'Serijski broj', 'N/R',  // Demontaža
      'Datum i vreme zaduženja', 'Zadužio',  // Zaduženje instalirane opreme tehničaru
      'Pozivi podršci'                       // Timeline poziva podršci za nalog
    ]);

    // Dodavanje podataka za svaki WorkOrderEvidence zapis
    evidenceRecords.forEach(evidence => {
      // Datum kao DD.MM.YYYY po srpskom vremenu (deo starih zapisa ima pravo vreme izvršenja,
      // pa bi UTC getteri na serveru posle ponoći dali prethodni dan)
      const [execYear, execMonth, execDay] = belgradeYmd(evidence.executionDate).split('-');
      const formattedDate = `${execDay}.${execMonth}.${execYear}`;

      let napomenaValue = evidence.notes || '';
      if (evidence.status === 'OTKAZANO' || evidence.status === 'ODLOŽENO') {
        const history = evidence.workOrderId
          ? historyByWorkOrderId.get(evidence.workOrderId.toString())
          : null;
        if (history) {
          if (evidence.status === 'OTKAZANO') {
            napomenaValue = mergeStatusNote(evidence.notes, history.cancelHistory, 'Otkazano');
          } else {
            napomenaValue = mergeStatusNote(evidence.notes, history.postponeHistory, 'Odloženo');
          }
        }
      }

      // Osnovni podaci
      // Stari nalozi uvezeni bez kolone "Tim" nemaju vrednost - ostaje prazno
      const tim = evidence.workOrderId
        ? timByWorkOrderId.get(evidence.workOrderId.toString())
        : null;

      const row = [
        formattedDate,                                // Datum
        evidence.status || 'U TOKU',                  // STATUS
        TIM_LABELS[tim] || '',                        // Tim
        napomenaValue,                                // Napomena
        evidence.tisJobId || '',                      // ID zahteva
        evidence.tisId || '',                         // ID korisnika
        evidence.userPhone || '',                     // Telefon
        evidence.orderType || '',                     // Vrsta Naloga
        evidence.municipality || '',                  // Mesto
        evidence.address || '',                       // Adresa
        evidence.customerName || '',                  // Korisnik
        evidence.servicePackage || '',                // Napomena (servicePackage)
        evidence.customerStatus || '',                // Status korisnika
        evidence.technician1 || '',                   // Tehnicar 1
        evidence.technician2 || ''                    // Tehnicar 2
      ];

      // Kreiranje mapiranja za kategorije opreme sa više slotova
      // Indeksi su pomereni za +1 zbog kolone Telefon i jos +1 zbog kolone Tim
      const equipmentSlots = {
        'ONT/HFC': { startIndex: 15, maxSlots: 1, equipment: [] },
        'Hybrid': { startIndex: 17, maxSlots: 1, equipment: [] },
        'STB/CAM': { startIndex: 19, maxSlots: 3, equipment: [] },
        'Kartica': { startIndex: 25, maxSlots: 3, equipment: [] },
        'Mini node': { startIndex: 31, maxSlots: 1, equipment: [] }
      };

      // Popunjavanje instaliranih uređaja
      if (evidence.installedEquipment && evidence.installedEquipment.length > 0) {
        evidence.installedEquipment.forEach(equipment => {
          const category = equipment.equipmentType;
          if (equipmentSlots[category]) {
            equipmentSlots[category].equipment.push({
              serialNumber: equipment.serialNumber || '',
              condition: equipment.condition || 'N'
            });
          }
        });
      }

      // Dodavanje uređaja u odgovarajuće kolone
      Object.keys(equipmentSlots).forEach(category => {
        const slot = equipmentSlots[category];
        for (let i = 0; i < slot.maxSlots; i++) {
          const equipmentIndex = slot.startIndex + (i * 2);
          const conditionIndex = equipmentIndex + 1;
          
          if (slot.equipment[i]) {
            row[equipmentIndex] = slot.equipment[i].serialNumber;
            row[conditionIndex] = slot.equipment[i].condition;
          } else {
            row[equipmentIndex] = '';
            row[conditionIndex] = '';
          }
        }
      });

      // Dodavanje demontirane opreme (samo prva stavka)
      // Indeksi pomereni za +1 zbog nove kolone Telefon
      if (evidence.removedEquipment && evidence.removedEquipment.length > 0) {
        const firstRemoved = evidence.removedEquipment[0];
        row[33] = firstRemoved.serialNumber || '';
        row[34] = firstRemoved.condition || 'R';
      } else {
        row[33] = '';
        row[34] = '';
      }

      // Zaduženje instalirane opreme: kada i ko je zadužio opremu tehničaru.
      // Jedna jedinstvena vrednost -> prikaži je direktno; više različitih -> po serijskom broju.
      const stampParts = (evidence.installedEquipment || [])
        .filter(eq => eq.serialNumber)
        .map(eq => {
          const stamp = stampBySerial[normalizeSerial(eq.serialNumber)];
          return {
            serial: eq.serialNumber,
            date: stamp && stamp.at ? formatAssignedAt(stamp.at) : '',
            by: stamp ? (stamp.by || '') : ''
          };
        });

      const uniqueDates = [...new Set(stampParts.map(p => p.date).filter(Boolean))];
      const uniqueNames = [...new Set(stampParts.map(p => p.by).filter(Boolean))];

      row[35] = uniqueDates.length <= 1
        ? (uniqueDates[0] || '')
        : stampParts.filter(p => p.date).map(p => `${p.serial}: ${p.date}`).join('\n');
      row[36] = uniqueNames.length <= 1
        ? (uniqueNames[0] || '')
        : stampParts.filter(p => p.by).map(p => `${p.serial}: ${p.by}`).join('\n');

      // Pozivi podršci: ceo timeline za nalog, jedan poziv po redu — ništa
      // se ne sabira niti izostavlja
      const workOrderCalls = evidence.workOrderId
        ? (supportCallsByWorkOrderId.get(evidence.workOrderId.toString()) || [])
        : [];
      row[37] = workOrderCalls
        .map(call => {
          const label = SUPPORT_TYPE_LABELS[call.supportType] || call.supportType;
          const phone = call.phoneNumber ? ` (${call.phoneNumber})` : '';
          const by = call.technicianName ? ` — ${call.technicianName}` : '';
          return `${formatAssignedAt(call.calledAt)} — ${label}${phone}${by}`;
        })
        .join('\n');

      evidencijaData.push(row);
    });

    // Kreiranje worksheeta
    const ws = xlsx.utils.aoa_to_sheet(evidencijaData);

    // Spajanje ćelija za zaglavlje
    if (!ws['!merges']) ws['!merges'] = [];
    
    // Spajanje ćelija za "Specifikacija instalacija"
    ws['!merges'].push({ s: { r: 1, c: 7 }, e: { r: 1, c: 8 } });
    
    // Spajanje ćelija za kategorije opreme (indeksi pomereni za +1 zbog kolone Telefon)
    ws['!merges'].push({ s: { r: 1, c: 15 }, e: { r: 1, c: 16 } }); // ONT/HFC
    ws['!merges'].push({ s: { r: 1, c: 17 }, e: { r: 1, c: 18 } }); // Hybrid
    ws['!merges'].push({ s: { r: 1, c: 19 }, e: { r: 1, c: 20 } }); // STB/CAM 1
    ws['!merges'].push({ s: { r: 1, c: 21 }, e: { r: 1, c: 22 } }); // STB/CAM 2
    ws['!merges'].push({ s: { r: 1, c: 23 }, e: { r: 1, c: 24 } }); // STB/CAM 3
    ws['!merges'].push({ s: { r: 1, c: 25 }, e: { r: 1, c: 26 } }); // Kartica 1
    ws['!merges'].push({ s: { r: 1, c: 27 }, e: { r: 1, c: 28 } }); // Kartica 2
    ws['!merges'].push({ s: { r: 1, c: 29 }, e: { r: 1, c: 30 } }); // Kartica 3
    ws['!merges'].push({ s: { r: 1, c: 31 }, e: { r: 1, c: 32 } }); // Mini node
    ws['!merges'].push({ s: { r: 1, c: 33 }, e: { r: 1, c: 34 } }); // Demontaža
    ws['!merges'].push({ s: { r: 1, c: 35 }, e: { r: 1, c: 36 } }); // Zaduženje opreme

    // Postavljanje širine kolona
    const colWidths = [
      { width: 12 }, // Datum
      { width: 15 }, // STATUS
      { width: 10 }, // Tim
      { width: 30 }, // Napomena
      { width: 12 }, // ID zahteva
      { width: 12 }, // ID korisnika
      { width: 15 }, // Telefon
      { width: 15 }, // Vrsta Naloga
      { width: 15 }, // Mesto
      { width: 40 }, // Adresa
      { width: 25 }, // Korisnik
      { width: 40 }, // Napomena
      { width: 15 }, // Status korisnika
      { width: 15 }, // Tehnicar 1
      { width: 15 }, // Tehnicar 2
      // Oprema kolone
      ...Array(20).fill({ width: 18 }), // 20 kolona za opremu
      { width: 22 }, // Datum i vreme zaduženja
      { width: 28 }, // Zadužio
      { width: 52 }  // Pozivi podršci (timeline, jedan poziv po redu)
    ];
    ws['!cols'] = colWidths;

    // Dodavanje worksheeta u workbook
    xlsx.utils.book_append_sheet(workbook, ws, "SPECIFIKACIJA RADOVA");

    // Generisanje Excel fajla
    const excelStart = Date.now();
    const buffer = xlsx.write(workbook, { type: 'buffer', bookType: 'xlsx' });
    const excelEnd = Date.now();

    const totalTime = Date.now() - perfStart;
    console.log(`📊 Excel file generated in ${excelEnd - excelStart}ms`);
    console.log(`📊 Total evidencija export completed in ${totalTime}ms`);

    // Postavljamo headere za download
    const startDateStr = new Date(startDate).toLocaleDateString('sr-RS', { timeZone: 'Europe/Belgrade' });
    const filename = `${startDateStr}.evidencija.xlsx`;

    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buffer);

  } catch (error) {
    console.error('Greška pri generisanju WorkOrderEvidence evidencije:', error);
    res.status(500).json({ 
      error: 'Greška pri generisanju evidencije: ' + error.message
    });
  }
});

// Export cache invalidation function for use in other modules
module.exports = router;
module.exports.invalidateEvidencePreviewCache = invalidateEvidencePreviewCache;