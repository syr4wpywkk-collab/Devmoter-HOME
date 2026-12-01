// Boundary to the canonical Office library owned by modules/office.
// FAST embeds the library in-process; no network, service endpoint, secret or
// shared mutable state is involved. Node 22.18+ type stripping loads the
// self-contained TypeScript module directly, which prevents another vendored
// copy of the safety gate from drifting.
import JSZip from "jszip";
import { assertZipWithinLimits } from "../../../office/packages/ooxml/src/zip-safety.ts";
import { assertXmlWithinLimits } from "../../../office/packages/ooxml/src/xml-safety.ts";

export { assertZipWithinLimits, assertXmlWithinLimits };

// FAST's ingest boundary is stricter than the library default (64 MiB)
// because the Office store already rejects uploads above 12 MiB.
export const FAST_OOXML_ZIP_LIMITS = Object.freeze({
  maxInputBytes: 12 * 1024 * 1024,
});

/** Validate the bounded archive and every XML/rels part before the legacy parser sees it. */
export async function assertOoxmlWithinLimits(data, limits = FAST_OOXML_ZIP_LIMITS) {
  await assertZipWithinLimits(data, limits);
  const zip = await JSZip.loadAsync(data);
  for (const [name, file] of Object.entries(zip.files)) {
    if (!file.dir && /\.(?:xml|rels)$/i.test(name)) assertXmlWithinLimits(await file.async("string"));
  }
}
