/*
 * Prueba end-to-end: carga la extension real en Chromium, sirve un WhatsApp
 * Web simulado en https://web.whatsapp.com/ (interceptando la red), maneja el
 * panel lateral como lo haria una persona y valida los ZIP descargados.
 *
 * Uso: node tests/e2e.mjs   (SCREENSHOTS=dir para guardar capturas del panel)
 */
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const here = path.dirname(fileURLToPath(import.meta.url));
// EXT_DIR permite probar una copia empaquetada (por ejemplo, el ZIP de dist/ descomprimido).
const extDir = path.resolve(process.env.EXT_DIR || path.join(here, '..', 'extension'));
const mockHtml = readFileSync(path.join(here, 'mock-wa.html'), 'utf8');
const shotsDir = process.env.SCREENSHOTS || '';
if (shotsDir) mkdirSync(shotsDir, { recursive: true });

// ID de una extension desempaquetada: SHA-256 de la ruta, primeros 32 hex mapeados a a-p.
function extensionId(dir) {
  const hex = createHash('sha256').update(dir).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

function readZip(buf) {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  assert.ok(eocd >= 0, 'EOCD no encontrado');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const lnlen = buf.readUInt16LE(off + 26);
    const lxlen = buf.readUInt16LE(off + 28);
    const data = buf.subarray(off + 30 + lnlen + lxlen, off + 30 + lnlen + lxlen + csize);
    const raw = method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data);
    assert.equal(raw.length, usize, `tamano de ${name}`);
    assert.equal(zlib.crc32(raw), crc, `CRC de ${name}`);
    files[name] = raw.toString('utf8');
    p += 46 + nlen + xlen + clen;
  }
  return files;
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r') { /* ignorar */ }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const shot = async (page, name) => {
  if (shotsDir) await page.screenshot({ path: path.join(shotsDir, `${name}.png`) });
};

async function openPanel(context, extId) {
  const panel = await context.newPage();
  await panel.setViewportSize({ width: 380, height: 760 });
  await panel.goto(`chrome-extension://${extId}/src/panel/panel.html`);
  await panel.waitForSelector('#view-select:not([hidden]) .row');
  return panel;
}

async function openSheet(panel) {
  await panel.click('#open-options');
  await panel.waitForSelector('.sheet-backdrop.open');
  await panel.waitForTimeout(400); // animacion de la hoja
}

async function closeSheet(panel) {
  await panel.click('#sheet-done');
  await panel.waitForSelector('#sheet', { state: 'hidden' });
}

async function exportFromPanel(panel, waPage) {
  const dl = waPage.waitForEvent('download', { timeout: 120000 });
  const t0 = Date.now();
  await panel.click('#primary');
  const download = await dl;
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'wa-dl-')), download.suggestedFilename());
  await download.saveAs(file);
  await panel.waitForSelector('#view-done:not([hidden])', { timeout: 30000 });
  return { name: download.suggestedFilename(), files: readZip(readFileSync(file)), file, ms: Date.now() - t0 };
}

const userDataDir = mkdtempSync(path.join(tmpdir(), 'wa-profile-'));
const context = await chromium.launchPersistentContext(userDataDir, {
  channel: 'chromium',
  headless: true,
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
});

let failed = false;
try {
  // Monitoreo de red: cualquier solicitud que no sea la carga de la pagina simulada
  // o un recurso local de la extension cuenta como fuga.
  const leaks = [];
  context.on('request', (r) => {
    const u = r.url();
    if (u.startsWith('chrome-extension://') || u.startsWith('blob:') || u.startsWith('data:')) return;
    if (u.startsWith('https://web.whatsapp.com/') && r.resourceType() === 'document') return;
    leaks.push(`${r.resourceType()} ${u}`);
  });
  await context.route(/^(?!https:\/\/web\.whatsapp\.com\/)https?:/, (route) => {
    leaks.push(`bloqueada ${route.request().url()}`);
    route.abort();
  });
  await context.route('https://web.whatsapp.com/**', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: mockHtml })
  );
  const wa = await context.newPage();
  await wa.goto('https://web.whatsapp.com/');
  await wa.waitForFunction(() => !!window.__WAExport, null, { timeout: 15000 });
  const extId = extensionId(extDir);

  // Fechas locales para los filtros y formatos esperados.
  const ymd = (daysAgo) => {
    const d = new Date(Date.now() - daysAgo * 864e5);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const p2 = (n) => String(n).padStart(2, '0');
  const mdy = (ts) => { const d = new Date(ts * 1000); return `${p2(d.getMonth() + 1)}/${p2(d.getDate())}/${d.getFullYear()}`; };
  const dmy = (ts) => { const d = new Date(ts * 1000); return `${p2(d.getDate())}/${p2(d.getMonth() + 1)}/${d.getFullYear()}`; };

  // ---------- Panel en ingles por defecto ----------
  let panel = await openPanel(context, extId);
  assert.equal(await panel.locator('.row').count(), 4, 'excluye status@broadcast');
  assert.match(await panel.textContent('#conn-text'), /Connected: \+5215500000000/);
  assert.equal(await panel.inputValue('#lang'), 'en', 'ingles por defecto');
  assert.equal(await panel.textContent('#primary'), 'Export 4 chats');
  assert.equal(await panel.textContent('#sel-count'), '4 chats', 'nada seleccionado al inicio');
  assert.equal(await panel.locator('.row input:checked').count(), 0);
  assert.equal(await panel.textContent('#select-all'), 'Select all');
  assert.equal(await panel.locator('input[name="fmt"][value="json"]').isChecked(), true, 'JSON por defecto');
  assert.equal(await panel.locator('input[name="fmt"][value="txt"]').isChecked(), false);
  assert.equal(await panel.locator('input[name="fmt"][value="csv"]').isChecked(), false);
  assert.equal(await panel.inputValue('#period'), 'all');
  assert.ok(await panel.evaluate(() => document.querySelector('#period option[value="new"]').disabled), '"Only new" sin exportacion previa');
  assert.equal((await panel.textContent('#open-advanced')).trim(), 'Advanced settings');

  // Tooltips: al pasar el mouse y al hacer clic, sin activar el control de la fila.
  await panel.hover('.cell:has(#activity) .info');
  await panel.waitForSelector('#tooltip:not([hidden])');
  assert.match(await panel.textContent('#tooltip'), /last message sent or received in each conversation/);
  await shot(panel, '7-tooltip');
  await panel.mouse.move(5, 5);
  await panel.waitForSelector('#tooltip', { state: 'hidden' });
  await panel.click('.cell:has(#includeGroups) .info');
  await panel.waitForSelector('#tooltip:not([hidden])');
  assert.equal(await panel.locator('#includeGroups').isChecked(), true, 'el clic en (i) no cambia el interruptor');
  await panel.keyboard.press('Escape');
  await panel.waitForSelector('#tooltip', { state: 'hidden' });
  await panel.click('.cell:has(#includeGroups) .cell-title > span'); // clic en el texto de la fila
  assert.equal(await panel.locator('#includeGroups').isChecked(), false, 'el texto de la fila cambia el interruptor');
  assert.ok(await panel.locator('#tooltip').isHidden(), 'y no abre el tooltip');
  await panel.click('.cell:has(#includeGroups) .cell-title > span');
  assert.equal(await panel.locator('#includeGroups').isChecked(), true);
  assert.equal(await panel.locator('.info').count(), 13, 'tooltips en cada opcion');

  await panel.click('#scope label:has(input[value="group"])');
  assert.equal(await panel.locator('.row').count(), 1);
  await panel.click('#scope label:has(input[value="archived"])');
  assert.equal(await panel.locator('.row').count(), 1);
  await panel.click('#scope label:has(input[value="all"])');
  await panel.fill('#search', 'banco');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 1);
  await panel.fill('#search', '');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 4);

  await panel.click('label.capsule:has(input[value="txt"])');
  await panel.click('label.capsule:has(input[value="csv"])');
  await shot(panel, '1-seleccion');
  await openSheet(panel);
  await panel.click('#speed label:has(input[value="fast"])');
  await shot(panel, '2-opciones');
  await closeSheet(panel);

  // ---------- Exportacion completa en ingles (4 chats en paralelo) ----------
  const r1 = await exportFromPanel(panel, wa);
  const f = r1.files;
  console.log(`ZIP 1: ${r1.file} (${r1.ms} ms)`, Object.keys(f));
  assert.match(r1.name, /^whatsapp-export-\d{8}-\d{4}\.zip$/);
  assert.equal(await panel.textContent('#d-title'), 'Export ready');
  assert.equal(await panel.textContent('#d-msgs'), '20,240');
  assert.equal(await panel.textContent('#d-chats'), '4');
  assert.match(await panel.textContent('#next-step'), /Upload the \.txt files.*all_messages\.csv/);
  await shot(panel, '3-resultado');

  const index = JSON.parse(f['index.json']);
  assert.equal(index.chat_count, 4);
  assert.equal(index.complete, true);
  assert.equal(index.account, '5215500000000@c.us');
  assert.equal(index.options.concurrency, 4);
  assert.equal(index.options.lang, 'en');
  assert.deepEqual(index.chats.map((c) => c.name), ['Ana López', 'Banco, S.A. "Atención"', 'Equipo Ventas', 'Historial grande'], 'orden por actividad');
  const byName = Object.fromEntries(index.chats.map((c) => [c.name, c]));
  assert.equal(byName['Ana López'].message_count, 230, 'historial completo de Ana');
  assert.equal(byName['Equipo Ventas'].message_count, 8, 'grupo sin gp2 ni revoked');
  assert.equal(byName['Banco, S.A. "Atención"'].message_count, 2);
  assert.equal(byName['Banco, S.A. "Atención"'].archived, true);
  assert.equal(byName['Historial grande'].message_count, 20000, 'historial grande completo');

  const anaJson = JSON.parse(f[byName['Ana López'].files.json]);
  assert.ok(anaJson.messages.every((m, i, a) => i === 0 || a[i - 1].timestamp <= m.timestamp), 'orden cronologico');
  assert.equal(anaJson.messages[0].text, 'Mensaje 0 con Ana');
  assert.equal(anaJson.messages[0].sender_name, 'Me', 'nombre por defecto en ingles');
  assert.equal(anaJson.messages[1].sender_name, 'Ana López');
  assert.match(anaJson.messages[0].id, /^true_5215511111111@c\.us_MSG\d+$/, 'ids con $1 normalizados');
  assert.match(anaJson.messages[0].datetime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/, 'JSON mantiene ISO 8601');
  const bigJson = JSON.parse(f[byName['Historial grande'].files.json]);
  assert.equal(new Set(bigJson.messages.map((m) => m.id)).size, 20000, 'sin duplicados');

  const grpJson = JSON.parse(f[byName['Equipo Ventas'].files.json]);
  const gm = grpJson.messages;
  assert.equal(grpJson.chat.kind, 'group');
  assert.equal(grpJson.chat.participants.length, 4);
  assert.ok(!f[byName['Equipo Ventas'].files.json].includes('AAAAAAAAAA'), 'no exporta miniaturas base64');
  const img = gm.find((m) => m.type === 'image');
  assert.equal(img.text, 'Foto del pizarron');
  assert.equal(img.sender_name, 'Pedrito', 'usa notifyName si no hay contacto');
  assert.deepEqual(img.media, { mimetype: 'image/jpeg', size: 12345 });
  const loc = gm.find((m) => m.type === 'location');
  assert.deepEqual(loc.location, { lat: 19.43, lng: -99.13 });
  assert.equal(loc.sender_name, '99887766554433', 'LID sin contacto');
  const reply = gm.find((m) => m.quoted_id);
  assert.equal(reply.quoted_sender, 'Lucía');
  assert.equal(reply.quoted_text, 'Cuando es la junta?');
  assert.equal(gm.find((m) => m.mentions).mentions[0], 'Carlos Ruiz');
  assert.equal(gm.find((m) => m.type === 'document').forwarded, true);
  assert.equal(gm.find((m) => m.type === 'ptt').media.duration, 12);

  // TXT en ingles: etiquetas, fecha mes/dia/ano y hora con AM/PM
  const grpTxt = f[byName['Equipo Ventas'].files.txt];
  assert.match(grpTxt, /^Chat: Equipo Ventas \(group\)\nParticipants \(4\): Carlos Ruiz, Lucía, \+5215544444444, 99887766554433\n/);
  assert.ok(grpTxt.includes(`Messages: 8, from ${mdy(gm[0].timestamp)} to ${mdy(gm[gm.length - 1].timestamp)}`));
  assert.ok(grpTxt.includes(`\n--- ${mdy(gm[0].timestamp)} ---\n`), 'separador de dia mes/dia/ano');
  assert.match(grpTxt, /\[\d{1,2}:\d{2} (AM|PM)\] Me: \[replying to Lucía: "Cuando es la junta\?"\] El lunes a las 10\n/);
  assert.match(grpTxt, /\] Pedrito: \[image\] Foto del pizarron\n/);
  assert.match(grpTxt, /\] Carlos Ruiz: \[voice note 12s\]\n/);
  assert.match(grpTxt, /\] \+5215544444444: \[forwarded\] \[document: cotizacion\.pdf\]\n/);
  assert.match(grpTxt, /\] 99887766554433: \[location 19\.43,-99\.13\] Oficina CDMX\n/);
  const bankTxt = f[byName['Banco, S.A. "Atención"'].files.txt];
  assert.match(bankTxt, /Banco, S\.A\.: Linea 1\n    Linea 2, con coma y "comillas"\n/, 'multilinea con sangria');
  const txtRatio = f[byName['Historial grande'].files.txt].length / f[byName['Historial grande'].files.json].length;
  console.log(`TXT/JSON tamano: ${(txtRatio * 100).toFixed(0)}%`);
  assert.ok(txtRatio < 0.6, 'TXT mucho mas compacto que JSON');

  // CSV y ayuda en ingles
  const all = parseCsv(f['all_messages.csv'].replace(/^﻿/, ''));
  assert.equal(all[0][0], 'chat_id');
  assert.equal(all.length - 1, 20240, 'CSV combinado');
  const bankRows = parseCsv(f[byName['Banco, S.A. "Atención"'].files.csv].replace(/^﻿/, ''));
  assert.equal(bankRows.length, 3);
  assert.equal(bankRows[1][1], 'Banco, S.A. "Atención"');
  assert.equal(bankRows[1][10], 'Linea 1\nLinea 2, con coma y "comillas"');
  assert.equal(bankRows[2][10], 'Gracias 🙏 ñandú');
  assert.ok(f['README.txt'].includes('all_messages.csv'));

  // Indicador dentro de WhatsApp Web
  const overlayText = await wa.evaluate(() => document.querySelector('#wanalisis-overlay')?.shadowRoot?.textContent || '');
  assert.match(overlayText, /Export ready/);
  await shot(wa, '4-overlay');

  // ---------- Cambio a espanol ----------
  await panel.click('#primary'); // "New export"
  await panel.waitForSelector('#view-select:not([hidden])');
  await panel.selectOption('#lang', 'es');
  assert.equal(await panel.textContent('#primary'), 'Exportar 4 chats');
  assert.equal(await panel.textContent('#sel-count'), '4 chats');
  assert.equal((await panel.textContent('#open-advanced')).trim(), 'Configuración avanzada');
  assert.equal(await panel.evaluate(() => document.querySelector('#activity option[value="date"]').textContent), 'Fecha específica');
  await panel.hover('.cell:has(#activity) .info');
  await panel.waitForSelector('#tooltip:not([hidden])');
  assert.match(await panel.textContent('#tooltip'), /último mensaje enviado o recibido en cada conversación/);
  await panel.mouse.move(5, 5);

  // ---------- Incremental (firma antigua de loadEarlierMsgs) ----------
  const callsBefore = await wa.evaluate(() => {
    window.__legacySig = true;
    window.__mock.addNewAnaMessage();
    return window.__loadCalls;
  });
  // Simula chats sin registro en la ultima exportacion (p. ej. exportada con filtros):
  // antes quedaban con corte 0 y se descargaba su historial completo.
  await panel.evaluate(async () => {
    const key = 'wa-export-last-run';
    const r = (await chrome.storage.local.get(key))[key];
    delete r.chats['5215566666666@c.us']; // Historial grande (20 000 mensajes)
    delete r.chats['5215555555555@c.us']; // Banco
    await chrome.storage.local.set({ [key]: r });
  });
  await panel.click('#refresh');
  await panel.waitForFunction(() => document.querySelectorAll('.row .new-dot').length === 1);
  assert.ok(!(await panel.evaluate(() => document.querySelector('#period option[value="new"]').disabled)), '"Solo lo nuevo" habilitado');
  await panel.selectOption('#period', 'new');
  assert.match(await panel.textContent('#period-note'), /^Solo mensajes posteriores a tu última exportación \(\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}\)\.$/);
  await panel.click('label.capsule:has(input[value="csv"])');
  const r2 = await exportFromPanel(panel, wa);
  const idx2 = JSON.parse(r2.files['index.json']);
  console.log('ZIP 2:', Object.keys(r2.files));
  assert.equal(idx2.message_count, 1, 'solo el mensaje nuevo, aunque haya chats sin registro previo');
  assert.ok(idx2.chats.every((c) => c.messages_since), 'cada chat registra desde cuando exporta');
  assert.equal(idx2.chats.filter((c) => c.skipped).length, 3, 'chats sin cambios se saltan');
  assert.equal(await wa.evaluate(() => window.__loadCalls), callsBefore, 'no pide historial de mas');
  assert.ok(!('todos_los_mensajes.csv' in r2.files) && !('all_messages.csv' in r2.files), 'sin CSV');
  assert.ok('LEEME.txt' in r2.files, 'ayuda en espanol');
  const anaEntry = idx2.chats.find((c) => c.message_count === 1);
  const ana2 = JSON.parse(r2.files[anaEntry.files.json]);
  assert.equal(ana2.messages[0].text, 'Mensaje nuevo despues de exportar');
  const ana2Txt = r2.files[anaEntry.files.txt];
  const ts2 = ana2.messages[0].timestamp;
  assert.ok(ana2Txt.includes(`Mensajes: 1, del ${dmy(ts2)} al ${dmy(ts2)}`), 'fecha dia/mes/ano en espanol');
  assert.ok(ana2Txt.includes(`\n--- ${dmy(ts2)} ---\n`));
  assert.match(ana2Txt, /\n\[\d{2}:\d{2}\] Ana López: Mensaje nuevo despues de exportar\n/, 'hora de 24 h');
  assert.match(await panel.textContent('#next-step'), /Sube los archivos \.txt/);

  // ---------- Seleccion manual y limite por chat ----------
  await panel.click('#primary');
  await panel.waitForSelector('#view-select:not([hidden])');
  await panel.selectOption('#period', 'all');
  await openSheet(panel);
  await panel.fill('#maxPerChat', '100');
  await closeSheet(panel);
  assert.equal(await panel.textContent('#select-all'), 'Seleccionar todo');
  await panel.fill('#search', 'ana');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 1);
  assert.equal(await panel.textContent('#primary'), 'Exportar 1 chat', 'sin seleccion exporta lo visible');
  await panel.click('.row');
  assert.equal(await panel.textContent('#primary'), 'Exportar 1 chat seleccionado');
  assert.equal(await panel.textContent('#sel-count'), '1 seleccionado');
  await panel.fill('#search', '');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 4);
  assert.equal(await panel.textContent('#primary'), 'Exportar 1 chat seleccionado', 'la seleccion se mantiene al limpiar la busqueda');
  const r3 = await exportFromPanel(panel, wa);
  const idx3 = JSON.parse(r3.files['index.json']);
  assert.equal(idx3.chat_count, 1);
  assert.equal(idx3.chats[0].name, 'Ana López');
  assert.equal(idx3.chats[0].message_count, 100);

  // ---------- Caso reportado: seleccionar un solo grupo ----------
  await panel.click('#primary');
  await panel.waitForSelector('#view-select:not([hidden])');
  assert.equal(await panel.textContent('#select-all'), 'Quitar selección');
  await panel.click('#select-all');
  assert.equal(await panel.textContent('#primary'), 'Exportar 4 chats');
  await panel.click('#scope label:has(input[value="group"])');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 1);
  await panel.click('.row'); // selecciona el grupo
  await panel.click('#scope label:has(input[value="all"])');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 4);
  assert.equal(await panel.locator('.row input:checked').count(), 1, 'solo el grupo queda marcado');
  assert.equal(await panel.textContent('#primary'), 'Exportar 1 chat seleccionado');
  const rGrp = await exportFromPanel(panel, wa);
  const idxGrp = JSON.parse(rGrp.files['index.json']);
  assert.deepEqual(idxGrp.chats.map((c) => c.name), ['Equipo Ventas'], 'exporta solo el grupo elegido');

  // Sin seleccion, la pestana "Personas" exporta solo los chats visibles.
  await panel.click('#primary');
  await panel.waitForSelector('#view-select:not([hidden])');
  await panel.click('#select-all'); // quitar seleccion
  await panel.click('#scope label:has(input[value="individual"])');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 3);
  assert.equal(await panel.textContent('#primary'), 'Exportar 3 chats');
  const rInd = await exportFromPanel(panel, wa);
  const idxInd = JSON.parse(rInd.files['index.json']);
  assert.deepEqual(idxInd.chats.map((c) => c.kind), ['individual', 'individual', 'individual'], 'sin grupos');
  await panel.click('#primary');
  await panel.waitForSelector('#view-select:not([hidden])');
  await panel.click('#scope label:has(input[value="all"])');

  // Si los filtros ocultan todo lo seleccionado, no exporta otra cosa.
  await panel.fill('#search', 'grande');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 1);
  await panel.click('.row'); // Historial grande (ultimo mensaje hace ~1 ano)
  await panel.fill('#search', '');
  await panel.selectOption('#activity', '30');
  assert.equal(await panel.textContent('#primary'), 'Los chats seleccionados no cumplen los filtros');
  assert.ok(await panel.locator('#primary').isDisabled());
  await panel.selectOption('#activity', '0');
  await panel.click('#select-all'); // quitar seleccion

  // ---------- Filtros: incluir grupos y fecha del ultimo mensaje ----------
  await panel.fill('#search', '');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 4);
  await openSheet(panel);
  await panel.fill('#maxPerChat', '');
  await closeSheet(panel);
  assert.equal(await panel.textContent('#primary'), 'Exportar 4 chats');

  await panel.selectOption('#activity', '1'); // ultimo dia
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 2);
  assert.equal(await panel.textContent('#primary'), 'Exportar 2 chats');
  assert.equal(await panel.textContent('#sel-count'), '2 chats');
  assert.match(await panel.textContent('#period-note'), /^Solo se exportarán los mensajes desde el \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}\.$/);

  // "Ultimo dia" exporta solo los mensajes de las ultimas 24 horas, sin pedir historial antiguo.
  const dayCheck = await wa.evaluate(() => {
    window.__mock.resetHistory();
    const since = Date.now() / 1000 - 86400;
    return { calls: window.__loadCalls, ana: window.__mock.countSince('5215511111111@c.us', since), bank: window.__mock.countSince('5215555555555@c.us', since) };
  });
  const rDay = await exportFromPanel(panel, wa);
  const idxDay = JSON.parse(rDay.files['index.json']);
  const dayBy = Object.fromEntries(idxDay.chats.map((c) => [c.name, c]));
  assert.ok(dayCheck.ana > 0 && dayCheck.ana < 231, 'el simulador tiene mensajes dentro y fuera del rango');
  assert.equal(dayBy['Ana López'].message_count, dayCheck.ana, 'solo los mensajes de Ana del ultimo dia');
  assert.equal(dayBy['Banco, S.A. "Atención"'].message_count, dayCheck.bank);
  const anaDay = JSON.parse(rDay.files[dayBy['Ana López'].files.json]);
  assert.ok(anaDay.messages.every((m) => m.timestamp >= Date.now() / 1000 - 86400 - 120), 'ningun mensaje fuera del rango');
  assert.equal(await wa.evaluate(() => window.__loadCalls), dayCheck.calls, 'no pide historial antiguo');
  await panel.click('#primary');
  await panel.waitForSelector('#view-select:not([hidden])');
  await panel.selectOption('#activity', '7'); // ultima semana
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 2);
  await panel.selectOption('#activity', '90'); // 3 meses
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 3);

  // Fecha especifica con selector de fecha
  await panel.selectOption('#activity', 'date');
  assert.ok(await panel.locator('#activity-date-cell').isVisible(), 'muestra el selector de fecha');
  assert.equal(await panel.textContent('#primary'), 'Elige la fecha del último mensaje');
  assert.ok(await panel.locator('#primary').isDisabled());
  assert.equal(await panel.textContent('.date-text[data-for="activitySince"]'), 'Elegir fecha');
  await panel.fill('#activitySince', ymd(2));
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 2);
  await panel.fill('#activitySince', ymd(15));
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 3);
  const d15 = new Date(`${ymd(15)}T00:00:00`).getTime() / 1000;
  assert.equal(await panel.textContent('.date-text[data-for="activitySince"]'), dmy(d15), 'fecha dia/mes/ano en espanol');
  await panel.selectOption('#lang', 'en');
  assert.equal(await panel.textContent('.date-text[data-for="activitySince"]'), mdy(d15), 'fecha mes/dia/ano en ingles');
  await panel.selectOption('#lang', 'es');
  await shot(panel, '8-fecha-especifica');
  assert.equal(await panel.textContent('#primary'), 'Exportar 3 chats');

  await panel.selectOption('#activity', '30'); // ultimo mes
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 3);
  assert.ok(await panel.locator('#activity-date-cell').isHidden());
  await panel.click('label.cell:has(#includeGroups)'); // sin grupos
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 2);
  assert.ok(await panel.locator('#scope [data-kind="group"]').isHidden(), 'oculta el filtro de grupos');
  assert.equal(await panel.textContent('#primary'), 'Exportar 2 chats');
  await panel.waitForTimeout(300); // deja terminar la animacion del interruptor
  await shot(panel, '6-filtros');

  const r4 = await exportFromPanel(panel, wa);
  const idx4 = JSON.parse(r4.files['index.json']);
  assert.deepEqual(idx4.chats.map((c) => c.name).sort(), ['Ana López', 'Banco, S.A. "Atención"']);
  assert.equal(idx4.options.includeGroups, false);
  assert.equal(idx4.options.activityDays, 30);

  // El exportador tambien aplica los filtros aunque reciba ids de grupos o chats antiguos.
  const directRun = async (opts) => {
    const dlDirect = wa.waitForEvent('download');
    await wa.evaluate((o) => {
      const ids = window.__WAExport.listChats().chats.map((c) => c.id);
      window.__WAExport.start({ chatIds: ids, formats: ['json'], concurrency: 4, delayMs: 0, ...o });
    }, opts);
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'wa-dl-')), 'direct.zip');
    await (await dlDirect).saveAs(file);
    await wa.waitForFunction(() => window.__WAExport.getState().status === 'done');
    return JSON.parse(readZip(readFileSync(file))['index.json']).chats.map((c) => c.name).sort();
  };
  assert.deepEqual(await directRun({ includeGroups: false, activityDays: 30 }), ['Ana López', 'Banco, S.A. "Atención"']);
  assert.deepEqual(await directRun({ includeGroups: true, activitySince: ymd(15) }), ['Ana López', 'Banco, S.A. "Atención"', 'Equipo Ventas']);

  // CSV protegido contra inyeccion de formulas (Excel / Google Sheets).
  const csvLine = await wa.evaluate(() =>
    window.__WAExport._internals.messageCsvRow(
      { id: 'x@c.us', name: '=CMD()', kind: 'individual' },
      { id: 'm1', datetime: '', timestamp: 1, sender_name: '+1 555', sender_id: 'x', from_me: false, type: 'chat', text: '=HYPERLINK("https://evil.example","Ver")', quoted_text: '-2+3' }
    )
  );
  const csvCells = parseCsv(csvLine)[0];
  assert.equal(csvCells[1], "'=CMD()");
  assert.equal(csvCells[6], "'+1 555");
  assert.equal(csvCells[10], '\'=HYPERLINK("https://evil.example","Ver")');
  assert.equal(csvCells[12], "'-2+3");

  // Un chat que falla al escribirse no detiene a los demas ni deja trabajo en segundo plano.
  await wa.evaluate(() => {
    const orig = JSON.stringify;
    window.__origStringify = orig;
    JSON.stringify = function (v, ...rest) {
      if (v && v.chat && v.chat.name === 'Equipo Ventas') throw new RangeError('Invalid string length');
      return orig.call(this, v, ...rest);
    };
  });
  const dlFail = wa.waitForEvent('download');
  await wa.evaluate(() => {
    const ids = window.__WAExport.listChats().chats.map((c) => c.id);
    window.__WAExport.start({ chatIds: ids, formats: ['json'], concurrency: 4, delayMs: 0 });
  });
  const failFile = path.join(mkdtempSync(path.join(tmpdir(), 'wa-dl-')), 'fail.zip');
  await (await dlFail).saveAs(failFile);
  await wa.waitForFunction(() => window.__WAExport.getState().status !== 'running');
  await wa.evaluate(() => { JSON.stringify = window.__origStringify; });
  const failIdx = JSON.parse(readZip(readFileSync(failFile))['index.json']);
  const failBy = Object.fromEntries(failIdx.chats.map((c) => [c.name, c]));
  assert.equal(failIdx.complete, true, 'la exportacion termina');
  assert.match(failBy['Equipo Ventas'].error, /Invalid string length/, 'el chat que fallo queda marcado');
  assert.ok(failBy['Ana López'].files.json && failBy['Historial grande'].files.json, 'los demas chats se exportan');
  assert.equal(await wa.evaluate(() => window.__WAExport.getState().status), 'done');

  // "Descargar de nuevo" en el indicador vuelve a guardar el ultimo ZIP con un clic real.
  const dlAgain = wa.waitForEvent('download');
  await wa.evaluate(() => {
    const btn = [...document.querySelector('#wanalisis-overlay').shadowRoot.querySelectorAll('button')].find((b) => /Download again|Descargar de nuevo/.test(b.textContent));
    btn.click();
  });
  assert.match((await dlAgain).suggestedFilename(), /^whatsapp-export-\d{8}-\d{4}\.zip$/);

  // Sin chats en el rango: boton deshabilitado con explicacion.
  await panel.click('#primary');
  await panel.waitForSelector('#view-select:not([hidden])');
  await panel.click('label.cell:has(#includeGroups)'); // con grupos
  await panel.selectOption('#activity', '1');
  await wa.evaluate(() => window.__mock.ageAll(3 * 86400));
  await panel.click('#refresh');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 0);
  assert.equal(await panel.textContent('#primary'), 'Ningún chat cumple los filtros');
  assert.ok(await panel.locator('#primary').isDisabled());
  assert.match(await panel.textContent('#list-empty'), /Ningún chat cumple los filtros/);
  await wa.evaluate(() => window.__mock.ageAll(-3 * 86400));
  await panel.selectOption('#activity', '0');
  await panel.click('#refresh');
  await panel.waitForFunction(() => document.querySelectorAll('.row').length === 4);

  // ---------- Cancelacion: descarga parcial ----------
  assert.equal(await panel.textContent('#primary'), 'Exportar 4 chats');
  await openSheet(panel);
  await panel.click('#speed label:has(input[value="careful"])');
  await closeSheet(panel);
  await wa.evaluate(() => window.__mock.resetHistory());
  const dl = wa.waitForEvent('download');
  await panel.click('#primary');
  await panel.waitForSelector('#p-active li');
  await panel.waitForFunction(() => document.querySelector('#p-msgs').textContent !== '0');
  await panel.waitForTimeout(500); // deja terminar la animacion del anillo
  await shot(panel, '5-progreso');
  await panel.click('#secondary');
  const partial = await dl;
  assert.match(partial.suggestedFilename(), /-parcial\.zip$/);
  await panel.waitForSelector('#view-done:not([hidden])');
  assert.equal(await panel.textContent('#d-title'), 'Exportación cancelada');

  // ---------- Destino carpeta: archivos descomprimidos que se actualizan ----------
  // El selector de carpetas del sistema no se puede manejar en la prueba: se sustituye por una
  // carpeta privada del navegador (OPFS), que usa la misma API de archivos.
  const readFolder = () =>
    panel.evaluate(async () => {
      const out = {};
      const walk = async (dir, prefix) => {
        for await (const [name, h] of dir.entries()) {
          if (h.kind === 'directory') await walk(h, `${prefix}${name}/`);
          else out[`${prefix}${name}`] = await (await h.getFile()).text();
        }
      };
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('Proyectos Claude');
      await walk(await root.getDirectoryHandle('WhatsApp'), '');
      return out;
    });
  let folderDownloads = 0;
  wa.on('download', () => folderDownloads++);
  await panel.click('#primary'); // Nueva exportacion
  await panel.waitForSelector('#view-select:not([hidden])');
  await panel.evaluate(() => {
    window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('Proyectos Claude', { create: true });
  });
  await panel.selectOption('#dest', 'folder');
  assert.equal(await panel.textContent('#primary'), 'Elige una carpeta');
  assert.equal(await panel.textContent('#choose-folder'), 'Elegir carpeta');
  await panel.click('#choose-folder');
  await panel.waitForFunction(() => document.querySelector('#choose-folder').textContent === 'Proyectos Claude');
  assert.match(await panel.textContent('#folder-note'), /Proyectos Claude\/WhatsApp/);
  await panel.selectOption('#period', 'all');
  await panel.click('label.capsule:has(input[value="csv"])'); // CSV activado
  await openSheet(panel);
  await panel.click('#speed label:has(input[value="fast"])');
  await closeSheet(panel);
  assert.equal(await panel.textContent('#primary'), 'Exportar 4 chats');
  await shot(panel, '9-carpeta');
  await panel.click('#primary');
  await panel.waitForSelector('#view-done:not([hidden])', { timeout: 120000 });
  assert.equal(await panel.textContent('#d-title'), 'Exportación lista');
  assert.equal(await panel.textContent('#d-sub'), 'Los archivos se actualizaron en la carpeta.');
  assert.equal(await panel.textContent('#d-file'), 'Proyectos Claude/WhatsApp');
  assert.match(await panel.textContent('#next-step'), /Proyectos Claude\/WhatsApp/);
  await shot(panel, '10-carpeta-lista');
  const fs1 = await readFolder();
  console.log('Carpeta:', Object.keys(fs1).sort());
  const idxF1 = JSON.parse(fs1['index.json']);
  assert.equal(idxF1.chat_count, 4);
  const anaF1 = idxF1.chats.find((c) => c.name === 'Ana López');
  const anaJson1 = JSON.parse(fs1[anaF1.files.json]);
  assert.ok(anaJson1.messages.length > 200, 'historial completo de Ana en la carpeta');
  assert.ok(fs1[anaF1.files.txt] && fs1[anaF1.files.csv], 'TXT y CSV junto al JSON');
  assert.equal(anaF1.files.json, 'json/Ana Lopez__5215511111111.json', 'nombre de archivo sin acentos');
  assert.equal(anaJson1.chat.name, 'Ana López', 'el nombre real queda dentro del archivo');
  const allF1 = parseCsv(fs1['todos_los_mensajes.csv'].replace(/^﻿/, ''));
  assert.equal(allF1.length - 1, idxF1.message_count, 'CSV combinado con todos los mensajes');
  assert.ok('LEEME.txt' in fs1);
  assert.equal(folderDownloads, 0, 'sin descargas: todo va a la carpeta');

  // Segunda exportacion con "Solo lo nuevo": agrega el mensaje sin perder el historial.
  await wa.evaluate(() => window.__mock.addNewAnaMessage());
  await panel.click('#primary'); // Nueva exportacion
  await panel.waitForSelector('#view-select:not([hidden])');
  await panel.selectOption('#period', 'new');
  await panel.click('#primary');
  await panel.waitForSelector('#view-done:not([hidden])', { timeout: 120000 });
  assert.equal(await panel.textContent('#d-size'), '1 chat actualizado, 1 mensaje nuevo');
  const fs2 = await readFolder();
  const idxF2 = JSON.parse(fs2['index.json']);
  assert.equal(idxF2.chat_count, 4, 'el indice conserva los chats anteriores');
  const anaJson2 = JSON.parse(fs2[anaF1.files.json]);
  assert.equal(anaJson2.messages.length, anaJson1.messages.length + 1, 'se agrega, no se reemplaza');
  assert.equal(new Set(anaJson2.messages.map((m) => m.id)).size, anaJson2.messages.length, 'sin duplicados');
  assert.equal(parseCsv(fs2['todos_los_mensajes.csv'].replace(/^﻿/, '')).length - 1, idxF1.message_count + 1);
  assert.equal(folderDownloads, 0);

  // Volver a ZIP y a las opciones que espera el resto de la prueba.
  await panel.click('#primary');
  await panel.waitForSelector('#view-select:not([hidden])');
  await panel.selectOption('#dest', 'zip');
  await panel.click('label.capsule:has(input[value="csv"])');
  await openSheet(panel);
  await panel.click('#speed label:has(input[value="careful"])');
  await closeSheet(panel);
  await panel.selectOption('#period', 'all');
  const dlBack = wa.waitForEvent('download');
  await panel.click('#primary');
  await dlBack;
  await panel.waitForSelector('#view-done:not([hidden])');

  // ---------- Sin rastros en el almacenamiento de WhatsApp Web ----------
  assert.deepEqual(await wa.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('wa-export'))), []);
  await wa.evaluate(() => localStorage.setItem('wa-export:last-run', JSON.stringify({ '5215599999999@c.us': 123 })));

  // ---------- Las opciones se recuerdan; el registro antiguo se migra ----------
  await panel.click('#primary'); // Nueva exportacion
  await panel.waitForSelector('#view-select:not([hidden])');
  await panel.selectOption('#period', 'new');
  assert.match(await panel.textContent('#d-hint'), /Descargar de nuevo/);
  await panel.close();
  panel = await openPanel(context, extId);
  assert.equal(await panel.inputValue('#lang'), 'es', 'recuerda el idioma');
  assert.equal(await panel.inputValue('#period'), 'new', 'recuerda "Solo lo nuevo" al reabrir');
  assert.equal(await panel.textContent('#primary'), 'Exportar 4 chats');
  assert.equal(await panel.locator('input[name="fmt"][value="csv"]').isChecked(), false);
  assert.equal(await panel.locator('input[name="fmt"][value="txt"]').isChecked(), true);
  assert.equal(await panel.locator('input[name="speed"][value="careful"]').isChecked(), true);
  assert.equal(await panel.locator('#includeGroups').isChecked(), true);
  assert.equal(await panel.inputValue('#activity'), '0');
  await panel.waitForFunction(async () => {
    const r = (await chrome.storage.local.get('wa-export-last-run'))['wa-export-last-run'];
    return r && r.chats['5215599999999@c.us'] === 123 && r.chats['5215511111111@c.us'] > 0;
  });
  assert.equal(await wa.evaluate(() => localStorage.getItem('wa-export:last-run')), null, 'registro antiguo borrado');
  await panel.close();

  // ---------- Ninguna conexion de red durante todo el flujo ----------
  assert.deepEqual(leaks, [], 'sin solicitudes de red fuera del navegador');

  console.log('OK: todas las pruebas pasaron');
} catch (e) {
  failed = true;
  console.error(e);
} finally {
  await context.close();
}
process.exit(failed ? 1 : 0);
