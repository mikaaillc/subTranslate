import fs from 'node:fs'
import path from 'node:path'
import { Msal, TokenStore, Xal } from 'xal-node'
import type { XboxAuthStatus, XboxConsoleInfo } from '../shared/types.js'

const DATA_DIR = path.resolve(process.cwd(), 'data')
const TOKEN_FILE = path.join(DATA_DIR, '.xbox.tokens.json')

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

    // Attempt background token hydration if token file already exists
    if (this.tokenStore.hasValidAuthTokens()) {
      this.refreshStreamingTokens().catch((err) => {
        console.warn('[XboxAuth] Kayıtlı token yenilenemedi:', err?.message || err)
      })
    }
  }

  getStatus(): XboxAuthStatus {
    const method = this.tokenStore.getAuthenticationMethod()
    const hasSaved = this.tokenStore.hasValidAuthTokens()
    return {
      authenticated: hasSaved || Boolean(this.xHomeToken),
      hasXHomeToken: Boolean(this.xHomeToken && this.xHomeBaseUri),
      regionHost: this.xHomeBaseUri || undefined,
      method: method === 'none' ? undefined : method,
      error: this.lastError,
      pendingAuth: this.pendingAuth,
    }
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
    this.pendingAuth = undefined
    this.lastError = undefined
    try {
      if (fs.existsSync(TOKEN_FILE)) fs.unlinkSync(TOKEN_FILE)
    } catch {
      // ignore
    }
  }

  async refreshStreamingTokens(): Promise<void> {
    const method = this.tokenStore.getAuthenticationMethod()
    if (method === 'none') {
      throw new Error('Xbox hesabı bağlı değil. Önce Microsoft hesabınızla giriş yapın.')
    }

    const tokens =
      method === 'msal'
        ? await this.msal.getStreamingTokens()
        : await this.xal.getStreamingTokens()

    if (!tokens?.xHomeToken?.data?.gsToken) {
      throw new Error('xHome (Remote Play) token alınamadı. Konsolda Uzaktan Özellikler açık mı?')
    }

    this.xHomeToken = tokens.xHomeToken.data.gsToken
    this.xHomeBaseUri = tokens.xHomeToken.getDefaultRegion().baseUri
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
