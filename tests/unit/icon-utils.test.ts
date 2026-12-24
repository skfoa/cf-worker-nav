import { describe, expect, it } from 'vitest'
import {
  getFallbackParentDomain,
  GOOGLE_DEFAULT_GLOBE_BYTES,
  isGoogleDefaultGlobe,
  sniffImageContentType,
} from '../../src/utils/icon'

function toBuf(bytes: number[]): ArrayBuffer {
  const u8 = Uint8Array.from(bytes)
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
}

function textToBuf(text: string): ArrayBuffer {
  const u8 = new TextEncoder().encode(text)
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)
}

describe('Server icon helpers', () => {
  it('sniffs supported image magic bytes and rejects HTML/short garbage', () => {
    expect(sniffImageContentType(toBuf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('image/png')
    expect(sniffImageContentType(toBuf([0x00, 0x00, 0x01, 0x00, 0x01, 0x00]))).toBe('image/x-icon')
    expect(sniffImageContentType(toBuf([0x00, 0x00, 0x02, 0x00, 0x01, 0x00]))).toBe('image/x-icon')
    expect(sniffImageContentType(textToBuf('GIF89a\x01\x00'))).toBe('image/gif')
    expect(sniffImageContentType(toBuf([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(sniffImageContentType(textToBuf('RIFF\x24\x00\x00\x00WEBP'))).toBe('image/webp')
    expect(sniffImageContentType(textToBuf('\x00\x00\x00\x1cftypavif'))).toBe('image/avif')
    expect(sniffImageContentType(textToBuf('\x00\x00\x00\x1cftypavis'))).toBe('image/avif')
    expect(sniffImageContentType(textToBuf('\x00\x00\x00\x20ftypmif1\x00\x00\x00\x00mif1avif'))).toBe('image/avif')
    expect(sniffImageContentType(textToBuf('BM\x36\x00\x00\x00'))).toBe('image/bmp')
    expect(sniffImageContentType(textToBuf('<?xml version="1.0"?><!-- c --><svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBe('image/svg+xml')
    expect(sniffImageContentType(textToBuf('\uFEFF  <svg viewBox="0 0 16 16"></svg>'))).toBe('image/svg+xml')

    expect(sniffImageContentType(textToBuf('\x00\x00\x00\x1cftypisom'))).toBeNull()
    expect(sniffImageContentType(textToBuf('\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom'))).toBeNull()

    expect(sniffImageContentType(toBuf([0x89, 0x50, 0x4e]))).toBeNull()
    expect(sniffImageContentType(textToBuf('<!doctype html><html><svg></svg></html>'))).toBeNull()
    expect(sniffImageContentType(textToBuf('<html><body>404</body></html>'))).toBeNull()
    expect(sniffImageContentType(textToBuf('not-an-image'))).toBeNull()
  })

  it('fast-skips non-726-byte payloads in isGoogleDefaultGlobe', async () => {
    expect(await isGoogleDefaultGlobe(new ArrayBuffer(GOOGLE_DEFAULT_GLOBE_BYTES - 1))).toBe(false)
    expect(await isGoogleDefaultGlobe(new ArrayBuffer(GOOGLE_DEFAULT_GLOBE_BYTES + 1))).toBe(false)
    expect(await isGoogleDefaultGlobe(new ArrayBuffer(GOOGLE_DEFAULT_GLOBE_BYTES))).toBe(false)
  })

  it('computes safe fallback parent domains while blocking public/free hosting suffixes', () => {
    expect(getFallbackParentDomain('hub.weirdhost.xyz')).toBe('weirdhost.xyz')
    expect(getFallbackParentDomain('dash.domain.digitalplat.org')).toBe('domain.digitalplat.org')
    expect(getFallbackParentDomain('www.xdm6.com')).toBe('xdm6.com')
    expect(getFallbackParentDomain('www.owlook.com.cn')).toBe('owlook.com.cn')

    expect(getFallbackParentDomain('app.pages.dev')).toBeNull()
    expect(getFallbackParentDomain('www.zz.cd')).toBeNull()
    expect(getFallbackParentDomain('node1.demo.de5.net')).toBeNull()
    expect(getFallbackParentDomain('example.com')).toBeNull()
    expect(getFallbackParentDomain('random.sub.example.com')).toBeNull()
  })
})
