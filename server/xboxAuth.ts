import fs from 'node:fs'
import path from 'node:path'
import { Msal, TokenStore, Xal } from 'xal-node'
import type { XboxAuthStatus, XboxConsoleInfo, XboxRegionInfo } from '../shared/types.js'

const DATA_DIR = path.resolve(process.cwd(), 'data')
const TOKEN_FILE = path.join(DATA_DIR, '.xbox.tokens.json')
const REGION_FILE = path.join(DATA_DIR, '.xbox.region.json')
const DEFAULT_XHOME_URI = 'https://xhome.gssv-play-prod.xboxlive.com'

function pickXHomeRegion(
  regions: XboxRegionInfo[],
  preferredUri: string
): { name: string; baseUri: string } {
  const pref = preferredUri.trim().replace(/\/+$/, '')
  if (pref) {
    const matched = regions.find((r) => r.baseUri.replace(/\/+$/, '') === pref)
    if (matched) return { name: matched.name, baseUri: matched.baseUri }
  }
  const def = regions.find((r) => r.isDefault)
  if (def) return { name: def.name, baseUri: def.baseUri }
  const eu = regions.find((r) => /westeurope|northeurope|uksouth|weu\.|neu\.|uks\./i.test(`${r.name} ${r.baseUri}`))
  if (eu) return { name: eu.name, baseUri: eu.baseUri }
  if (regions.length > 0) return { name: regions[0].name, baseUri: regions[0].baseUri }
  return { name: '', baseUri: DEFAULT_XHOME_URI }
}

function getDeviceInfoHeader(prefer720p = true): string {
  return JSON.stringify({
    appInfo: {
      env: {
        clientAppId: 'Microsoft.GamingApp',
        clientAppType: 'native',
        clientAppVersion: '2203.1001.4.0',
        clientSdkVersion: '8.5.2',
        httpEnvironment: 'prod',
        sdkInstallId: '',
      },
    },
    dev: {
      hw: {
        make: 'Microsoft',
        model: 'Surface Pro',
        sdktype: 'native',
      },
      os: {
        name: prefer720p ? 'android' : 'Windows 11',
        ver: '22631.2715',
        platform: prefer720p ? 'mobile' : 'desktop',
      },
      displayInfo: {
        dimensions: {
          widthInPixels: prefer720p ? 1280 : 1920,
          heightInPixels: prefer720p ? 720 : 1080,
        },
        pixelDensity: {
          dpiX: 1,
          dpiY: 1,
        },
      },
    },
  })
}

export class XboxAuthManager {
  private tokenStore: TokenStore
  private msal: Msal
  private xal: Xal

  private xHomeToken = ''
  private xHomeBaseUri = ''
  private xHomeRegionName = ''
  private availableRegions: XboxRegionInfo[] = []
  private preferredRegionUri = ''
  private tokenFetchedAt = 0
  private lastError: string | undefined

  private pendingAuth: XboxAuthStatus['pendingAuth'] | undefined
  private isPolling = false

  constructor() {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    this.tokenStore = new TokenStore()
    this.tokenStore.load(TOKEN_FILE, true)
    this.msal = new Msal(this.tokenStore)
    this.xal = new Xal(this.tokenStore)
    try {
      if (fs.existsSync(REGION_FILE)) {
        const saved = JSON.parse(fs.readFileSync(REGION_FILE, 'utf8')) as { preferredRegionUri?: string }
        if (typeof saved?.preferredRegionUri === 'string') {
          this.preferredRegionUri = saved.preferredRegionUri.trim()
        }
      }
    } catch {
      // ignore
    }

      // Attempt background token hydration whenever a saved MSAL/XAL refresh token exists (matches iPad!)
      if (this.tokenStore.getAuthenticationMethod() !== 'none') {
        this.refreshStreamingTokens().catch((err) => {
          console.warn('[XboxAuth] Kayıtlı token yenilenemedi:', err?.message || err)
        })
      }
    }

  private savePreferredRegion() {
    try {
      fs.writeFileSync(
        REGION_FILE,
        JSON.stringify({ preferredRegionUri: this.preferredRegionUri }, null, 2),
        'utf8'
      )
    } catch {
      // ignore
    }
  }

  getStatus(): XboxAuthStatus {
    const method = this.tokenStore.getAuthenticationMethod()
    const hasSaved = method !== 'none' || this.tokenStore.hasValidAuthTokens()
    return {
      authenticated: hasSaved || Boolean(this.xHomeToken),
      hasXHomeToken: Boolean(this.xHomeToken && this.xHomeBaseUri),
      regionName: this.xHomeRegionName || undefined,
      regionHost: this.xHomeBaseUri || undefined,
      preferredRegionUri: this.preferredRegionUri || undefined,
      regions: this.availableRegions.length > 0 ? this.availableRegions : undefined,
      method: method === 'none' ? undefined : method,
      error: this.lastError,
      pendingAuth: this.pendingAuth,
    }
  }

  async setRegion(baseUri: string): Promise<XboxAuthStatus> {
    const trimmed = baseUri.trim().replace(/\/+$/, '')
    if (trimmed && this.availableRegions.length > 0) {
      const valid = this.availableRegions.find((r) => r.baseUri.replace(/\/+$/, '') === trimmed)
      if (!valid) {
        throw new Error('Geçersiz xHome bölgesi')
      }
      this.preferredRegionUri = valid.baseUri
    } else {
      this.preferredRegionUri = trimmed
    }
    this.savePreferredRegion()
    if (this.availableRegions.length > 0) {
      const picked = pickXHomeRegion(this.availableRegions, this.preferredRegionUri)
      this.xHomeBaseUri = picked.baseUri
      this.xHomeRegionName = picked.name
    } else if (this.tokenStore.getAuthenticationMethod() !== 'none') {
      await this.refreshStreamingTokens()
    }
    return this.getStatus()
  }

  async startDeviceCodeLogin(): Promise<XboxAuthStatus> {
    this.lastError = undefined
    const authResp = await this.msal.doDeviceCodeAuth()

    this.pendingAuth = {
      type: 'device_code',
      url: authResp.verification_uri || 'https://www.microsoft.com/link',
      userCode: authResp.user_code,
      message: authResp.message,
    }

    if (!this.isPolling) {
      this.isPolling = true
      const timeoutMs = (authResp.expires_in || 900) * 1000
      this.msal
        .doPollForDeviceCodeAuth(authResp.device_code, timeoutMs)
        .then(async () => {
          this.pendingAuth = undefined
          this.isPolling = false
          await this.refreshStreamingTokens()
          console.log('[XboxAuth] Microsoft girişi başarılı, xHome token hazır!')
        })
        .catch((err) => {
          this.isPolling = false
          this.pendingAuth = undefined
          this.lastError = err instanceof Error ? err.message : String(err)
          console.error('[XboxAuth] Device code polling hatası:', this.lastError)
        })
    }

    return this.getStatus()
  }

  async logout(): Promise<void> {
    this.tokenStore.removeAll()
    this.xHomeToken = ''
    this.xHomeBaseUri = ''
    this.xHomeRegionName = ''
    this.availableRegions = []
    this.preferredRegionUri = ''
    this.pendingAuth = undefined
    this.lastError = undefined
    try {
      if (fs.existsSync(TOKEN_FILE)) fs.unlinkSync(TOKEN_FILE)
      if (fs.existsSync(REGION_FILE)) fs.unlinkSync(REGION_FILE)
    } catch {
      // ignore
    }
  }

  async refreshStreamingTokens(): Promise<void> {
    const method = this.tokenStore.getAuthenticationMethod()
    if (method === 'none') {
      throw new Error('Xbox hesabı bağlı değil. Önce Microsoft hesabınızla giriş yapın.')
    }

    // Match NativeXboxAuth.swift 1:1 on MSAL: call xHome login directly without triggering
    // failing xCloud (`xgpuweb`/`xgpuwebf2p`) 403 requests in unsupported countries.
    if (method === 'msal') {
      const gssv = await this.msal.getGssvToken()
      const gssvJwt = gssv?.data?.Token
      if (!gssvJwt) {
        throw new Error('Xbox XSTS GSSV token alınamadı')
      }
      const res = await fetch(`${DEFAULT_XHOME_URI}/v2/login/user`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-gssv-client': 'XboxComBrowser',
        },
        body: JSON.stringify({
          token: gssvJwt,
          offeringId: 'xhome',
        }),
      })
      if (!res.ok) {
        throw new Error(`xHome giriş hatası (HTTP ${res.status})`)
      }
      const homeJson = (await res.json()) as {
        gsToken?: string
        offeringSettings?: {
          regions?: Array<{ name?: string; baseUri?: string; isDefault?: boolean }>
        }
      }
      if (!homeJson?.gsToken) {
        throw new Error('xHome (Remote Play) token alınamadı. Konsolda Uzaktan Özellikler açık mı?')
      }
      const regions: XboxRegionInfo[] = (homeJson.offeringSettings?.regions || [])
        .filter((r): r is { name?: string; baseUri: string; isDefault?: boolean } => Boolean(r?.baseUri))
        .map((r) => ({
          name: r.name || r.baseUri.replace(/^https?:\/\//, '').split('.')[0] || 'Region',
          baseUri: r.baseUri.replace(/\/+$/, ''),
          isDefault: Boolean(r.isDefault),
        }))
      const picked = pickXHomeRegion(regions, this.preferredRegionUri)
      this.xHomeToken = homeJson.gsToken
      this.availableRegions = regions
      this.xHomeBaseUri = picked.baseUri
      this.xHomeRegionName = picked.name
      this.tokenFetchedAt = Date.now()
      this.lastError = undefined
      return
    }

    const tokens = await this.xal.getStreamingTokens()
    if (!tokens?.xHomeToken?.data?.gsToken) {
      throw new Error('xHome (Remote Play) token alınamadı. Konsolda Uzaktan Özellikler açık mı?')
    }
    const rawRegions = tokens.xHomeToken.data.offeringSettings?.regions || []
    const regions: XboxRegionInfo[] = rawRegions
      .filter((r) => Boolean(r?.baseUri))
      .map((r) => ({
        name: r.name || r.baseUri.replace(/^https?:\/\//, '').split('.')[0] || 'Region',
        baseUri: r.baseUri.replace(/\/+$/, ''),
        isDefault: Boolean(r.isDefault),
      }))
    const picked = pickXHomeRegion(regions, this.preferredRegionUri)
    this.xHomeToken = tokens.xHomeToken.data.gsToken
    this.availableRegions = regions
    this.xHomeBaseUri = picked.baseUri
    this.xHomeRegionName = picked.name
    this.tokenFetchedAt = Date.now()
    this.lastError = undefined
  }

  private async ensureStreamingTokens(forceRefresh = false): Promise<void> {
    const stale = Date.now() - this.tokenFetchedAt > 25 * 60 * 1000
    if (forceRefresh || !this.xHomeToken || !this.xHomeBaseUri || stale) {
      await this.refreshStreamingTokens()
    }
  }

  async getMsalTransferToken(): Promise<string> {
    const method = this.tokenStore.getAuthenticationMethod()
    const token =
      method === 'msal'
        ? await this.msal.getMsalToken()
        : await this.xal.getMsalToken()
    return token.data.lpt
  }

  async listConsoles(): Promise<XboxConsoleInfo[]> {
    await this.ensureStreamingTokens()
    const resp = await this.proxyRequest('GET', '/v6/servers/home')
    if (!resp.ok) {
      throw new Error(`Konsol listesi alınamadı (HTTP ${resp.status}): ${resp.rawText}`)
    }
    const parsed = resp.json as { results?: XboxConsoleInfo[] }
    return parsed?.results || []
  }

  async proxyRequest(
    method: string,
    apiPath: string,
    body?: unknown,
    allowRetryOn401 = true,
    prefer720p = true
  ): Promise<{ ok: boolean; status: number; json?: unknown; rawText: string }> {
    await this.ensureStreamingTokens()

    const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`
    const url = `${this.xHomeBaseUri}${normalizedPath}`

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Gssv-Client': 'XboxComBrowser',
      'X-MS-Device-Info': getDeviceInfoHeader(prefer720p),
      Authorization: `Bearer ${this.xHomeToken}`,
    }

    const init: RequestInit = {
      method: method.toUpperCase(),
      headers,
    }

    if (body !== undefined && method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'DELETE') {
      init.body = typeof body === 'string' ? body : JSON.stringify(body)
    }

    const res = await fetch(url, init)
    if (res.status === 401 && allowRetryOn401) {
      await this.ensureStreamingTokens(true)
      return this.proxyRequest(method, apiPath, body, false, prefer720p)
    }
    const rawText = await res.text()
    let json: unknown = undefined
    if (rawText) {
      try {
        json = JSON.parse(rawText)
      } catch {
        // non-JSON response
      }
    }

    return {
      ok: res.ok,
      status: res.status,
      json,
      rawText,
    }
  }
}
