// WhatsApp Link Share Bot
// Sends links from the owner / approved senders ONLY to chats that opted in.

import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import makeWASocket, {
  DisconnectReason,
  jidNormalizedUser,
  normalizeMessageContent,
  useMultiFileAuthState
} from 'baileys'
import { MongoClient } from 'mongodb'
import pino from 'pino'
import qrcode from 'qrcode-terminal'

// ====================== EDIT THIS PART ======================
export const CONFIG = {
  MONGO_URI: 'mongodb+srv://pasindubhagya733:QN8odFqc2mz0Z7K4@cluster0.lhimv.mongodb.net/?retryWrites=true&w=majority&appName=Cluster0',
  DB_NAME: 'RenameTg',
  // Your own number(s), with country code, digits only. Example: '94771234567'
  OWNER_NUMBERS: ['94707627284'],
  // BOT number for pairing-code login (digits only). Leave '' to use a QR code.
  PAIRING_NUMBER: '',
  AUTH_FOLDER: './auth_session',
  TIMEZONE: 'Asia/Colombo',
  MIN_DELAY_SEC: 20,        // wait between two sends (random between min and max)
  MAX_DELAY_SEC: 60,
  DAILY_LINK_LIMIT: 3,      // links that can be shared per day
  MAX_TARGETS: 50,          // groups + users that can be active
  MAX_FAILS_IN_ROW: 3,      // queue pauses after this many failures
  CONFIRM_MINUTES: 10       // time allowed to reply /send
}
// ============================================================

const URL_RE = /https?:\/\/[^\s<>"']+/gi
const EXIT_NO_RESTART = 78

export function extractUrls (text) {
  const out = new Set()
  for (const raw of text.match(URL_RE) || []) {
    try {
      const u = new URL(raw.replace(/[.,!?;:)\]*_~]+$/, ''))
      for (const key of [...u.searchParams.keys()]) {
        if (/^(utm_|fbclid$|gclid$|igshid$)/i.test(key)) u.searchParams.delete(key)
      }
      out.add(u.toString().replace(/\/$/, ''))
    } catch {}
  }
  return [...out]
}

export function createBot ({ db, getSock, config = CONFIG, now = () => new Date() }) {
  const targets = db.collection('targets')
  const senders = db.collection('senders')
  const links = db.collection('links')
  const jobs = db.collection('jobs')
  const settings = db.collection('settings')

  const pending = new Map()   // chat jid -> link waiting for /send
  const replyLog = new Map()  // chat jid -> reply timestamps
  const sentCache = new Map() // message id -> content (needed for WhatsApp retries)
  let failsInRow = 0

  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: config.TIMEZONE }).format(now())
  const norm = (jid) => (jid ? jidNormalizedUser(jid) : '')
  const ownerJids = config.OWNER_NUMBERS.map((n) => (n.includes('@') ? n : `${n}@s.whatsapp.net`))

  async function send (jid, text) {
    const res = await getSock().sendMessage(jid, { text })
    if (res?.key?.id) {
      sentCache.set(res.key.id, res.message)
      if (sentCache.size > 500) sentCache.delete(sentCache.keys().next().value)
    }
    return res
  }

  // Replies to commands. Non-owners are limited so the bot cannot be made to spam.
  async function reply (ctx, text) {
    if (!ctx.isOwner) {
      const t = now().getTime()
      const recent = (replyLog.get(ctx.chat) || []).filter((x) => t - x < 60000)
      if (recent.length >= 5) return
      replyLog.set(ctx.chat, [...recent, t])
    }
    await send(ctx.chat, text)
  }

  const isPaused = async () => Boolean((await settings.findOne({ _id: 'queue' }))?.paused)
  const setPaused = (paused) => settings.updateOne({ _id: 'queue' }, { $set: { paused } }, { upsert: true })

  async function isGroupAdmin (ctx) {
    const meta = await getSock().groupMetadata(ctx.chat)
    return meta.participants.some((p) =>
      p.admin && [p.id, p.lid, p.phoneNumber].some((j) => j && ctx.ids.includes(norm(j))))
  }

  async function activate (ctx, type, name) {
    const old = await targets.findOne({ _id: ctx.chat })
    if (old?.active) return reply(ctx, 'Already active ✅')
    if (await targets.countDocuments({ active: true }) >= config.MAX_TARGETS) {
      return reply(ctx, 'Sorry, the bot has reached its chat limit.')
    }
    await targets.updateOne(
      { _id: ctx.chat },
      { $set: { type, name, ids: type === 'user' ? ctx.ids : [ctx.chat], active: true, updatedAt: now() } },
      { upsert: true })
    await reply(ctx, type === 'group'
      ? '✅ This group will now receive shared links. Admins can send /off to stop.'
      : '✅ You will now receive shared links. Send /stop any time to stop.')
  }

  async function deactivate (filter) {
    return targets.updateMany(filter, { $set: { active: false, updatedAt: now() } })
  }

  async function groupCommand (ctx, cmd) {
    if (cmd !== '/on' && cmd !== '/off') return
    if (!ctx.isOwner && !(await isGroupAdmin(ctx))) return reply(ctx, 'Only group admins can use this command.')
    if (cmd === '/off') {
      await deactivate({ _id: ctx.chat })
      return reply(ctx, '🛑 Link sharing is off for this group.')
    }
    const meta = await getSock().groupMetadata(ctx.chat)
    await activate(ctx, 'group', meta.subject)
  }

  function helpText (ctx) {
    const lines = ['*Link Share Bot*', '/join - receive shared links', '/stop - stop receiving',
      'In a group: admin sends /on or /off']
    if (ctx.isSender) lines.push('', 'Send a message with a link, then /send or /cancel', '/status - queue status')
    if (ctx.isOwner) {
      lines.push('/list - active chats', '/addsender 947XXXXXXXX', '/delsender 947XXXXXXXX',
        '/senders', '/pause', '/resume', '/clearqueue')
    }
    return lines.join('\n')
  }

  // A link is checked twice: at preview and again at /send.
  async function blockReason (urls) {
    if (await links.findOne({ urls: { $in: urls } })) return '⚠️ This link was already shared.'
    if (await links.countDocuments({ day: today() }) >= config.DAILY_LINK_LIMIT) {
      return `⚠️ Daily limit reached (${config.DAILY_LINK_LIMIT} links). Try tomorrow.`
    }
    const count = await targets.countDocuments({ active: true })
    if (!count) return '⚠️ No active chats yet. Use /on in a group, or /join in a private chat.'
    return null
  }

  async function preview (ctx, text, urls) {
    pending.delete(ctx.chat)
    const reason = await blockReason(urls)
    if (reason) return reply(ctx, reason)
    pending.set(ctx.chat, { text, urls, expires: now().getTime() + config.CONFIRM_MINUTES * 60000 })
    const count = await targets.countDocuments({ active: true })
    await reply(ctx, `*Preview*\n\n${text}\n\n📤 Will be sent to *${count}* chat(s).\nReply /send or /cancel`)
  }

  async function confirm (ctx) {
    const item = pending.get(ctx.chat)
    pending.delete(ctx.chat)
    if (!item || item.expires < now().getTime()) return reply(ctx, 'Nothing to send. Send the link again.')
    const reason = await blockReason(item.urls)
    if (reason) return reply(ctx, reason)
    const list = await targets.find({ active: true }).toArray()
    const linkId = randomUUID()
    const createdAt = now()
    await links.insertOne({ _id: linkId, urls: item.urls, text: item.text, by: ctx.chat, day: today(), createdAt, reported: false })
    await jobs.insertMany(list.map((t, seq) => ({ _id: `${linkId}:${seq}`, linkId, jid: t._id, seq, createdAt, status: 'pending' })))
    const note = (await isPaused()) ? '\n⏸ Queue is paused. The owner must send /resume.' : ''
    await reply(ctx, `🕒 Queued for ${list.length} chat(s). I will report when finished.${note}`)
  }

  async function senderCommand (ctx, cmd, arg) {
    if (cmd === '/send') return confirm(ctx)
    if (cmd === '/cancel') {
      pending.delete(ctx.chat)
      return reply(ctx, 'Cancelled.')
    }
    if (cmd === '/status') {
      const waiting = await jobs.countDocuments({ status: 'pending' })
      const used = await links.countDocuments({ day: today() })
      return reply(ctx, `Queue: ${(await isPaused()) ? 'paused ⏸' : 'running ▶️'}\nWaiting: ${waiting}\nToday: ${used}/${config.DAILY_LINK_LIMIT} links`)
    }
    if (!ctx.isOwner) return
    if (cmd === '/list') {
      const list = await targets.find({ active: true }).toArray()
      const rows = list.map((t, i) => `${i + 1}. ${t.type === 'group' ? '👥' : '👤'} ${t.name}`)
      return reply(ctx, `Active chats: ${list.length}\n${rows.join('\n')}`.trim())
    }
    if (cmd === '/senders') {
      const list = await senders.find({}).toArray()
      return reply(ctx, list.length ? list.map((s) => s._id.split('@')[0]).join('\n') : 'No extra senders.')
    }
    if (cmd === '/addsender' || cmd === '/delsender') {
      const num = arg.replace(/[+\s-]/g, '')
      if (!/^\d{8,15}$/.test(num)) return reply(ctx, `Usage: ${cmd} 947XXXXXXXX`)
      const _id = `${num}@s.whatsapp.net`
      if (cmd === '/addsender') await senders.updateOne({ _id }, { $set: { addedAt: now() } }, { upsert: true })
      else {
        await senders.deleteOne({ _id })
        pending.clear()
      }
      return reply(ctx, cmd === '/addsender' ? `✅ ${num} can now share links.` : `🗑 ${num} removed.`)
    }
    if (cmd === '/pause' || cmd === '/resume') {
      failsInRow = 0
      await setPaused(cmd === '/pause')
      return reply(ctx, cmd === '/pause' ? '⏸ Queue paused.' : '▶️ Queue resumed.')
    }
    if (cmd === '/clearqueue') {
      const res = await jobs.updateMany({ status: 'pending' }, { $set: { status: 'cancelled' } })
      return reply(ctx, `🧹 Cancelled ${res.modifiedCount} waiting message(s).`)
    }
  }

  async function onMessage (msg) {
    const chat = msg.key?.remoteJid
    if (!chat || msg.key.fromMe) return
    const isGroup = chat.endsWith('@g.us')
    // Ignore status updates, channels and broadcast lists
    if (!isGroup && !chat.endsWith('@s.whatsapp.net') && !chat.endsWith('@lid')) return
    const content = normalizeMessageContent(msg.message)
    const text = (content?.conversation || content?.extendedTextMessage?.text ||
      content?.imageMessage?.caption || content?.videoMessage?.caption || '').trim()
    if (!text) return

    // WhatsApp may identify a person by phone number or by a hidden "LID", so check both.
    const raw = isGroup ? [msg.key.participant, msg.key.participantAlt] : [chat, msg.key.remoteJidAlt]
    const ids = raw.filter(Boolean).map(norm)
    const isOwner = ids.some((id) => ownerJids.includes(id))
    const isSender = isOwner || Boolean(await senders.findOne({ _id: { $in: ids } }))
    const ctx = { chat, ids, isOwner, isSender }

    const [first, ...rest] = text.split(/\s+/)
    const cmd = first.toLowerCase()
    const arg = rest.join('')

    if (isGroup) return groupCommand(ctx, cmd)
    if (cmd === '/ping') return reply(ctx, 'pong 🏓')
    if (cmd === '/help' || cmd === '/start') return reply(ctx, helpText(ctx))
    if (cmd === '/myid') return reply(ctx, ids.join('\n'))
    if (cmd === '/join') return activate(ctx, 'user', msg.pushName || ids[0].split('@')[0])
    if (cmd === '/stop') {
      await deactivate({ ids: { $in: ids } })
      return reply(ctx, '🛑 You will not receive links anymore.')
    }
    if (!isSender) return // never auto-reply to normal chats
    if (cmd.startsWith('/')) return senderCommand(ctx, cmd, arg)
    const urls = extractUrls(text)
    if (urls.length) return preview(ctx, text, urls)
  }

  async function reportIfDone (linkId) {
    if (await jobs.countDocuments({ linkId, status: { $in: ['pending', 'sending'] } })) return
    const link = await links.findOne({ _id: linkId })
    if (!link || link.reported) return
    const count = (status) => jobs.countDocuments({ linkId, status })
    const msg = `📊 *Done:* ${link.urls[0]}\n✅ Sent: ${await count('sent')}\n❌ Failed: ${await count('failed')}\n⏭ Skipped: ${await count('skipped') + await count('cancelled')}`
    await send(link.by, msg)
    await links.updateOne({ _id: linkId }, { $set: { reported: true } })
  }

  // Sends ONE queued message. Returns true if a send was attempted.
  async function processQueue () {
    if (await isPaused()) return false
    const [job] = await jobs.find({ status: 'pending' }).sort({ createdAt: 1, seq: 1 }).limit(1).toArray()
    if (!job) return false
    const set = (status, extra = {}) => jobs.updateOne({ _id: job._id }, { $set: { status, ...extra } })
    const target = await targets.findOne({ _id: job.jid })
    const link = await links.findOne({ _id: job.linkId })
    let attempted = false
    if (!target?.active || !link) await set('skipped')
    else {
      attempted = true
      await set('sending') // marked first, so a crash never sends the same message twice
      try {
        await send(job.jid, link.text)
        await set('sent', { sentAt: now() })
        failsInRow = 0
      } catch (err) {
        await set('failed', { error: String(err?.message || err) })
        if (++failsInRow >= config.MAX_FAILS_IN_ROW) {
          await setPaused(true)
          failsInRow = 0
          for (const owner of ownerJids) {
            await send(owner, '⚠️ Queue paused after repeated send failures. Check the bot, then send /resume.').catch(() => {})
          }
        }
      }
    }
    await reportIfDone(job.linkId).catch((e) => console.error('Report failed:', e.message))
    return attempted
  }

  async function onParticipants ({ id, participants, action }) {
    if (action !== 'remove') return
    const me = [getSock().user?.id, getSock().user?.lid].filter(Boolean).map(norm)
    const removed = participants.some((p) =>
      (typeof p === 'string' ? [p] : [p.id, p.lid, p.phoneNumber]).some((j) => j && me.includes(norm(j))))
    if (removed) await deactivate({ _id: id })
  }

  // After a restart, a message stuck in "sending" is not retried.
  async function recover () {
    await jobs.updateMany({ status: 'sending' }, { $set: { status: 'failed', error: 'interrupted' } })
  }

  return { onMessage, onParticipants, processQueue, recover, getMessage: async (key) => sentCache.get(key.id) }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function main () {
  if (CONFIG.MONGO_URI.startsWith('PUT_') || CONFIG.OWNER_NUMBERS.some((n) => n.includes('X'))) {
    console.error('Edit CONFIG in index.js first (MONGO_URI and OWNER_NUMBERS).')
    process.exit(EXIT_NO_RESTART)
  }
  const mongo = new MongoClient(CONFIG.MONGO_URI)
  await mongo.connect()
  console.log('MongoDB connected')

  let sock
  let connected = false
  let retries = 0
  let chain = Promise.resolve() // handle events one at a time
  const run = (fn) => { chain = chain.then(fn).catch((e) => console.error('Error:', e.message)) }
  const bot = createBot({ db: mongo.db(CONFIG.DB_NAME), getSock: () => sock })
  await bot.recover()

  const { state, saveCreds } = await useMultiFileAuthState(CONFIG.AUTH_FOLDER)

  async function connect () {
    const startedAt = Math.floor(Date.now() / 1000)
    let pairingAsked = false
    sock = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      markOnlineOnConnect: false,
      syncFullHistory: false,
      getMessage: bot.getMessage
    })
    sock.ev.on('creds.update', saveCreds)
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return
      for (const m of messages) {
        // skip old messages, so old commands are not run again
        if (Number(m.messageTimestamp) < startedAt - 60) continue
        run(() => bot.onMessage(m))
      }
    })
    sock.ev.on('group-participants.update', (ev) => run(() => bot.onParticipants(ev)))
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
      if (qr) {
        if (!CONFIG.PAIRING_NUMBER) {
          console.log('Scan this QR: WhatsApp > Linked devices > Link a device')
          qrcode.generate(qr, { small: true })
        } else if (!pairingAsked) {
          pairingAsked = true
          try {
            console.log('Pairing code:', await sock.requestPairingCode(CONFIG.PAIRING_NUMBER))
          } catch (e) {
            console.error('Could not get pairing code:', e.message)
          }
        }
      }
      if (connection === 'open') {
        connected = true
        retries = 0
        console.log('✅ WhatsApp connected')
      }
      if (connection === 'close') {
        connected = false
        const code = lastDisconnect?.error?.output?.statusCode
        if ([DisconnectReason.loggedOut, DisconnectReason.forbidden, DisconnectReason.connectionReplaced].includes(code)) {
          console.error(`Stopped (code ${code}). 401 = logged out: delete ${CONFIG.AUTH_FOLDER} and log in again. ` +
            '403 = blocked by WhatsApp. 440 = another copy is using this session.')
          process.exit(EXIT_NO_RESTART)
        }
        const wait = code === DisconnectReason.restartRequired ? 0 : Math.min(60000, 2000 * 2 ** retries++)
        console.log(`Connection closed (code ${code}). Reconnecting in ${wait / 1000}s`)
        setTimeout(() => connect().catch((e) => { console.error(e); process.exit(1) }), wait)
      }
    })
  }

  await connect()

  while (true) {
    const gap = CONFIG.MIN_DELAY_SEC + Math.random() * (CONFIG.MAX_DELAY_SEC - CONFIG.MIN_DELAY_SEC)
    await sleep(gap * 1000)
    if (!connected) continue
    try {
      await bot.processQueue()
    } catch (e) {
      console.error('Queue error:', e.message)
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exit(1) })
}
