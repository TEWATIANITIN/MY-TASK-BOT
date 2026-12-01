/**
 * WhatsTask Auto-Followup Bot (Final v3.8 - Auto Private GitHub Gist Cloud Backup + Clean Single-Task Messages)
 *
 * KEY UPGRADES IN v3.8:
 * 1. NEVER LOGS OUT ON RENDER FREE TIER RESTARTS (100% Free Automatic Cloud Backup):
 *    - Render Free Tier recycles containers every few days and wipes local disk (`auth_info_baileys` & `tasks_data.json`).
 *    - Just add ONE Environment Variable in Render: `GITHUB_TOKEN` (a GitHub Personal Access Token with `gist` scope).
 *    - The bot automatically creates/finds a PRIVATE (Secret) GitHub Gist ("WhatsTask Bot Cloud Backup"), backs up your WhatsApp login session (gzip-compressed) + tasks whenever they change, and automatically restores them on every Render restart!
 *    - Zero extra npm packages required (uses built-in Node.js `https` & `zlib`).
 * 2. FIXED STUCK "Generating QR Code..." STATE:
 *    - Added a 35-second connection watchdog so `startWhatsApp()` can never get stuck indefinitely.
 * 3. Preserves all v3.7 features:
 *    - 1 message = 1 single task with exact original text & formatting (no splitting, no prepending headers, no #ID numbers in WhatsApp).
 *    - Sequential `⏰ *Reminder 1:*`, `⏰ *Reminder 2:*`, `⏰ *Reminder 3:*` numbering.
 *    - 100% silent on employee replies (no auto-replies), Default 24h interval, Strict 9 AM - 6 PM IST auto-window.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const pino = require('pino');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  Browsers
} = require('@whiskeysockets/baileys');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const DATA_FILE = path.join(__dirname, 'tasks_data.json');
const AUTH_FOLDER = path.join(__dirname, 'auth_info_baileys');
const silentLogger = pino({ level: 'silent' });

const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const GIST_DESCRIPTION = 'WhatsTask Bot Cloud Backup (Auto-Managed Private)';
let activeGistId = (process.env.GIST_ID || '').trim() || null;
let cloudBackupStatus = GITHUB_TOKEN ? 'Connecting...' : 'Not Configured (Add GITHUB_TOKEN in Render)';
let cloudSyncTimer = null;
let isSyncingToCloud = false;

let detectedSelfUrl = process.env.RENDER_EXTERNAL_URL || null;

let store = {
  nextId: 101,
  lidToPnMap: {},
  settings: {
    quietHoursEnabled: true, // Strictly 9:00 AM to 6:00 PM IST (No reminders 6 PM - 9 AM)
    quietStartHour: 18,      // 6:00 PM IST
    quietEndHour: 9,         // 9:00 AM IST
    requireManagerApproval: true
  },
  tasks: []
};

// --- GitHub Gist REST API Helper (Zero external dependencies!) ---
function githubApiRequest(method, apiPath, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const bodyStr = bodyObj ? JSON.stringify(bodyObj) : null;
    const options = {
      hostname: 'api.github.com',
      path: apiPath,
      method,
      headers: {
        'User-Agent': 'WhatsTask-Bot-v3.8',
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${GITHUB_TOKEN}`,
        'X-GitHub-Api-Version': '2022-11-28'
      }
    };
    if (bodyStr) {
      options.headers['Content-Type'] = 'application/json';
      options.headers['Content-Length'] = Buffer.byteLength(bodyStr);
    }

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = data ? JSON.parse(data) : {};
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            reject(new Error(`GitHub API ${res.statusCode}: ${parsed.message || data.slice(0, 120)}`));
          }
        } catch (e) {
          reject(new Error(`GitHub API parse error (${res.statusCode})`));
        }
      });
    });

    req.setTimeout(15000, () => {
      req.destroy(new Error('GitHub API request timed out'));
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// Pack auth_info_baileys folder into a compact gzipped base64 string
function packAuthFolderToBase64() {
  if (!fs.existsSync(AUTH_FOLDER)) return '';
  const files = fs.readdirSync(AUTH_FOLDER);
  const bundle = {};
  let count = 0;
  for (const f of files) {
    const fullPath = path.join(AUTH_FOLDER, f);
    try {
      if (fs.statSync(fullPath).isFile()) {
        bundle[f] = fs.readFileSync(fullPath, 'utf8');
        count++;
      }
    } catch (e) {}
  }
  if (count === 0) return '';
  const jsonBuf = Buffer.from(JSON.stringify(bundle), 'utf8');
  return zlib.gzipSync(jsonBuf).toString('base64');
}

// Unpack gzipped base64 string back into auth_info_baileys folder
function unpackBase64ToAuthFolder(b64Str) {
  if (!b64Str || !b64Str.trim()) return 0;
  try {
    const gzBuf = Buffer.from(b64Str.trim(), 'base64');
    const jsonStr = zlib.gunzipSync(gzBuf).toString('utf8');
    const bundle = JSON.parse(jsonStr);
    if (!fs.existsSync(AUTH_FOLDER)) {
      fs.mkdirSync(AUTH_FOLDER, { recursive: true });
    }
    let restoredCount = 0;
    for (const [filename, content] of Object.entries(bundle)) {
      const safeName = path.basename(filename);
      fs.writeFileSync(path.join(AUTH_FOLDER, safeName), content, 'utf8');
      restoredCount++;
    }
    return restoredCount;
  } catch (e) {
    console.error('Failed to unpack cloud auth backup:', e.message);
    return 0;
  }
}

// Restore tasks_data.json and auth_info_baileys from Private GitHub Gist on startup
async function restoreFromCloudBackup() {
  if (!GITHUB_TOKEN) return;
  try {
    let gistData = null;

    if (activeGistId) {
      gistData = await githubApiRequest('GET', `/gists/${activeGistId}`);
    } else {
      const gists = await githubApiRequest('GET', '/gists?per_page=50');
      const existing = Array.isArray(gists)
        ? gists.find(g => g.description === GIST_DESCRIPTION)
        : null;
      if (existing) {
        activeGistId = existing.id;
        gistData = await githubApiRequest('GET', `/gists/${activeGistId}`);
      } else {
        // Create a brand new SECRET (private) Gist automatically
        const created = await githubApiRequest('POST', '/gists', {
          description: GIST_DESCRIPTION,
          public: false,
          files: {
            'tasks_data.json': { content: JSON.stringify(store, null, 2) }
          }
        });
        activeGistId = created.id;
        cloudBackupStatus = 'Active (Private Gist Created)';
        console.log('☁️ Created new Private GitHub Gist for backup:', activeGistId);
        return;
      }
    }

    if (gistData && gistData.files) {
      // Restore tasks_data.json
      const tasksFile = gistData.files['tasks_data.json'];
      if (tasksFile && tasksFile.content) {
        fs.writeFileSync(DATA_FILE, tasksFile.content, 'utf8');
        console.log('☁️ Restored tasks_data.json from Private GitHub Gist.');
      }

      // Restore auth_info_baileys (only if local folder doesn't already have creds.json)
      const authFile = gistData.files['auth_backup.gz.b64'];
      const hasLocalCreds = fs.existsSync(path.join(AUTH_FOLDER, 'creds.json'));
      if (!hasLocalCreds && authFile && authFile.content && authFile.content !== 'EMPTY') {
        const count = unpackBase64ToAuthFolder(authFile.content);
        console.log(`☁️ Restored ${count} WhatsApp auth files from Private GitHub Gist!`);
      }
      cloudBackupStatus = 'Active (Restored from Private Gist)';
    }
  } catch (err) {
    console.error('⚠️ Cloud restore error:', err.message);
    cloudBackupStatus = `Error: ${err.message.slice(0, 60)}`;
  }
}

// Debounced sync to Private GitHub Gist (runs 6 seconds after changes to avoid rate limits)
function scheduleCloudSync(forceClearAuth = false) {
  if (!GITHUB_TOKEN) return;
  if (cloudSyncTimer) clearTimeout(cloudSyncTimer);
  cloudSyncTimer = setTimeout(() => {
    syncToCloudNow(forceClearAuth).catch(() => {});
  }, forceClearAuth ? 500 : 6000);
}

async function syncToCloudNow(forceClearAuth = false) {
  if (!GITHUB_TOKEN || isSyncingToCloud) return;
  isSyncingToCloud = true;
  try {
    if (!activeGistId) {
      await restoreFromCloudBackup();
      if (!activeGistId) return;
    }

    const filesPayload = {
      'tasks_data.json': { content: JSON.stringify(store, null, 2) }
    };

    if (forceClearAuth) {
      filesPayload['auth_backup.gz.b64'] = { content: 'EMPTY' };
    } else {
      const packed = packAuthFolderToBase64();
      if (packed) {
        filesPayload['auth_backup.gz.b64'] = { content: packed };
      }
    }

    await githubApiRequest('PATCH', `/gists/${activeGistId}`, {
      description: GIST_DESCRIPTION,
      files: filesPayload
    });
    cloudBackupStatus = `Active (Synced ${formatISTTime(Date.now())})`;
  } catch (err) {
    console.error('⚠️ Cloud sync error:', err.message);
    cloudBackupStatus = `Sync Error (${formatISTTime(Date.now())})`;
  } finally {
    isSyncingToCloud = false;
  }
}

function loadStore() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.tasks)) {
        store = {
          ...store,
          ...parsed,
          lidToPnMap: { ...(store.lidToPnMap || {}), ...(parsed.lidToPnMap || {}) },
          settings: {
            ...store.settings,
            ...(parsed.settings || {}),
            quietHoursEnabled: true,
            quietStartHour: 18,
            quietEndHour: 9
          }
        };
      }
    }
  } catch (e) {
    console.error('Error loading store:', e.message);
  }
}

function saveStore() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2), 'utf8');
    scheduleCloudSync(false);
  } catch (e) {
    console.error('Error saving store:', e.message);
  }
}

function normalizeJid(jid) {
  if (!jid || typeof jid !== 'string') return jid;
  const clean = jid.replace(/:\d+@/, '@');
  if (clean.endsWith('@lid') && store.lidToPnMap && store.lidToPnMap[clean]) {
    return store.lidToPnMap[clean];
  }
  return clean;
}

function extractPhoneJidFromText(text) {
  if (!text) return null;
  const m = text.match(/@(91\d{10})\b/);
  if (m) return `${m[1]}@s.whatsapp.net`;
  return null;
}

function resolveCanonicalChatIds(msg) {
  const rawRemote = normalizeJid(msg.key.remoteJid);
  const rawSenderPn = normalizeJid(
    msg.key.senderPn ||
    msg.key.participantPn ||
    (msg.key.participant && msg.key.participant.endsWith('@s.whatsapp.net') ? msg.key.participant : null)
  );
  const rawParticipantLid = normalizeJid(
    msg.key.participant && msg.key.participant.endsWith('@lid') ? msg.key.participant : null
  );

  if (rawRemote && rawRemote.endsWith('@lid') && rawSenderPn && rawSenderPn.endsWith('@s.whatsapp.net')) {
    store.lidToPnMap[rawRemote] = rawSenderPn;
  }
  if (rawParticipantLid && rawSenderPn && rawSenderPn.endsWith('@s.whatsapp.net')) {
    store.lidToPnMap[rawParticipantLid] = rawSenderPn;
  }

  if (rawRemote && rawRemote.endsWith('@lid')) {
    const mappedPn = store.lidToPnMap[rawRemote] || rawSenderPn;
    if (mappedPn && mappedPn.endsWith('@s.whatsapp.net')) {
      return { primaryChatId: mappedPn, altChatId: rawRemote };
    }
  }

  return { primaryChatId: rawRemote, altChatId: rawSenderPn || rawParticipantLid || null };
}

function repairLoadedTasks() {
  const chatIntervalSyncMap = new Map();
  for (const t of store.tasks) {
    if (t.status !== 'completed') {
      t.chatId = normalizeJid(t.chatId);
      t.altChatId = normalizeJid(t.altChatId);

      if (t.chatId && t.chatId.endsWith('@lid') && t.altChatId && t.altChatId.endsWith('@s.whatsapp.net')) {
        const oldLid = t.chatId;
        t.chatId = t.altChatId;
        t.altChatId = oldLid;
      }

      if (t.chatId && (t.chatId.endsWith('@s.whatsapp.net') || t.chatId.endsWith('@g.us'))) {
        t.chatIdLocked = true;
      }

      if (t.chatId && !t.chatId.endsWith('@g.us')) {
        t.mentions = [];
      }

      t.status = 'in_progress';
      if (typeof t.reminderCount !== 'number') {
        t.reminderCount = 0;
      }

      if (!t.nextNudgeAt) {
        t.nextNudgeAt = Date.now() + (t.intervalMins || 1440) * 60000;
      }

      const syncKey = `${t.chatId}_${t.intervalMins}`;
      if (!chatIntervalSyncMap.has(syncKey)) {
        chatIntervalSyncMap.set(syncKey, t.nextNudgeAt);
      } else {
        const refTime = chatIntervalSyncMap.get(syncKey);
        if (Math.abs(t.nextNudgeAt - refTime) <= 5 * 60000) {
          t.nextNudgeAt = refTime;
        }
      }
    }
  }
}

function getISTDate() {
  const now = new Date();
  const utcMs = now.getTime() + now.getTimezoneOffset() * 60000;
  return new Date(utcMs + 5.5 * 3600000);
}

function formatISTTime(timestampMs) {
  if (!timestampMs) return 'Never';
  const d = new Date(timestampMs);
  const utcMs = d.getTime() + d.getTimezoneOffset() * 60000;
  const ist = new Date(utcMs + 5.5 * 3600000);
  return ist.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
}

function isQuietHours() {
  const ist = getISTDate();
  const hour = ist.getHours();
  const start = store.settings.quietStartHour; // 18 (6:00 PM IST)
  const end = store.settings.quietEndHour;     // 9  (9:00 AM IST)
  if (start > end) {
    return hour >= start || hour < end;
  }
  return hour >= start && hour < end;
}

let sock = null;
let currentQR = null;
let currentPairingCode = null;
let isConnected = false;
let isConnecting = false;
let connectStartedAt = 0;
let reconnectTimer = null;
let botOwnJid = null;
let isCheckingReminders = false;

const sentByBotMessageIds = new Set();
const sentMessagesForRetry = new Map();
const groupMetadataCache = new Map();
let sendQueuePromise = Promise.resolve();
let credsSaveQueue = Promise.resolve();

function clearAuthFolder() {
  try {
    if (fs.existsSync(AUTH_FOLDER)) {
      fs.rmSync(AUTH_FOLDER, { recursive: true, force: true });
      console.log('🧹 Cleared auth_info_baileys folder for fresh session.');
    }
  } catch (e) {
    console.error('Failed to clear auth folder:', e.message);
  }
}

function withTimeout(promise, ms, timeoutMsg) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(timeoutMsg)), ms);
    promise
      .then(val => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch(err => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

function buildGroupMentions(text, savedMentions = []) {
  const mentionSet = new Set(Array.isArray(savedMentions) ? savedMentions : []);
  const matches = (text || '').matchAll(/@(\d{10,18})\b/g);
  for (const m of matches) {
    const num = m[1];
    const alreadyHas = Array.from(mentionSet).some(j => j.startsWith(num + '@'));
    if (!alreadyHas) {
      if (num.length >= 13) {
        mentionSet.add(`${num}@lid`);
      } else {
        mentionSet.add(`${num}@s.whatsapp.net`);
      }
    }
  }
  return Array.from(mentionSet);
}

function sendWhatsAppMessage(rawJid, text, savedMentions = [], fallbackJid = null) {
  sendQueuePromise = sendQueuePromise
    .catch(() => {})
    .then(async () => {
      if (!sock || !isConnected) {
        console.log(`[Offline - Holding Message for ${rawJid}]`);
        return null;
      }

      let jid = normalizeJid(rawJid);
      const normFallback = normalizeJid(fallbackJid);

      if (jid && jid.endsWith('@lid') && normFallback && normFallback.endsWith('@s.whatsapp.net')) {
        jid = normFallback;
      }

      const isGroup = jid && jid.endsWith('@g.us');
      const groupMentions = isGroup ? buildGroupMentions(text, savedMentions) : [];
      const payload = isGroup && groupMentions.length > 0
        ? { text, mentions: groupMentions }
        : { text };

      try {
        if (!isGroup && typeof sock.assertSessions === 'function') {
          try {
            await withTimeout(sock.assertSessions([jid], false), 5000, 'assertSessions timeout');
          } catch (e) {}
        }

        const sent = await withTimeout(
          sock.sendMessage(jid, payload),
          20000,
          'sendMessage timed out after 20s'
        );

        if (sent && sent.key && sent.key.id) {
          const id = sent.key.id;
          sentByBotMessageIds.add(id);
          sentMessagesForRetry.set(id, sent.message || { conversation: text });

          if (sentByBotMessageIds.size > 1000) {
            const first = sentByBotMessageIds.values().next().value;
            sentByBotMessageIds.delete(first);
          }
          if (sentMessagesForRetry.size > 1000) {
            const firstKey = sentMessagesForRetry.keys().next().value;
            sentMessagesForRetry.delete(firstKey);
          }
        }
        await new Promise(r => setTimeout(r, 1500));
        return { sent: sent || { ok: true }, usedJid: jid };
      } catch (err) {
        console.error(`⚠️ Primary send error (${jid}):`, err.message);

        if (normFallback && normFallback !== jid && sock && isConnected) {
          try {
            console.log(`🔄 Retrying via fallback JID: ${normFallback}`);
            const sentFallback = await withTimeout(
              sock.sendMessage(normFallback, { text }),
              15000,
              'Fallback sendMessage timed out'
            );
            if (sentFallback && sentFallback.key && sentFallback.key.id) {
              const fId = sentFallback.key.id;
              sentByBotMessageIds.add(fId);
              sentMessagesForRetry.set(fId, sentFallback.message || { conversation: text });
            }
            await new Promise(r => setTimeout(r, 1500));
            return { sent: sentFallback || { ok: true }, usedJid: normFallback };
          } catch (err2) {
            console.error(`❌ Fallback send also failed (${normFallback}):`, err2.message);
          }
        }

        await new Promise(r => setTimeout(r, 1000));
        return null;
      }
    });
  return sendQueuePromise;
}

function formatCleanTaskMessage(tasksList, isReminder = false, reminderNumber = 1) {
  const header = isReminder ? `⏰ *Reminder ${reminderNumber}:*` : '📌 *Task:*';
  if (tasksList.length === 1) {
    const body = (tasksList[0].title || '').trim();
    return body.includes('\n') ? `${header}\n\n${body}` : `${header} ${body}`;
  }
  const blocks = tasksList
    .map(t => (t.title || '').trim())
    .join('\n\n---\n\n');
  return `${header}\n\n${blocks}`;
}

async function triggerBatchReminder(tasksList, isManual = false) {
  if (!Array.isArray(tasksList) || tasksList.length === 0) return false;

  const now = Date.now();
  const firstTask = tasksList[0];
  firstTask.chatId = normalizeJid(firstTask.chatId);
  firstTask.altChatId = normalizeJid(firstTask.altChatId);

  if (firstTask.chatId && firstTask.chatId.endsWith('@lid') && firstTask.altChatId && firstTask.altChatId.endsWith('@s.whatsapp.net')) {
    const tmp = firstTask.chatId;
    firstTask.chatId = firstTask.altChatId;
    firstTask.altChatId = tmp;
  }

  const allMentions = [];
  for (const t of tasksList) {
    if (Array.isArray(t.mentions)) allMentions.push(...t.mentions);
  }

  const nextReminderNum = Math.max(...tasksList.map(t => t.reminderCount || 0)) + 1;
  const messageText = formatCleanTaskMessage(tasksList, true, nextReminderNum);

  const sentResult = await sendWhatsAppMessage(
    firstTask.chatId,
    messageText,
    allMentions,
    firstTask.altChatId
  );

  if (sentResult) {
    const finishNow = Date.now();
    for (const t of tasksList) {
      t.reminderCount = nextReminderNum;
      t.lastNudgeAt = finishNow;
      t.nextNudgeAt = finishNow + (t.intervalMins || 1440) * 60000;
      t.lastSendError = null;
    }
    saveStore();
    console.log(`✅ Sent clean reminder for ${tasksList.length} task(s) [${tasksList.map(t => '#' + t.id).join(', ')}] to ${sentResult.usedJid}`);
    return true;
  } else {
    for (const t of tasksList) {
      t.lastSendError = isConnected ? `Retry in 30s (${formatISTTime(now)})` : 'Waiting for WhatsApp connection';
    }
    saveStore();
    return false;
  }
}

async function checkAndSendDueReminders() {
  if (isCheckingReminders) return;
  if (!sock || !isConnected) return;
  if (isQuietHours()) return;

  isCheckingReminders = true;
  try {
    const now = Date.now();
    const dueTasks = store.tasks.filter(
      t => t.status !== 'completed' && (!t.nextNudgeAt || t.nextNudgeAt <= now)
    );

    if (dueTasks.length === 0) return;

    const groupedByChat = new Map();
    const includedTaskIds = new Set();

    for (const task of dueTasks) {
      const normChatId = normalizeJid(task.chatId);
      if (!groupedByChat.has(normChatId)) {
        groupedByChat.set(normChatId, []);
      }
      if (!includedTaskIds.has(task.id)) {
        groupedByChat.get(normChatId).push(task);
        includedTaskIds.add(task.id);
      }

      const siblings = store.tasks.filter(
        s =>
          s.status !== 'completed' &&
          !includedTaskIds.has(s.id) &&
          normalizeJid(s.chatId) === normChatId &&
          s.intervalMins === task.intervalMins &&
          s.nextNudgeAt &&
          s.nextNudgeAt <= now + 120000
      );
      for (const sib of siblings) {
        groupedByChat.get(normChatId).push(sib);
        includedTaskIds.add(sib.id);
      }
    }

    for (const [, chatTasks] of groupedByChat.entries()) {
      if (isQuietHours() || !isConnected) break;
      chatTasks.sort((a, b) => a.id - b.id);
      await triggerBatchReminder(chatTasks, false);
    }
  } catch (e) {
    console.error('Error in checkAndSendDueReminders:', e.message);
  } finally {
    isCheckingReminders = false;
  }
}

app.use((req, res, next) => {
  if (!detectedSelfUrl && req.headers.host && !req.headers.host.includes('localhost')) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    detectedSelfUrl = `${proto}://${req.headers.host}`;
    console.log('🌐 Auto-detected Keep-Alive URL:', detectedSelfUrl);
  }
  checkAndSendDueReminders().catch(() => {});
  next();
});

function cleanTaskText(rawText) {
  return rawText
    .replace(/^(?:task|टास्क)\s*:\s*/i, '')
    .replace(/\[(\d+\s*(?:m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days))\]/gi, '')
    .trim();
}

function parseIntervalMinutes(rawText, defaultMins = 1440) {
  const m = rawText.match(/\[(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\]/i);
  if (m) {
    const val = parseInt(m[1], 10);
    const unit = m[2].toLowerCase();
    if (unit.startsWith('m')) return Math.max(5, val);
    if (unit.startsWith('h')) return val * 60;
    if (unit.startsWith('d')) return val * 1440;
  }

  const nat = rawText.match(/(?:every|har|हर)\s*(\d+)\s*(m|min|mins|minute|minutes|मिनट|h|hr|hrs|hour|hours|घंटे|घंटा|d|day|days|दिन)/i);
  if (nat) {
    const val = parseInt(nat[1], 10);
    const unit = nat[2].toLowerCase();
    if (unit.startsWith('m') || unit.includes('मिनट')) return Math.max(5, val);
    if (unit.startsWith('h') || unit.includes('घंट')) return val * 60;
    if (unit.startsWith('d') || unit.includes('दिन')) return val * 1440;
  }

  return defaultMins;
}

// Keep the ENTIRE message as ONE single task exactly as written
function extractMultipleTasks(rawBody) {
  const exactBody = cleanTaskText(rawBody);
  return exactBody ? [exactBody] : [];
}

function parseBossCloseCommand(text) {
  const raw = (text || '').trim();
  const lower = raw.toLowerCase();

  if (raw.startsWith('📌') || raw.startsWith('⏰') || raw.startsWith('✅')) {
    return null;
  }

  if (/^(?:approve|close|final\s*done)\b/i.test(lower)) {
    if (/\ball\b/i.test(lower)) {
      return { type: 'close_all' };
    }
    const ids = Array.from(lower.matchAll(/(?:#|task\s*)?(\d{3,4})\b/g)).map(m => parseInt(m[1], 10));
    if (ids.length > 0) {
      return { type: 'close_ids', targetIds: ids };
    }
  }

  return null;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatIntervalLabel(mins) {
  if (mins >= 1440 && mins % 1440 === 0) return `Every ${mins / 1440} Day(s) (24 Hours)`;
  if (mins >= 60 && mins % 60 === 0) return `Every ${mins / 60} Hour(s)`;
  return `Every ${mins} Mins`;
}

function formatNextDueInfo(nextNudgeAt) {
  if (isQuietHours()) {
    return '🌙 Paused (6 PM - 9 AM) • Resumes at 9:00 AM';
  }
  if (!nextNudgeAt) return 'Due now';
  const diffMs = nextNudgeAt - Date.now();
  if (diffMs <= 0) {
    return isConnected ? '⚡ Sending now...' : '⏳ Waiting for WhatsApp Link';
  }
  const minsLeft = Math.ceil(diffMs / 60000);
  if (minsLeft < 60) return `Next in ${minsLeft} min(s)`;
  const hrs = Math.floor(minsLeft / 60);
  const remMins = minsLeft % 60;
  return `Next in ${hrs}h ${remMins}m`;
}

async function startWhatsApp() {
  // Watchdog: if isConnecting has been stuck for >35 seconds without opening or QR, allow retry
  if (isConnecting && Date.now() - connectStartedAt < 35000) return;
  isConnecting = true;
  connectStartedAt = Date.now();

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  try {
    if (sock) {
      try {
        sock.ev.removeAllListeners('connection.update');
        sock.ev.removeAllListeners('creds.update');
        sock.ev.removeAllListeners('messages.upsert');
        sock.ws?.close();
      } catch (e) {}
      sock = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
    let version = [2, 3000, 1015901307];
    try {
      const latest = await withTimeout(fetchLatestBaileysVersion(), 8000, 'version fetch timeout');
      if (latest && latest.version) version = latest.version;
    } catch (e) {}

    const authConfig = typeof makeCacheableSignalKeyStore === 'function'
      ? {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, silentLogger)
        }
      : state;

    sock = makeWASocket({
      version,
      auth: authConfig,
      logger: silentLogger,
      printQRInTerminal: true,
      browser: Browsers && Browsers.ubuntu ? Browsers.ubuntu('Chrome') : ['Ubuntu', 'Chrome', '20.0.04'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      retryRequestDelayMs: 350,
      maxMsgRetryCount: 5,
      cachedGroupMetadata: async (jid) => groupMetadataCache.get(jid),
      getMessage: async (key) => {
        if (key && key.id && sentMessagesForRetry.has(key.id)) {
          return sentMessagesForRetry.get(key.id);
        }
        return { conversation: '⏰ Task Reminder' };
      }
    });

    sock.ev.on('creds.update', () => {
      credsSaveQueue = credsSaveQueue
        .catch(() => {})
        .then(async () => {
          await saveCreds();
          scheduleCloudSync(false);
        })
        .catch(err => console.error('saveCreds error:', err.message));
    });

    sock.ev.on('groups.update', (updates) => {
      for (const u of updates) {
        if (u.id) groupMetadataCache.set(u.id, u);
      }
    });

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        currentQR = qr;
        isConnected = false;
        isConnecting = false;
        console.log('📲 New QR Code generated.');
      }

      if (connection === 'open') {
        currentQR = null;
        currentPairingCode = null;
        isConnected = true;
        isConnecting = false;
        botOwnJid = normalizeJid(sock.user?.id);
        console.log('✅ WhatsApp Connected as:', botOwnJid);

        for (const t of store.tasks) {
          if (t.status !== 'completed') t.lastSendError = null;
        }
        saveStore();
        scheduleCloudSync(false);

        setTimeout(() => {
          checkAndSendDueReminders().catch(() => {});
        }, 4000);
      }

      if (connection === 'close') {
        isConnected = false;
        isConnecting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        console.log(`⚠️ Connection closed (code: ${statusCode}).`);

        if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
          console.log('🔒 Device logged out from phone. Clearing auth session for fresh QR.');
          clearAuthFolder();
          scheduleCloudSync(true);
          currentQR = null;
          currentPairingCode = null;
          reconnectTimer = setTimeout(startWhatsApp, 3000);
        } else {
          console.log('🔄 Reconnecting using existing saved session (no QR needed)...');
          reconnectTimer = setTimeout(startWhatsApp, 4000);
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        if (!msg.message) continue;

        const msgId = msg.key.id;
        if (sentByBotMessageIds.has(msgId)) continue;

        const rawRemoteJid = normalizeJid(msg.key.remoteJid);
        if (!rawRemoteJid || rawRemoteJid === 'status@broadcast') continue;

        const { primaryChatId, altChatId } = resolveCanonicalChatIds(msg);
        const replyTargetJid = primaryChatId || rawRemoteJid;

        let storeUpdatedByLidMap = false;
        for (const t of store.tasks) {
          if (t.status !== 'completed' && t.chatId && t.chatId.endsWith('@lid')) {
            const normChat = normalizeJid(t.chatId);
            if (normChat && normChat.endsWith('@s.whatsapp.net')) {
              t.altChatId = t.chatId;
              t.chatId = normChat;
              t.chatIdLocked = true;
              storeUpdatedByLidMap = true;
            }
          }
        }
        if (storeUpdatedByLidMap) saveStore();

        const text =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          '';

        if (!text || !text.trim()) continue;
        const trimmed = text.trim();

        const contextInfo = msg.message.extendedTextMessage?.contextInfo;
        const mentionedJids = contextInfo?.mentionedJid || [];

        if (/^(?:task|टास्क)\s*:/i.test(trimmed)) {
          const intervalMins = parseIntervalMinutes(trimmed, 1440);
          const subTaskStrings = extractMultipleTasks(trimmed);
          const isGroupChat = replyTargetJid.endsWith('@g.us');

          if (isGroupChat && sock.groupMetadata && !groupMetadataCache.has(replyTargetJid)) {
            try {
              const meta = await sock.groupMetadata(replyTargetJid);
              if (meta) groupMetadataCache.set(replyTargetJid, meta);
            } catch (e) {}
          }

          const batchNow = Date.now();
          const sharedNextNudgeAt = batchNow + intervalMins * 60000;
          const batchId = `batch_${batchNow}`;
          const createdTasks = [];

          for (const taskTitle of subTaskStrings) {
            const phoneFromText = !isGroupChat ? extractPhoneJidFromText(taskTitle) : null;
            const finalChatId = phoneFromText || replyTargetJid;
            const groupMentions = isGroupChat ? buildGroupMentions(taskTitle, mentionedJids) : [];

            const newTask = {
              id: store.nextId++,
              batchId,
              chatId: finalChatId,
              chatIdLocked: finalChatId.endsWith('@s.whatsapp.net') || finalChatId.endsWith('@g.us'),
              altChatId: altChatId && altChatId !== finalChatId ? altChatId : rawRemoteJid,
              title: taskTitle,
              mentions: groupMentions,
              assignee: 'Team',
              progress: 0,
              status: 'in_progress',
              intervalMins,
              reminderCount: 0,
              lastNudgeAt: batchNow,
              nextNudgeAt: sharedNextNudgeAt,
              lastNote: '',
              createdAt: new Date().toISOString()
            };
            store.tasks.push(newTask);
            createdTasks.push(newTask);
          }
          saveStore();

          const cleanMessage = formatCleanTaskMessage(createdTasks, false);
          await sendWhatsAppMessage(
            createdTasks[0].chatId,
            cleanMessage,
            isGroupChat ? mentionedJids : [],
            altChatId
          );
          continue;
        }

        const closeCmd = parseBossCloseCommand(trimmed);
        if (!closeCmd) continue;

        const allActiveTasks = store.tasks.filter(t => t.status !== 'completed');
        if (allActiveTasks.length === 0) continue;

        const chatMatchedTasks = allActiveTasks.filter(
          t =>
            t.chatId === replyTargetJid ||
            t.chatId === rawRemoteJid ||
            t.altChatId === replyTargetJid ||
            t.altChatId === rawRemoteJid ||
            (altChatId && (t.chatId === altChatId || t.altChatId === altChatId))
        );

        if (closeCmd.type === 'close_all') {
          if (chatMatchedTasks.length === 0) continue;
          chatMatchedTasks.forEach(t => {
            t.status = 'completed';
            t.progress = 100;
          });
          saveStore();
          await sendWhatsAppMessage(
            replyTargetJid,
            `✅ Closed (${chatMatchedTasks.length} tasks)`
          );
          continue;
        }

        if (closeCmd.type === 'close_ids') {
          const closedList = [];
          for (const idNum of closeCmd.targetIds) {
            const t = allActiveTasks.find(x => x.id === idNum);
            if (t) {
              t.status = 'completed';
              t.progress = 100;
              closedList.push(t);
            }
          }
          if (closedList.length > 0) {
            saveStore();
            const closedIdsStr = closedList.map(t => `#${t.id}`).join(', ');
            await sendWhatsAppMessage(
              closedList[0].chatId,
              `✅ Closed (${closedIdsStr})`,
              [],
              closedList[0].altChatId
            );
          }
          continue;
        }
      }
    });
  } catch (err) {
    console.error('WhatsApp init error:', err.message);
    isConnecting = false;
    reconnectTimer = setTimeout(startWhatsApp, 5000);
  }
}

// --- Background Reminder Scheduler (Checks every 30 seconds, sends ONLY between 9:00 AM and 6:00 PM IST) ---
setInterval(() => {
  checkAndSendDueReminders().catch(err => {
    console.error('Scheduler error:', err.message);
  });
}, 30000);

// --- Internal Keep-Alive Self-Ping (Every 4 minutes) ---
setInterval(() => {
  const targetUrl = detectedSelfUrl || process.env.RENDER_EXTERNAL_URL;
  if (targetUrl) {
    const client = targetUrl.startsWith('https') ? https : http;
    client.get(`${targetUrl}/api/status`, (res) => {
      res.resume();
    }).on('error', () => {});
  }
}, 4 * 60 * 1000);

app.get('/api/status', (req, res) => {
  const qrImageUrl = currentQR
    ? `https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=${encodeURIComponent(currentQR)}`
    : '';
  res.json({
    isConnected,
    qrImageUrl,
    pairingCode: currentPairingCode || null,
    isQuietHours: isQuietHours(),
    cloudBackupStatus,
    activeTasksCount: store.tasks.filter(t => t.status !== 'completed').length
  });
});

app.post('/api/remind/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const task = store.tasks.find(t => t.id === id && t.status !== 'completed');
  if (task) {
    await triggerBatchReminder([task], true);
  }
  res.redirect('/?reminded=' + id);
});

app.post('/api/remind-chat', async (req, res) => {
  const { chatId } = req.body;
  const normTarget = normalizeJid(chatId);
  const chatTasks = store.tasks.filter(
    t => t.status !== 'completed' && normalizeJid(t.chatId) === normTarget
  );
  if (chatTasks.length > 0) {
    chatTasks.sort((a, b) => a.id - b.id);
    await triggerBatchReminder(chatTasks, true);
  }
  res.redirect('/?reminded=all');
});

app.post('/api/pair-phone', async (req, res) => {
  try {
    const rawPhone = (req.body.pairPhone || '').replace(/\D/g, '');
    if (!rawPhone || rawPhone.length < 10) {
      return res.redirect('/?error=invalid_phone');
    }
    const phoneWithCountry = rawPhone.length === 10 ? `91${rawPhone}` : rawPhone;

    if (!sock) {
      await startWhatsApp();
    }
    await new Promise(r => setTimeout(r, 1500));

    if (sock && typeof sock.requestPairingCode === 'function') {
      const code = await sock.requestPairingCode(phoneWithCountry);
      currentPairingCode = code?.match(/.{1,4}/g)?.join('-') || code;
      console.log(`🔑 Generated Pairing Code for ${phoneWithCountry}: ${currentPairingCode}`);
    }
    res.redirect('/');
  } catch (err) {
    console.error('Pairing code error:', err.message);
    res.redirect('/?error=pair_failed');
  }
});

app.post('/api/reset-session', async (req, res) => {
  try {
    isConnected = false;
    isConnecting = false;
    currentQR = null;
    currentPairingCode = null;
    if (sock) {
      try {
        sock.ws?.close();
      } catch (e) {}
      sock = null;
    }
    clearAuthFolder();
    scheduleCloudSync(true);
    setTimeout(startWhatsApp, 1000);
  } catch (e) {}
  res.redirect('/');
});

app.post('/api/assign', async (req, res) => {
  const { employeeName, phone, details, intervalMins } = req.body;
  if (!phone || !details) return res.redirect('/');

  const cleanPhone = phone.replace(/\D/g, '');
  const finalPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
  const jid = finalPhone.endsWith('@g.us') ? finalPhone : `${finalPhone}@s.whatsapp.net`;
  const mins = parseInt(intervalMins, 10) || 1440;

  const subTasks = extractMultipleTasks(details);
  const batchNow = Date.now();
  const sharedNextNudgeAt = batchNow + mins * 60000;
  const batchId = `batch_${batchNow}`;
  const createdTasks = [];

  for (const title of subTasks) {
    const newTask = {
      id: store.nextId++,
      batchId,
      chatId: jid,
      chatIdLocked: true,
      title: title,
      mentions: [],
      assignee: employeeName || 'Employee',
      progress: 0,
      status: 'in_progress',
      intervalMins: mins,
      reminderCount: 0,
      lastNudgeAt: batchNow,
      nextNudgeAt: sharedNextNudgeAt,
      lastNote: '',
      createdAt: new Date().toISOString()
    };
    store.tasks.push(newTask);
    createdTasks.push(newTask);
  }
  saveStore();

  const cleanMessage = formatCleanTaskMessage(createdTasks, false);
  await sendWhatsAppMessage(jid, cleanMessage, []);

  res.redirect('/');
});

app.post('/api/complete/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const task = store.tasks.find(t => t.id === id);
  if (task) {
    task.status = 'completed';
    task.progress = 100;
    saveStore();
  }
  res.redirect('/');
});

app.post('/api/delete/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  store.tasks = store.tasks.filter(t => t.id !== id);
  saveStore();
  res.redirect('/');
});

app.get('/', async (req, res) => {
  const activeTasks = store.tasks.filter(t => t.status !== 'completed');
  const istNow = getISTDate();
  const timeStr = istNow.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  const quietNow = isQuietHours();
  const remindedParam = req.query.reminded || null;

  const chatTaskCounts = {};
  for (const t of activeTasks) {
    const key = normalizeJid(t.chatId);
    chatTaskCounts[key] = (chatTaskCounts[key] || 0) + 1;
  }
  const multiTaskChats = Object.keys(chatTaskCounts).filter(k => chatTaskCounts[k] > 1);

  let qrImageUrl = '';
  if (currentQR) {
    qrImageUrl = `https://api.qrserver.com/v1/create-qr-code/?size=280x280&data=${encodeURIComponent(currentQR)}`;
  }

  res.send(`<!DOCTYPE html>
<html lang="hi" translate="no">
<head>
  <meta charset="UTF-8">
  <meta name="google" content="notranslate">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>WhatsTask Auto-Followup Bot v3.8</title>
  <style>
    body { background:#0b1120; color:#f8fafc; font-family:system-ui,-apple-system,sans-serif; margin:0; padding:16px; }
    .card { background:#151f32; border:1px solid #263554; border-radius:16px; padding:20px; max-width:540px; margin:0 auto 16px; }
    h1 { color:#25d366; margin:0 0 8px; font-size:22px; }
    .badge { display:inline-block; padding:6px 14px; border-radius:99px; font-size:13px; font-weight:600; margin-top:8px; }
    .badge-ok { background:#064e3b; color:#34d399; }
    .badge-warn { background:#451a03; color:#fbbf24; }
    input, select, textarea { width:100%; box-sizing:border-box; padding:12px; margin-bottom:12px; border-radius:10px; border:1px solid #334155; background:#0f172a; color:#fff; font-size:14px; }
    .btn { width:100%; padding:13px; border:none; border-radius:10px; background:#16a34a; color:#fff; font-weight:700; font-size:15px; cursor:pointer; }
    .btn-blue { background:#2563eb; }
    .btn-red { background:#dc2626; padding:10px; font-size:13px; margin-top:8px; }
    .task-row { background:#0f172a; border:1px solid #1e293b; border-radius:12px; padding:12px; margin-bottom:10px; display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; }
    .pair-box { background:#0f172a; border:2px dashed #38bdf8; border-radius:12px; padding:14px; margin-top:12px; font-size:26px; font-weight:800; letter-spacing:4px; color:#38bdf8; }
    .toast { background:#065f46; border:1px solid #10b981; color:#ecfdf5; padding:10px 14px; border-radius:10px; font-size:13px; margin-bottom:12px; text-align:center; font-weight:600; }
  </style>
</head>
<body>
  <div class="card" style="text-align:center;">
    <h1>WhatsTask Auto-Followup Bot v3.8</h1>
    <p style="color:#94a3b8; font-size:13px; margin:0;">Auto Cloud Backup (GitHub Gist) • Clean Tasks • Default 24h</p>
    <div id="statusBadgeContainer">
      ${isConnected
        ? '<span class="badge badge-ok">✅ WhatsApp Connected & Active</span>'
        : '<span class="badge badge-warn">📱 Link WhatsApp Below (QR or Phone Number)</span>'}
    </div>
    <p style="font-size:12px; color:#94a3b8; margin-top:10px; margin-bottom:4px;">
      IST Time: <b>${timeStr}</b> | Auto-Schedule (9 AM - 6 PM): <b>${quietNow ? '🌙 Night DND (Paused 6PM-9AM)' : '☀️ Daytime Active'}</b>
    </p>
    <p style="font-size:11px; color:${GITHUB_TOKEN ? '#38bdf8' : '#fbbf24'}; margin:0;">
      ☁️ Cloud Backup: <b>${escapeHtml(cloudBackupStatus)}</b>
    </p>
  </div>

  ${remindedParam ? `
  <div class="card" style="padding:0; background:transparent; border:none;">
    <div class="toast">🔔 ${remindedParam === 'all' ? 'सभी पेंडिंग टास्क का एक संयुक्त (Combined) रिमाइंडर' : 'Task #' + remindedParam + ' का रिमाइंडर'} WhatsApp पर तुरंत भेज दिया गया है!</div>
  </div>
  ` : ''}

  ${!isConnected ? `
  <div class="card" style="text-align:center;">
    <h3 style="margin-top:0; color:#4ade80;">तरीका 1: बिना QR स्कैन किए नंबर से जोड़ें (सबसे आसान)</h3>
    <p style="font-size:13px; color:#cbd5e1; margin-bottom:12px;">
      बॉट वाला WhatsApp नंबर नीचे डालें और 8-अंकों का कोड पाएं:
    </p>
    <form method="POST" action="/api/pair-phone">
      <input name="pairPhone" placeholder="WhatsApp Number with 91 (e.g. 919876543210)" required />
      <button type="submit" class="btn btn-blue">🔑 Get 8-Digit Pairing Code</button>
    </form>

    ${currentPairingCode ? `
      <div class="pair-box">${currentPairingCode}</div>
      <p style="font-size:12px; color:#fbbf24; margin-top:8px;">
        फोन में WhatsApp खोलें ➔ <b>Linked Devices</b> ➔ <b>Link a Device</b> ➔ नीचे <b>"Link with phone number instead"</b> पर टैप करें और ऊपर वाला कोड डालें!
      </p>
    ` : ''}

    <hr style="border:0; border-top:1px solid #263554; margin:20px 0;" />

    <h3 style="margin-top:0;">तरीका 2: Scan Live QR Code</h3>
    <p style="font-size:12px; color:#94a3b8;">यह QR हर 5 सेकंड में अपने आप ताज़ा (Refresh) होता है:</p>
    <div id="qrBox">
      ${qrImageUrl
        ? `<img id="qrImg" src="${qrImageUrl}" style="border:8px solid #fff; border-radius:12px; max-width:240px;" />`
        : `<p style="color:#fbbf24; font-size:13px;">⏳ नया QR Code बन रहा है... कृपया 5 सेकंड रुकें।</p>`}
    </div>

    <form method="POST" action="/api/reset-session">
      <button type="submit" class="btn btn-red">🔄 Reset Stuck Session & Generate Fresh QR</button>
    </form>
  </div>

  <script>
    setInterval(async () => {
      try {
        const res = await fetch('/api/status');
        const data = await res.json();
        if (data.isConnected) {
          window.location.reload();
          return;
        }
        if (data.qrImageUrl) {
          const qrBox = document.getElementById('qrBox');
          const existingImg = document.getElementById('qrImg');
          if (existingImg) {
            if (existingImg.src !== data.qrImageUrl) existingImg.src = data.qrImageUrl;
          } else if (qrBox) {
            qrBox.innerHTML = '<img id="qrImg" src="' + data.qrImageUrl + '" style="border:8px solid #fff; border-radius:12px; max-width:240px;" />';
          }
        }
      } catch (e) {}
    }, 5000);
  </script>
  ` : `
  <div class="card" style="text-align:center;">
    <form method="POST" action="/api/reset-session" onsubmit="return confirm('क्या आप वाकई WhatsApp डिस्कनेक्ट करके नया नंबर जोड़ना चाहते हैं?');">
      <button type="submit" class="btn btn-red" style="margin-top:0;">🔌 Disconnect / Change WhatsApp Number</button>
    </form>
  </div>
  `}

  <div class="card" style="border-color:#14532d; background:#0c1f17;">
    <h4 style="color:#4ade80; margin:0 0 8px;">💡 क्लीन टास्क और ऑटो-रिमाइंडर (v3.8)</h4>
    <p style="font-size:13px; color:#cbd5e1; margin:0 0 6px;">1. <b>Task:</b> लिखकर टास्क डालने पर पूरा मैसेज एक ही सिंगल टास्क बनेगा और डिफ़ॉल्ट <b>24 Hours</b> पर <b>Reminder 1, Reminder 2...</b> जाएगा।</p>
    <p style="font-size:13px; color:#cbd5e1; margin:0;">2. किसी के रिप्लाई करने पर बॉट कोई ऑटो-रिप्लाई नहीं भेजेगा—जब तक आप खुद <b>Close</b> न करें, रिमाइंडर चलता रहेगा।</p>
  </div>

  <div class="card">
    <h3 style="margin-top:0;">Assign New Task</h3>
    <form method="POST" action="/api/assign">
      <input name="employeeName" placeholder="Employee Name (e.g. Ram Sir)" required />
      <input name="phone" placeholder="WhatsApp Number with 91 (e.g. 919876543210)" required />
      <textarea name="details" rows="4" placeholder="1. Raghu&#10;2. Park Hyatt&#10;3. Contractor payment" required></textarea>
      <select name="intervalMins">
        <option value="15">Remind every 15 Minutes (Daytime 9AM-6PM)</option>
        <option value="60">Remind every 1 Hour (Daytime 9AM-6PM)</option>
        <option value="120">Remind every 2 Hours (Daytime 9AM-6PM)</option>
        <option value="240">Remind every 4 Hours (Daytime 9AM-6PM)</option>
        <option value="1440" selected>Remind every 24 Hours (Daily 9AM-6PM)</option>
      </select>
      <button type="submit" class="btn">Send on WhatsApp & Start Reminders</button>
    </form>
  </div>

  <div class="card">
    <h3 style="margin-top:0;">Active Tasks (${activeTasks.length})</h3>
    ${multiTaskChats.map(chatKey => `
      <form method="POST" action="/api/remind-chat" style="margin-bottom:12px;">
        <input type="hidden" name="chatId" value="${chatKey}" />
        <button type="submit" style="width:100%; background:#f59e0b; color:#0f172a; border:none; padding:10px 14px; border-radius:10px; font-weight:800; cursor:pointer; font-size:13px;">
          🔔 Send 1 Combined Reminder for All ${chatTaskCounts[chatKey]} Tasks (${chatKey.split('@')[0]})
        </button>
      </form>
    `).join('')}
    ${activeTasks.length === 0 ? '<p style="color:#64748b; font-size:14px;">कोई पेंडिंग टास्क नहीं है।</p>' : activeTasks.map(t => `
      <div class="task-row">
        <div style="flex:1; min-width:200px;">
          <div style="font-weight:700; font-size:14px; white-space:pre-wrap; line-height:1.45;">#${t.id}: ${escapeHtml(t.title)}</div>
          <div style="font-size:11px; color:#38bdf8; margin-top:4px;">
            ${formatIntervalLabel(t.intervalMins)} • <span style="color:#fbbf24;">${formatNextDueInfo(t.nextNudgeAt)}</span>
            • <span style="color:#94a3b8;">Reminders: ${t.reminderCount || 0} | Last: ${formatISTTime(t.lastNudgeAt)}</span>
            ${t.lastSendError ? ` • <span style="color:#f87171;">⚠️ ${t.lastSendError}</span>` : ''}
          </div>
        </div>
        <div style="display:flex; gap:6px; align-items:center;">
          <form method="POST" action="/api/remind/${t.id}" style="margin:0;">
            <button type="submit" title="Send Single Reminder" style="background:#f59e0b; color:#0f172a; border:none; padding:8px 10px; border-radius:8px; font-weight:700; cursor:pointer; font-size:12px;">🔔 Remind</button>
          </form>
          <form method="POST" action="/api/complete/${t.id}" style="margin:0;">
            <button type="submit" style="background:#059669; color:#fff; border:none; padding:8px 10px; border-radius:8px; font-weight:600; cursor:pointer; font-size:12px;">Close</button>
          </form>
          <form method="POST" action="/api/delete/${t.id}" style="margin:0;">
            <button type="submit" style="background:#dc2626; color:#fff; border:none; padding:8px 10px; border-radius:8px; font-weight:600; cursor:pointer; font-size:12px;">🗑️</button>
          </form>
        </div>
      </div>
    `).join('')}
  </div>
</body>
</html>`);
});

// Boot Sequence: First restore WhatsApp session & tasks from Private GitHub Gist, then start WhatsApp!
async function boot() {
  app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
  });
  await restoreFromCloudBackup();
  loadStore();
  repairLoadedTasks();
  saveStore();
  startWhatsApp();
}

boot();
