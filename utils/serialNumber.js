// Jedno pravilo za serijske brojeve u celom sistemu.
//
// Isti uređaj je isti bez obzira na to da li je broj otkucan velikim ili malim slovima
// i da li se uz njega provukao razmak (česta pojava kod kopiranja iz Excel-a). Zato se
// serijski broj svuda čuva i poredi u kanonskom obliku: bez belina i malim slovima.
// Sve što upisuje ili poredi serijski broj treba da ide kroz ove funkcije, ne kroz
// sopstveni .toLowerCase().

// Beline i nevidljivi znakovi koji stignu kopiranjem (obični i tvrdi razmak, tab, novi red, zero-width, BOM)
const WHITESPACE = /[\s​-‍⁠﻿]+/g;

// Kanonski oblik: "  TSR2025 0301\t" -> "tsr20250301". Prazan unos daje ''.
const normalizeSerial = (value) => {
  if (value === null || value === undefined) return '';
  return String(value).replace(WHITESPACE, '').toLowerCase();
};

// Da li dva unosa označavaju isti uređaj. Prazan serijski broj nije jednak ničemu.
const sameSerial = (a, b) => {
  const left = normalizeSerial(a);
  return left !== '' && left === normalizeSerial(b);
};

// Mongoose setter za polja koja nose serijski broj. Važi za new/save, insertMany, $set u
// update upitima i za vrednosti u filterima, pa nijedna putanja ne može da zaobiđe pravilo.
// Regex i operatore ($regex, $ne...) ne dira.
const serialSetter = (value) =>
  (typeof value === 'string' || typeof value === 'number') ? normalizeSerial(value) : value;

// Mongo uslov za serijski broj koji NIJE u kanonskom obliku (ima veliko slovo ili belinu).
// Takvi su zapisi uneti pre ovog pravila, dok ih scripts/normalizeSerialNumbers.js ne sredi.
// Regex u filteru Mongoose ne provlači kroz setter, pa se vrednost poredi onako kako je u bazi.
const NON_CANONICAL_SERIAL = { $regex: '[A-Z\\s]' };

module.exports = { normalizeSerial, sameSerial, serialSetter, NON_CANONICAL_SERIAL };
