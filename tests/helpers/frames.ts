// Builds synthetic TCP/8899 response frames using the offsets OmnikProtocol.parseResponse reads.

export interface FrameValues {
  name?: string;
  temperatureRaw?: number; // Int16BE, /10 °C
  voltagesRaw?: [number, number, number]; // Int16BE, /10 V
  frequencyRaw?: number; // UInt16BE, /100 Hz
  powers?: [number, number, number]; // Int16BE, W
  dailyRaw?: number; // UInt16BE, /100 kWh
  totalRaw?: number; // UInt32BE, /10 kWh
}

export function buildFrame(values: FrameValues = {}, length = 99): Buffer {
  const frame = Buffer.alloc(length);
  frame.write((values.name ?? "TESTINVERTER0001").padEnd(16, "\0").slice(0, 16), 15, "ascii");
  frame.writeInt16BE(values.temperatureRaw ?? 312, 31);
  const [v1, v2, v3] = values.voltagesRaw ?? [2301, 0, 0];
  frame.writeInt16BE(v1, 51);
  frame.writeInt16BE(v2, 53);
  frame.writeInt16BE(v3, 55);
  frame.writeUInt16BE(values.frequencyRaw ?? 5001, 57);
  const [p1, p2, p3] = values.powers ?? [1234, 0, 0];
  frame.writeInt16BE(p1, 59);
  frame.writeInt16BE(p2, 63);
  frame.writeInt16BE(p3, 67);
  frame.writeUInt16BE(values.dailyRaw ?? 1250, 69);
  frame.writeUInt32BE(values.totalRaw ?? 123456, 71);
  return frame;
}

/** Message type 0xF0: plain text the module can send next to the data frame. */
export function buildTextMessage(text: string): Buffer {
  const serial = [0x01, 0x00, 0x00, 0x60];
  const body = Buffer.from([text.length, 0x41, 0xf0, ...serial, ...serial, ...Buffer.from(text, "ascii")]);
  const checksum = body.reduce((sum, byte) => sum + byte, 0) & 0xff;
  return Buffer.from([0x68, ...body, checksum, 0x16]);
}
