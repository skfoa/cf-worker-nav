/**
 * src/utils/icon.ts - 服务端图标格式 Magic Bytes 校验、Google 默认地球图识别与安全父域名回退
 */
import { isProxyableIconDomain } from '../shared/icon'

export const GOOGLE_DEFAULT_GLOBE_BYTES = 726
export const GOOGLE_DEFAULT_GLOBE_SHA256_PREFIX = '59bfe9bc385ad69f'

const MULTI_LEVEL_PUBLIC_SUFFIXES = new Set([
  'pages.dev',
  'workers.dev',
  'github.io',
  'gitlab.io',
  'vercel.app',
  'netlify.app',
  'herokuapp.com',
  'onrender.com',
  'fly.dev',
  'railway.app',
  'zeabur.app',
  'de5.net',
  'kdns.fr',
  'dpdns.org',
  'gv.uy',
  'qzz.io',
  'nyc.mn',
  'zz.cd',
  'eu.org',
  'pp.ua',
  'net.coffee',
  'us.kg',
  'com.cn',
  'org.cn',
  'net.cn',
  'gov.cn',
  'edu.cn',
  'co.uk',
  'org.uk',
  'co.jp',
  'ne.jp',
  'com.hk',
  'com.tw',
  'org.tw',
])

const APP_SUBDOMAIN_PREFIXES = new Set([
  'www',
  'dash',
  'dashboard',
  'panel',
  'console',
  'account',
  'accounts',
  'app',
  'chat',
  'my',
  'customer',
  'free',
  'hub',
  'new',
  'platform',
  'portal',
  'developer',
  'developers',
  'docs',
  'cloud',
  'api',
  'ai',
  'betadash',
  'login',
  'auth',
  'sso',
  'admin',
])

export function sniffImageContentType(buffer: ArrayBuffer): string | null {
  if (buffer.byteLength < 4) return null
  const u8 = new Uint8Array(buffer)

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    u8.length >= 8 &&
    u8[0] === 0x89 &&
    u8[1] === 0x50 &&
    u8[2] === 0x4e &&
    u8[3] === 0x47 &&
    u8[4] === 0x0d &&
    u8[5] === 0x0a &&
    u8[6] === 0x1a &&
    u8[7] === 0x0a
  ) {
    return 'image/png'
  }

  // ICO / CUR: 00 00 01 00 / 00 00 02 00
  if (u8[0] === 0x00 && u8[1] === 0x00 && (u8[2] === 0x01 || u8[2] === 0x02) && u8[3] === 0x00) {
    return 'image/x-icon'
  }

  // GIF: GIF87a / GIF89a
  if (
    u8.length >= 6 &&
    u8[0] === 0x47 &&
    u8[1] === 0x49 &&
    u8[2] === 0x46 &&
    u8[3] === 0x38 &&
    (u8[4] === 0x37 || u8[4] === 0x39) &&
    u8[5] === 0x61
  ) {
    return 'image/gif'
  }

  // JPEG: FF D8 FF
  if (u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) {
    return 'image/jpeg'
  }

  // WebP: RIFF....WEBP
  if (
    u8.length >= 12 &&
    u8[0] === 0x52 &&
    u8[1] === 0x49 &&
    u8[2] === 0x46 &&
    u8[3] === 0x46 &&
    u8[8] === 0x57 &&
    u8[9] === 0x45 &&
    u8[10] === 0x42 &&
    u8[11] === 0x50
  ) {
    return 'image/webp'
  }

  // AVIF: ....ftyp + major/compatible brand avif/avis
  if (
    u8.length >= 12 &&
    u8[4] === 0x66 &&
    u8[5] === 0x74 &&
    u8[6] === 0x79 &&
    u8[7] === 0x70
  ) {
    const brandAt = (offset: number): string =>
      String.fromCharCode(u8[offset], u8[offset + 1], u8[offset + 2], u8[offset + 3])
    const majorBrand = brandAt(8)
    if (majorBrand === 'avif' || majorBrand === 'avis') {
      return 'image/avif'
    }
    if (majorBrand === 'mif1' || majorBrand === 'msf1') {
      const boxSize = ((u8[0] << 24) | (u8[1] << 16) | (u8[2] << 8) | u8[3]) >>> 0
      const limit = Math.min(boxSize >= 12 ? boxSize : u8.length, u8.length, 64)
      for (let offset = 16; offset + 4 <= limit; offset += 4) {
        const compatibleBrand = brandAt(offset)
        if (compatibleBrand === 'avif' || compatibleBrand === 'avis') {
          return 'image/avif'
        }
      }
    }
  }

  // BMP: BM
  if (u8[0] === 0x42 && u8[1] === 0x4d) {
    return 'image/bmp'
  }

  // SVG: XML 声明 / 注释后紧跟 <svg，排除 HTML 文档
  const head = new TextDecoder('utf-8')
    .decode(u8.subarray(0, Math.min(u8.length, 512)))
    .replace(/^\uFEFF/, '')
    .trimStart()
  if (
    /^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(head) &&
    !/^<!doctype\s+html|^<html/i.test(head)
  ) {
    return 'image/svg+xml'
  }

  return null
}

export async function isGoogleDefaultGlobe(buffer: ArrayBuffer): Promise<boolean> {
  if (buffer.byteLength !== GOOGLE_DEFAULT_GLOBE_BYTES) return false
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return hex.startsWith(GOOGLE_DEFAULT_GLOBE_SHA256_PREFIX)
}

export function getFallbackParentDomain(hostname: string): string | null {
  const clean = hostname.trim().toLowerCase().replace(/\.$/, '')
  const parts = clean.split('.')
  if (parts.length < 3) return null
  if (!APP_SUBDOMAIN_PREFIXES.has(parts[0])) return null
  if (parts.length === 3 && MULTI_LEVEL_PUBLIC_SUFFIXES.has(parts.slice(-2).join('.'))) {
    return null
  }
  const parent = parts.slice(1).join('.')
  if (MULTI_LEVEL_PUBLIC_SUFFIXES.has(parent) || !isProxyableIconDomain(parent)) {
    return null
  }
  return parent
}
