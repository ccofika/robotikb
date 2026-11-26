// Čitanje kolone "Početak instalacije" pri Excel uvozu radnih naloga.
//
// Ćelija stiže u dva oblika:
//  - tekst "26/11/2026 14:00" (tako ga daju izvoz iz TIS-a i naš šablon)
//  - pravi Excel datum, tj. broj dana od 1900. godine (46352.5833 = 26.11.2026. u 14:00).
//    U to Excel sam pretvori datum čim se red otkuca ručno.
// Ranije se čitao samo tekst, pa je nalog sa pravim Excel datumom tiho dobijao dan uvoza i 09:00.
// Kad vrednost ne može da se pročita vraća se razlog, da se red NE uveze sa izmišljenim datumom.
const xlsx = require('xlsx');

const DEFAULT_TIME = '09:00';
const pad = (n) => String(n).padStart(2, '0');

// 'YYYY-MM-DD' ako je to stvaran kalendarski dan, inače null
const toYmd = (year, month, day) => {
  if (![year, month, day].every(Number.isInteger)) return null;
  if (year < 2000 || year > 2100) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null;
  }
  return `${year}-${pad(month)}-${pad(day)}`;
};

// Excel datum: ceo deo su dani, razlomak je deo dana. Zaokružuje se na minut jer 14:00
// stiže kao .583333333336.
const fromExcelSerial = (serial, date1904) => {
  if (!Number.isFinite(serial) || serial < 1) return null;
  const totalMinutes = Math.round(serial * 1440);
  const days = Math.floor(totalMinutes / 1440);
  const minutes = totalMinutes - days * 1440;
  const parts = xlsx.SSF.parse_date_code(days, { date1904: !!date1904 });
  const date = parts ? toYmd(parts.y, parts.m, parts.d) : null;
  if (!date) return null;
  // Ćelija samo sa datumom (ponoć) znači da vreme nije upisano
  const time = minutes === 0 ? DEFAULT_TIME : `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
  return { date, time };
};

// "14:00", "9:00", "14.00", "14:00:00", "14h", "14" -> "HH:MM"; null ako to nije vreme
const parseTime = (text) => {
  const match = /^(\d{1,2})(?:[:.](\d{2}))?(?::\d{2})?\s*h?$/i.exec(text);
  if (!match) return null;
  const hours = parseInt(match[1], 10);
  const minutes = match[2] ? parseInt(match[2], 10) : 0;
  if (hours > 23 || minutes > 59) return null;
  return `${pad(hours)}:${pad(minutes)}`;
};

const DMY = /^(\d{1,2}) ?[\/.\-] ?(\d{1,2}) ?[\/.\-] ?(\d{4}|\d{2})\.?(?:[ ,T]+(.*))?$/;
const YMD = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T]+(.*))?$/;

const fromText = (raw, date1904) => {
  const text = raw.replace(/[ ​-‍⁠﻿]/g, ' ').replace(/\s+/g, ' ').trim();

  // Excel datum sačuvan kao tekst
  if (/^\d{5}(?:[.,]\d+)?$/.test(text)) {
    return fromExcelSerial(parseFloat(text.replace(',', '.')), date1904);
  }

  let year, month, day, rest;
  let match = DMY.exec(text);
  if (match) {
    day = parseInt(match[1], 10);
    month = parseInt(match[2], 10);
    year = parseInt(match[3], 10);
    if (match[3].length === 2) year += 2000;
    // Američki redosled (mesec/dan) prihvata se samo kad je nedvosmislen, npr. "11/26/2026"
    if (month > 12 && day <= 12) [day, month] = [month, day];
    rest = match[4];
  } else {
    match = YMD.exec(text);
    if (!match) return null;
    year = parseInt(match[1], 10);
    month = parseInt(match[2], 10);
    day = parseInt(match[3], 10);
    rest = match[4];
  }

  const date = toYmd(year, month, day);
  if (!date) return null;

  const timeText = (rest || '').trim();
  if (!timeText) return { date, time: DEFAULT_TIME };
  const time = parseTime(timeText);
  return time ? { date, time } : null;
};

/**
 * @param {*} value sirova vrednost ćelije iz xlsx (tekst ili broj)
 * @param {{ date1904?: boolean }} [options] da li radna sveska broji dane od 1904.
 * @returns {{ ok: true, date: string, time: string } | { ok: false, reason: 'empty' | 'unreadable' }}
 *   date je 'YYYY-MM-DD', time je 'HH:MM' (09:00 kad vreme nije upisano)
 */
const parseInstallDateTime = (value, { date1904 = false } = {}) => {
  if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
    return { ok: false, reason: 'empty' };
  }
  const parsed = typeof value === 'number'
    ? fromExcelSerial(value, date1904)
    : fromText(String(value), date1904);
  return parsed ? { ok: true, ...parsed } : { ok: false, reason: 'unreadable' };
};

module.exports = { parseInstallDateTime, DEFAULT_TIME };
