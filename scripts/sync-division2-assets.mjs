/**
 * Sync Division 2 asset icons from hidep-division2.pages.dev into public/division2/.
 *
 * Usage:  pnpm sync:division2-assets [--dry-run] [--refresh]
 *
 *   --dry-run   Report what would change without writing anything.
 *   --refresh   Re-render every icon upstream still has, even unchanged ones.
 *
 * Upstream (formerly hi-dep.github.io, PNG files + asset_map.json) now ships
 * its icons as vector paths inside gzipped binary "HDPB" files listed in
 * data/hdpb/manifest.hdp.gz. This script decodes those and renders PNGs.
 *
 * Behavior:
 *  - Local paths are STABLE: every key keeps the path it had in the previous
 *    public/division2/data/asset_map.json (the URLs production already serves).
 *    Keys upstream dropped stay in our map and keep their local file.
 *  - Keys that are new to us reuse the file of an existing key that shares the
 *    same upstream icon (e.g. perfectX -> X.png), else get
 *    img/<category>/<key>.png.
 *  - Existing artwork is left untouched. An icon is (re)rendered only when its
 *    local file is absent or a placeholder, or when its upstream vector data
 *    changed since the last sync (tracked via icon_hashes in
 *    public/division2/data/source_asset_map.json), or with --refresh.
 *  - Keys with no upstream icon and no local file get the placeholder
 *    (public/logo.png resized) so the URL always resolves.
 *  - Writes public/division2/data/asset_map.json in its usual shape plus
 *    missing.json, and the upstream snapshot at source_asset_map.json.
 */

import { mkdir, readFile, writeFile, copyFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import sharp from 'sharp'

const UPSTREAM_BASE = 'https://hidep-division2.pages.dev'
const HDPB_BASE = `${UPSTREAM_BASE}/data/hdpb`
const DATASET_MANIFEST = 1
const DATASET_ICONS = 70

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const PUBLIC_DIR = join(ROOT, 'public')
const DIVISION2_DIR = join(PUBLIC_DIR, 'division2')
const IMG_DIR = join(DIVISION2_DIR, 'img')
const DATA_DIR = join(DIVISION2_DIR, 'data')
const PLACEHOLDER_SRC = join(PUBLIC_DIR, 'logo.png')
const PLACEHOLDER_DEST = join(IMG_DIR, '_placeholder.png')

const CATEGORIES = ['brands', 'gear_slots', 'weapon_types', 'talents', 'weapon_talents']
const RETRIES = 3
const PLACEHOLDER_SIZE = 256
const RENDER_SIZE = 512
const TRANSPARENT = { r: 0, g: 0, b: 0, alpha: 0 }

const PATH_COLUMNS = [
  'icon_id', 'ordinal', 'd', 'fill', 'fill-opacity', 'fill-rule',
  'stroke', 'stroke-width', 'stroke-opacity', 'stroke-linecap',
  'stroke-linejoin', 'stroke-miterlimit', 'opacity', 'clip-rule',
  'clip-path', 'vector-effect', 'transform',
]
const PATH_ATTRS = PATH_COLUMNS.filter((c) => c !== 'icon_id' && c !== 'ordinal')

const DRY_RUN = process.argv.includes('--dry-run')
const REFRESH = process.argv.includes('--refresh')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha = (algo, buf) => createHash(algo).update(buf).digest('hex')

async function fileHash(filePath) {
  try {
    return sha('sha1', await readFile(filePath))
  } catch {
    return null
  }
}

async function readJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

async function fetchBuffer(url, attempt = 1) {
  try {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return Buffer.from(await res.arrayBuffer())
  } catch (err) {
    if (attempt >= RETRIES) throw new Error(`Failed to fetch ${url}: ${err.message}`)
    await sleep(500 * 2 ** (attempt - 1))
    return fetchBuffer(url, attempt + 1)
  }
}

// ---------------------------------------------------------------------------
// HDPB v1 decoding (port of upstream's hdpb.js)
// ---------------------------------------------------------------------------

function readVar(bytes, state) {
  let value = 0
  let shift = 0
  while (state.pos < bytes.length) {
    const byte = bytes[state.pos++]
    value += (byte & 0x7f) * 2 ** shift
    if (!(byte & 0x80)) return value
    shift += 7
    if (shift > 56) throw new Error('HDPB varuint is too large')
  }
  throw new Error('Unexpected end of HDPB varuint')
}

function decodeContainer(bytes, expectedDatasetId) {
  if (bytes.length < 32 || bytes.subarray(0, 4).toString('latin1') !== 'HDPB') {
    throw new Error('Invalid HDPB header')
  }
  if (bytes[4] !== 1 || bytes[5] !== expectedDatasetId || bytes.readUInt16LE(8) !== 1) {
    throw new Error(`Unsupported HDPB dataset (wanted ${expectedDatasetId}, got ${bytes[5]} v${bytes[4]})`)
  }
  const sectionCount = bytes.readUInt16LE(10)
  const directoryOffset = bytes.readUInt32LE(20)
  const sections = new Map()
  for (let i = 0; i < sectionCount; i++) {
    const offset = directoryOffset + i * 16
    sections.set(bytes.readUInt16LE(offset), {
      offset: bytes.readUInt32LE(offset + 4),
      length: bytes.readUInt32LE(offset + 8),
    })
  }
  const pool = sections.get(1)
  if (!pool) throw new Error('HDPB string pool is missing')
  const state = { pos: pool.offset }
  const strings = []
  const stringCount = readVar(bytes, state)
  for (let i = 0; i < stringCount; i++) {
    const length = readVar(bytes, state)
    strings.push(bytes.toString('utf8', state.pos, state.pos + length))
    state.pos += length
  }
  return { bytes, sections, strings }
}

function decodeTable({ bytes, sections, strings }, sectionId, columns) {
  const section = sections.get(sectionId)
  if (!section) throw new Error(`HDPB section ${sectionId} is missing`)
  const end = section.offset + section.length
  const state = { pos: section.offset }
  const rowCount = readVar(bytes, state)
  const columnCount = readVar(bytes, state)
  if (columnCount !== columns.length) {
    throw new Error(`Unexpected HDPB column count in section ${sectionId}: ${columnCount} (expected ${columns.length})`)
  }
  const valuesByColumn = []
  for (let c = 0; c < columnCount; c++) {
    const encoding = bytes[state.pos++]
    const nullLength = readVar(bytes, state)
    const nulls = bytes.subarray(state.pos, state.pos + nullLength)
    state.pos += nullLength
    const dataLength = readVar(bytes, state)
    const dataEnd = state.pos + dataLength
    const values = []
    for (let row = 0; row < rowCount; row++) {
      if (!(nulls[row >> 3] & (1 << (row & 7)))) {
        values.push(null)
        continue
      }
      const raw = readVar(bytes, state)
      if (encoding === 4) values.push(raw ? strings[raw - 1] : null)
      else if (encoding === 3) values.push((raw % 2 === 0 ? raw / 2 : -(raw + 1) / 2) / 1000)
      else if (encoding === 1) values.push(raw)
      else throw new Error(`Unsupported HDPB encoding: ${encoding}`)
    }
    if (state.pos !== dataEnd) throw new Error('HDPB column length mismatch')
    valuesByColumn.push(values)
  }
  if (state.pos !== end) throw new Error('HDPB table length mismatch')
  return Array.from({ length: rowCount }, (_, row) =>
    Object.fromEntries(columns.map((name, i) => [name, valuesByColumn[i][row]])),
  )
}

/** Fetch + decode every icon file in the upstream manifest. */
async function fetchUpstreamIcons() {
  const manifest = decodeTable(
    decodeContainer(gunzipSync(await fetchBuffer(`${HDPB_BASE}/manifest.hdp.gz`)), DATASET_MANIFEST),
    2,
    ['dataset_id', 'scope', 'file', 'sha256', 'record_count'],
  )
  const files = manifest.filter((e) => e.dataset_id === DATASET_ICONS)
  if (!files.length) throw new Error('Upstream manifest lists no icon files')

  const icons = new Map() // icon_id -> { viewBox, preserveAspectRatio, paths[] }
  const mappings = [] // { kind, key, icon_id }
  await Promise.all(
    files.map(async (entry) => {
      if (!/^[\w./-]+$/.test(entry.file) || entry.file.includes('..')) {
        throw new Error(`Suspicious manifest path: ${entry.file}`)
      }
      const gz = await fetchBuffer(`${HDPB_BASE}/${entry.file}`)
      if (entry.sha256 && sha('sha256', gz) !== entry.sha256) {
        throw new Error(`Checksum mismatch for ${entry.file}`)
      }
      const container = decodeContainer(gunzipSync(gz), DATASET_ICONS)
      for (const row of decodeTable(container, 2, ['icon_id', 'view_box', 'preserve_aspect_ratio'])) {
        icons.set(row.icon_id, { viewBox: row.view_box, preserveAspectRatio: row.preserve_aspect_ratio, paths: [] })
      }
      for (const row of decodeTable(container, 3, PATH_COLUMNS)) {
        icons.get(row.icon_id)?.paths.push(row)
      }
      mappings.push(...decodeTable(container, 4, ['kind', 'key', 'icon_id']))
    }),
  )
  for (const icon of icons.values()) icon.paths.sort((a, b) => a.ordinal - b.ordinal)
  return { files, icons, mappings }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const escapeAttr = (value) =>
  String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function iconSvg(icon) {
  if (!/^[\d.\s-]+$/.test(icon.viewBox ?? '')) throw new Error(`Bad viewBox: ${icon.viewBox}`)
  const body = icon.paths
    .map((p) => {
      const attrs = PATH_ATTRS.filter((a) => p[a] != null).map((a) => `${a}="${escapeAttr(p[a])}"`)
      return `<path ${attrs.join(' ')}/>`
    })
    .join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${icon.viewBox}" width="${RENDER_SIZE}" height="${RENDER_SIZE}">${body}</svg>`
}

/** Stable fingerprint of an icon's vector data, used to detect upstream art changes. */
function iconHash(icon) {
  return sha('sha1', JSON.stringify([icon.viewBox, icon.preserveAspectRatio, icon.paths.map((p) => PATH_ATTRS.map((a) => p[a]))]))
}

async function renderIcon(icon) {
  return sharp(Buffer.from(iconSvg(icon)))
    .resize(RENDER_SIZE, RENDER_SIZE, { fit: 'contain', background: TRANSPARENT })
    .png()
    .toBuffer()
}

// ---------------------------------------------------------------------------

async function processEntry({ category, key, iconId, localRelPath }, ctx) {
  const localPath = join(DIVISION2_DIR, localRelPath)
  const exists = existsSync(localPath)
  const localHash = exists ? await fileHash(localPath) : null
  const isPlaceholder = exists && (localHash === ctx.placeholderHash || ctx.staleHashes.has(localHash))
  const usePlaceholder = async () => {
    if (DRY_RUN) return
    await mkdir(dirname(localPath), { recursive: true })
    await copyFile(PLACEHOLDER_DEST, localPath)
  }

  // Upstream has no icon for this key: keep whatever we serve today.
  if (!iconId) {
    if (!exists) {
      await usePlaceholder()
      return { category, key, outcome: 'missing-placeholder' }
    }
    if (localHash === ctx.placeholderHash) return { category, key, outcome: 'missing-kept-local' }
    if (isPlaceholder) {
      await usePlaceholder()
      return { category, key, outcome: 'missing-placeholder-refreshed' }
    }
    return { category, key, outcome: 'dropped-upstream' }
  }

  const icon = ctx.icons.get(iconId)
  const hash = iconHash(icon)
  const previousHash = ctx.previousHashes[ctx.previousIconIds[category]?.[key]]
  const artChanged = previousHash != null && previousHash !== hash
  if (exists && !isPlaceholder && !artChanged && !REFRESH) {
    return { category, key, outcome: 'unchanged' }
  }

  try {
    const png = await renderIcon(icon)
    if (exists && sha('sha1', png) === localHash) return { category, key, outcome: 'unchanged' }
    if (!DRY_RUN) {
      await mkdir(dirname(localPath), { recursive: true })
      await writeFile(localPath, png)
    }
    const outcome = !exists ? 'added' : isPlaceholder ? 'placeholder-replaced' : 'updated'
    return { category, key, outcome, path: localRelPath }
  } catch (err) {
    return { category, key, outcome: 'error', error: String(err) }
  }
}

async function main() {
  console.log(`[sync] fetching upstream icons: ${HDPB_BASE}/manifest.hdp.gz${DRY_RUN ? ' (dry run)' : ''}`)
  const { files, icons, mappings } = await fetchUpstreamIcons()

  // Upstream view restricted to our categories: category -> key -> icon_id.
  const upstream = Object.fromEntries(CATEGORIES.map((c) => [c, {}]))
  for (const m of mappings) {
    if (upstream[m.kind] && icons.has(m.icon_id)) upstream[m.kind][m.key] = m.icon_id
  }
  // Upstream lists every gear set under "gearsets" but only mirrors some of
  // them into "brands" (newer sets like Field General are absent there). We
  // serve gear sets as brands, so fill the gaps from the set's main icon and
  // skip its per-piece variants (<set>_4pc / _backpack / _chest).
  for (const m of mappings) {
    if (m.kind !== 'gearsets' || /_(4pc|backpack|chest)$/.test(m.key)) continue
    if (icons.has(m.icon_id)) upstream.brands[m.key] ??= m.icon_id
  }
  const upstreamTotal = CATEGORIES.reduce((n, c) => n + Object.keys(upstream[c]).length, 0)
  if (!upstreamTotal) throw new Error('Upstream returned no icons for our categories — format changed?')

  if (!existsSync(PLACEHOLDER_SRC)) {
    throw new Error(`Placeholder source missing at ${PLACEHOLDER_SRC}`)
  }
  const staleHashes = new Set()
  const prevPlaceholderHash = await fileHash(PLACEHOLDER_DEST)
  if (prevPlaceholderHash) staleHashes.add(prevPlaceholderHash)
  const rawLogoHash = await fileHash(PLACEHOLDER_SRC)
  if (rawLogoHash) staleHashes.add(rawLogoHash)

  // Keep the existing placeholder file: re-encoding it (e.g. after a sharp
  // upgrade) would rewrite every placeholder copy for no visible change.
  let placeholderHash = prevPlaceholderHash
  if (!prevPlaceholderHash || REFRESH) {
    const placeholderPng = await sharp(PLACEHOLDER_SRC)
      .resize(PLACEHOLDER_SIZE, PLACEHOLDER_SIZE, { fit: 'contain', background: TRANSPARENT })
      .png()
      .toBuffer()
    placeholderHash = sha('sha1', placeholderPng)
    if (!DRY_RUN && placeholderHash !== prevPlaceholderHash) {
      await mkdir(IMG_DIR, { recursive: true })
      await writeFile(PLACEHOLDER_DEST, placeholderPng)
    }
  }
  if (!DRY_RUN) await mkdir(DATA_DIR, { recursive: true })

  // Previous local map = source of truth for paths. Keys keep their URL forever.
  const previous = (await readJson(join(DATA_DIR, 'asset_map.json'))) ?? {}
  // Previous upstream snapshot = baseline for detecting changed artwork.
  const previousSource = (await readJson(join(DATA_DIR, 'source_asset_map.json'))) ?? {}
  const previousHashes = previousSource.icon_hashes ?? {}

  const localMap = {}
  const queue = []
  let aliasCount = 0
  for (const category of CATEGORIES) {
    const prevEntries = previous[category] ?? {}
    const upEntries = upstream[category]
    const keys = [...new Set([...Object.keys(prevEntries), ...Object.keys(upEntries)])].sort()
    localMap[category] = {}

    // New keys share the file of a key that already serves the same icon.
    const pathByIcon = new Map()
    for (const key of keys) {
      const iconId = upEntries[key]
      if (iconId && prevEntries[key] && !pathByIcon.has(iconId)) pathByIcon.set(iconId, prevEntries[key])
    }
    const newKeys = keys.filter((k) => !prevEntries[k]).sort((a, b) => a.length - b.length || a.localeCompare(b))
    for (const key of newKeys) {
      const iconId = upEntries[key]
      if (!pathByIcon.has(iconId)) pathByIcon.set(iconId, `img/${category}/${key}.png`)
    }

    // Several keys may share one local file (e.g. perfectX -> X.png). Render
    // that file once, from the key whose name matches the file basename.
    const byLocalPath = new Map()
    for (const key of keys) {
      const iconId = upEntries[key]
      const localRelPath = prevEntries[key] ?? pathByIcon.get(iconId)
      localMap[category][key] = localRelPath
      const entry = { category, key, iconId, localRelPath, isNew: !prevEntries[key] }
      const group = byLocalPath.get(localRelPath)
      if (!group) byLocalPath.set(localRelPath, [entry])
      else group.push(entry)
    }
    for (const [localRelPath, group] of byLocalPath) {
      const base = localRelPath.split('/').pop().replace(/\.png$/, '')
      const primary =
        group.find((e) => e.key === base && e.iconId) ?? group.find((e) => e.iconId) ?? group[0]
      queue.push({ ...primary, group })
      aliasCount += group.length - 1
    }
  }
  console.log(`[sync] ${upstreamTotal} upstream keys, ${queue.length} local files (${aliasCount} alias keys) across ${CATEGORIES.length} categories`)

  const ctx = { icons, staleHashes, placeholderHash, previousHashes, previousIconIds: previousSource }
  const results = []
  for (const item of queue) results.push({ ...(await processEntry(item, ctx)), group: item.group })

  const tally = {}
  const missing = {}
  const errors = []
  for (const r of results) {
    tally[r.outcome] = (tally[r.outcome] ?? 0) + 1
    if (r.outcome.startsWith('missing-')) (missing[r.category] ??= []).push(...r.group.map((e) => e.key))
    if (r.outcome === 'error') errors.push(r)
    if (r.outcome === 'added' || r.outcome === 'placeholder-replaced' || r.outcome === 'updated') {
      console.log(`[sync] ${r.outcome}: ${r.path}`)
    }
  }
  for (const arr of Object.values(missing)) arr.sort()
  for (const item of queue) {
    for (const e of item.group) {
      if (e.isNew) console.log(`[sync] new key: ${e.category}/${e.key} -> ${e.localRelPath}`)
    }
  }

  if (!DRY_RUN) {
    const builtAt = new Date().toISOString()
    const usedIconIds = new Set(CATEGORIES.flatMap((c) => Object.values(upstream[c])))
    const source = {
      version: 2,
      source: UPSTREAM_BASE,
      fetched_at: builtAt,
      files: files.map((f) => ({ scope: f.scope, file: f.file, sha256: f.sha256 })),
      ...upstream,
      icon_hashes: Object.fromEntries([...usedIconIds].sort().map((id) => [id, iconHash(icons.get(id))])),
    }
    await writeFile(join(DATA_DIR, 'source_asset_map.json'), JSON.stringify(source, null, 2) + '\n')

    const rewritten = {
      version: previous.version ?? 1,
      built_at: builtAt,
      // Upstream no longer publishes a build timestamp; consumers expect a
      // string here, so report when we snapshotted it.
      source_built_at: builtAt,
      sanitize: previous.sanitize ?? null,
    }
    for (const category of CATEGORIES) rewritten[category] = localMap[category]
    rewritten.missing = missing
    await writeFile(join(DATA_DIR, 'asset_map.json'), JSON.stringify(rewritten, null, 2) + '\n')
    await writeFile(join(DATA_DIR, 'missing.json'), JSON.stringify({ built_at: builtAt, missing }, null, 2) + '\n')
  }

  console.log(`[sync] ${DRY_RUN ? 'dry run ' : ''}done: ${JSON.stringify(tally)}`)
  if (errors.length) {
    console.warn(`[sync] ${errors.length} error(s):`)
    for (const e of errors.slice(0, 10)) console.warn(`  - ${e.category}/${e.key}: ${e.error ?? ''}`)
    process.exitCode = 1
  }
  const missingTotal = Object.values(missing).reduce((n, a) => n + a.length, 0)
  if (missingTotal) {
    console.log(`[sync] ${missingTotal} key(s) without upstream art — see public/division2/data/missing.json`)
  }
}

main().catch((err) => {
  console.error('[sync] fatal:', err)
  process.exit(1)
})
