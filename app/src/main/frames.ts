// Wire format of the engine: `[u32 BE length of the rest][u8 type][payload]`.

import { MAX_FRAME_LEN } from '../shared/protocol'

export type Frame =
  | { type: 'json'; value: unknown }
  /** Terminal output; `offset` is the position of the first byte of `data`. */
  | { type: 'output'; session: number; offset: number; data: Buffer }
  | { type: 'input'; session: number; data: Buffer }

const LEN_PREFIX = 4
const TYPES = { json: 0, output: 1, input: 2 } as const
/** Bytes between the type and the data: session id and, for output, offset. */
const HEADERS = [0, 12, 4]

export function encodeFrame(frame: Frame): Buffer {
  const payload = frame.type === 'json' ? Buffer.from(JSON.stringify(frame.value)) : frame.data
  const type = TYPES[frame.type]
  const header = HEADERS[type]!
  const length = 1 + header + payload.length
  if (length > MAX_FRAME_LEN) throw new Error(`frame of ${length} bytes exceeds the limit`)

  const wire = Buffer.allocUnsafe(LEN_PREFIX + length)
  wire.writeUInt32BE(length)
  wire.writeUInt8(type, LEN_PREFIX)
  if (frame.type !== 'json') wire.writeUInt32BE(frame.session, LEN_PREFIX + 1)
  if (frame.type === 'output') wire.writeBigUInt64BE(BigInt(frame.offset), LEN_PREFIX + 5)
  payload.copy(wire, LEN_PREFIX + 1 + header)
  return wire
}

/** Any error leaves the stream unusable: the connection must be closed. */
export class FrameDecoder {
  private received: Buffer = Buffer.alloc(0)

  /** Takes more bytes and returns the frames completed by them. */
  push(chunk: Buffer): Frame[] {
    this.received = this.received.length === 0 ? chunk : Buffer.concat([this.received, chunk])
    const frames: Frame[] = []
    for (let frame = this.next(); frame; frame = this.next()) frames.push(frame)
    return frames
  }

  private next(): Frame | undefined {
    const buffer = this.received
    if (buffer.length < LEN_PREFIX) return undefined
    // Validated as soon as possible: a bad frame must not be buffered whole.
    const length = buffer.readUInt32BE()
    if (length > MAX_FRAME_LEN) throw new Error(`frame of ${length} bytes exceeds the limit`)
    if (length === 0) throw new Error('malformed frame')
    if (buffer.length === LEN_PREFIX) return undefined
    const type = buffer.readUInt8(LEN_PREFIX)
    const header = HEADERS[type]
    if (header === undefined) throw new Error(`unknown frame type ${type}`)
    if (length < 1 + header) throw new Error('malformed frame')
    const total = LEN_PREFIX + length
    if (buffer.length < total) return undefined

    this.received = buffer.subarray(total)
    const data = buffer.subarray(LEN_PREFIX + 1 + header, total)
    if (type === TYPES.json) return { type: 'json', value: JSON.parse(data.toString()) as unknown }
    const session = buffer.readUInt32BE(LEN_PREFIX + 1)
    if (type === TYPES.input) return { type: 'input', session, data }
    const offset = Number(buffer.readBigUInt64BE(LEN_PREFIX + 5))
    return { type: 'output', session, offset, data }
  }
}
