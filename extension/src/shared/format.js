/*
 * WAnalisis - formatos y textos compartidos.
 *
 * Lo usan exporter.js (en la pagina de WhatsApp Web, para el ZIP) y el panel lateral
 * (para escribir y actualizar los archivos en una carpeta local). Sin datos ni red:
 * solo funciones puras y textos en ingles y espanol.
 */
(() => {
  'use strict';

  if (globalThis.__WAFormat) return;

  const pad = (n) => String(n).padStart(2, '0');

  const TEXT = {
    en: {
      lang: 'en',
      locale: 'en-US',
      me: 'Me',
      chat: 'Chat',
      kind: { individual: 'individual chat', group: 'group', channel: 'channel', broadcast: 'broadcast' },
      media: { image: 'image', video: 'video', gif: 'GIF', ptv: 'video', audio: 'audio', ptt: 'voice note', sticker: 'sticker', document: 'document' },
      file: 'file',
      forwarded: 'forwarded',
      repliesTo: 'replying to',
      aMessage: 'a message',
      location: 'location',
      contact: 'contact',
      poll: 'poll',
      participants: 'Participants',
      messages: 'Messages',
      fromTo: (a, b) => `from ${a} to ${b}`,
      exported: 'Exported',
      allCsv: 'all_messages.csv',
      readmeName: 'README.txt',
      loadingHistory: 'loading history',
      timeout: (what) => `timed out while ${what}`,
      incomplete: (why) => `incomplete history: ${why}`,
      noAccess:
        "Could not access WhatsApp Web data. Make sure you are signed in and the chat list is loaded. If it is, WhatsApp may have changed its internal modules (MODULES in exporter.js).",
      alreadyRunning: 'An export is already running.',
      zipTooLarge: 'The ZIP would exceed 4 GB or 65,534 files. Export in parts (filter by date or by chats).',
      cancelledByUser: 'Cancelled by the user.',
      ov: {
        exporting: 'Exporting chats',
        ready: 'Export ready',
        cancelled: 'Export cancelled',
        failed: 'Export failed',
        cancel: 'Cancel',
        minimize: 'Minimize',
        hide: 'Hide',
        progress: (d, t, m) => `${d} of ${t} chats, ${m} messages`,
        loaded: (n, c) => `${n}: ${c} messages loaded`,
        summary: (m, c) => `${m} messages from ${c} chats`,
        partial: (f) => `Partial: ${f}`,
        downloadAgain: 'Download again',
        pill: (p, m) => `${p}%, ${m} messages`,
        phase: { connecting: 'Connecting to WhatsApp Web', loading: 'Loading history', reading: 'Reading messages', zipping: 'Creating ZIP', cancelling: 'Cancelling: what is done so far will be downloaded' },
      },
      readme: (f) => [
        'WhatsApp Web chat export (WAnalisis)',
        '',
        'Contents:',
        '  index.json            Chat list with message counts, dates and file paths.',
        ...(f.has('txt') ? ['  txt/<chat>.txt        Readable transcript per chat. The format that uses the fewest tokens in Claude.'] : []),
        ...(f.has('json') ? ['  json/<chat>.json      One file per chat: chat metadata and message list.'] : []),
        ...(f.has('csv') ? ['  csv/<chat>.csv        One file per chat (UTF-8 with BOM, opens in Excel).', '  all_messages.csv      Every message from every chat in a single table.'] : []),
        '',
        'Message fields (JSON/CSV):',
        '  datetime     Local date and time (ISO 8601).',
        '  timestamp    Unix seconds.',
        '  sender_name  Sender (your configured name when from_me = true).',
        '  type         chat (text), image, video, audio, ptt (voice note), document, sticker, location, ...',
        '  text         Text or caption. Media files are not included, only their metadata.',
        '  quoted_*     The message being replied to, if any.',
        '',
        'Tips for Claude:',
        '  - To read conversations, upload the .txt files of the chats you care about.',
        '  - For quantitative analysis (who writes most, times, trends), use all_messages.csv.',
        '  - index.json gives the overview to decide which chats to review.',
        '',
      ],
    },
    es: {
      lang: 'es',
      locale: 'es-ES',
      me: 'Yo',
      chat: 'Chat',
      kind: { individual: 'chat individual', group: 'grupo', channel: 'canal', broadcast: 'difusión' },
      media: { image: 'imagen', video: 'video', gif: 'GIF', ptv: 'video', audio: 'audio', ptt: 'nota de voz', sticker: 'sticker', document: 'documento' },
      file: 'archivo',
      forwarded: 'reenviado',
      repliesTo: 'responde a',
      aMessage: 'un mensaje',
      location: 'ubicación',
      contact: 'contacto',
      poll: 'encuesta',
      participants: 'Participantes',
      messages: 'Mensajes',
      fromTo: (a, b) => `del ${a} al ${b}`,
      exported: 'Exportado',
      allCsv: 'todos_los_mensajes.csv',
      readmeName: 'LEEME.txt',
      loadingHistory: 'cargar historial',
      timeout: (what) => `tiempo de espera agotado al ${what}`,
      incomplete: (why) => `historial incompleto: ${why}`,
      noAccess:
        'No se pudo acceder a los datos de WhatsApp Web. Verifica que la sesión esté iniciada y la lista de chats cargada. Si ya lo está, WhatsApp pudo cambiar sus módulos internos (MODULES en exporter.js).',
      alreadyRunning: 'Ya hay una exportación en curso.',
      zipTooLarge: 'El ZIP superaría 4 GB o 65 534 archivos. Exporta por partes (filtra por fecha o por chats).',
      cancelledByUser: 'Cancelada por el usuario.',
      ov: {
        exporting: 'Exportando chats',
        ready: 'Exportación lista',
        cancelled: 'Exportación cancelada',
        failed: 'Error al exportar',
        cancel: 'Cancelar',
        minimize: 'Minimizar',
        hide: 'Ocultar',
        progress: (d, t, m) => `${d} de ${t} chats, ${m} mensajes`,
        loaded: (n, c) => `${n}: ${c} mensajes cargados`,
        summary: (m, c) => `${m} mensajes de ${c} chats`,
        partial: (f) => `Parcial: ${f}`,
        downloadAgain: 'Descargar de nuevo',
        pill: (p, m) => `${p}%, ${m} mensajes`,
        phase: { connecting: 'Conectando con WhatsApp Web', loading: 'Cargando historial', reading: 'Leyendo mensajes', zipping: 'Generando ZIP', cancelling: 'Cancelando: se descargará lo exportado hasta ahora' },
      },
      readme: (f) => [
        'Exportación de chats de WhatsApp Web (WAnalisis)',
        '',
        'Contenido:',
        '  index.json               Lista de chats con conteo de mensajes, fechas y rutas de archivos.',
        ...(f.has('txt') ? ['  txt/<chat>.txt           Transcripción legible por chat. Es el formato con menos tokens para Claude.'] : []),
        ...(f.has('json') ? ['  json/<chat>.json         Un archivo por chat: metadatos del chat y lista de mensajes.'] : []),
        ...(f.has('csv') ? ['  csv/<chat>.csv           Un archivo por chat (UTF-8 con BOM, compatible con Excel).', '  todos_los_mensajes.csv   Todos los mensajes de todos los chats en una sola tabla.'] : []),
        '',
        'Campos de cada mensaje (JSON/CSV):',
        '  datetime     Fecha y hora local (ISO 8601).',
        '  timestamp    Segundos Unix.',
        '  sender_name  Remitente (tu nombre configurado si from_me = true).',
        '  type         chat (texto), image, video, audio, ptt (nota de voz), document, sticker, location, ...',
        '  text         Texto o pie de foto. Los archivos multimedia no se incluyen, solo sus metadatos.',
        '  quoted_*     Mensaje al que se respondió, si aplica.',
        '',
        'Sugerencias para Claude:',
        '  - Para leer conversaciones, sube los .txt de los chats que te interesen.',
        '  - Para análisis cuantitativo (quién escribe más, horarios, tendencias), usa todos_los_mensajes.csv.',
        '  - index.json da el panorama general para decidir qué chats revisar.',
        '',
      ],
    },
  };


  function csvCell(v) {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'string' ? v : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  const csvRow = (cells) => cells.map(csvCell).join(',') + '\r\n';

  /**
   * Texto libre para CSV: si empieza con = + - @ tabulador o retorno, Excel y Google Sheets
   * lo ejecutarian como formula (inyeccion CSV). Se antepone un apostrofo, que la hoja oculta.
   */
  const safeText = (v) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v);


  const CSV_HEADER = [
    'chat_id', 'chat_name', 'chat_type', 'message_id', 'datetime', 'timestamp',
    'sender_name', 'sender_id', 'from_me', 'type', 'text', 'quoted_sender',
    'quoted_text', 'forwarded', 'starred', 'media_mimetype', 'media_filename',
    'latitude', 'longitude',
  ];

  function messageCsvRow(chat, m) {
    return csvRow([
      chat.id, safeText(chat.name), chat.kind, m.id, m.datetime, m.timestamp, safeText(m.sender_name),
      m.sender_id, m.from_me ? 1 : 0, m.type, safeText(m.text), safeText(m.quoted_sender || ''),
      safeText(m.quoted_text || ''), m.forwarded ? 1 : 0, m.starred ? 1 : 0,
      m.media?.mimetype || '', safeText(m.media?.filename || ''), m.location?.lat ?? '',
      m.location?.lng ?? '',
    ]);
  }

  const trunc = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

  /** Fecha legible: dia/mes/ano en espanol, mes/dia/ano en ingles. */
  function fmtDate(unix, lang) {
    const d = new Date(unix * 1000);
    const dd = pad(d.getDate());
    const mm = pad(d.getMonth() + 1);
    return lang === 'es' ? `${dd}/${mm}/${d.getFullYear()}` : `${mm}/${dd}/${d.getFullYear()}`;
  }

  /** Hora legible: 24 h en espanol, 12 h con AM/PM en ingles. */
  function fmtTime(unix, lang) {
    const d = new Date(unix * 1000);
    if (lang === 'es') return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return `${d.getHours() % 12 || 12}:${pad(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
  }

  function transcriptBody(m, T) {
    const parts = [];
    if (m.forwarded) parts.push(`[${T.forwarded}]`);
    if (m.quoted_id) {
      const who = m.quoted_sender || T.aMessage;
      parts.push(m.quoted_text ? `[${T.repliesTo} ${who}: "${trunc(m.quoted_text.replace(/\s+/g, ' '), 80)}"]` : `[${T.repliesTo} ${who}]`);
    }
    if (m.media) {
      let label = T.media[m.type] || T.file;
      if (m.media.filename) label += `: ${m.media.filename}`;
      else if (m.media.duration && (m.type === 'ptt' || m.type === 'audio' || m.type === 'video')) label += ` ${m.media.duration}s`;
      parts.push(`[${label}]`);
    } else if (m.type === 'location') {
      parts.push(m.location ? `[${T.location} ${m.location.lat},${m.location.lng}]` : `[${T.location}]`);
    } else if (m.type === 'vcard' || m.type === 'multi_vcard') {
      parts.push(`[${T.contact}]`);
    } else if (m.type === 'poll_creation') {
      parts.push(`[${T.poll}${m.poll_options ? `: ${m.poll_options.join(' / ')}` : ''}]`);
    } else if (m.type !== 'chat' && !m.text) {
      parts.push(`[${m.type}]`);
    }
    if (m.text) parts.push(m.text.replace(/\r?\n/g, '\n    '));
    return parts.join(' ');
  }

  /** Transcripcion compacta: la forma con menos tokens para que Claude la lea. */
  function transcript(info, msgs, exportedAtUnix, lang) {
    const T = TEXT[lang] || TEXT.en;
    const fd = (u) => fmtDate(u, T.lang);
    const ft = (u) => fmtTime(u, T.lang);
    const head = [`${T.chat}: ${info.name} (${T.kind[info.kind] || info.kind})`];
    if (info.participants?.length) {
      head.push(`${T.participants} (${info.participants.length}): ${info.participants.map((p) => p.name).join(', ')}`);
    }
    head.push(
      msgs.length
        ? `${T.messages}: ${msgs.length}, ${T.fromTo(fd(msgs[0].timestamp), fd(msgs[msgs.length - 1].timestamp))}`
        : `${T.messages}: 0`
    );
    head.push(`${T.exported}: ${fd(exportedAtUnix)} ${ft(exportedAtUnix)}`);
    const out = [head.join('\n')];
    let day = '';
    for (const m of msgs) {
      const key = m.datetime.slice(0, 10);
      if (key !== day) {
        out.push(`\n--- ${fd(m.timestamp)} ---`);
        day = key;
      }
      out.push(`[${ft(m.timestamp)}] ${m.sender_name}: ${transcriptBody(m, T)}`);
    }
    return out.join('\n') + '\n';
  }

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

  function csvHeader() {
    return '\ufeff' + csvRow(CSV_HEADER);
  }

  function readme(formats, lang) {
    return (TEXT[lang] || TEXT.en).readme(formats).join('\r\n');
  }

  globalThis.__WAFormat = Object.freeze({
    TEXT,
    pad,
    csvRow,
    csvHeader,
    messageCsvRow,
    transcript,
    readme,
    fmtDate,
    fmtTime,
    isoLocal,
  });
})();
