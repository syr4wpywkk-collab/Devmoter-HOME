import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import {
  assertZipWithinLimits,
  DEFAULT_OFFICE_ZIP_LIMITS,
  ZipSafetyError,
} from "../src/index.js";

async function archive(files: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, text] of Object.entries(files)) zip.file(name, text);
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

function centralDirectoryOffset(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let index = bytes.byteLength - 22; index >= 0; index -= 1) {
    if (view.getUint32(index, true) === 0x06054b50) return view.getUint32(index + 16, true);
  }
  throw new Error("fixture has no end of central directory");
}

describe("assertZipWithinLimits", () => {
  it("accepts an ordinary small archive", async () => {
    await expect(assertZipWithinLimits(await archive({ "a.txt": "hello" }))).resolves.toBeUndefined();
  });

  it("rejects compressed input over the configured byte cap", async () => {
    const bytes = await archive({ "a.txt": "hello" });
    await expect(assertZipWithinLimits(bytes, { maxInputBytes: bytes.length - 1 })).rejects.toMatchObject({
      code: "input_too_large",
    });
  });

  it("rejects too many parts", async () => {
    const bytes = await archive({ "a.txt": "a", "b.txt": "b" });
    await expect(assertZipWithinLimits(bytes, { maxParts: 1 })).rejects.toMatchObject({ code: "too_many_parts" });
  });

  it("rejects a declared oversized part without trusting the declaration", async () => {
    const bytes = await archive({ "big.txt": "x".repeat(128) });
    await expect(assertZipWithinLimits(bytes, { maxPartBytes: 64 })).rejects.toMatchObject({ code: "part_too_large" });
  });

  it("rejects excessive total uncompressed output", async () => {
    const bytes = await archive({ "a.txt": "x".repeat(60), "b.txt": "y".repeat(60) });
    await expect(assertZipWithinLimits(bytes, { maxPartBytes: 128, maxTotalBytes: 100 })).rejects.toMatchObject({
      code: "total_too_large",
    });
  });

  it("detects a forged small uncompressed-size declaration during inflation", async () => {
    const bytes = (await archive({ "a.txt": "x".repeat(128) })).slice();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const central = centralDirectoryOffset(bytes);
    expect(view.getUint32(central, true)).toBe(0x02014b50);
    view.setUint32(central + 24, 1, true); // central-directory uncompressed size
    const error = await assertZipWithinLimits(bytes).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ZipSafetyError);
    expect((error as ZipSafetyError).code).toBe("size_mismatch");
  });

  it("rejects malformed and empty archives", async () => {
    await expect(assertZipWithinLimits(new Uint8Array())).rejects.toMatchObject({ code: "invalid_archive" });
    await expect(assertZipWithinLimits(new TextEncoder().encode("not a zip"))).rejects.toMatchObject({
      code: "invalid_archive",
    });
  });

  it("rejects encrypted entries", async () => {
    const bytes = (await archive({ "secret-name.txt": "hello" })).slice();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const central = centralDirectoryOffset(bytes);
    view.setUint16(central + 8, view.getUint16(central + 8, true) | 0x1, true);
    await expect(assertZipWithinLimits(bytes)).rejects.toMatchObject({ code: "encrypted_unsupported" });
  });

  it("rejects unsupported compression methods without exposing entry names", async () => {
    const bytes = (await archive({ "secret-name.txt": "hello" })).slice();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const central = centralDirectoryOffset(bytes);
    view.setUint16(central + 10, 99, true);
    const error = await assertZipWithinLimits(bytes).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ZipSafetyError);
    expect((error as ZipSafetyError).code).toBe("compression_unsupported");
    expect((error as ZipSafetyError).message).not.toContain("secret-name.txt");
  });

  it("detects a forged small uncompressed-size declaration for stored entries", async () => {
    const zip = new JSZip();
    zip.file("stored.txt", "x".repeat(128));
    const bytes = (await zip.generateAsync({ type: "uint8array", compression: "STORE" })).slice();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const central = centralDirectoryOffset(bytes);
    expect(view.getUint16(central + 10, true)).toBe(0);
    view.setUint32(central + 24, 1, true);
    await expect(assertZipWithinLimits(bytes)).rejects.toMatchObject({ code: "size_mismatch" });
  });

  it("uses the strict FAST-compatible defaults", () => {
    expect(DEFAULT_OFFICE_ZIP_LIMITS).toEqual({
      maxInputBytes: 64 * 1024 * 1024,
      maxParts: 2000,
      maxPartBytes: 16 * 1024 * 1024,
      maxTotalBytes: 64 * 1024 * 1024,
    });
  });
});
