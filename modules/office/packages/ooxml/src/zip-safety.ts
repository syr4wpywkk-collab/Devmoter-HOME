/**
 * Bounded ZIP archive validation for OOXML packages.
 *
 * Central-directory uncompressed sizes are only claims. This gate verifies
 * every file entry by inflating it through a metered stream and cancelling as
 * soon as the output passes the declared size, so a forged small declaration
 * cannot hide a large payload. It uses no Node builtins and can run in Node
 * or a browser with DecompressionStream.
 */

export interface ZipSafetyLimits {
  /** Bytes of the compressed archive supplied by the caller. */
  maxInputBytes: number;
  /** Number of non-directory entries. */
  maxParts: number;
  /** Verified uncompressed bytes allowed for one entry. */
  maxPartBytes: number;
  /** Verified uncompressed bytes summed over all entries. */
  maxTotalBytes: number;
}

/**
 * Defaults deliberately match the stricter private-host document-ingest
 * policy used by FAST's Office surface. Callers with a different trust and
 * resource boundary must pass an explicit policy rather than weakening this
 * one globally.
 */
export const DEFAULT_OFFICE_ZIP_LIMITS: ZipSafetyLimits = Object.freeze({
  maxInputBytes: 64 * 1024 * 1024,
  maxParts: 2000,
  maxPartBytes: 16 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
});

export type ZipSafetyErrorCode =
  | "invalid_archive"
  | "input_too_large"
  | "too_many_parts"
  | "part_too_large"
  | "total_too_large"
  | "encrypted_unsupported"
  | "zip64_unsupported"
  | "compression_unsupported"
  | "inflate_failed"
  | "size_mismatch";

/** Stable local-library error; messages never include upstream output or stack data. */
export class ZipSafetyError extends Error {
  readonly code: ZipSafetyErrorCode;

  constructor(code: ZipSafetyErrorCode, message: string) {
    super(message);
    this.name = "ZipSafetyError";
    this.code = code;
  }
}

interface ScannedPart {
  name: string;
  method: number;
  csize: number;
  usize: number;
  /** First byte of the compressed data inside the archive. */
  dataStart: number;
}

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const FLAG_ENCRYPTED = 0x1;

function streamBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const sliceBytes = 64 * 1024;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const end = Math.min(offset + sliceBytes, bytes.length);
      // slice() copies, so cancellation cannot retain the caller's full input.
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  });
}

function decompressionStream(): TransformStream<Uint8Array, Uint8Array> {
  if (typeof DecompressionStream !== "function") {
    throw new ZipSafetyError("inflate_failed", "zip rejected: DecompressionStream is unavailable");
  }
  return new DecompressionStream("deflate-raw") as unknown as TransformStream<Uint8Array, Uint8Array>;
}

function decodeLatin1(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += String.fromCharCode(byte);
  return out;
}

function normalizeLimits(limits: Partial<ZipSafetyLimits> | undefined): ZipSafetyLimits {
  return { ...DEFAULT_OFFICE_ZIP_LIMITS, ...(limits ?? {}) };
}

/**
 * Validate `bytes` as a bounded ZIP archive before handing it to JSZip.
 * Throws `ZipSafetyError`; malformed central/local headers are rejected as
 * invalid archives rather than being partially trusted.
 */
export async function assertZipWithinLimits(
  bytes: Uint8Array,
  limitsInput?: Partial<ZipSafetyLimits>,
): Promise<void> {
  const limits = normalizeLimits(limitsInput);
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new ZipSafetyError("invalid_archive", "zip rejected: archive is empty");
  }
  if (bytes.byteLength > limits.maxInputBytes) {
    throw new ZipSafetyError(
      "input_too_large",
      `zip rejected: input ${bytes.byteLength} bytes exceeds the ${limits.maxInputBytes} limit`,
    );
  }

  const parts = scanParts(bytes);
  if (parts.length > limits.maxParts) {
    throw new ZipSafetyError(
      "too_many_parts",
      `zip rejected: ${parts.length} parts exceeds the ${limits.maxParts} limit`,
    );
  }
  let total = 0;
  for (const part of parts) {
    if (part.usize > limits.maxPartBytes) {
      throw new ZipSafetyError(
        "part_too_large",
        `zip rejected: a part declares ${part.usize} uncompressed bytes (limit ${limits.maxPartBytes})`,
      );
    }
    total += await verifiedSize(bytes, part);
    if (total > limits.maxTotalBytes) {
      throw new ZipSafetyError(
        "total_too_large",
        `zip rejected: total uncompressed size ${total} exceeds the ${limits.maxTotalBytes} limit`,
      );
    }
  }
}

/** Read only the fields needed by the gate, bounds-checking every offset. */
function scanParts(bytes: Uint8Array): ScannedPart[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const at = (index: number, width: 2 | 4): number =>
    width === 4 ? view.getUint32(index, true) : view.getUint16(index, true);
  const end = bytes.byteLength - 22;
  if (end < 0) throw new ZipSafetyError("invalid_archive", "zip rejected: end of central directory not found");
  let eocd = -1;
  for (let index = end; index >= Math.max(0, end - 0xffff); index -= 1) {
    if (at(index, 4) === EOCD_SIG) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) throw new ZipSafetyError("invalid_archive", "zip rejected: end of central directory not found");
  if (eocd >= 20 && at(eocd - 20, 4) === ZIP64_LOCATOR_SIG) {
    throw new ZipSafetyError("zip64_unsupported", "zip rejected: zip64 archives are not supported");
  }
  const count = at(eocd + 10, 2);
  const centralSize = at(eocd + 12, 4);
  const centralOffset = at(eocd + 16, 4);
  if (count === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new ZipSafetyError("zip64_unsupported", "zip rejected: zip64 archives are not supported");
  }
  if (centralOffset > bytes.byteLength || centralSize > bytes.byteLength - centralOffset) {
    throw new ZipSafetyError("invalid_archive", "zip rejected: corrupt central directory");
  }

  const parts: ScannedPart[] = [];
  let pos = centralOffset;
  for (let index = 0; index < count; index += 1) {
    if (pos + 46 > centralOffset + centralSize || at(pos, 4) !== CENTRAL_SIG) {
      throw new ZipSafetyError("invalid_archive", "zip rejected: corrupt central directory");
    }
    const flags = at(pos + 8, 2);
    const nameLength = at(pos + 28, 2);
    if (flags & FLAG_ENCRYPTED) {
      throw new ZipSafetyError("encrypted_unsupported", "zip rejected: encrypted entries are not supported");
    }
    const extraLength = at(pos + 30, 2);
    const commentLength = at(pos + 32, 2);
    const nameStart = pos + 46;
    if (nameStart + nameLength > centralOffset + centralSize) {
      throw new ZipSafetyError("invalid_archive", "zip rejected: corrupt central directory");
    }
    parts.push({
      name: decodeLatin1(bytes.subarray(nameStart, nameStart + nameLength)),
      method: at(pos + 10, 2),
      csize: at(pos + 20, 4),
      usize: at(pos + 24, 4),
      dataStart: at(pos + 42, 4),
    });
    pos = nameStart + nameLength + extraLength + commentLength;
  }

  for (const part of parts) {
    if (part.dataStart + 30 > bytes.byteLength || at(part.dataStart, 4) !== LOCAL_SIG) {
      throw new ZipSafetyError("invalid_archive", "zip rejected: corrupt local header");
    }
    const start = part.dataStart + 30 + at(part.dataStart + 26, 2) + at(part.dataStart + 28, 2);
    if (start > bytes.byteLength || part.csize > bytes.byteLength - start) {
      throw new ZipSafetyError(
        "invalid_archive",
        `zip rejected: an entry declares ${part.csize} compressed bytes outside the archive`,
      );
    }
    part.dataStart = start;
  }
  return parts.filter((part) => !part.name.endsWith("/"));
}

async function verifiedSize(bytes: Uint8Array, part: ScannedPart): Promise<number> {
  const raw = bytes.subarray(part.dataStart, part.dataStart + part.csize);
  if (part.method === 0) {
    if (raw.length !== part.usize) throw sizeMismatch(part, raw.length);
    return raw.length;
  }
  if (part.method !== 8) {
    throw new ZipSafetyError(
      "compression_unsupported",
      `zip rejected: unsupported compression method ${part.method}`,
    );
  }
  return inflateRawBounded(raw, part);
}

async function inflateRawBounded(raw: Uint8Array, part: ScannedPart): Promise<number> {
  let seen = 0;
  try {
    const reader = streamBytes(raw).pipeThrough(decompressionStream()).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      seen += value.byteLength;
      if (seen > part.usize) {
        await reader.cancel();
        throw sizeMismatch(part, seen);
      }
    }
  } catch (error) {
    if (error instanceof ZipSafetyError) throw error;
    throw new ZipSafetyError(
      "inflate_failed",
      "zip rejected: a part cannot be inflated",
    );
  }
  if (seen !== part.usize) throw sizeMismatch(part, seen);
  return seen;
}

function sizeMismatch(part: ScannedPart, actual: number): ZipSafetyError {
  return new ZipSafetyError(
    "size_mismatch",
    `zip rejected: a part declares ${part.usize} uncompressed bytes but inflates to ${actual}`,
  );
}
