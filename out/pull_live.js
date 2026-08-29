// Live WhatsApp pull for two contacts via Baileys (linked companion device).
// Pairs by QR, requests full history sync, filters the two chats, downloads
// media, writes per-contact transcript + attachments. Nice and slow.
const { default: makeWASocket, useMultiFileAuthState, downloadMediaMessage,
        makeCacheableSignalKeyStore, DisconnectReason, jidNormalizedUser } =
        require('@whiskeysockets/baileys');
const P = require('pino')({ level: 'silent' });
const QR = require('qrcode');
const fs = require('fs'); const path = require('path');

const OUT = '/mnt/projects/dev/whatsapp-bridge/out';
const AUTH = path.join(OUT, 'auth');
const STATUS = path.join(OUT, 'status.json');
const QRPNG = path.join(OUT, 'qr.png');

// target contacts: phone -> label
const TARGETS = { '17867021019': 'brook', '19544946315': 'gio' };
const isTarget = (jid) => {
  if (!jid) return null;
  const num = jid.split('@')[0].split(':')[0].split('.')[0];
  return TARGETS[num] || null;
};

const store = { brook: new Map(), gio: new Map() };  // id -> message
let contactsByJid = {};
function status(o){ fs.writeFileSync(STATUS, JSON.stringify({ t: new Date().toISOString(), ...o }, null, 2)); }
function counts(){ return { brook: store.brook.size, gio: store.gio.size }; }

function collect(msgs, why){
  let added = 0;
  for (const m of (msgs||[])) {
    const label = isTarget(m.key?.remoteJid);
    if (!label) continue;
    const id = m.key?.id || JSON.stringify(m.key);
    if (!store[label].has(id)) { store[label].set(id, m); added++; }
  }
  if (added) status({ phase: 'collecting', why, counts: counts() });
}

async function start(){
  fs.mkdirSync(AUTH, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH);
  const sock = makeWASocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, P) },
    logger: P,
    printQRInTerminal: false,
    syncFullHistory: true,
    markOnlineOnConnect: false,
    browser: ['Ubuntu', 'Chrome', '120.0.0'],
  });
  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (u) => {
    const { connection, qr, lastDisconnect } = u;
    if (qr) {
      await QR.toFile(QRPNG, qr, { margin: 2, scale: 8 });
      status({ phase: 'awaiting_qr_scan', qr_png: QRPNG });
      console.log('QR_READY');
    }
    if (connection === 'open') { status({ phase: 'connected', counts: counts() }); console.log('CONNECTED'); }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      status({ phase: 'closed', code, counts: counts() });
      if (code !== DisconnectReason.loggedOut) { setTimeout(start, 3000); }
    }
  });

  sock.ev.on('contacts.upsert', (cs) => { for (const c of cs) contactsByJid[c.id] = c; });
  sock.ev.on('contacts.set', ({ contacts }) => { for (const c of (contacts||[])) contactsByJid[c.id] = c; });

  sock.ev.on('messaging-history.set', ({ chats, contacts, messages, isLatest, progress }) => {
    for (const c of (contacts||[])) contactsByJid[c.id] = c;
    collect(messages, 'history-sync');
    status({ phase: 'history_sync', isLatest, progress, counts: counts() });
    console.log(`HISTORY progress=${progress} isLatest=${isLatest} counts=${JSON.stringify(counts())}`);
  });
  sock.ev.on('messages.upsert', ({ messages }) => collect(messages, 'upsert'));

  // export loop: wait until history seems settled, then write
  let stableTicks = 0, lastTotal = -1;
  const timer = setInterval(async () => {
    const total = store.brook.size + store.gio.size;
    if (total === lastTotal && total > 0) stableTicks++; else stableTicks = 0;
    lastTotal = total;
    if (stableTicks >= 6) {   // ~30s no change
      clearInterval(timer);
      status({ phase: 'exporting', counts: counts() });
      console.log('EXPORTING');
      await exportAll(sock);
      status({ phase: 'done', counts: counts() });
      console.log('DONE');
    }
  }, 5000);
}

function tsFmt(sec){ try { return new Date(Number(sec)*1000).toISOString().replace('T',' ').slice(0,19); } catch { return String(sec); } }
function bodyOf(m){
  const msg = m.message || {};
  return msg.conversation || msg.extendedTextMessage?.text ||
         msg.imageMessage?.caption || msg.videoMessage?.caption ||
         msg.documentMessage?.caption || null;
}
function mediaNode(m){
  const msg = m.message || {};
  return msg.imageMessage || msg.videoMessage || msg.audioMessage ||
         msg.documentMessage || msg.stickerMessage || null;
}
function mediaType(m){
  const msg = m.message || {};
  for (const t of ['imageMessage','videoMessage','audioMessage','documentMessage','stickerMessage'])
    if (msg[t]) return t.replace('Message','');
  return null;
}

async function exportAll(sock){
  for (const [num, label] of Object.entries(TARGETS)) {
    const dir = path.join(OUT, label); const adir = path.join(dir, 'attachments');
    fs.mkdirSync(adir, { recursive: true });
    const msgs = [...store[label].values()].sort((a,b)=>Number(a.messageTimestamp||0)-Number(b.messageTimestamp||0));
    const lines = [`# WhatsApp transcript — ${label} (+${num})`, `# ${msgs.length} messages`, ''];
    let mediaN = 0;
    for (const m of msgs) {
      const who = m.key?.fromMe ? 'Me' : (m.pushName || label);
      const ts = tsFmt(m.messageTimestamp);
      const mtype = mediaType(m);
      let text = bodyOf(m);
      if (mtype) {
        let fn = `${label}_${ts.replace(/[: ]/g,'-')}_${m.key?.id?.slice(0,8)||mediaN}`;
        const ext = { image:'.jpg', video:'.mp4', audio:'.ogg', document:'', sticker:'.webp' }[mtype] || '';
        const node = mediaNode(m);
        if (node?.fileName) fn = fn + '_' + node.fileName; else fn = fn + ext;
        try {
          const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: P, reuploadRequest: sock.updateMediaMessage });
          fs.writeFileSync(path.join(adir, fn), buf); mediaN++;
          await new Promise(r=>setTimeout(r, 1200));   // nice and slow
        } catch (e) {
          fs.appendFileSync(path.join(dir,'media_errors.log'), `${m.key?.id} ${mtype} ${e.message}\n`);
          fn = `<download failed: ${e.message}>`;
        }
        lines.push(`[${ts}] ${who}: <${mtype}: ${fn}>${text? ' "'+text+'"':''}`);
      } else if (text) {
        lines.push(`[${ts}] ${who}: ${text}`);
      } else {
        const kind = Object.keys(m.message||{})[0] || 'unknown';
        lines.push(`[${ts}] ${who}: <${kind}>`);
      }
    }
    fs.writeFileSync(path.join(dir, 'chat.txt'), lines.join('\n')+'\n');
    status({ phase: 'wrote', label, messages: msgs.length, media: mediaN, counts: counts() });
    console.log(`WROTE ${label}: ${msgs.length} msgs, ${mediaN} media`);
  }
}

start().catch(e => { status({ phase:'error', error: e.message }); console.error(e); });
