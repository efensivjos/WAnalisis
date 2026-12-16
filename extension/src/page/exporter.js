/*
 * WAnalisis - exportador masivo de chats de WhatsApp Web.
 *
 * Corre en el "MAIN world" de web.whatsapp.com (mismo contexto JavaScript que
 * la app) para usar los módulos internos de WhatsApp Web. Recorre los chats,
 * carga el historial completo y genera un ZIP con JSON, CSV y/o TXT.
 *
 * Nada sale del navegador: todo se procesa y descarga localmente.
 *
 * Los nombres de módulos internos estan centralizados en MODULES para poder
 * actualizarlos rápido si WhatsApp los cambia.
 */
(() => {
  'use strict';

  if (window.__WAExport) return;
  // Formatos y textos compartidos con el panel (content script anterior en el manifest).
  const F = window.__WAFormat;
  if (!F) return;

  const SRC_EXT = 'wa-export-ext';
  const SRC_PAGE = 'wa-export-page';
  // Clave usada por versiones anteriores en el almacenamiento de WhatsApp Web.
  // Ya no se escribe: el registro vive en chrome.storage.local de la extension.
  const LEGACY_LAST_RUN_KEY = 'wa-export:last-run';

  const MODULES = {
    collections: 'WAWebCollections',
    loadMessages: 'WAWebChatLoadMessages',
    contactGetters: 'WAWebContactGetters',
    widFactory: 'WAWebWidFactory',
    meUser: 'WAWebUserPrefsMeUser',
  };

  const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'ptt', 'document', 'sticker', 'gif', 'ptv']);

  const SYSTEM_TYPES = new Set([
    'e2e_notification', 'notification', 'notification_template', 'gp2',
    'broadcast_notification', 'call_log', 'protocol', 'ciphertext', 'revoked',
    'debug', 'unknown', 'pinned_message', 'keep_in_chat',
  ]);

  const DEFAULT_OPTIONS = {
    formats: ['json', 'csv', 'txt'],
    chatIds: null, // null = todos los que pasen los filtros
    loadFullHistory: true,
    since: null, // 'YYYY-MM-DD'
    onlyNew: false,
    maxPerChat: 0, // 0 = sin límite
    includeIndividuals: true,
    includeGroups: true,
    activityDays: 0, // 0 = cualquier fecha; N = solo chats con ultimo mensaje en los ultimos N dias
    activitySince: null, // 'YYYY-MM-DD': solo chats con ultimo mensaje en esa fecha o despues
    lang: 'en', // 'en' | 'es': idioma de los textos legibles (TXT, ayuda, nombres de archivo)
    destination: 'zip', // 'zip' (descarga) | 'folder' (el panel escribe en la carpeta elegida)
    folderLabel: '', // nombre de la carpeta para mostrar al terminar
    includeArchived: true,
    includeSystem: false,
    nameFilter: '',
    meName: '', // vacio = "Me" en ingles, "Yo" en espanol
    concurrency: 2,
    delayMs: 150,
    loadTimeoutMs: 45000,
    maxStalls: 3,
  };

  // Textos en ingles y espanol: definidos en src/shared/format.js (compartido con el panel).
  const TEXT = F.TEXT;

  let T = TEXT.en; // idioma de la corrida en curso

  // ------------------------------------------------------------------
  // Utilidades
  // ------------------------------------------------------------------

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const encoder = new TextEncoder();

  function withTimeout(promise, ms, label) {
    let t;
    return Promise.race([
      promise,
      new Promise((_, rej) => {
        t = setTimeout(() => {
          const err = new Error(T.timeout(label));
          err.code = 'TIMEOUT';
          rej(err);
        }, ms);
      }),
    ]).finally(() => clearTimeout(t));
  }

  /** Convierte un Wid / MsgKey de WhatsApp (o string) a texto. */
  function wid(x) {
    if (!x) return '';
    if (typeof x === 'string') return x;
    if (typeof x._serialized === 'string') return x._serialized;
    if (typeof x.$1 === 'string') return x.$1;
    if (x.user && x.server) return `${x.user}@${x.server}`;
    if (x.remote && x.id) return `${x.fromMe ? 'true' : 'false'}_${wid(x.remote)}_${x.id}`;
    try {
      const s = String(x);
      return s === '[object Object]' ? '' : s;
    } catch {
      return '';
    }
  }

  const jidUser = (jid) => (jid || '').split('@')[0];
  const jidServer = (jid) => (jid || '').split('@')[1] || '';
  const pad = (n) => String(n).padStart(2, '0');

  /** ISO 8601 en hora local con desfase, p. ej. 2024-05-01T13:04:05-06:00 */
  function isoLocal(unixSeconds) {
    if (!unixSeconds) return '';
    const d = new Date(unixSeconds * 1000);
    const off = -d.getTimezoneOffset();
    const abs = Math.abs(off);
    return (
      `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
      `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
      `${off >= 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
    );
  }

  function slug(name, max = 80) {
    const s = String(name || '')
      .normalize('NFC')
      .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '');
    return (s || 'chat').slice(0, max).trim();
  }

  // ------------------------------------------------------------------
  // ZIP sin dependencias (deflate nativo via CompressionStream)
  // ------------------------------------------------------------------

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32Update(crc, bytes) {
    let c = crc ^ 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  const HAS_DEFLATE = typeof CompressionStream !== 'undefined';

  /** Compresor incremental: se le escriben trozos y al cerrar entrega la entrada lista. */
  class DeflateSink {
    constructor() {
      this.crc = 0;
      this.size = 0;
      this.out = [];
      if (HAS_DEFLATE) {
        const cs = new CompressionStream('deflate-raw');
        this.writer = cs.writable.getWriter();
        this.reading = (async () => {
          const reader = cs.readable.getReader();
          let n = 0;
          for (;;) {
            const { value, done } = await reader.read();
            if (done) return n;
            this.out.push(value);
            n += value.length;
          }
        })();
      }
    }

    async write(bytes) {
      if (!bytes.length) return;
      this.crc = crc32Update(this.crc, bytes);
      this.size += bytes.length;
      if (this.writer) await this.writer.write(bytes);
      else this.out.push(bytes);
    }

    async close() {
      if (!this.writer) return { crc: this.crc, size: this.size, csize: this.size, method: 0, data: new Blob(this.out) };
      await this.writer.close();
      const csize = await this.reading;
      return { crc: this.crc, size: this.size, csize, method: 8, data: new Blob(this.out) };
    }
  }

  class ZipWriter {
    constructor() {
      this.parts = [];
      this.central = [];
      this.offset = 0;
      this.count = 0;
      const d = new Date();
      this.dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
      this.dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    }

    /** data: string o arreglo de Uint8Array. */
    async add(path, data) {
      const chunks = typeof data === 'string' ? [encoder.encode(data)] : data;
      const sink = new DeflateSink();
      for (const c of chunks) await sink.write(c);
      this.addPrepared(path, await sink.close());
    }

    /** Agrega una entrada ya comprimida. Sincrono: seguro con tareas en paralelo. */
    addPrepared(path, { crc, size, csize, method, data }) {
      if (this.offset + csize > 0xfffffff0 || this.count >= 0xfffe) {
        const err = new Error(T.zipTooLarge);
        err.fatal = true;
        throw err;
      }
      const name = encoder.encode(path);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true); // nombres UTF-8
      local.setUint16(8, method, true);
      local.setUint16(10, this.dosTime, true);
      local.setUint16(12, this.dosDate, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, csize, true);
      local.setUint32(22, size, true);
      local.setUint16(26, name.length, true);

      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true);
      cen.setUint16(4, 20, true);
      cen.setUint16(6, 20, true);
      cen.setUint16(8, 0x0800, true);
      cen.setUint16(10, method, true);
      cen.setUint16(12, this.dosTime, true);
      cen.setUint16(14, this.dosDate, true);
      cen.setUint32(16, crc, true);
      cen.setUint32(20, csize, true);
      cen.setUint32(24, size, true);
      cen.setUint16(28, name.length, true);
      cen.setUint32(42, this.offset, true);

      this.parts.push(local.buffer, name, data);
      this.central.push(cen.buffer, name);
      this.offset += 30 + name.length + csize;
      this.count++;
    }

    finish() {
      const cdSize = this.central.reduce((s, p) => s + (p.byteLength ?? p.length), 0);
      const end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true);
      end.setUint16(8, this.count, true);
      end.setUint16(10, this.count, true);
      end.setUint32(12, cdSize, true);
      end.setUint32(16, this.offset, true);
      return new Blob([...this.parts, ...this.central, end.buffer], { type: 'application/zip' });
    }
  }

  // ------------------------------------------------------------------
  // Acceso a WhatsApp Web
  // ------------------------------------------------------------------

  function req(name) {
    try {
      return typeof window.require === 'function' ? window.require(name) : null;
    } catch {
      return null;
    }
  }

  function getWA() {
    const C = req(MODULES.collections);
    if (!C || !C.Chat || typeof C.Chat.getModelsArray !== 'function') return null;
    return {
      Chat: C.Chat,
      Contact: C.Contact,
      loadMod: req(MODULES.loadMessages),
      getters: req(MODULES.contactGetters),
      widFactory: req(MODULES.widFactory),
      meUser: req(MODULES.meUser),
    };
  }

  function isReady() {
    const wa = getWA();
    return !!(wa && wa.Chat.getModelsArray().length > 0);
  }

  async function waitForWA(timeoutMs = 60000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (isReady()) return getWA();
      await sleep(1000);
    }
    throw new Error(T.noAccess);
  }

  function getMeJid(wa) {
    try {
      const u = wa.meUser;
      return wid((u && (u.getMaybeMePnUser?.() || u.getMaybeMeUser?.() || u.getMeUser?.())) || null);
    } catch {
      return '';
    }
  }

  function makeNameResolver(wa) {
    const cache = new Map();
    const lookup = (jid) => {
      if (!wa.Contact) return null;
      try {
        let c = wa.Contact.get(jid);
        if (!c && wa.widFactory?.createWid) c = wa.Contact.get(wa.widFactory.createWid(jid));
        return c || null;
      } catch {
        return null;
      }
    };
    return (jid, fallback) => {
      if (!jid) return fallback || '';
      if (!cache.has(jid)) {
        let name = '';
        const c = lookup(jid);
        if (c) {
          const G = wa.getters || {};
          try {
            name =
              (G.getName && G.getName(c)) || c.name || c.verifiedName ||
              (G.getPushname && G.getPushname(c)) || c.pushname || c.notifyName || '';
          } catch {
            name = c.name || c.pushname || '';
          }
          if (!name && c.phoneNumber) name = `+${jidUser(wid(c.phoneNumber))}`;
        }
        cache.set(jid, name);
      }
      const found = cache.get(jid);
      if (found) return found;
      if (fallback) return fallback;
      const srv = jidServer(jid);
      return srv === 'c.us' || srv === 's.whatsapp.net' ? `+${jidUser(jid)}` : jidUser(jid);
    };
  }

  function chatKind(jid) {
    const srv = jidServer(jid);
    if (srv === 'g.us') return 'group';
    if (srv === 'newsletter') return 'channel';
    if (srv === 'broadcast') return 'broadcast';
    return 'individual';
  }

  function chatName(chat, nameOf) {
    let name = '';
    try {
      name = chat.formattedTitle || chat.name || '';
    } catch {
      name = chat.name || '';
    }
    return name || nameOf(wid(chat.id));
  }

  function chatInfo(chat, nameOf) {
    const id = wid(chat.id);
    const info = {
      id,
      name: chatName(chat, nameOf),
      kind: chatKind(id),
      archived: !!chat.archive,
      pinned: !!chat.pin,
      last_activity: isoLocal(chat.t),
    };
    if (info.kind === 'group') {
      try {
        const meta = chat.groupMetadata;
        if (meta?.desc) info.description = meta.desc;
        const parts = meta?.participants?.getModelsArray?.() || [];
        info.participants = parts.map((p) => {
          const pid = wid(p.id);
          return { id: pid, name: nameOf(pid), admin: !!(p.isAdmin || p.isSuperAdmin) };
        });
      } catch {
        /* metadatos opcionales */
      }
    }
    return info;
  }

  function serializeMsg(m) {
    try {
      return typeof m.serialize === 'function' ? m.serialize() : m;
    } catch {
      return m;
    }
  }

  /** Normaliza un mensaje al formato de exportación. Devuelve null si se omite. */
  function normalizeMessage(m, ctx) {
    const s = serializeMsg(m);
    const type = s.type || 'unknown';
    if (!ctx.options.includeSystem && (s.isNotification || SYSTEM_TYPES.has(type))) return null;

    const id = s.id || {};
    const fromMe = !!id.fromMe;
    const isMedia = MEDIA_TYPES.has(type) || !!s.directPath;

    let text;
    if (isMedia) text = s.caption || '';
    else if (type === 'location') text = s.loc || s.comment || '';
    else if (type === 'vcard' || type === 'multi_vcard') text = s.vcardFormattedName || '';
    else if (type === 'revoked') text = '';
    else text = s.body || s.pollName || s.eventName || '';
    if (typeof text !== 'string') text = '';

    const senderId = fromMe ? ctx.meJid || 'me' : wid(s.author) || wid(s.from) || wid(id.remote);
    const out = {
      id: wid(id),
      timestamp: s.t || 0,
      datetime: isoLocal(s.t),
      from_me: fromMe,
      sender_id: senderId,
      sender_name: fromMe ? ctx.options.meName : ctx.nameOf(senderId, s.notifyName || s.pushname),
      type,
      text,
    };

    if (s.quotedStanzaID) {
      out.quoted_id = s.quotedStanzaID;
      const qp = wid(s.quotedParticipant);
      if (qp) out.quoted_sender = qp === ctx.meJid ? ctx.options.meName : ctx.nameOf(qp);
      const q = s.quotedMsg;
      if (q && typeof q === 'object') {
        const qText = MEDIA_TYPES.has(q.type) ? q.caption : q.body;
        if (typeof qText === 'string' && qText) out.quoted_text = qText.slice(0, 500);
      }
    }
    if (s.isForwarded) out.forwarded = true;
    if (s.star) out.starred = true;
    if (isMedia) {
      out.media = {};
      if (s.mimetype) out.media.mimetype = s.mimetype;
      if (s.filename) out.media.filename = s.filename;
      if (s.size) out.media.size = s.size;
      if (s.duration) out.media.duration = Number(s.duration) || s.duration;
    }
    if (type === 'location' && (s.lat || s.lng)) out.location = { lat: s.lat, lng: s.lng };
    if (type === 'poll_creation' && Array.isArray(s.pollOptions)) {
      out.poll_options = s.pollOptions.map((o) => o?.name).filter(Boolean);
    }
    const mentions = (s.mentionedJidList || []).map(wid).filter(Boolean);
    if (mentions.length) out.mentions = mentions.map((j) => ctx.nameOf(j));
    return out;
  }

  // Formatos de salida (CSV, transcripcion TXT, ayuda): src/shared/format.js.
  const CSV_HEADER_BYTES = encoder.encode(F.csvHeader());

  // ------------------------------------------------------------------
  // Carga de historial
  // ------------------------------------------------------------------

  async function loadEarlier(wa, chat, timeoutMs) {
    const fn = wa.loadMod?.loadEarlierMsgs;
    if (typeof fn !== 'function') throw new Error('loadEarlierMsgs no disponible');
    try {
      return await withTimeout(Promise.resolve(fn({ chat })), timeoutMs, T.loadingHistory);
    } catch (e) {
      if (e.code === 'TIMEOUT') throw e;
      return await withTimeout(Promise.resolve(fn(chat)), timeoutMs, T.loadingHistory); // firma antigua
    }
  }

  function noEarlier(chat) {
    try {
      return !!chat.msgs?.msgLoadState?.noEarlierMsgs;
    } catch {
      return false;
    }
  }

  function currentModels(chat) {
    try {
      return chat.msgs?.getModelsArray?.() || [];
    } catch {
      return [];
    }
  }

  /**
   * Devuelve { list, warning }: modelos con t > cutoff en orden cronologico,
   * cargando historial anterior mientras haga falta. Costo lineal: solo
   * procesa los lotes nuevos en cada vuelta.
   */
  async function collectMessages(wa, chat, opts, cutoff, onProgress) {
    const byId = new Map();
    let oldest = Infinity;
    let inRange = 0; // mensajes que si se exportaran (posteriores al corte)
    let warning = '';
    const addAll = (arr) => {
      for (const m of arr) {
        if (!m) continue;
        const k = wid(m.id);
        if (!k || byId.has(k)) continue;
        byId.set(k, m);
        if (m.t && m.t < oldest) oldest = m.t;
        if (!cutoff || (m.t || 0) > cutoff) inRange++;
      }
    };

    addAll(currentModels(chat));
    onProgress(inRange);

    if (opts.loadFullHistory) {
      let stalls = 0;
      while (!run.cancelRequested) {
        if (noEarlier(chat)) break;
        // Ya hay mensajes anteriores al corte: no hace falta pedir mas historial.
        if (cutoff && oldest <= cutoff) break;
        if (opts.maxPerChat > 0 && inRange >= opts.maxPerChat) break;

        const before = byId.size;
        let loaded;
        try {
          loaded = await loadEarlier(wa, chat, opts.loadTimeoutMs);
        } catch (e) {
          warning = T.incomplete(e.message);
          break;
        }
        if (Array.isArray(loaded)) {
          if (!loaded.length) break;
          addAll(loaded);
        } else {
          addAll(currentModels(chat));
        }
        onProgress(inRange);

        if (byId.size === before) {
          if (++stalls >= opts.maxStalls) break;
        } else {
          stalls = 0;
        }
        if (opts.delayMs > 0) await sleep(opts.delayMs);
      }
      addAll(currentModels(chat));
    }

    let list = [...byId.values()];
    if (cutoff) list = list.filter((m) => (m.t || 0) > cutoff);
    list.sort((a, b) => (a.t || 0) - (b.t || 0));
    if (opts.maxPerChat > 0 && list.length > opts.maxPerChat) list = list.slice(-opts.maxPerChat);
    return { list, warning };
  }

  // ------------------------------------------------------------------
  // Estado de la corrida y notificaciones
  // ------------------------------------------------------------------

  const run = {
    status: 'idle', // idle | running | done | error | cancelled
    phase: '',
    total: 0,
    done: 0,
    messagesTotal: 0,
    active: new Map(), // id -> { name, count }
    recent: [],
    errors: [],
    startedAt: 0,
    finishedAt: 0,
    error: '',
    fileName: '',
    fileSize: 0,
    cancelRequested: false,
  };

  function publicState() {
    return {
      status: run.status,
      phase: run.phase,
      total: run.total,
      done: run.done,
      messagesTotal: run.messagesTotal,
      active: [...run.active.values()].map((a) => ({ name: a.name, count: a.count })),
      recent: run.recent.slice(0, 15),
      errors: run.errors.slice(0, 50),
      errorCount: run.errors.length,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      now: Date.now(),
      error: run.error,
      fileName: run.fileName,
      fileSize: run.fileSize,
    };
  }

  let lastPost = 0;
  let pendingPost = null;

  function emit(force = false) {
    const send = () => {
      lastPost = Date.now();
      pendingPost = null;
      const s = publicState();
      window.postMessage({ source: SRC_PAGE, type: 'state', state: s }, location.origin);
      overlay.render(s);
    };
    const wait = 300 - (Date.now() - lastPost);
    if (force || wait <= 0) {
      if (pendingPost) clearTimeout(pendingPost);
      send();
    } else if (!pendingPost) {
      pendingPost = setTimeout(send, wait);
    }
  }

  function requestCancel() {
    if (run.status !== 'running') return;
    run.cancelRequested = true;
    run.phase = 'cancelling';
    emit(true);
  }

  // ------------------------------------------------------------------
  // Panel flotante dentro de WhatsApp Web (Shadow DOM, sin innerHTML)
  // ------------------------------------------------------------------

  const OVERLAY_CSS = `
    :host { all: initial; }
    .card, .pill { position: fixed; right: 20px; bottom: 20px; z-index: 2147483647;
      font: 13px/1.38 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", "Segoe UI", system-ui, sans-serif;
      letter-spacing: -.006em; -webkit-font-smoothing: antialiased; color: #000;
      background: rgba(255, 255, 255, .78);
      -webkit-backdrop-filter: saturate(180%) blur(30px); backdrop-filter: saturate(180%) blur(30px);
      box-shadow: 0 12px 40px rgba(0, 0, 0, .16), 0 0 0 .5px rgba(0, 0, 0, .12); }
    .card { width: 300px; border-radius: 16px; padding: 14px 16px 14px; }
    .row { display: flex; align-items: center; gap: 8px; }
    .title { font-weight: 600; flex: 1; }
    .icon-btn { width: 22px; height: 22px; border-radius: 50%; border: 0; cursor: pointer; display: grid; place-items: center;
      background: rgba(120, 120, 128, .16); color: rgba(60, 60, 67, .7); font: 600 13px/1 system-ui, sans-serif; padding: 0; }
    .icon-btn:hover { background: rgba(120, 120, 128, .26); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #34c759; flex: none; }
    .running .dot { background: #007aff; animation: pulse 1.4s ease-in-out infinite; }
    .error .dot, .cancelled .dot { background: #ff9500; animation: none; }
    @keyframes pulse { 50% { opacity: .3; } }
    .track { height: 4px; background: rgba(120, 120, 128, .2); border-radius: 2px; overflow: hidden; margin: 12px 0 10px; }
    .fill { height: 100%; width: 0; background: #007aff; border-radius: 2px; transition: width .4s cubic-bezier(.3, .7, .4, 1); }
    .done .fill { background: #34c759; }
    .main { font-variant-numeric: tabular-nums; }
    .sub { color: rgba(60, 60, 67, .6); font-size: 12px; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .actions { margin-top: 12px; display: flex; }
    .btn { flex: 1; font: inherit; font-weight: 600; border: 0; border-radius: 10px; padding: 7px 12px; cursor: pointer;
      background: rgba(120, 120, 128, .14); color: #ff3b30; }
    .btn:hover { background: rgba(120, 120, 128, .22); }
    .btn-plain { color: #007aff; }
    .pill { display: none; align-items: center; gap: 8px; border-radius: 20px; padding: 8px 14px; cursor: pointer;
      font-weight: 600; font-size: 12px; font-variant-numeric: tabular-nums; }
    .min .card { display: none; }
    .min .pill { display: flex; }
    .hidden { display: none !important; }
    @media (prefers-color-scheme: dark) {
      .card, .pill { color: #fff; background: rgba(30, 30, 32, .74); box-shadow: 0 12px 40px rgba(0, 0, 0, .5), 0 0 0 .5px rgba(255, 255, 255, .12); }
      .icon-btn { background: rgba(120, 120, 128, .32); color: rgba(235, 235, 245, .7); }
      .track { background: rgba(120, 120, 128, .36); }
      .running .dot, .fill { background: #0a84ff; }
      .done .fill, .dot { background: #30d158; }
      .sub { color: rgba(235, 235, 245, .6); }
      .btn { background: rgba(120, 120, 128, .28); color: #ff453a; }
      .btn-plain { color: #0a84ff; }
    }
    @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }`;

  const overlay = (() => {
    let host = null;
    let wrap = null;
    let els = null;
    let dismissed = false;
    let lastStatus = '';

    function el(tag, cls, text) {
      const e = document.createElement(tag);
      if (cls) e.className = cls;
      if (text) e.textContent = text;
      return e;
    }

    function build() {
      host = document.createElement('div');
      host.id = 'wanalisis-overlay';
      const shadow = host.attachShadow({ mode: 'open' });
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(OVERLAY_CSS);
        shadow.adoptedStyleSheets = [sheet];
      } catch {
        shadow.append(el('style', '', OVERLAY_CSS));
      }
      wrap = el('div', 'wrap');
      const card = el('div', 'card');
      const head = el('div', 'row');
      const dot = el('span', 'dot');
      const title = el('span', 'title', T.ov.exporting);
      const min = el('button', 'icon-btn', '−');
      min.title = T.ov.minimize;
      min.addEventListener('click', () => wrap.classList.add('min'));
      const close = el('button', 'icon-btn', '×');
      close.title = T.ov.hide;
      close.addEventListener('click', () => {
        dismissed = true;
        host.classList.add('hidden');
        wrap.classList.add('hidden');
      });
      head.append(dot, title, min, close);
      const track = el('div', 'track');
      const fill = el('div', 'fill');
      track.append(fill);
      const main = el('div', 'main');
      const sub = el('div', 'sub');
      const actions = el('div', 'actions');
      const cancel = el('button', 'btn', T.ov.cancel);
      cancel.addEventListener('click', requestCancel);
      const again = el('button', 'btn btn-plain', T.ov.downloadAgain);
      again.addEventListener('click', () => {
        if (lastFile) download(lastFile.blob, lastFile.fileName);
      });
      actions.append(cancel, again);
      card.append(head, track, main, sub, actions);
      const pill = el('div', 'pill');
      const pillDot = el('span', 'dot');
      const pillText = el('span', '', '');
      pill.append(pillDot, pillText);
      pill.addEventListener('click', () => wrap.classList.remove('min'));
      wrap.append(card, pill);
      shadow.append(wrap);
      document.body.append(host);
      els = { title, fill, main, sub, cancel, again, pillText, close };
    }

    function render(s) {
      if (s.status === 'idle') return;
      if (s.status === 'running' && lastStatus !== 'running') dismissed = false; // nueva corrida
      lastStatus = s.status;
      if (dismissed) return;
      if (!host) build();
      host.classList.remove('hidden');
      wrap.classList.remove('hidden');
      wrap.className = wrap.className.replace(/\b(running|done|error|cancelled)\b/g, '').trim() + ` ${s.status}`;

      const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
      els.fill.style.width = `${s.status === 'done' ? 100 : pct}%`;
      els.cancel.classList.toggle('hidden', s.status !== 'running');
      const msgs = s.messagesTotal.toLocaleString(T.locale);
      const phase = T.ov.phase[s.phase] || '';
      els.cancel.textContent = T.ov.cancel;
      els.again.textContent = T.ov.downloadAgain;
      els.again.classList.toggle('hidden', s.status === 'running' || !s.fileName || !lastFile);

      if (s.status === 'running') {
        els.title.textContent = T.ov.exporting;
        els.main.textContent = s.total ? T.ov.progress(s.done, s.total, msgs) : phase;
        const act = s.active[0];
        els.sub.textContent = act ? T.ov.loaded(act.name, act.count.toLocaleString(T.locale)) : phase;
        els.pillText.textContent = T.ov.pill(pct, msgs);
      } else if (s.status === 'done') {
        els.title.textContent = T.ov.ready;
        els.main.textContent = T.ov.summary(msgs, s.total);
        els.sub.textContent = s.fileName;
        els.pillText.textContent = T.ov.ready;
        wrap.classList.remove('min');
      } else {
        els.title.textContent = s.status === 'cancelled' ? T.ov.cancelled : T.ov.failed;
        els.main.textContent = s.error || '';
        els.sub.textContent = s.fileName ? T.ov.partial(s.fileName) : '';
        els.pillText.textContent = els.title.textContent;
        wrap.classList.remove('min');
      }
    }

    return { render };
  })();

  // ------------------------------------------------------------------
  // Exportación
  // ------------------------------------------------------------------

  function normalizeLastRun(raw) {
    if (!raw || typeof raw !== 'object') return { at: 0, chats: {} };
    return raw.chats && typeof raw.chats === 'object' ? { at: raw.at || 0, chats: raw.chats } : { at: 0, chats: raw };
  }

  /** Datos para el panel en modo carpeta (chats y cierre); el puente los reenvia por un puerto. */
  function postData(payload) {
    window.postMessage({ source: SRC_PAGE, type: 'data', payload }, location.origin);
  }

  /** Envia el registro de la ultima exportacion al puente, que lo guarda en la extension. */
  function saveLastRun(data) {
    window.postMessage({ source: SRC_PAGE, type: 'lastRun', data }, location.origin);
  }

  /** Migra y borra el registro que versiones anteriores dejaban en el localStorage de WhatsApp Web. */
  function migrateLegacyLastRun() {
    try {
      const raw = localStorage.getItem(LEGACY_LAST_RUN_KEY);
      if (raw === null) return;
      localStorage.removeItem(LEGACY_LAST_RUN_KEY);
      saveLastRun(normalizeLastRun(JSON.parse(raw)));
    } catch {
      /* ignorar */
    }
  }

  function parseSince(since) {
    if (!since) return 0;
    const d = new Date(`${since}T00:00:00`);
    return Number.isNaN(d.getTime()) ? 0 : Math.floor(d.getTime() / 1000) - 1;
  }

  // Ultimo ZIP generado: el boton "Descargar de nuevo" del indicador lo vuelve a guardar con un
  // clic del usuario en la pagina, por si Chrome bloqueo la descarga automatica.
  let lastFile = null;

  function download(blob, fileName) {
    lastFile = { blob, fileName };
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.style.display = 'none';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
  }

  function stamp() {
    const d = new Date();
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  }

  /** Inicio (segundos Unix) del rango "Ultimo mensaje", o 0 si no hay filtro de fecha. */
  function activityStart(opts) {
    if (opts.activitySince) return parseSince(opts.activitySince) + 1;
    const days = Math.max(0, Number(opts.activityDays) || 0);
    return days ? Math.floor(Date.now() / 1000) - days * 86400 : 0;
  }

  function selectChats(wa, nameOf, opts) {
    const wanted = Array.isArray(opts.chatIds) ? new Set(opts.chatIds) : null;
    const filter = (opts.nameFilter || '').trim().toLowerCase();
    const activeSince = activityStart(opts);
    const chats = wa.Chat.getModelsArray().filter((chat) => {
      const id = wid(chat.id);
      const kind = chatKind(id);
      if (kind === 'broadcast' || kind === 'channel') return false;
      // Estos dos filtros aplican siempre, tambien sobre una seleccion explicita.
      if (kind === 'group' && !opts.includeGroups) return false;
      if (activeSince && (chat.t || 0) < activeSince) return false;
      if (wanted) return wanted.has(id);
      if (kind === 'individual' && !opts.includeIndividuals) return false;
      if (chat.archive && !opts.includeArchived) return false;
      if (filter && !chatName(chat, nameOf).toLowerCase().includes(filter)) return false;
      return true;
    });
    return chats.sort((a, b) => (b.t || 0) - (a.t || 0));
  }

  function listChats() {
    const wa = getWA();
    if (!wa || !wa.Chat.getModelsArray().length) return { ready: false };
    const nameOf = makeNameResolver(wa);
    const chats = selectChats(wa, nameOf, { ...DEFAULT_OPTIONS, chatIds: null }).map((chat) => {
      const id = wid(chat.id);
      let unread = 0;
      try {
        unread = chat.unreadCount > 0 ? chat.unreadCount : 0;
      } catch {
        /* opcional */
      }
      return {
        id,
        name: chatName(chat, nameOf),
        kind: chatKind(id),
        archived: !!chat.archive,
        pinned: !!chat.pin,
        t: chat.t || 0,
        unread,
      };
    });
    return { ready: true, account: getMeJid(wa), chats };
  }

  async function runExport(userOptions) {
    if (run.status === 'running') return { ok: false, error: T.alreadyRunning };
    const opts = { ...DEFAULT_OPTIONS, ...(userOptions || {}) };
    opts.maxPerChat = Math.max(0, parseInt(opts.maxPerChat, 10) || 0);
    opts.delayMs = Math.max(0, parseInt(opts.delayMs, 10) || 0);
    opts.concurrency = Math.min(6, Math.max(1, parseInt(opts.concurrency, 10) || 1));
    const formats = new Set(Array.isArray(opts.formats) && opts.formats.length ? opts.formats : DEFAULT_OPTIONS.formats);
    T = TEXT[opts.lang] || TEXT.en;
    opts.lang = T.lang;
    lastFile = null;
    opts.meName = String(opts.meName || '').trim() || T.me;

    Object.assign(run, {
      status: 'running',
      phase: 'connecting',
      total: 0,
      done: 0,
      messagesTotal: 0,
      active: new Map(),
      recent: [],
      errors: [],
      startedAt: Date.now(),
      finishedAt: 0,
      error: '',
      fileName: '',
      fileSize: 0,
      cancelRequested: false,
    });
    emit(true);
    exportLoop(opts, formats).catch(() => {}); // corre en segundo plano
    return { ok: true };
  }

  async function exportLoop(opts, formats) {
    const zip = new ZipWriter();
    // Destino "carpeta": los mensajes se envian al panel, que escribe y actualiza los archivos.
    const toFolder = opts.destination === 'folder';
    const combined = formats.has('csv') && !toFolder ? new DeflateSink() : null;
    const exportedAtUnix = Math.floor(Date.now() / 1000);
    const exportedAt = isoLocal(exportedAtUnix);
    const last = normalizeLastRun(opts.lastRun);
    delete opts.lastRun; // no se copia al index.json
    const newLast = { at: Math.floor(Date.now() / 1000), chats: { ...last.chats } };
    const index = [];
    let meJid = '';
    let sentDone = false;

    try {
      if (combined) await combined.write(CSV_HEADER_BYTES);
      const wa = await waitForWA();
      const nameOf = makeNameResolver(wa);
      meJid = getMeJid(wa);
      const ctx = { options: opts, nameOf, meJid };
      const sinceT = parseSince(opts.since);
      const actStart = activityStart(opts);
      const activityCutoff = actStart ? actStart - 1 : 0;
      const chats = selectChats(wa, nameOf, opts);

      // Nombres de archivo unicos, asignados antes de paralelizar.
      const used = new Set();
      const jobs = chats.map((chat, i) => {
        const id = wid(chat.id);
        let base = `${slug(chatName(chat, nameOf))}__${jidUser(id)}`;
        while (used.has(base)) base += '_';
        used.add(base);
        return { chat, id, base, i };
      });

      run.total = jobs.length;
      run.phase = opts.loadFullHistory ? 'loading' : 'reading';
      emit(true);

      const processJob = async ({ chat, id, base, i }) => {
        let info;
        try {
          info = chatInfo(chat, nameOf);
        } catch {
          info = { id, name: id, kind: chatKind(id) };
        }
        const t0 = Date.now();
        const live = { name: info.name, count: 0 };
        run.active.set(id, live);
        emit();

        // Corte de mensajes: el mas reciente entre Periodo, "Ultimo mensaje" y "Solo lo nuevo".
        // Un chat sin registro en "Solo lo nuevo" usa la fecha de la ultima exportacion
        // (antes quedaba en 0 y se descargaba su historial completo).
        const cutoff = Math.max(sinceT, activityCutoff, opts.onlyNew ? last.chats[id] || last.at || 0 : 0);
        const entry = {
          id, name: info.name, kind: info.kind, archived: !!info.archived,
          message_count: 0, first_message: null, last_message: null, files: {},
        };
        if (cutoff) entry.messages_since = isoLocal(cutoff + 1);
        index[i] = entry;

        // Atajo: nada nuevo desde el corte, no hace falta cargar historial.
        if (cutoff && (chat.t || 0) <= cutoff) {
          entry.skipped = 'no_new_messages';
          run.active.delete(id);
          run.done++;
          emit();
          return;
        }

        let normalized = [];
        try {
          const { list: models, warning } = await collectMessages(wa, chat, opts, cutoff, (n) => {
            live.count = n;
            emit();
          });
          if (warning) {
            entry.error = warning;
            run.errors.push({ name: info.name, error: warning });
          }
          for (const m of models) {
            try {
              const n = normalizeMessage(m, ctx);
              if (n) normalized.push(n);
            } catch {
              /* mensaje ilegible: se omite */
            }
          }
        } catch (e) {
          entry.error = e.message || String(e);
          run.errors.push({ name: info.name, error: entry.error });
        }

        const first = normalized[0];
        const lastMsg = normalized[normalized.length - 1];
        entry.message_count = normalized.length;
        entry.first_message = first ? first.datetime : null;
        entry.last_message = lastMsg ? lastMsg.datetime : null;
        if (lastMsg && !entry.error) newLast.chats[id] = Math.max(newLast.chats[id] || 0, lastMsg.timestamp);

        if (toFolder) {
          // Bloques acotados: cada mensaje al panel viaja serializado y tiene limite de tamano.
          const CHUNK = 2000;
          for (let k = 0; k < normalized.length; k += CHUNK) {
            postData({ kind: 'chat', id, base, info, messages: normalized.slice(k, k + CHUNK), last: k + CHUNK >= normalized.length });
          }
        } else if (normalized.length || !opts.onlyNew) {
          try {
            if (formats.has('json')) {
              entry.files.json = `json/${base}.json`;
              await zip.add(
                entry.files.json,
                JSON.stringify({ chat: info, exported_at: exportedAt, message_count: normalized.length, messages: normalized })
              );
            }
            if (formats.has('csv')) {
              entry.files.csv = `csv/${base}.csv`;
              let rows = '';
              for (const m of normalized) rows += F.messageCsvRow(info, m);
              const bytes = encoder.encode(rows);
              await zip.add(entry.files.csv, [CSV_HEADER_BYTES, bytes]);
              await combined.write(bytes);
            }
            if (formats.has('txt')) {
              entry.files.txt = `txt/${base}.txt`;
              await zip.add(entry.files.txt, F.transcript(info, normalized, exportedAtUnix, T.lang));
            }
          } catch (e) {
            // Un chat que no se puede escribir (p. ej. demasiado grande) no detiene a los demas.
            entry.error = e.message || String(e);
            run.errors.push({ name: info.name, error: entry.error });
            delete newLast.chats[id];
            if (last.chats[id]) newLast.chats[id] = last.chats[id];
            if (e.fatal) throw e;
          }
        }

        run.messagesTotal += normalized.length;
        run.active.delete(id);
        run.done++;
        run.recent.unshift({ name: info.name, count: normalized.length, ms: Date.now() - t0, error: !!entry.error });
        if (run.recent.length > 15) run.recent.length = 15;
        emit();
      };

      let next = 0;
      const worker = async () => {
        while (!run.cancelRequested && next < jobs.length) await processJob(jobs[next++]);
      };
      // Si un trabajador falla, los demas se detienen y se espera a que terminen antes de
      // armar el ZIP; asi nada sigue escribiendo en segundo plano.
      const workers = Array.from({ length: Math.min(opts.concurrency, jobs.length) }, () =>
        worker().catch((e) => {
          run.cancelRequested = true;
          throw e;
        })
      );
      const settled = await Promise.allSettled(workers);
      const failed = settled.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;

      const finalIndex = index.filter(Boolean);
      if (toFolder) {
        postData({
          kind: 'done',
          complete: !run.cancelRequested,
          index: finalIndex,
          newLast,
          exportedAtUnix,
          account: meJid || null,
          options: { ...opts, formats: [...formats] },
        });
        sentDone = true;
        Object.assign(run, {
          status: run.cancelRequested ? 'cancelled' : 'done',
          error: run.cancelRequested ? T.cancelledByUser : '',
          phase: '',
          fileName: opts.folderLabel || '',
          fileSize: 0,
        });
        return;
      }
      run.phase = 'zipping';
      emit(true);
      if (combined) zip.addPrepared(T.allCsv, await combined.close());
      await zip.add(
        'index.json',
        JSON.stringify(
          {
            exported_at: exportedAt,
            tool: 'WAnalisis Chrome extension',
            account: meJid || null,
            options: { ...opts, formats: [...formats] },
            complete: !run.cancelRequested,
            chat_count: finalIndex.length,
            message_count: run.messagesTotal,
            chats: finalIndex,
          },
          null,
          2
        )
      );
      await zip.add(T.readmeName, F.readme(formats, T.lang));

      const fileName = `whatsapp-export-${stamp()}${run.cancelRequested ? '-parcial' : ''}.zip`;
      const blob = zip.finish();
      download(blob, fileName);
      if (!run.cancelRequested) saveLastRun(newLast);
      Object.assign(run, {
        status: run.cancelRequested ? 'cancelled' : 'done',
        error: run.cancelRequested ? T.cancelledByUser : '',
        phase: '',
        fileName,
        fileSize: blob.size,
      });
    } catch (e) {
      run.status = 'error';
      run.error = e.message || String(e);
      const partial = index.filter(Boolean);
      if (toFolder) {
        if (!sentDone) postData({ kind: 'done', complete: false, error: run.error, index: partial, exportedAtUnix });
      } else if (partial.length) {
        try {
          await zip.add('index.json', JSON.stringify({ complete: false, error: run.error, chats: partial }, null, 2));
          const fileName = `whatsapp-export-${stamp()}-parcial.zip`;
          const blob = zip.finish();
          download(blob, fileName);
          run.fileName = fileName;
          run.fileSize = blob.size;
        } catch {
          /* nada más que hacer */
        }
      }
    } finally {
      run.finishedAt = Date.now();
      run.active.clear();
      run.cancelRequested = false;
      emit(true);
    }
  }


  // ------------------------------------------------------------------
  // Mensajeria con la extension (RPC via window.postMessage)
  // ------------------------------------------------------------------

  const RPC = {
    status: () => {
      migrateLegacyLastRun();
      return { ready: isReady(), state: publicState() };
    },
    listChats: () => listChats(),
    start: (params) => runExport(params?.options),
    cancel: () => {
      requestCancel();
      return { ok: true };
    },
  };

  window.addEventListener('message', async (e) => {
    if (e.source !== window || !e.data || e.data.source !== SRC_EXT || e.data.type !== 'rpc') return;
    const { id, method, params } = e.data;
    let result;
    try {
      if (!RPC[method]) throw new Error(`Método desconocido: ${method}`);
      result = await RPC[method](params);
    } catch (err) {
      result = { error: err.message || String(err) };
    }
    window.postMessage({ source: SRC_PAGE, type: 'rpc-result', id, result }, location.origin);
  });

  window.__WAExport = {
    start: runExport,
    cancel: requestCancel,
    getState: publicState,
    listChats,
    _internals: { ZipWriter, DeflateSink, crc32Update, csvRow: F.csvRow, messageCsvRow: F.messageCsvRow, slug, wid, isoLocal, normalizeMessage, transcript: F.transcript, MODULES },
  };
})();
