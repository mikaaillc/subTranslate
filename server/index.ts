import cors from 'cors'
import express from 'express'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import type { RegionId, ServerInfo, WsServerMessage } from '../shared/types.js'
import { NativeVisionOcrWorker } from './ocrWorker.js'
import { SubtitlePackManager } from './packManager.js'
import { SettingsManager } from './settings.js'
import { SubtitlePipeline } from './subtitlePipeline.js'
import { LiveTranslator } from './translator.js'
import { XboxAuthManager } from './xboxAuth.js'

const PORT = Number(process.env.PORT || 3456)
const IS_PROD = process.env.NODE_ENV === 'production'

function getLanIp(): string {
  const nets = os.networkInterfaces()
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address
      }
    }
  }
  return '127.0.0.1'
}

const app = express()
app.use(cors())
app.use(express.json({ limit: '15mb' }))
app.use(express.raw({ type: ['application/octet-stream', 'text/csv', 'text/tab-separated-values'], limit: '50mb' }))

const settingsManager = new SettingsManager()
const ocrWorker = new NativeVisionOcrWorker()
const packManager = new SubtitlePackManager()
const translator = new LiveTranslator()
const xboxAuth = new XboxAuthManager()
const pipeline = new SubtitlePipeline(ocrWorker, packManager, translator, settingsManager)

const server = http.createServer(app)
const wss = new WebSocketServer({ noServer: true })
const audioWss = new WebSocketServer({ noServer: true })

const audioSenders = new Set<WebSocket>()
const audioReceivers = new Set<WebSocket>()

server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url || '/', 'http://127.0.0.1')
  if (url.pathname === '/ws') {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request)
    })
  } else if (url.pathname === '/ws/audio') {
    audioWss.handleUpgrade(request, socket, head, (ws) => {
      audioWss.emit('connection', ws, request)
    })
  } else {
    socket.destroy()
  }
})

function broadcast(msg: WsServerMessage) {
  const data = JSON.stringify(msg)
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data)
    }
  }
}

function broadcastAudioRelayStatus() {
  broadcast({
    type: 'audio_relay',
    payload: {
      active: audioSenders.size > 0,
      receivers: audioReceivers.size,
    },
  })
}

audioWss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const role = url.searchParams.get('role') || 'receiver'

  if (role === 'sender') {
    audioSenders.add(ws)
    broadcastAudioRelayStatus()
    ws.on('message', (data, isBinary) => {
      if (!isBinary) return
      for (const receiver of audioReceivers) {
        if (receiver.readyState === WebSocket.OPEN && receiver.bufferedAmount < 262_144) {
          receiver.send(data, { binary: true })
        }
      }
    })
    ws.on('close', () => {
      audioSenders.delete(ws)
      broadcastAudioRelayStatus()
    })
  } else {
    audioReceivers.add(ws)
    broadcastAudioRelayStatus()
    ws.on('close', () => {
      audioReceivers.delete(ws)
      broadcastAudioRelayStatus()
    })
  }
})

wss.on('connection', (ws) => {
  const cfg = settingsManager.get()
  const historyMsg: WsServerMessage = { type: 'history', payload: pipeline.getHistory() }
  const settingsMsg: WsServerMessage = {
    type: 'settings',
    payload: {
      overlayFontSize: cfg.overlayFontSize,
      overlayBgOpacity: cfg.overlayBgOpacity,
      overlayShowOriginal: cfg.overlayShowOriginal,
      overlayBottomOffset: cfg.overlayBottomOffset,
    },
  }
  const statsMsg: WsServerMessage = { type: 'stats', payload: packManager.sessionHits }
  const relayMsg: WsServerMessage = {
    type: 'audio_relay',
    payload: { active: audioSenders.size > 0, receivers: audioReceivers.size },
  }
  ws.send(JSON.stringify(historyMsg))
  ws.send(JSON.stringify(settingsMsg))
  ws.send(JSON.stringify(statsMsg))
  ws.send(JSON.stringify(relayMsg))
})

pipeline.onSubtitle((ev) => {
  broadcast({ type: 'subtitle', payload: ev })
  broadcast({ type: 'stats', payload: packManager.sessionHits })
})

pipeline.onClear((ev) => {
  broadcast({ type: 'clear', payload: ev })
})

// --- System & Server Info ---
app.get('/api/info', (_req, res) => {
  const lanIp = getLanIp()
  const uiPort = IS_PROD ? PORT : 5173
  const info: ServerInfo = {
    port: PORT,
    lanIp,
    studioUrl: `http://${lanIp}:${uiPort}/`,
    companionUrl: `http://${lanIp}:${uiPort}/companion`,
    overlayUrl: `http://${lanIp}:${uiPort}/overlay`,
    audioUrl: `http://${lanIp}:${uiPort}/audio`,
    ocrAvailable: ocrWorker.isAvailable(),
    ocrEngine: 'Apple Vision (Native macOS)',
  }
  res.json(info)
})

// --- Settings ---
app.get('/api/settings', (_req, res) => {
  res.json(settingsManager.get())
})

app.put('/api/settings', (req, res) => {
  const updated = settingsManager.update(req.body || {})
  broadcast({
    type: 'settings',
    payload: {
      overlayFontSize: updated.overlayFontSize,
      overlayBgOpacity: updated.overlayBgOpacity,
      overlayShowOriginal: updated.overlayShowOriginal,
      overlayBottomOffset: updated.overlayBottomOffset,
    },
  })
  res.json(updated)
})

app.post('/api/settings/test-engine', async (req, res) => {
  try {
    const patch = req.body && typeof req.body === 'object' ? req.body : {}
    const cfg = Object.keys(patch).length > 0 ? settingsManager.update(patch) : settingsManager.get()
    const result = await translator.testEngine(cfg)
    res.json(result)
  } catch (err) {
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : String(err) })
  }
})

// --- OCR + Subtitle Pipeline ---
app.post('/api/ocr/frame', async (req, res) => {
  try {
    const { region = 'subtitle', imageBase64 } = req.body as {
      region?: RegionId
      imageBase64?: string
    }
    if (!imageBase64) {
      res.status(400).json({ error: 'imageBase64 gerekli' })
      return
    }
    const result = await pipeline.processFrame(region, imageBase64)
    res.json(result)
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.post('/api/ocr/reset', (_req, res) => {
  pipeline.resetActiveState()
  res.json({ ok: true })
})

app.post('/api/translate/text', async (req, res) => {
  try {
    const { region = 'subtitle', text } = req.body as { region?: RegionId; text?: string }
    if (!text?.trim()) {
      res.status(400).json({ error: 'Metin boş' })
      return
    }
    const event = await pipeline.translateText(region, text.trim())
    res.json(event)
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.post('/api/history/clear', (_req, res) => {
  pipeline.clearHistory()
  broadcast({ type: 'history', payload: [] })
  res.json({ ok: true })
})

// --- Shared ROI Box Config (persisted in local SQLite DB so Mac & iPad stay synced) ---
app.get('/api/rois', (_req, res) => {
  res.json({ state: packManager.getRoiState() })
})

app.put('/api/rois', (req, res) => {
  const { rois, hidden } = req.body as { rois?: unknown; hidden?: boolean }
  if (!Array.isArray(rois)) {
    res.status(400).json({ error: 'rois dizisi gerekli' })
    return
  }
  const saved = packManager.saveRoiState({ rois, hidden: Boolean(hidden) })
  res.json({ state: saved })
})

// --- GTA 6 Local SQLite DB & Subtitle Pack API ---
app.get('/api/packs/stats', (_req, res) => {
  res.json(packManager.getStats())
})

app.get('/api/packs/entries', (req, res) => {
  const q = String(req.query.q || '')
  const limit = Math.min(200, Number(req.query.limit || 80))
  const sort = req.query.sort === 'hits' ? 'hits' : 'recent'
  res.json({ entries: packManager.searchEntries(q, limit, sort) })
})

app.post('/api/packs/entry', (req, res) => {
  const { en, tr } = req.body as { en?: string; tr?: string }
  if (!en?.trim() || !tr?.trim()) {
    res.status(400).json({ error: 'İngilizce ve Türkçe alanları zorunlu' })
    return
  }
  packManager.saveToUserCache(en.trim(), tr.trim(), 'manual')
  res.json({ ok: true, stats: packManager.getStats() })
})

app.delete('/api/packs/entry', (req, res) => {
  const { en } = req.body as { en?: string }
  if (!en?.trim()) {
    res.status(400).json({ error: 'en alanı gerekli' })
    return
  }
  const deleted = packManager.deleteFromUserCache(en.trim())
  res.json({ ok: deleted, stats: packManager.getStats() })
})

app.post('/api/packs/import', (req, res) => {
  try {
    const { filename, contentBase64 } = req.body as {
      filename?: string
      contentBase64?: string
    }
    if (!filename || !contentBase64) {
      res.status(400).json({ error: 'filename ve contentBase64 gerekli' })
      return
    }
    const buf = Buffer.from(contentBase64, 'base64')
    const result = packManager.importPack(filename, buf)
    res.json({ ok: true, ...result, stats: packManager.getStats() })
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.get('/api/packs/export', (_req, res) => {
  const data = packManager.exportCombinedPack()
  res.setHeader('Content-Disposition', 'attachment; filename="gta6-yerel-db-yedek.json"')
  res.json(data)
})

app.get('/api/packs/export-db', (_req, res) => {
  const dbFile = packManager.getDbFilePath()
  res.download(dbFile, 'subtranslate-gta6.db')
})

// --- Xbox Remote Play (xHome) Auth & Signaling Proxy ---
app.get('/api/xbox/status', (_req, res) => {
  res.json(xboxAuth.getStatus())
})

app.post('/api/xbox/auth/start', async (_req, res) => {
  try {
    const status = await xboxAuth.startDeviceCodeLogin()
    res.json(status)
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.post('/api/xbox/auth/refresh', async (_req, res) => {
  try {
    await xboxAuth.refreshStreamingTokens()
    res.json(xboxAuth.getStatus())
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.post('/api/xbox/auth/logout', async (_req, res) => {
  await xboxAuth.logout()
  res.json(xboxAuth.getStatus())
})

app.put('/api/xbox/region', async (req, res) => {
  try {
    const { baseUri = '' } = (req.body || {}) as { baseUri?: string }
    const status = await xboxAuth.setRegion(String(baseUri))
    res.json(status)
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.get('/api/xbox/consoles', async (_req, res) => {
  try {
    const consoles = await xboxAuth.listConsoles()
    res.json({ consoles })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.get('/api/xbox/msal', async (_req, res) => {
  try {
    const token = await xboxAuth.getMsalTransferToken()
    res.json({ token })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

app.all('/api/xbox/proxy/{*rest}', async (req, res) => {
  try {
    const targetPath = req.path.replace(/^\/api\/xbox\/proxy/, '')
    const resHdr = String(req.headers['x-subtranslate-resolution'] || '720p').toLowerCase()
    const prefer720p = resHdr !== '1080p'
    const result = await xboxAuth.proxyRequest(
      req.method,
      targetPath,
      req.method === 'GET' || req.method === 'DELETE' ? undefined : req.body,
      true,
      prefer720p
    )
    if (result.status === 204) {
      res.status(204).end()
      return
    }
    if (result.json !== undefined) {
      res.status(result.status).json(result.json)
    } else {
      res.status(result.status).send(result.rawText)
    }
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// --- Server-Side Xbox Keepalive (immune to Safari/iPad background tab throttling!) ---
let activeKeepalivePath = ''
let serverKeepaliveTimer: NodeJS.Timeout | null = null
let keepaliveFailures = 0

function stopServerKeepalive() {
  if (serverKeepaliveTimer) {
    clearInterval(serverKeepaliveTimer)
    serverKeepaliveTimer = null
  }
  activeKeepalivePath = ''
  keepaliveFailures = 0
}

app.post('/api/xbox/keepalive/start', (req, res) => {
  const { sessionPath } = req.body as { sessionPath?: string }
  if (!sessionPath) {
    res.status(400).json({ error: 'sessionPath gerekli' })
    return
  }
  stopServerKeepalive()
  activeKeepalivePath = sessionPath.startsWith('/') ? sessionPath : `/${sessionPath}`
  serverKeepaliveTimer = setInterval(async () => {
    if (!activeKeepalivePath) return
    try {
      await xboxAuth.proxyRequest('POST', `${activeKeepalivePath}/keepalive`, {})
      keepaliveFailures = 0
    } catch (err) {
      keepaliveFailures++
      console.warn(`[XboxKeepalive] Hata (${keepaliveFailures}/8):`, err)
      if (keepaliveFailures >= 8) stopServerKeepalive()
    }
  }, 25_000)
  res.json({ ok: true, sessionPath: activeKeepalivePath })
})

app.post('/api/xbox/keepalive/stop', (_req, res) => {
  stopServerKeepalive()
  res.json({ ok: true })
})

// --- Persistent WebRTC Diagnostic Log (data/xbox-debug.log, auto-rotated at 250 KB) ---
const XBOX_DEBUG_LOG = path.resolve(process.cwd(), 'data', 'xbox-debug.log')

app.post('/api/xbox/debug-log', (req, res) => {
  try {
    const body = req.body as { lines?: string[]; line?: string }
    const lines = Array.isArray(body?.lines)
      ? body.lines.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : typeof body?.line === 'string' && body.line.length > 0
        ? [body.line]
        : []
    if (lines.length > 0) {
      fs.mkdirSync(path.dirname(XBOX_DEBUG_LOG), { recursive: true })
      const block = `${lines.join('\n')}\n`
      if (fs.existsSync(XBOX_DEBUG_LOG) && fs.statSync(XBOX_DEBUG_LOG).size > 260_000) {
        const tail = fs.readFileSync(XBOX_DEBUG_LOG, 'utf8').split('\n').slice(-400).join('\n')
        fs.writeFileSync(XBOX_DEBUG_LOG, `${tail}\n${block}`, 'utf8')
      } else {
        fs.appendFileSync(XBOX_DEBUG_LOG, block, 'utf8')
      }
    }
    res.json({ ok: true })
  } catch {
    res.json({ ok: false })
  }
})

app.get('/api/xbox/debug-log', (req, res) => {
  try {
    const limit = Math.min(500, Number(req.query.limit || 200))
    if (!fs.existsSync(XBOX_DEBUG_LOG)) {
      res.json({ log: '' })
      return
    }
    const lines = fs.readFileSync(XBOX_DEBUG_LOG, 'utf8').split('\n').filter(Boolean)
    res.json({ log: lines.slice(-limit).join('\n') })
  } catch {
    res.json({ log: '' })
  }
})

app.post('/api/xbox/debug-log/clear', (_req, res) => {
  try {
    if (fs.existsSync(XBOX_DEBUG_LOG)) fs.unlinkSync(XBOX_DEBUG_LOG)
  } catch {
    // ignore
  }
  res.json({ ok: true })
})

// --- Serve production React build ---
const distClientDir = path.resolve(process.cwd(), 'dist/client')
if (fs.existsSync(distClientDir)) {
  app.use(
    express.static(distClientDir, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html')) {
          res.setHeader('Cache-Control', 'no-store')
        }
      },
    })
  )
  app.get('/{*any}', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next()
    res.setHeader('Cache-Control', 'no-store')
    res.sendFile(path.join(distClientDir, 'index.html'))
  })
}

process.on('SIGINT', () => {
  ocrWorker.shutdown()
  packManager.flushCacheNow()
  process.exit(0)
})

server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLanIp()
  console.log(`\n🎮 SubTranslate Xbox Remote Play Server hazır!`)
  console.log(`   API:        http://localhost:${PORT}`)
  console.log(`   Ağ (LAN):   http://${lanIp}:${PORT}`)
  console.log(`   OCR Motoru: ${ocrWorker.isAvailable() ? 'Apple Vision (Native macOS) ✅' : 'Bulunamadı ❌'}`)
  console.log(`   GTA 6 Paket: ${packManager.getStats().totalLines} satır yüklü\n`)
})
