const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const mongoose = require('mongoose');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const axios = require('axios');
const { Technician, Equipment, Material, BasicEquipment, CallRecording } = require('../models');
const { cloudinary, uploadImage, uploadTechnicianDocument, deleteTechnicianDocument } = require('../config/cloudinary');
const emailService = require('../services/emailService');
const { createInventorySummary } = require('../utils/emailTemplates');
const { logActivity } = require('../middleware/activityLogger');

const { auth, isAdmin, isTechnicianOwner } = require('../middleware/auth');
const { belgradeDayRange, belgradeMonthRange, belgradeYmd, localToInstant } = require('../utils/belgradeTime');

const JWT_SECRET = process.env.JWT_SECRET;

if (!JWT_SECRET) {
  console.error('❌ FATAL: JWT_SECRET environment variable is not set!');
  process.exit(1);
}

// Helper funkcija da dobije korisnika iz tokena
const getUserFromToken = async (req) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (!token) return null;
  
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    // Pokušaj da nađeš korisnika u bazi po imenu (za admin) ili ID-u
    if (decoded.role === 'admin') {
      return await Technician.findOne({ name: decoded.name, isAdmin: true });
    } else {
      return await Technician.findById(decoded.id || decoded._id);
    }
  } catch (error) {
    return null;
  }
};

// GET - Dohvati sve tehničare (optimized)
router.get('/', auth, isAdmin, async (req, res) => {
  try {
    const { statsOnly } = req.query;

    // Za dashboard, vrati samo broj elemenata
    if (statsOnly === 'true') {
      const count = await Technician.countDocuments({ deletedAt: null });
      return res.json({ total: count });
    }

    // I obrisani (deletedAt), da bi web i dalje prikazivao njihova imena na nalozima i u istoriji;
    // web ih izbacuje iz spiskova i padajućih menija
    const technicians = await Technician.find().select('-password').lean();

    // Dodaj detalje osnovne opreme za svakog tehničara
    const techniciansWithBasicEquipment = await Promise.all(
      technicians.map(async (technician) => {
        const basicEquipmentWithDetails = [];

        for (const basicEquipmentItem of technician.basicEquipment || []) {
          const basicEquipmentDetails = await BasicEquipment.findById(basicEquipmentItem.basicEquipmentId).lean();
          if (basicEquipmentDetails) {
            basicEquipmentWithDetails.push({
              id: basicEquipmentItem.basicEquipmentId.toString(),
              _id: basicEquipmentItem.basicEquipmentId.toString(),
              type: basicEquipmentDetails.type,
              quantity: basicEquipmentItem.quantity
            });
          }
        }

        return {
          ...technician,
          basicEquipment: basicEquipmentWithDetails
        };
      })
    );

    res.json(techniciansWithBasicEquipment);
  } catch (error) {
    console.error('Greška pri dohvatanju tehničara:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju tehničara' });
  }
});

// GET - Dohvati tehničara po ID
router.get('/:id', auth, isTechnicianOwner, async (req, res) => {
  try {
    const { id } = req.params;
    
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    const technician = await Technician.findById(id).select('-password');
    
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }
    
    // Dohvatanje opreme zadužene kod tehničara
    const equipment = await Equipment.find({ assignedTo: id });
    
    // Dohvatanje materijala zaduženih kod tehničara
    const materialsWithDetails = [];

    for (const materialItem of technician.materials || []) {
      const materialDetails = await Material.findById(materialItem.materialId);
      if (materialDetails) {
        materialsWithDetails.push({
          id: materialItem.materialId.toString(),
          _id: materialItem.materialId.toString(),
          type: materialDetails.type,
          quantity: materialItem.quantity
        });
      }
    }

    // Dohvatanje osnovne opreme zadužene kod tehničara
    const basicEquipmentWithDetails = [];

    for (const basicEquipmentItem of technician.basicEquipment || []) {
      const basicEquipmentDetails = await BasicEquipment.findById(basicEquipmentItem.basicEquipmentId);
      if (basicEquipmentDetails) {
        basicEquipmentWithDetails.push({
          id: basicEquipmentItem.basicEquipmentId.toString(),
          _id: basicEquipmentItem.basicEquipmentId.toString(),
          type: basicEquipmentDetails.type,
          quantity: basicEquipmentItem.quantity
        });
      }
    }

    res.json({
      ...technician.toObject(),
      equipment,
      materials: materialsWithDetails,
      basicEquipment: basicEquipmentWithDetails
    });
  } catch (error) {
    console.error('Greška pri dohvatanju tehničara:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju tehničara' });
  }
});

// GET - Dohvati opremu tehničara
router.get('/:id/equipment', auth, isTechnicianOwner, async (req, res) => {
  try {
    const { id } = req.params;
    
    console.log('=== FETCHING TECHNICIAN EQUIPMENT ===');
    console.log('Technician ID:', id);
    
    if (!mongoose.Types.ObjectId.isValid(id)) {
      console.error('Invalid technician ID format:', id);
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    const technician = await Technician.findById(id);
    if (!technician) {
      console.error('Technician not found with ID:', id);
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }
    
    console.log('Technician found:', technician.name);
    
    // Dohvati samo opremu koju tehničar fizički poseduje (nije instalirana kod korisnika)
    const equipment = await Equipment.find({ 
      assignedTo: id,
      assignedToUser: null,  // Oprema nije dodeljena korisniku
      status: { $in: ['assigned', 'available'] }  // Oprema je dostupna tehničaru
    });
    
    console.log('Raw equipment query result:');
    console.log('Total equipment found:', equipment.length);
    
    equipment.forEach((eq, index) => {
      console.log(`Equipment ${index + 1}:`, {
        id: eq._id.toString(),
        serialNumber: eq.serialNumber,
        description: eq.description,
        status: eq.status,
        location: eq.location,
        assignedTo: eq.assignedTo?.toString(),
        assignedToUser: eq.assignedToUser
      });
    });
    
    console.log('Sending equipment response to frontend - showing only equipment physically with technician');
    res.json(equipment);
  } catch (error) {
    console.error('Greška pri dohvatanju opreme tehničara:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju opreme tehničara' });
  }
});

// GET - Dohvati materijale tehničara
router.get('/:id/materials', auth, isTechnicianOwner, async (req, res) => {
  try {
    const { id } = req.params;
    
    console.log('=== FETCHING TECHNICIAN MATERIALS ===');
    console.log('Technician ID:', id);
    
    if (!mongoose.Types.ObjectId.isValid(id)) {
      console.error('Invalid technician ID format:', id);
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    const technician = await Technician.findById(id);
    if (!technician) {
      console.error('Technician not found with ID:', id);
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }
    
    console.log('Technician found:', technician.name);
    
    // Dohvatanje materijala zaduženih kod tehničara sa detaljima
    const materialsWithDetails = [];
    
    for (const materialItem of technician.materials || []) {
      const materialDetails = await Material.findById(materialItem.materialId);
      if (materialDetails) {
        materialsWithDetails.push({
          id: materialItem.materialId.toString(),
          _id: materialItem.materialId.toString(),
          type: materialDetails.type,
          quantity: materialItem.quantity
        });
      }
    }
    
    console.log('Sending materials response to frontend');
    res.json(materialsWithDetails);
  } catch (error) {
    console.error('Greška pri dohvatanju materijala tehničara:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju materijala tehničara' });
  }
});

// POST - Kreiraj novog tehničara
router.post('/', auth, isAdmin, logActivity('technicians', 'technician_add', {
  getEntityName: (req, responseData) => responseData?.name
}), async (req, res) => {
  try {
    const { name, password } = req.body;
    
    if (!name || !password) {
      return res.status(400).json({ error: 'Ime i lozinka su obavezna polja' });
    }
    
    // Provera da li tehničar sa istim imenom već postoji
    const existingTechnician = await Technician.findOne({ name: { $regex: new RegExp(`^${name}$`, 'i') } });
    
    if (existingTechnician) {
      return res.status(400).json({ error: existingTechnician.deletedAt
        ? 'Postoji obrisan tehničar sa ovim imenom (njegova istorija ostaje sačuvana). Unesite drugačije ime.'
        : 'Tehničar sa ovim imenom već postoji' });
    }
    
    // Heširanje lozinke
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);
    
    const newTechnician = new Technician({
      name,
      password: hashedPassword,
      materials: [],
      equipment: []
    });
    
    const savedTechnician = await newTechnician.save();
    
    // Ne vraćamo lozinku u odgovoru
    const technicianResponse = savedTechnician.toObject();
    delete technicianResponse.password;
    
    res.status(201).json(technicianResponse);
  } catch (error) {
    console.error('Greška pri kreiranju tehničara:', error);
    res.status(500).json({ error: 'Greška pri kreiranju tehničara' });
  }
});

// PUT - Ažuriranje tehničara
router.put('/:id', auth, isTechnicianOwner, logActivity('technicians', 'technician_edit', {
  getEntityId: (req) => req.params.id,
  getEntityName: (req, responseData) => responseData?.name
}), async (req, res) => {
  try {
    const { id } = req.params;
    const { name, password, gmail, profileImage, phoneNumber, isActive, employedUntil } = req.body;

    // Tehničar sme da menja samo sopstvenu profilnu sliku; lozinku, ime i status menja admin
    if (req.user.role === 'technician' && Object.keys(req.body).some(key => key !== 'profileImage')) {
      return res.status(403).json({ error: 'Nemate dozvolu za izmenu ovih podataka.' });
    }

    // Ako se pokušava ažurirati sa "admin" ID-om, pronađi pravog korisnika iz tokena
    let technician;
    
    if (id === 'admin') {
      // Dobij korisnika iz JWT tokena
      technician = await getUserFromToken(req);
      if (!technician) {
        return res.status(401).json({ error: 'Neautorizovan pristup' });
      }
    } else {
      if (!mongoose.Types.ObjectId.isValid(id)) {
        return res.status(400).json({ error: 'Neispravan ID format' });
      }
      
      technician = await Technician.findById(id);
      
      if (!technician) {
        return res.status(404).json({ error: 'Tehničar nije pronađen' });
      }
    }
    
    // Ako se menja ime, proveriti da li već postoji tehničar sa tim imenom
    if (name && name !== technician.name) {
      const existingTechnician = await Technician.findOne({
        _id: { $ne: technician._id },
        name: { $regex: new RegExp(`^${name}$`, 'i') }
      });
      
      if (existingTechnician) {
        return res.status(400).json({ error: 'Tehničar sa ovim imenom već postoji' });
      }
      
      technician.name = name;
    }
    
    // Ako se menja lozinka, heširati novu
    if (password) {
      const salt = await bcrypt.genSalt(10);
      technician.password = await bcrypt.hash(password, salt);
    }
    
    // Ažuriraj Gmail adresu
    if (gmail !== undefined) {
      technician.gmail = gmail;
    }

    // Ažuriraj broj telefona
    if (phoneNumber !== undefined) {
      technician.phoneNumber = phoneNumber;
    }

    // Ažuriraj profilnu sliku
    if (profileImage !== undefined) {
      technician.profileImage = profileImage;
    }

    // Ažuriraj status aktivnosti
    if (isActive !== undefined) {
      technician.isActive = isActive;
    }

    // Ažuriraj datum zaposlenja do
    if (employedUntil !== undefined) {
      technician.employedUntil = employedUntil;
    }

    const updatedTechnician = await technician.save();
    
    // Ne vraćamo lozinku u odgovoru
    const technicianResponse = updatedTechnician.toObject();
    delete technicianResponse.password;
    
    res.json(technicianResponse);
  } catch (error) {
    console.error('Greška pri ažuriranju tehničara:', error);
    res.status(500).json({ error: 'Greška pri ažuriranju tehničara' });
  }
});

// DELETE - Brisanje tehničara
router.delete('/:id', auth, isAdmin, logActivity('technicians', 'technician_delete', {
  getEntityId: (req) => req.params.id,
  getEntityName: (req, responseData) => responseData?.deletedData?.name
}), async (req, res) => {
  try {
    const { id } = req.params;
    
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    const technician = await Technician.findById(id);
    
    if (!technician || technician.deletedAt) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }
    
    // Proveri da li je admin
    if (technician.isAdmin) {
      return res.status(403).json({ error: 'Nije moguće obrisati administratora' });
    }
    
    // Samo oznaka brisanja: oprema (instalirana i zadužena), materijal i istorija ostaju kako su bili
    technician.deletedAt = new Date();
    technician.isActive = false;
    technician.pushNotificationToken = null;
    await technician.save();

    res.json({
      message: 'Tehničar uspešno obrisan',
      deletedData: {
        name: technician.name,
        _id: technician._id,
        createdAt: technician.createdAt
      }
    });
  } catch (error) {
    console.error('Greška pri brisanju tehničara:', error);
    res.status(500).json({ error: 'Greška pri brisanju tehničara' });
  }
});

// POST - Dodaj materijal tehničaru
router.post('/:id/materials', auth, isAdmin, logActivity('technicians', 'material_assign_to_tech', {
  getEntityId: (req) => req.params.id,
  getEntityName: (req, responseData) => {
    // Extract technician name and material type from response
    const techName = responseData?.name || 'Unknown';
    const materialType = responseData?.assignedMaterial?.type || 'Material';
    const qty = responseData?.assignedMaterial?.quantity || 0;
    return `${materialType} (${qty} kom) → Tehničar: ${techName}`;
  }
}), async (req, res) => {
  try {
    const { id } = req.params;
    const { materialId, quantity } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(materialId)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }

    if (!quantity || quantity <= 0) {
      return res.status(400).json({ error: 'Količina mora biti pozitivan broj' });
    }

    const technician = await Technician.findById(id);
    if (!technician || technician.deletedAt) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }
    if (technician.isActive === false) {
      return res.status(400).json({ error: 'Tehničar je neaktivan i ne može da se zaduži' });
    }

    const material = await Material.findById(materialId);
    if (!material) {
      return res.status(404).json({ error: 'Materijal nije pronađen' });
    }

    // Proveri da li ima dovoljno materijala na stanju
    if (material.quantity < quantity) {
      return res.status(400).json({ error: 'Nema dovoljno materijala na stanju' });
    }

    // Proveri da li tehničar već ima ovaj materijal
    const existingMaterialIndex = technician.materials.findIndex(
      item => item.materialId.toString() === materialId
    );

    if (existingMaterialIndex !== -1) {
      // Ažuriraj postojeću količinu
      technician.materials[existingMaterialIndex].quantity += parseInt(quantity, 10);
    } else {
      // Dodaj novi materijal
      technician.materials.push({
        materialId,
        quantity: parseInt(quantity, 10)
      });
    }

    // Smanji količinu materijala u magacinu
    material.quantity -= parseInt(quantity, 10);
    await material.save();

    // Sačuvaj tehničara
    const updatedTechnician = await technician.save();

    // Dohvati ažurirane podatke o materijalima
    const materialsWithDetails = [];

    for (const materialItem of updatedTechnician.materials) {
      const materialDetails = await Material.findById(materialItem.materialId);
      if (materialDetails) {
        materialsWithDetails.push({
          id: materialItem.materialId.toString(),
          _id: materialItem.materialId.toString(),
          type: materialDetails.type,
          quantity: materialItem.quantity
        });
      }
    }

    res.json({
      ...updatedTechnician.toObject(),
      materials: materialsWithDetails,
      // Add assigned material info for logging
      name: technician.name,
      assignedMaterial: {
        type: material.type,
        quantity: parseInt(quantity, 10)
      }
    });
  } catch (error) {
    console.error('Greška pri dodavanju materijala tehničaru:', error);
    res.status(500).json({ error: 'Greška pri dodavanju materijala tehničaru' });
  }
});

// PUT - Ažuriraj količinu materijala kod tehničara
router.put('/:id/materials/:materialId', auth, isAdmin, async (req, res) => {
  try {
    const { id, materialId } = req.params;
    const { quantity } = req.body;
    
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(materialId)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    if (quantity === undefined || quantity < 0) {
      return res.status(400).json({ error: 'Količina mora biti pozitivan broj ili nula' });
    }
    
    const technician = await Technician.findById(id);
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }
    
    const material = await Material.findById(materialId);
    if (!material) {
      return res.status(404).json({ error: 'Materijal nije pronađen' });
    }
    
    // Pronađi materijal kod tehničara
    const materialIndex = technician.materials.findIndex(
      item => item.materialId.toString() === materialId
    );
    
    if (materialIndex === -1) {
      return res.status(404).json({ error: 'Tehničar nema zadužen ovaj materijal' });
    }
    
    const oldQuantity = technician.materials[materialIndex].quantity;
    const quantityDiff = parseInt(quantity, 10) - oldQuantity;
    
    // Ako se količina smanjuje, vrati razliku u magacin
    if (quantityDiff < 0) {
      material.quantity += Math.abs(quantityDiff);
      await material.save();
    }
    // Ako se količina povećava, proveri da li ima dovoljno u magacinu
    else if (quantityDiff > 0) {
      if (material.quantity < quantityDiff) {
        return res.status(400).json({ error: 'Nema dovoljno materijala na stanju' });
      }
      
      material.quantity -= quantityDiff;
      await material.save();
    }
    
    // Ažuriraj količinu kod tehničara
    if (parseInt(quantity, 10) === 0) {
      // Ako je količina 0, ukloni materijal
      technician.materials.splice(materialIndex, 1);
    } else {
      // Inače ažuriraj količinu
      technician.materials[materialIndex].quantity = parseInt(quantity, 10);
    }
    
    const updatedTechnician = await technician.save();
    
    // Dohvati ažurirane podatke o materijalima
    const materialsWithDetails = [];
    
    for (const materialItem of updatedTechnician.materials) {
      const materialDetails = await Material.findById(materialItem.materialId);
      if (materialDetails) {
        materialsWithDetails.push({
          id: materialItem.materialId.toString(),
          _id: materialItem.materialId.toString(),
          type: materialDetails.type,
          quantity: materialItem.quantity
        });
      }
    }
    
    res.json({
      ...updatedTechnician.toObject(),
      materials: materialsWithDetails
    });
  } catch (error) {
    console.error('Greška pri ažuriranju materijala tehničara:', error);
    res.status(500).json({ error: 'Greška pri ažuriranju materijala tehničara' });
  }
});

// DELETE - Ukloni materijal od tehničara
router.delete('/:id/materials/:materialId', auth, isAdmin, async (req, res) => {
  try {
    const { id, materialId } = req.params;
    
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(materialId)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    const technician = await Technician.findById(id);
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }
    
    // Pronađi materijal kod tehničara
    const materialIndex = technician.materials.findIndex(
      item => item.materialId.toString() === materialId
    );
    
    if (materialIndex === -1) {
      return res.status(404).json({ error: 'Tehničar nema zadužen ovaj materijal' });
    }
    
    // Vrati materijal u magacin
    const material = await Material.findById(materialId);
    if (material) {
      material.quantity += technician.materials[materialIndex].quantity;
      await material.save();
    }
    
    // Ukloni materijal od tehničara
    technician.materials.splice(materialIndex, 1);
    const updatedTechnician = await technician.save();
    
    // Dohvati ažurirane podatke o materijalima
    const materialsWithDetails = [];
    
    for (const materialItem of updatedTechnician.materials) {
      const materialDetails = await Material.findById(materialItem.materialId);
      if (materialDetails) {
        materialsWithDetails.push({
          id: materialItem.materialId.toString(),
          _id: materialItem.materialId.toString(),
          type: materialDetails.type,
          quantity: materialItem.quantity
        });
      }
    }
    
    res.json({
      ...updatedTechnician.toObject(),
      materials: materialsWithDetails
    });
  } catch (error) {
    console.error('Greška pri uklanjanju materijala od tehničara:', error);
    res.status(500).json({ error: 'Greška pri uklanjanju materijala od tehničara' });
  }
});

// POST - Assign equipment to technician (BULK)
router.post('/:id/equipment', auth, isAdmin, logActivity('technicians', 'equipment_assign_to_tech', {
  getEntityId: (req) => req.params.id,
  getEntityName: (req, responseData) => `${responseData?.assignedCount || 0} opreme → Tehničar: ${responseData?.technicianName || 'Unknown'}`,
  getDetails: async (req, responseData) => {
    console.log('📋 [equipment_assign_to_tech] getDetails called with:', {
      assignedCount: responseData?.assignedCount,
      technicianName: responseData?.technicianName,
      assignedEquipmentLength: responseData?.assignedEquipment?.length,
      assignedEquipment: responseData?.assignedEquipment
    });

    return {
      action: 'bulk_assigned',
      summary: {
        totalProcessed: responseData?.assignedCount || 0,
        assignedCount: responseData?.assignedCount || 0,
        technicianName: responseData?.technicianName || 'Unknown'
      },
      assignedItems: responseData?.assignedEquipment || []
    };
  }
}), async (req, res) => {
  try {
    const { id } = req.params;
    const { serialNumbers } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid technician ID format' });
    }

    if (!Array.isArray(serialNumbers) || serialNumbers.length === 0) {
      return res.status(400).json({ error: 'No equipment selected for assignment' });
    }

    const technician = await Technician.findById(id);
    if (!technician || technician.deletedAt) {
      return res.status(404).json({ error: 'Technician not found' });
    }
    if (technician.isActive === false) {
      return res.status(400).json({ error: 'Tehničar je neaktivan i ne može da se zaduži' });
    }

    // Oprema se traži po serijskom broju bez obzira na velika/mala slova i razmake,
    // a dalje se radi po _id da se ne bi zavisilo od toga kako je broj zapisan
    const availableEquipment = await Equipment.findManyBySerials(serialNumbers, { location: 'magacin' });
    const equipmentIds = availableEquipment.map(eq => eq._id);

    // Update all equipment items - nova logika za potvrđivanje
    const updateResults = await Equipment.updateMany(
      {
        _id: { $in: equipmentIds },
        location: 'magacin'  // Only allow assigning from warehouse
      },
      {
        $set: {
          assignedTo: id,
          location: `tehnicar-${id}`,
          status: 'pending_confirmation',
          awaitingConfirmation: true,
          confirmationStatus: 'pending',
          assignedAt: new Date(),
          assignedBy: req.user?._id || null,
          assignedByName: req.user?.name || ''
        }
      }
    );

    if (updateResults.modifiedCount === 0) {
      return res.status(400).json({ error: 'No equipment was available for assignment' });
    }

    // Get the assigned equipment details for logging and email
    const assignedEquipment = await Equipment.find({
      _id: { $in: equipmentIds },
      assignedTo: id
    });
    
    // Kreiranje Android notifikacije za dodjeljivanje opreme (nezavisno od email-a)
    setImmediate(async () => {
      try {
        const androidNotificationService = require('../services/androidNotificationService');
        const equipmentDetails = assignedEquipment.map(eq => ({
          _id: eq._id,
          name: eq.description || eq.category || 'Nepoznato',
          serialNumber: eq.serialNumber,
          serial: eq.serialNumber,
          category: eq.category,
          equipmentName: eq.description,
          equipmentCategory: eq.category
        }));

        await androidNotificationService.createEquipmentAddNotification(id, equipmentDetails);
      } catch (notifError) {
        console.error(`❌ Error creating Android notification for equipment assignment:`, notifError.message);
      }
    });

    const responseData = {
      message: `Successfully assigned ${updateResults.modifiedCount} equipment items - awaiting technician confirmation`,
      assignedCount: updateResults.modifiedCount,
      technicianName: technician.name,
      assignedEquipment: assignedEquipment.map(eq => ({
        category: eq.category,
        description: eq.description,
        serialNumber: eq.serialNumber,
        status: eq.status,
        location: eq.location
      }))
    };

    console.log('📤 [equipment_assign] Sending response:', {
      assignedCount: responseData.assignedCount,
      technicianName: responseData.technicianName,
      assignedEquipmentLength: responseData.assignedEquipment.length
    });

    res.json(responseData);
  } catch (error) {
    console.error('Error assigning equipment:', error);
    res.status(500).json({ error: 'Error assigning equipment' });
  }
});

// POST - Return equipment from technician (BULK)
router.post('/:id/equipment/return', auth, isAdmin, logActivity('technicians', 'equipment_unassign_from_tech', {
  getEntityId: (req) => req.params.id,
  getEntityName: (req, responseData) => `${responseData?.unassignedCount || 0} opreme → Od tehničara: ${responseData?.technicianName || 'Unknown'}`,
  getDetails: async (req, responseData) => {
    console.log('📋 [equipment_unassign_from_tech] getDetails called with:', {
      unassignedCount: responseData?.unassignedCount,
      technicianName: responseData?.technicianName,
      unassignedEquipmentLength: responseData?.unassignedEquipment?.length,
      unassignedEquipment: responseData?.unassignedEquipment
    });

    return {
      action: 'bulk_unassigned',
      summary: {
        totalProcessed: responseData?.unassignedCount || 0,
        unassignedCount: responseData?.unassignedCount || 0,
        technicianName: responseData?.technicianName || 'Unknown'
      },
      assignedItems: responseData?.unassignedEquipment || []
    };
  }
}), async (req, res) => {
  try {
    const { id } = req.params;
    const { serialNumbers } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Invalid technician ID format' });
    }

    if (!Array.isArray(serialNumbers) || serialNumbers.length === 0) {
      return res.status(400).json({ error: 'No equipment selected for return' });
    }

    const technician = await Technician.findById(id);
    if (!technician) {
      return res.status(404).json({ error: 'Technician not found' });
    }

    // Get equipment details before updating for email and logging
    // (traži se bez obzira na velika/mala slova i razmake u serijskom broju)
    const equipmentToReturn = await Equipment.findManyBySerials(serialNumbers, { assignedTo: id });

    if (equipmentToReturn.length === 0) {
      return res.status(400).json({ error: 'No equipment was available for return' });
    }

    // Update all equipment items
    const updateResults = await Equipment.updateMany(
      {
        _id: { $in: equipmentToReturn.map(eq => eq._id) },
        assignedTo: id  // Only allow returning equipment assigned to this technician
      },
      {
        $set: {
          assignedTo: null,
          location: 'magacin',
          status: 'available',
          assignedAt: null,
          assignedBy: null,
          assignedByName: ''
        }
      }
    );

    if (updateResults.modifiedCount === 0) {
      return res.status(400).json({ error: 'No equipment was available for return' });
    }
    
    // Kreiranje Android notifikacije za uklanjanje opreme (nezavisno od email-a)
    setImmediate(async () => {
      try {
        const androidNotificationService = require('../services/androidNotificationService');
        const equipmentDetails = equipmentToReturn.map(eq => ({
          _id: eq._id,
          name: eq.description || eq.category || 'Nepoznato',
          serialNumber: eq.serialNumber,
          serial: eq.serialNumber,
          category: eq.category,
          equipmentName: eq.description,
          equipmentCategory: eq.category
        }));

        await androidNotificationService.createEquipmentRemoveNotification(id, equipmentDetails);
      } catch (notifError) {
        console.error(`❌ Error creating Android notification for equipment unassignment:`, notifError.message);
      }
    });
    
    const responseData = {
      message: `Successfully returned ${updateResults.modifiedCount} equipment items`,
      unassignedCount: updateResults.modifiedCount,
      technicianName: technician.name,
      unassignedEquipment: equipmentToReturn.map(eq => ({
        category: eq.category,
        description: eq.description,
        serialNumber: eq.serialNumber,
        status: 'available', // Updated status
        location: 'magacin'  // Updated location
      }))
    };

    console.log('📤 [equipment_unassign] Sending response:', {
      unassignedCount: responseData.unassignedCount,
      technicianName: responseData.technicianName,
      unassignedEquipmentLength: responseData.unassignedEquipment.length
    });

    res.json(responseData);
  } catch (error) {
    console.error('Error returning equipment:', error);
    res.status(500).json({ error: 'Error returning equipment' });
  }
});

// POST - Return material from technician
router.post('/:id/materials/return', auth, isAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { materialId, quantity } = req.body;
    
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(materialId)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    if (!quantity || quantity <= 0) {
      return res.status(400).json({ error: 'Količina mora biti pozitivan broj' });
    }
    
    const technician = await Technician.findById(id);
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }
    
    // Pronađi materijal kod tehničara
    const technicianMaterialIndex = technician.materials.findIndex(
      item => item.materialId.toString() === materialId
    );
    
    if (technicianMaterialIndex === -1) {
      return res.status(404).json({ error: 'Tehničar nema zadužen ovaj materijal' });
    }
    
    const technicianMaterial = technician.materials[technicianMaterialIndex];
    
    // Proveri da li tehničar ima dovoljno materijala za razduženje
    if (technicianMaterial.quantity < quantity) {
      return res.status(400).json({ error: 'Tehničar nema dovoljno materijala za razduženje' });
    }
    
    // Dohvati materijal iz magacina
    const material = await Material.findById(materialId);
    if (!material) {
      return res.status(404).json({ error: 'Materijal nije pronađen' });
    }
    
    // Ažuriraj količinu kod tehničara
    technicianMaterial.quantity -= parseInt(quantity, 10);
    
    // Ako je količina 0, ukloni materijal iz liste
    if (technicianMaterial.quantity === 0) {
      technician.materials.splice(technicianMaterialIndex, 1);
    }
    
    // Vrati materijal u magacin
    material.quantity += parseInt(quantity, 10);
    
    // Sačuvaj promene
    await Promise.all([
      technician.save(),
      material.save()
    ]);
    
    // Dohvati ažurirane podatke o materijalima
    const materialsWithDetails = [];
    
    for (const materialItem of technician.materials) {
      const materialDetails = await Material.findById(materialItem.materialId);
      if (materialDetails) {
        materialsWithDetails.push({
          id: materialItem.materialId.toString(),
          _id: materialItem.materialId.toString(),
          type: materialDetails.type,
          quantity: materialItem.quantity
        });
      }
    }
    
    res.json({
      ...technician.toObject(),
      materials: materialsWithDetails
    });
  } catch (error) {
    console.error('Greška pri razduživanju materijala:', error);
    res.status(500).json({ error: 'Greška pri razduživanju materijala' });
  }
});

// GET - Dohvati opremu koja čeka potvrdu za tehničara
router.get('/:id/equipment/pending', auth, isTechnicianOwner, async (req, res) => {
  try {
    const { id } = req.params;
    
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format tehničara' });
    }
    
    const pendingEquipment = await Equipment.find({
      assignedTo: id,
      awaitingConfirmation: true,
      confirmationStatus: 'pending'
    });
    
    res.json(pendingEquipment);
  } catch (error) {
    console.error('Greška pri dohvatanju opreme koja čeka potvrdu:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju opreme koja čeka potvrdu' });
  }
});

// POST - Potvrdi opremu
router.post('/:id/equipment/confirm', auth, isTechnicianOwner, async (req, res) => {
  try {
    const { id } = req.params;
    const { equipmentId } = req.body;
    
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(equipmentId)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    const equipment = await Equipment.findOne({
      _id: equipmentId,
      assignedTo: id,
      awaitingConfirmation: true,
      confirmationStatus: 'pending'
    });
    
    if (!equipment) {
      return res.status(404).json({ error: 'Oprema nije pronađena ili ne čeka potvrdu' });
    }
    
    // Potvrdi opremu
    equipment.awaitingConfirmation = false;
    equipment.confirmationStatus = 'confirmed';
    equipment.status = 'assigned';
    equipment.confirmationDate = new Date();
    
    await equipment.save();
    
    res.json({ 
      message: 'Oprema je uspešno potvrđena',
      equipment: equipment
    });
  } catch (error) {
    console.error('Greška pri potvrđivanju opreme:', error);
    res.status(500).json({ error: 'Greška pri potvrđivanju opreme' });
  }
});

// POST - Odbaci opremu
router.post('/:id/equipment/reject', auth, isTechnicianOwner, async (req, res) => {
  try {
    const { id } = req.params;
    const { equipmentId, reason } = req.body;
    
    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(equipmentId)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }
    
    if (!reason || reason.trim().length === 0) {
      return res.status(400).json({ error: 'Razlog odbijanja je obavezan' });
    }
    
    const equipment = await Equipment.findOne({
      _id: equipmentId,
      assignedTo: id,
      awaitingConfirmation: true,
      confirmationStatus: 'pending'
    });
    
    if (!equipment) {
      return res.status(404).json({ error: 'Oprema nije pronađena ili ne čeka potvrdu' });
    }
    
    // Odbaci opremu - vrati u magacin
    equipment.awaitingConfirmation = false;
    equipment.confirmationStatus = 'rejected';
    equipment.status = 'available';
    equipment.location = 'magacin';
    equipment.assignedTo = null;
    equipment.assignedAt = null;
    equipment.assignedBy = null;
    equipment.assignedByName = '';
    equipment.rejectionReason = reason.trim();
    equipment.confirmationDate = new Date();
    
    await equipment.save();
    
    res.json({ 
      message: 'Oprema je uspešno odbijena i vraćena u magacin',
      equipment: equipment
    });
  } catch (error) {
    console.error('Greška pri odbijanju opreme:', error);
    res.status(500).json({ error: 'Greška pri odbijanju opreme' });
  }
});

// Multer konfiguracija za profile slike
const profileImageStorage = multer.memoryStorage();
const profileImageUpload = multer({
  storage: profileImageStorage,
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Samo slike su dozvoljene'), false);
    }
  }
});

// POST - Upload profilne slike
router.post('/upload-profile-image', auth, profileImageUpload.single('image'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Slika nije uploadovana' });
    }

    // Upload sliku na Cloudinary sa custom transformacijom za profile
    const result = await new Promise((resolve, reject) => {
      const uploadStream = require('cloudinary').v2.uploader.upload_stream(
        {
          folder: 'profile_images',
          resource_type: 'image',
          public_id: `profile_${Date.now()}`,
          transformation: [
            {
              width: 400,
              height: 400,
              crop: 'fill',
              gravity: 'face', // Fokus na lice ako je moguće
              quality: 'auto:good',
              format: 'webp'
            }
          ]
        },
        (error, result) => {
          if (error) {
            console.error('Cloudinary upload greška:', error);
            reject(error);
          } else {
            console.log('Cloudinary upload uspešan:', result.secure_url);
            resolve(result);
          }
        }
      );
      
      uploadStream.end(req.file.buffer);
    });

    res.json({
      url: result.secure_url,
      publicId: result.public_id
    });
  } catch (error) {
    console.error('Greška pri upload-u profilne slike:', error);
    res.status(500).json({ error: 'Greška pri upload-u profilne slike' });
  }
});

// GET - Dohvati osnovnu opremu tehničara
router.get('/:id/basic-equipment', auth, isTechnicianOwner, async (req, res) => {
  try {
    const { id } = req.params;

    console.log('=== FETCHING TECHNICIAN BASIC EQUIPMENT ===');
    console.log('Technician ID:', id);

    if (!mongoose.Types.ObjectId.isValid(id)) {
      console.error('Invalid technician ID format:', id);
      return res.status(400).json({ error: 'Neispravan ID format' });
    }

    const technician = await Technician.findById(id);
    if (!technician) {
      console.error('Technician not found:', id);
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }

    console.log('Technician found:', technician.name);

    // Dohvatanje osnovne opreme zadužene kod tehničara sa detaljima
    const basicEquipmentWithDetails = [];

    for (const basicEquipmentItem of technician.basicEquipment || []) {
      const basicEquipmentDetails = await BasicEquipment.findById(basicEquipmentItem.basicEquipmentId);
      if (basicEquipmentDetails) {
        basicEquipmentWithDetails.push({
          id: basicEquipmentItem.basicEquipmentId.toString(),
          _id: basicEquipmentItem.basicEquipmentId.toString(),
          type: basicEquipmentDetails.type,
          quantity: basicEquipmentItem.quantity,
          price: basicEquipmentDetails.price || 0
        });
      }
    }

    console.log('Sending basic equipment response to frontend');
    res.json(basicEquipmentWithDetails);
  } catch (error) {
    console.error('Greška pri dohvatanju osnovne opreme tehničara:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju osnovne opreme tehničara' });
  }
});

// POST - Dodaj osnovnu opremu tehničaru
router.post('/:id/basic-equipment', auth, isAdmin, logActivity('technicians', 'basic_equipment_assign_to_tech', {
  getEntityId: (req) => req.params.id,
  getEntityName: (req, responseData) => {
    const techName = responseData?.name || 'Unknown';
    const equipmentType = responseData?.assignedBasicEquipment?.type || 'Basic Equipment';
    const qty = responseData?.assignedBasicEquipment?.quantity || 0;
    return `${equipmentType} (${qty} kom) → Tehničar: ${techName}`;
  }
}), async (req, res) => {
  try {
    const { id } = req.params;
    const { basicEquipmentId, quantity } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(basicEquipmentId)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }

    const technician = await Technician.findById(id);
    if (!technician || technician.deletedAt) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }
    if (technician.isActive === false) {
      return res.status(400).json({ error: 'Tehničar je neaktivan i ne može da se zaduži' });
    }

    const basicEquipment = await BasicEquipment.findById(basicEquipmentId);
    if (!basicEquipment) {
      return res.status(404).json({ error: 'Osnovna oprema nije pronađena' });
    }

    if (basicEquipment.quantity < quantity) {
      return res.status(400).json({ error: 'Nema dovoljno osnovne opreme na stanju' });
    }

    // Proveri da li tehničar već ima ovu osnovnu opremu
    const existingBasicEquipmentIndex = technician.basicEquipment.findIndex(
      item => item.basicEquipmentId.toString() === basicEquipmentId
    );

    if (existingBasicEquipmentIndex !== -1) {
      // Ažuriraj postojeću količinu
      technician.basicEquipment[existingBasicEquipmentIndex].quantity += parseInt(quantity, 10);
    } else {
      // Dodaj novu osnovnu opremu
      technician.basicEquipment.push({
        basicEquipmentId,
        quantity: parseInt(quantity, 10)
      });
    }

    // Umanji količinu osnovne opreme u magacinu
    basicEquipment.quantity -= parseInt(quantity, 10);

    // Sačuvaj promene
    await Promise.all([
      technician.save(),
      basicEquipment.save()
    ]);

    // Dohvati ažurirane podatke o osnovnoj opremi
    const basicEquipmentWithDetails = [];

    for (const basicEquipmentItem of technician.basicEquipment) {
      const basicEquipmentDetails = await BasicEquipment.findById(basicEquipmentItem.basicEquipmentId);
      if (basicEquipmentDetails) {
        basicEquipmentWithDetails.push({
          id: basicEquipmentItem.basicEquipmentId.toString(),
          _id: basicEquipmentItem.basicEquipmentId.toString(),
          type: basicEquipmentDetails.type,
          quantity: basicEquipmentItem.quantity,
          price: basicEquipmentDetails.price || 0
        });
      }
    }

    res.json({
      ...technician.toObject(),
      basicEquipment: basicEquipmentWithDetails,
      // Add for logging
      name: technician.name,
      assignedBasicEquipment: {
        type: basicEquipment.type,
        quantity: parseInt(quantity, 10)
      }
    });
  } catch (error) {
    console.error('Greška pri dodavanju osnovne opreme tehničaru:', error);
    res.status(500).json({ error: 'Greška pri dodavanju osnovne opreme tehničaru' });
  }
});

// POST - Return basic equipment from technician
router.post('/:id/basic-equipment/return', auth, isAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { basicEquipmentId, quantity } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(basicEquipmentId)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }

    const technician = await Technician.findById(id);
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }

    // Pronađi osnovnu opremu kod tehničara
    const technicianBasicEquipmentIndex = technician.basicEquipment.findIndex(
      item => item.basicEquipmentId.toString() === basicEquipmentId
    );

    if (technicianBasicEquipmentIndex === -1) {
      return res.status(404).json({ error: 'Tehničar nema zaduženu ovu osnovnu opremu' });
    }

    const technicianBasicEquipment = technician.basicEquipment[technicianBasicEquipmentIndex];

    // Proveri da li tehničar ima dovoljno osnovne opreme za razduženje
    if (technicianBasicEquipment.quantity < quantity) {
      return res.status(400).json({ error: 'Tehničar nema dovoljno osnovne opreme za razduženje' });
    }

    // Pronađi osnovnu opremu u magacinu
    const basicEquipment = await BasicEquipment.findById(basicEquipmentId);
    if (!basicEquipment) {
      return res.status(404).json({ error: 'Osnovna oprema nije pronađena' });
    }

    // Ažuriraj količinu kod tehničara
    technicianBasicEquipment.quantity -= parseInt(quantity, 10);

    // Ako je količina 0, ukloni osnovnu opremu iz liste
    if (technicianBasicEquipment.quantity === 0) {
      technician.basicEquipment.splice(technicianBasicEquipmentIndex, 1);
    }

    // Vrati osnovnu opremu u magacin
    basicEquipment.quantity += parseInt(quantity, 10);

    // Sačuvaj promene
    await Promise.all([
      technician.save(),
      basicEquipment.save()
    ]);

    // Dohvati ažurirane podatke o osnovnoj opremi
    const basicEquipmentWithDetails = [];

    for (const basicEquipmentItem of technician.basicEquipment) {
      const basicEquipmentDetails = await BasicEquipment.findById(basicEquipmentItem.basicEquipmentId);
      if (basicEquipmentDetails) {
        basicEquipmentWithDetails.push({
          id: basicEquipmentItem.basicEquipmentId.toString(),
          _id: basicEquipmentItem.basicEquipmentId.toString(),
          type: basicEquipmentDetails.type,
          quantity: basicEquipmentItem.quantity,
          price: basicEquipmentDetails.price || 0
        });
      }
    }

    res.json({
      ...technician.toObject(),
      basicEquipment: basicEquipmentWithDetails
    });
  } catch (error) {
    console.error('Greška pri razduživanju osnovne opreme:', error);
    res.status(500).json({ error: 'Greška pri razduživanju osnovne opreme' });
  }
});

// ============================================================
// CALL RECORDINGS ENDPOINTS
// ============================================================

// GET /api/technicians/:id/recordings
// Dohvati sve snimke poziva za tehničara za određeni datum
router.get('/:id/recordings', auth, isAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { date, includeWorkOrders } = req.query;

    // Validacija ID-a
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID tehničara' });
    }

    // Proveri da li tehničar postoji
    const technician = await Technician.findById(id);
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }

    // Ceo izabrani dan po srpskom vremenu (bez datuma: danas). Ranije fiksno +01:00 i
    // setHours na UTC serveru, pa je izabrani dan pokazivao snimke prethodnog dana.
    const { start: startOfDay, end: endOfDay, fromYmd: queryYmd } = belgradeDayRange(date || new Date(), date || new Date());

    // Kreiraj query
    const query = {
      technicianId: new mongoose.Types.ObjectId(id),
      recordedAt: {
        $gte: startOfDay,
        $lte: endOfDay
      }
    };

    // Opciono filtriraj samo nevezane snimke
    if (includeWorkOrders === 'false') {
      query.workOrderId = null;
    }

    // Dohvati snimke
    const recordings = await CallRecording.find(query)
      .sort({ recordedAt: -1 })
      .lean();

    // Formatiraj odgovor
    const formattedRecordings = recordings.map(recording => ({
      _id: recording._id,
      customerPhone: recording.customerPhone,
      recordedAt: recording.recordedAt,
      url: recording.url,
      fileName: recording.fileName,
      duration: recording.duration,
      fileSize: recording.fileSize,
      linkedToWorkOrder: !!recording.workOrderId,
      workOrderId: recording.workOrderId,
      workOrderInfo: recording.workOrderInfo
    }));

    res.json({
      success: true,
      technicianId: id,
      technicianName: technician.name,
      date: queryYmd,
      totalCount: formattedRecordings.length,
      linkedCount: formattedRecordings.filter(r => r.linkedToWorkOrder).length,
      unlinkedCount: formattedRecordings.filter(r => !r.linkedToWorkOrder).length,
      recordings: formattedRecordings
    });

  } catch (error) {
    console.error('Greška pri dohvatanju snimaka:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju snimaka', details: error.message });
  }
});

// GET /api/technicians/:id/recordings/dates
// Dohvati listu datuma koji imaju snimke za tehničara (za kalendar)
router.get('/:id/recordings/dates', auth, isAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { month, year } = req.query;

    // Validacija ID-a
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID tehničara' });
    }

    // Default: tekući mesec i godina po srpskom vremenu
    const [currentYear, currentMonth] = belgradeYmd().split('-').map(Number);
    const queryYear = year ? parseInt(year) : currentYear;
    const queryMonth = month ? parseInt(month) - 1 : currentMonth - 1; // 0-indexed

    // Ceo mesec po srpskom vremenu (isto kao grupisanje po danima ispod)
    const { start: startOfMonth, end: endOfMonth } =
      belgradeMonthRange(localToInstant(`${queryYear}-${String(queryMonth + 1).padStart(2, '0')}-15`));

    // Agregiraj po datumu
    const recordingDates = await CallRecording.aggregate([
      {
        $match: {
          technicianId: new mongoose.Types.ObjectId(id),
          recordedAt: {
            $gte: startOfMonth,
            $lte: endOfMonth
          }
        }
      },
      {
        $group: {
          _id: {
            $dateToString: { format: '%Y-%m-%d', date: '$recordedAt', timezone: 'Europe/Belgrade' }
          },
          count: { $sum: 1 },
          linkedCount: {
            $sum: { $cond: [{ $ne: ['$workOrderId', null] }, 1, 0] }
          }
        }
      },
      {
        $sort: { _id: 1 }
      }
    ]);

    res.json({
      success: true,
      technicianId: id,
      year: queryYear,
      month: queryMonth + 1,
      dates: recordingDates.map(d => ({
        date: d._id,
        totalCount: d.count,
        linkedCount: d.linkedCount,
        unlinkedCount: d.count - d.linkedCount
      }))
    });

  } catch (error) {
    console.error('Greška pri dohvatanju datuma snimaka:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju datuma snimaka', details: error.message });
  }
});

// ============================================================
// DOCUMENT MANAGEMENT ROUTES
// ============================================================

// Multer za upload dokumenata (memory storage)
const documentUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15MB limit
  fileFilter: (req, file, cb) => {
    const allowedTypes = [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif'
    ];
    if (allowedTypes.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Nepodržan tip fajla. Dozvoljeni: PDF, Word, Excel, slike.'), false);
    }
  }
});

// POST - Upload dokumenta za tehničara
router.post('/:id/documents', auth, isAdmin, documentUpload.single('document'), async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }

    const technician = await Technician.findById(id);
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'Fajl nije poslat' });
    }

    const result = await uploadTechnicianDocument(
      req.file.buffer,
      id,
      req.file.originalname
    );

    const ext = req.file.originalname.split('.').pop().toLowerCase();
    const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'];

    const newDocument = {
      name: req.body.documentName || req.file.originalname,
      url: result.secure_url,
      publicId: result.public_id,
      fileType: req.file.mimetype,
      fileSize: req.file.size,
      resourceType: imageExts.includes(ext) ? 'image' : 'raw',
      uploadedAt: new Date()
    };

    technician.documents.push(newDocument);
    await technician.save();

    const savedDoc = technician.documents[technician.documents.length - 1];

    res.json({
      message: 'Dokument uspešno otpremljen',
      document: savedDoc
    });
  } catch (error) {
    console.error('Greška pri upload-u dokumenta:', error);
    res.status(500).json({ error: 'Greška pri upload-u dokumenta', details: error.message });
  }
});

// GET - Dohvati dokumente tehničara
router.get('/:id/documents', auth, isAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }

    const technician = await Technician.findById(id).select('documents name');
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }

    res.json({
      technicianName: technician.name,
      documents: technician.documents || []
    });
  } catch (error) {
    console.error('Greška pri dohvatanju dokumenata:', error);
    res.status(500).json({ error: 'Greška pri dohvatanju dokumenata' });
  }
});

// DELETE - Obriši dokument tehničara
router.delete('/:id/documents/:documentId', auth, isAdmin, async (req, res) => {
  try {
    const { id, documentId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }

    const technician = await Technician.findById(id);
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }

    const docIndex = technician.documents.findIndex(d => d._id.toString() === documentId);
    if (docIndex === -1) {
      return res.status(404).json({ error: 'Dokument nije pronađen' });
    }

    const doc = technician.documents[docIndex];

    // Obriši sa Cloudinary
    try {
      const ext = doc.url.split('.').pop().toLowerCase();
      const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'];
      const resourceType = imageExts.includes(ext) ? 'image' : 'raw';
      await deleteTechnicianDocument(doc.publicId, resourceType);
    } catch (cloudinaryError) {
      console.error('Greška pri brisanju sa Cloudinary (nastavlja se):', cloudinaryError);
    }

    technician.documents.splice(docIndex, 1);
    await technician.save();

    res.json({ message: 'Dokument uspešno obrisan' });
  } catch (error) {
    console.error('Greška pri brisanju dokumenta:', error);
    res.status(500).json({ error: 'Greška pri brisanju dokumenta' });
  }
});

// PUT - Toggle status aktivnosti tehničara
router.put('/:id/toggle-status', auth, isAdmin, async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }

    const technician = await Technician.findById(id);
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }

    technician.isActive = !technician.isActive;
    await technician.save();

    const technicianResponse = technician.toObject();
    delete technicianResponse.password;

    res.json(technicianResponse);
  } catch (error) {
    console.error('Greška pri promeni statusa tehničara:', error);
    res.status(500).json({ error: 'Greška pri promeni statusa tehničara' });
  }
});

// GET - Proxy za preuzimanje/pregled dokumenta
// Koristi cloudinary.utils.private_download_url() koji generiše API-autentifikovane URL-ove
// umesto delivery URL-ova (res.cloudinary.com) koji su blokirani za "untrusted" naloge
router.get('/:id/documents/:documentId/view', auth, isAdmin, async (req, res) => {
  try {
    const { id, documentId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ error: 'Neispravan ID format' });
    }

    const technician = await Technician.findById(id).select('documents');
    if (!technician) {
      return res.status(404).json({ error: 'Tehničar nije pronađen' });
    }

    const doc = technician.documents.find(d => d._id.toString() === documentId);
    if (!doc) {
      return res.status(404).json({ error: 'Dokument nije pronađen' });
    }

    // Odredi resource_type na osnovu fajl tipa
    const ext = doc.name.split('.').pop().toLowerCase();
    const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg'];
    const isImage = imageExts.includes(ext);
    const resourceType = isImage ? 'image' : 'raw';

    // Generiši API-autentifikovan download URL
    // BITNO: type mora biti 'upload' jer su fajlovi uploadovani sa tim tipom
    const downloadUrl = cloudinary.utils.private_download_url(
      doc.publicId,
      isImage ? 'webp' : '',
      {
        resource_type: resourceType,
        type: 'upload',
        expires_at: Math.floor(Date.now() / 1000) + 3600
      }
    );

    // Fetch fajl sa API-autentifikovanog URL-a
    const fileResponse = await axios.get(downloadUrl, {
      responseType: 'stream',
      maxRedirects: 5
    });

    // Postavi MIME type i Content-Disposition
    const mimeTypes = {
      'pdf': 'application/pdf',
      'doc': 'application/msword',
      'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'xls': 'application/vnd.ms-excel',
      'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'jpg': 'image/jpeg',
      'jpeg': 'image/jpeg',
      'png': 'image/png',
      'gif': 'image/gif',
      'webp': 'image/webp',
      'svg': 'image/svg+xml'
    };

    res.setHeader('Content-Type', mimeTypes[isImage ? 'webp' : ext] || 'application/octet-stream');
    if (req.query.download === 'true') {
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(doc.name)}"`);
    } else {
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.name)}"`);
    }

    fileResponse.data.pipe(res);

  } catch (error) {
    console.error('Greška pri proxy-ovanju dokumenta:', error.message);
    const status = error.response?.status || 500;
    res.status(status).json({ error: 'Greška pri dohvatanju dokumenta' });
  }
});

module.exports = router;