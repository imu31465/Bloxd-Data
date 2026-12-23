# Bloxd Data

Entries source: bloxd.io main bundle (/static/js/72s1ex.main.6adffc56.js)
Extracted: 2026-12-23T05:53:02.500Z

Block/item data is extracted by executing the registry-building code inside the bundle on the same JavaScript engine (V8) the game uses, so IDs and properties match the live game (verified against the hardcoded ID table in the bundle).
On top of the entries, this repository archives every resource the client loads outside the webpack bundles (see Assets).

## Updating

bloxd.io's main bundle is polled by the external Cloudflare Worker at https://github.com/imu31465/Bloxd-Build-Monitor/tree/main/cloudflare once per minute. It dispatches this workflow only when the bundle URL differs from `update-state.json`. A GitHub Actions schedule runs every 6 hours as a fallback because GitHub scheduled events are best-effort and may be delayed.
A dispatched run compares the bundle URL (its file name embeds a content hash) with `update-state.json`; if it changed, the data is
re-extracted and the diff is written to CHANGES.md (added/removed) and ID-CHANGES.md (ID changes). A run notes it in CHANGES.md even when the bundle changed but no entries did. README.md and the current ID-CHANGES.md are also refreshed for every successful bundle extraction, even when the extracted entries are unchanged; the previous detailed diff is kept in HISTORY.md.
Assets are re-synced in the same run; when the asset logic itself changes, `assetsVersion` in `update-state.json` is bumped and the next run re-syncs every category once, even without a new bundle.
The extraction script `update.js` is included at the repository root (single file, zero dependencies, Node >= 18).
Run it manually with `node update.js`, `--force` (re-extract even if unchanged), `--skip-fetch` (no network) or `--refresh-assets` (also re-download the name-keyed asset files).

## Layout

- CHANGES.md : diff produced by the most recent update (added / removed, with texture thumbnails)
- ID-CHANGES.md : ID changes from the most recent update, with texture thumbnails
- HISTORY.md : diffs from older updates, text-only (thumbnails would exceed GitHub's 512 KB render limit)
- entries.json : id↔name map for all entries (block+item) as [{id, name}] (sorted by id, contiguous 0..N)
- entries/     : one JSON per entry (file name starts with the 5-digit zero-padded ID, so name order = ID order; `kind` distinguishes block/item)
- textures/    : one PNG per entry where a texture is available (blocks = atlas tile upscaled 2x, items = the game's sprite; CHANGES.md and ID-CHANGES.md embed these next to entry names)
- media/       : every webpack `static/media` asset with its original content-hashed file name (item sprites, mob atlases, block/lifeform GLB models, wasm modules, fonts, SVG/WebP UI art, animation data)
- models/      : item models from the CDN (`/models/<Name>.glb`; the "static" names of the model catalogue, used by `heldItemGlb` and cosmetic attachables)
- sounds/      : `generatedSounds/` (the sound registry, both .ogg and .m4a) and `music/` (docs-listed tracks, .mp3) from the CDN
- translations/ : every UI translation JSON from the CDN
- site/        : files served from the site root outside the bundles: `textures/games` art (with the in-bundle thumbhash table), `textures/skyBoxes`, `textures/dayNight`, `textures/charSkins` previews (pieces, emotes, character presets, pfp components), `textures/miscImages`, `videos/` game previews
- assets.json  : per-category asset index (file counts, last-run additions)
- update-state.json : internal state for the automatic update (bundle URL/hash, asset schema version and diff counts of the last extraction)

State variants (orientation, open/closed, growth, charge, etc.) live in the same folder.
File names take the form `00165_Furnace.meta.rot2.json` (`|` in the original name replaced with `.`).
The `meta` field (rootName / rootId / metaStr) refers back to the base entry.

## Assets

Everything the bloxd.io client loads at runtime except the JS/CSS bundles (archived by [Bloxd-Build-Monitor](https://github.com/imu31465/Bloxd-Build-Monitor)):

| Source | Saved under | Keying |
|---|---|---|
| `bloxd.io/static/media/*` (webpack build assets) | `media/` | content-hashed file names — re-downloaded only when the hash changes |
| `static{1-8}.bloxd.io/models/<Name>.glb` (item models) | `models/` | name-keyed — downloaded once, `--refresh-assets` re-downloads |
| `static{1-8}.bloxd.io/sounds/generatedSounds/*` + `sounds/music/*` | `sounds/` | registry paths are content-hashed; music names come from the docs "Sounds & Music" page |
| `static{1-8}.bloxd.io/translations/<lang>.json` | `translations/` | re-fetched every run (they change independently of bundles) |
| `bloxd.io/textures/*`, `bloxd.io/videos/*` (site-root files) | `site/` | name-keyed — downloaded once, `--refresh-assets` re-downloads |

Enumeration is bundle-driven: URL modules and string literals for `media`, the model catalogue (names + types) for `models`, the generated-sound registry for `sounds`, the language table for `translations`, and the thumbhash art table + the cosmetics catalogue (evaluated on V8, like the entries) for `site`.
Texture packs are user content fetched from a separate GitHub repository and are not mirrored here.
Per-game wood-armour model variants (`/models/<game>/<piece>.glb`) are driven by server-side game metadata, cannot be enumerated from the bundle, and are not archived.

## ID Scheme

- 0 = Air (special value). 1 = Unloaded (unloaded chunk).
- Blocks: 0..11222 / Items: 11223..12794
- Blocks and items share one contiguous ID space (items start at the highest block ID + 1).

## Common Fields (all entries)

| Field | Meaning |
|---|---|
| id / name / kind | Numeric ID / canonical name (for the API) / block or item |
| displayName | Display name. key=translation key, text=English display name (unresolved if lookup fails) |
| description | Description (same structure as displayName) |
| meta | State variant info {rootName, rootId, metaStr, rot, open, ...}. Null keys are removed; omitted for base entries |
| rootMetaDesc | Fully qualified variant name (e.g. "Loot Chest|meta|rot4") |
| stackable | Whether the item is stackable |

## Block Fields

| Field | Meaning |
|---|---|
| ttb | Time To Break (ms) |
| harvestType | Break type such as granule / wood / rock / cuttable |
| harvestLevel | Required tool tier |
| drops | Drops when broken (omitted = itself, null = no drops) |
| specialToolDrop | {tool, drops} special drop for a specific tool |
| specialToolBonusDrops | {tool: [{bonusDrop, probabilityOfDrop}]} bonus drops |
| textureInfo | Texture name. Array = per face. RGBA number array = solid color (e.g. Water) |
| texturePerSide | Texture assignment index for the 6 faces |
| atlasIdx | Index in the texture atlas (array for animations) |
| model | Render model such as CentreCross / rotatable / SquareSided / CustomModel |
| solid | Whether the block has collision |
| soundType | {break, place} break/place sounds |
| damage | Damage on contact (e.g. cactus) |
| stoodOnSpeedMultiplier | Movement speed multiplier while standing on the block |
| canBePlacedOver / attachedTop / slabFullBlock | Placement behavior flags |
| onMinedAura | Particle color when mined |
| kV | Door/trapdoor state -> mesh mapping |

## Item Fields

| Field | Meaning |
|---|---|
| type | Classification such as Gun / Tool / Chargeable |
| weight | Carried weight |
| damage / attackRange / secondaryDamage | Weapon damage / attack range |
| harvests / multiplier / level | Tool targets, speed multiplier, tier |
| armourReduction / knockbackReduction | Armour stats |
| eatable / eatHealAmt / afterEatenItem | Food stats |
| chargeTime / chargeStages / chargeSound | Charge behavior |
| fireRate / reloadTime / clipSize / inaccuracy* / kickback* / scopeType | Gun stats |
| fishingRodInfo / comboInfo / dashImpulse | Special action parameters |
| heldItemGlb / textureInfo | Held 3D model / texture |

## Notes

- displayName.text is resolved from the English table embedded in the bundle (all other UI languages are archived under translations/)
- atlasIdx is auxiliary info that can change with the texture pack configuration at runtime
- meta is output with null keys removed (base entries omit meta entirely)
