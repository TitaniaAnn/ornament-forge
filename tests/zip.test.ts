import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { wrap } from "../src/preview";
import { crc32, zip } from "../src/zip";

describe("zip", () => {
  it("checksums like every other zip tool", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  it("writes an archive that reads back", async () => {
    const text = new TextEncoder().encode("ornament ".repeat(500)), raw = new Uint8Array([1, 2, 3, 4]);
    const buf = Buffer.from(await (await zip([{ name: "a/text.txt", data: text }, { name: "raw.bin", data: raw, store: true }])).arrayBuffer());
    const end = buf.length - 22;
    expect(buf.readUInt32LE(end)).toBe(0x06054b50);
    expect(buf.readUInt16LE(end + 10)).toBe(2);
    let at = buf.readUInt32LE(end + 16);
    const files: Record<string, Buffer> = {};
    for (let i = 0; i < 2; i++) {
      expect(buf.readUInt32LE(at)).toBe(0x02014b50);
      const method = buf.readUInt16LE(at + 10), size = buf.readUInt32LE(at + 20), n = buf.readUInt16LE(at + 28), local = buf.readUInt32LE(at + 42);
      const name = buf.toString("utf8", at + 46, at + 46 + n), start = local + 30 + buf.readUInt16LE(local + 26);
      const body = buf.subarray(start, start + size);
      files[name] = method === 8 ? inflateRawSync(body) : body;
      expect(crc32(files[name])).toBe(buf.readUInt32LE(at + 16));
      at += 46 + n;
    }
    expect(files["a/text.txt"].equals(Buffer.from(text))).toBe(true);
    expect([...files["raw.bin"]]).toEqual([1, 2, 3, 4]);
    expect(buf.length).toBeLessThan(text.length);
  });
});

describe("preview", () => {
  it("wraps long notes", () => {
    const lines = wrap("one two three four five six", 9);
    expect(lines).toEqual(["one two", "three", "four five", "six"]);
  });
});
