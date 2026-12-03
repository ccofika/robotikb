// Koordinator u Android aplikaciji (emulator, Maestro): prijavljuje se istim nalogom kao na sajtu i radi smenu
// kao radnik. Aplikacija nije menjana: server joj koordinatora predstavlja kao radnika (routes/auth.js).
const { test, expect } = require('@playwright/test');
const { runFlow } = require('../helpers/maestro');
const S = require('../helpers/scenarios');
const db = require('../helpers/db');
const { PASSWORD } = require('../helpers/env');

const COORD = 'E2E Koordinator';
// Maestro na Windows-u ne prenosi slova sa kvačicama kroz -e: zamenjuju se sa "." (regex bilo koji znak)
const rx = (v) => String(v).replace(/[^\x20-\x7e]/g, '.');

test.afterAll(async () => { await db.resetGuard(COORD); });

test('koordinator se prijavljuje u aplikaciju i prijavljuje se na smenu tagom radnog mesta', async () => {
  const base = await S.fresh();
  await db.resetGuard(COORD);
  const coord = (await base.api.get('/workers?role=coordinator')).find((w) => w.name === COORD);
  const sh = await S.plannedSoon({ ...base, guard: coord }, 25);

  // ranije: "Koordinator koristi sajt" i odbijena prijava; sada ekran smene kao kod radnika
  runFlow('guard-login.yaml', { GUARD_NAME: rx(COORD), GUARD_PASSWORD: PASSWORD });
  runFlow('g02-clock-in.yaml');

  const after = await db.shift(sh._id);
  expect(after.status).toBe('active');
  expect(String(after.workerId)).toBe(String(coord._id));
  expect(after.clockIn.source).toBe('simulated');
  // aplikacija je registrovala telefon koordinatora za obaveštenja (alarmi stižu na telefon)
  const w = await db.withDb((d) => d.collection('securityworkers').findOne({ _id: after.workerId }));
  expect(w.role).toBe('coordinator');
  runFlow('g12-logout.yaml');
});
