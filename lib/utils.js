const fs = require('bare-fs')
const { extname, join, basename } = require('bare-path')
const parseMp3 = require('dcent-beats/lib/parse-mp3.js')

const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.flac'])
const COVER_NAMES = ['cover', 'folder', 'front', 'album', 'albumart']
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png'])

const byName = (a, b) => a.localeCompare(b, undefined, { numeric: true })

function isAudio(name) {
  return AUDIO_EXTENSIONS.has(extname(name).toLowerCase())
}

function audioEntries(entries, path) {
  return entries
    .filter((e) => e.isFile() && isAudio(e.name))
    .map((e) => ({ path, name: e.name }))
    .sort((a, b) => byName(a.name, b.name))
}

// One readdir for everything a folder view needs: subfolders, audio files and
// a cover image sitting next to them (cover.jpg, folder.png, ...).
async function listDirectory(path) {
  let entries
  try {
    entries = await fs.promises.readdir(path, { withFileTypes: true })
  } catch {
    return { folders: [], tracks: [], cover: null }
  }

  const folders = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort(byName)

  const image = entries.find((e) => {
    if (!e.isFile()) return false
    const ext = extname(e.name).toLowerCase()
    return IMAGE_EXTENSIONS.has(ext) && COVER_NAMES.includes(basename(e.name, ext).toLowerCase())
  })

  return {
    folders,
    tracks: audioEntries(entries, path),
    cover: image ? join(path, image.name) : null
  }
}

async function searchAudioFiles(path) {
  try {
    const entries = await fs.promises.readdir(path, { withFileTypes: true })
    const dirs = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => join(path, e.name))
    const nested = await Promise.all(dirs.map((dir) => searchAudioFiles(dir)))
    return [...audioEntries(entries, path), ...nested.flat()]
  } catch {
    return []
  }
}

async function readTrackMetadata(item) {
  try {
    return parseMp3(await fs.promises.readFile(join(item.path, item.name)))
  } catch {
    return null
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await fn(items[i], i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return out
}

function formatDuration(seconds) {
  const totalSeconds = Math.max(0, Math.round(parseFloat(seconds)))
  const minutes = Math.floor(totalSeconds / 60)
  const secs = totalSeconds % 60
  return `${minutes}:${String(secs).padStart(2, '0')}`
}

function stripExtension(name) {
  return basename(name, extname(name))
}

module.exports = {
  listDirectory,
  searchAudioFiles,
  readTrackMetadata,
  mapLimit,
  formatDuration,
  stripExtension
}
