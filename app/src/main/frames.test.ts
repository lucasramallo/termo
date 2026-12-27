import { describe, expect, it } from 'vitest'
import { MAX_FRAME_LEN } from '../shared/protocol'
import { encodeFrame, type Frame, FrameDecoder } from './frames'

const samples: Frame[] = [
  { type: 'json', value: { id: 1, method: 'hello', params: { protocol: 1 } } },
  { type: 'output', session: 7, offset: 2 ** 32 + 4, data: Buffer.from([0x6f, 0x6c, 0xc3]) },
  { type: 'input', session: 9, data: Buffer.from('\x03\r\n') }
]

function header(length: number, kind: number): Buffer {
  const wire = Buffer.alloc(5)
  wire.writeUInt32BE(length)
  wire.writeUInt8(kind, 4)
  return wire
}

describe('frames', () => {
  it('round trips every frame type, with offsets above 2^32', () => {
    const wire = Buffer.concat(samples.map(encodeFrame))
    expect(new FrameDecoder().push(wire)).toEqual(samples)
  })

  it('writes the documented layout of an output frame', () => {
    const wire = encodeFrame({ type: 'output', session: 1, offset: 2, data: Buffer.from('hi') })
    expect(wire).toEqual(Buffer.from('\0\0\0\x0f\x01\0\0\0\x01\0\0\0\0\0\0\0\x02hi', 'binary'))
  })

  it('decodes frames received byte by byte', () => {
    const decoder = new FrameDecoder()
    const decoded: Frame[] = []
    for (const byte of Buffer.concat(samples.map(encodeFrame))) decoded.push(...decoder.push(Buffer.from([byte])))
    expect(decoded).toEqual(samples)
  })

  it('rejects frames above the limit', () => {
    // Only the prefix is there: the payload must not be buffered first.
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32BE(MAX_FRAME_LEN + 1)
    expect(() => new FrameDecoder().push(prefix)).toThrow(/limit/)

    const input = (length: number): Frame => ({ type: 'input', session: 1, data: Buffer.alloc(length) })
    expect(() => encodeFrame(input(MAX_FRAME_LEN - 4))).toThrow(/limit/)
    expect(new FrameDecoder().push(encodeFrame(input(MAX_FRAME_LEN - 5)))).toHaveLength(1)
  })

  it('rejects unknown types before the payload arrives', () => {
    expect(() => new FrameDecoder().push(header(1000, 3))).toThrow(/unknown frame type 3/)
  })

  it.each([
    ['an empty frame', Buffer.alloc(4)],
    ['a short output frame', Buffer.concat([header(5, 1), Buffer.alloc(4)])],
    ['bad JSON', Buffer.concat([header(2, 0), Buffer.from('{')])]
  ])('rejects %s', (_, wire) => {
    expect(() => new FrameDecoder().push(wire)).toThrow()
  })
})
