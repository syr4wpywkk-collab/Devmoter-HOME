# ZIP safety gate provenance

The metered ZIP-inflation safety gate in this package is adapted from the
`zip-gate` implementation vendored in DevMoter FAST from GenOffice
(`https://github.com/genspark-ai/genoffice`, commit
`e4be545a881eed5b700d5da997aae26e8e24fc82`). The upstream work is licensed
under the Apache License, Version 2.0; see `Apache-2.0.LICENSE`.

Modifications in this package:

- package-local API names and structured `ZipSafetyError` codes;
- an additional input-byte cap before archive parsing;
- strict verification that verified uncompressed lengths match the central
  directory declarations;
- TypeScript style integration for `@devmoter/office-ooxml`.
