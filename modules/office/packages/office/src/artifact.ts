import { createHash } from "node:crypto";
import type { OfficeFormatProbe } from "./formats.js";
import { OFFICE_FORMAT_CAPABILITIES } from "./capabilities.js";
import { OfficeError } from "./errors.js";

/** Local artifact metadata DTO. It implies no frozen cross-module schema and performs no BASE write. */
export interface OfficeArtifactMetadata {
  module: "office";
  kind: "document";
  name: string;
  uri: string | null;
  digest: `sha256:${string}`;
  sizeBytes: number;
  metadata: {
    format: string;
    container: string;
    contentType?: string;
    operations: {
      read: string;
      create: string;
      edit: string;
      calculate?: string;
    };
    integration: "local-metadata-only";
  };
}

function validArtifactName(name: string): boolean {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 240 &&
    name.trim() === name &&
    name !== "." &&
    name !== ".." &&
    !/[\u0000-\u001f\u007f/\\]/u.test(name)
  );
}

/**
 * Build content-addressed metadata for a produced document. Ownership of the
 * bytes remains with the producing module/store; this helper performs no I/O
 * and no BASE write because the cross-module artifact contract is still deferred.
 */
export function createOfficeArtifactMetadata(options: {
  name: string;
  data: Uint8Array;
  probe: Extract<OfficeFormatProbe, { format: string }>;
  uri?: string | null;
}): OfficeArtifactMetadata {
  if (!validArtifactName(options.name)) throw new OfficeError("invalid_document", "artifact name is not safe metadata");
  if (!(options.data instanceof Uint8Array)) throw new OfficeError("invalid_document", "artifact bytes must be a Uint8Array");
  const capability = OFFICE_FORMAT_CAPABILITIES[options.probe.format as keyof typeof OFFICE_FORMAT_CAPABILITIES];
  const operations: OfficeArtifactMetadata["metadata"]["operations"] = {
    read: capability.read,
    create: capability.create,
    edit: capability.edit,
    ...(capability.calculate ? { calculate: capability.calculate } : {}),
  };
  return {
    module: "office",
    kind: "document",
    name: options.name,
    uri: options.uri ?? null,
    digest: `sha256:${createHash("sha256").update(options.data).digest("hex")}`,
    sizeBytes: options.data.byteLength,
    metadata: {
      format: options.probe.format,
      container: options.probe.container,
      ...(options.probe.contentType ? { contentType: options.probe.contentType } : {}),
      operations,
      integration: "local-metadata-only",
    },
  };
}
