// dcent-beats support: songs shared peer-to-peer in Hyperdrives.
//
// A dcent-beats song lives in a folder of a drive (`<location>/audio/audio.mp3`
// plus its cover and tags), and one drive can hold many of them. Drives are
// shared by key. This module keeps the user's own drive, the drives they
// follow, and the swarm that replicates them.
const fs = require('bare-fs')
const { join, extname, basename } = require('bare-path')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const Hyperdrive = require('hyperdrive')
const DcentBeats = require('dcent-beats')
const idEnc = require('hypercore-id-encoding')
const ReadyResource = require('ready-resource')

const SONG_SUFFIX = DcentBeats.MP3_LOC // '/audio/audio.mp3'
const SYNC_TIMEOUT_MS = 20000

class Peers extends ReadyResource {
  constructor(dir) {
    super()
    this.dir = dir
    this.cacheDir = join(dir, 'cache')
    this.configFile = join(dir, 'drives.json')
    this.store = new Corestore(join(dir, 'corestore'))
    this.swarm = null
    this.own = null
    this.drives = new Map() // key -> { drive, own }
    this.labels = new Map() // key -> a name to show, e.g. the drive's main artist
  }

  async _open() {
    await this.store.ready()
    this.swarm = new Hyperswarm()
    this.swarm.on('connection', (conn) => this.store.replicate(conn))

    this.own = new Hyperdrive(this.store.namespace('own-drive'))
    await this._track(this.own, true)

    for (const { key, label } of await this._readConfig()) {
      try {
        if (label) this.labels.set(key, label)
        await this._track(new Hyperdrive(this.store, idEnc.decode(key)), false)
      } catch {}
    }
  }

  async _close() {
    if (this.swarm) await this.swarm.destroy()
    for (const { drive } of this.drives.values()) await drive.close().catch(() => {})
    await this.store.close()
  }

  get ownKey() {
    return idEnc.normalize(this.own.key)
  }

  // The normalised key in `text` (z32 or hex, surrounding spaces and quotes
  // ignored), or null when it isn't one.
  static parseKey(text) {
    const candidate = String(text || '')
      .trim()
      .replace(/^["'<]+|["'>]+$/g, '')
    try {
      const key = idEnc.decode(idEnc.normalize(candidate))
      return key.length === 32 ? idEnc.normalize(key) : null
    } catch {
      return null
    }
  }

  // Follow the drive whose key is in `text`. Returns its key.
  async add(text) {
    const id = Peers.parseKey(text)
    if (!id) throw new Error('Not a drive key')
    if (!this.drives.has(id)) {
      await this._track(new Hyperdrive(this.store, idEnc.decode(id)), false)
      await this._writeConfig()
    }
    return id
  }

  async setLabel(id, label) {
    if (!label || this.labels.get(id) === label) return
    this.labels.set(id, label)
    await this._writeConfig()
  }

  async remove(id) {
    const entry = this.drives.get(id)
    if (!entry || entry.own) return
    this.drives.delete(id)
    this.labels.delete(id)
    await this.swarm.leave(entry.drive.discoveryKey)
    await entry.drive.close().catch(() => {})
    await this._writeConfig()
    this.emit('update', id)
  }

  list() {
    return [...this.drives.keys()].map((id) => this.info(id))
  }

  info(id) {
    const entry = this.drives.get(id)
    if (!entry) return null
    return {
      id,
      own: entry.own,
      label: this.labels.get(id) || null,
      peers: entry.drive.core.peers.length
    }
  }

  // Wait until a followed drive has been fetched from a peer at least once.
  // Resolves false when no peer answered in time.
  sync(id) {
    const entry = this.drives.get(id)
    if (!entry || entry.own) return Promise.resolve(true)
    if (entry.drive.version > 1) return Promise.resolve(true)
    const synced = (async () => {
      await this.swarm.flush()
      await entry.drive.update({ wait: true })
      return true
    })()
    const timeout = new Promise((resolve) => setTimeout(resolve, SYNC_TIMEOUT_MS, false))
    return Promise.race([synced, timeout])
  }

  // Every dcent-beats song in a drive, with its tags, as playable tracks.
  async songs(id) {
    const entry = this.drives.get(id)
    if (!entry) return []
    const songs = []
    for await (const { key, value } of entry.drive.list('/')) {
      if (!key.endsWith(SONG_SUFFIX)) continue
      const metadata = value?.metadata
      try {
        DcentBeats.validateMetadata(metadata)
      } catch {
        continue // not a dcent-beats song, or a version we can't read
      }
      const location = key.slice(0, -SONG_SUFFIX.length) || '/'
      songs.push({
        path: this.cacheDir,
        name: `${id.slice(0, 16)}-${hash(location)}.mp3`,
        remote: { id, location },
        info: {
          title: metadata.title || basename(location),
          artist: metadata.artist || '',
          album: metadata.year ? String(metadata.year) : '',
          duration: metadata.durationSec || 0
        }
      })
    }
    return songs.sort((a, b) =>
      `${a.info.artist}\0${a.info.title}`.localeCompare(`${b.info.artist}\0${b.info.title}`)
    )
  }

  async cover(track) {
    const beats = this._beats(track)
    if (!beats) return null
    try {
      return await beats.getCover()
    } catch {
      return null
    }
  }

  // miniaudio plays files, so a remote song is downloaded to the cache first.
  async fetch(track) {
    const file = join(track.path, track.name)
    if (await exists(file)) return file
    const beats = this._beats(track)
    if (!beats) throw new Error('The drive is no longer followed')
    const data = await beats.get()
    if (!data) throw new Error('The song is not available from any peer')
    await fs.promises.mkdir(this.cacheDir, { recursive: true })
    await fs.promises.writeFile(file + '.part', data)
    await fs.promises.rename(file + '.part', file)
    return file
  }

  // Publish local MP3 files to the user's own drive. dcent-beats needs a
  // title, artist and year in the tags, and a JPEG cover of at most 1 MB.
  async publish(tracks, onProgress = () => {}) {
    const result = { shared: 0, existing: 0, skipped: 0 }
    let done = 0
    for (const t of tracks) {
      onProgress(++done, tracks.length)
      if (extname(t.name).toLowerCase() !== '.mp3') {
        result.skipped++
        continue
      }
      try {
        const blob = await fs.promises.readFile(join(t.path, t.name))
        // Only the folder's own name: the rest of the local path stays private
        const folder = segment(basename(t.path))
        const location = `/songs/${folder}/${segment(basename(t.name, extname(t.name)))}`
        await new DcentBeats(this.own, location).put(blob)
        result.shared++
      } catch (e) {
        if (e.code === 'LOCATION_NOT_EMPTY') result.existing++
        else result.skipped++
      }
    }
    if (result.shared) this.emit('update', this.ownKey)
    return result
  }

  // Delete everything in the user's own drive. The key stays the same, so
  // followers see it empty, and the local copy of the audio is cleared. Hyperdrives
  // are append-only: peers that already downloaded a song keep their copy.
  async clearOwn() {
    let songs = 0
    const batch = this.own.batch()
    try {
      for await (const { key } of this.own.list('/')) {
        if (key.endsWith(SONG_SUFFIX)) songs++
        await batch.del(key)
      }
      await batch.flush()
    } finally {
      await batch.close()
    }
    await this.own.clearAll() // marks the data as cleared; disk space is reclaimed by the storage later

    // Songs from the own drive that were played are cached as files too
    const prefix = this.ownKey.slice(0, 16) + '-'
    try {
      for (const name of await fs.promises.readdir(this.cacheDir)) {
        if (name.startsWith(prefix)) await fs.promises.unlink(join(this.cacheDir, name))
      }
    } catch {}

    this.emit('update', this.ownKey)
    return songs
  }

  _beats(track) {
    const entry = this.drives.get(track.remote.id)
    // Never closed: closing a DcentBeats closes the shared drive
    return entry ? new DcentBeats(entry.drive, track.remote.location) : null
  }

  async _track(drive, own) {
    await drive.ready()
    const id = idEnc.normalize(drive.key)
    this.drives.set(id, { drive, own })
    const changed = () => this.emit('update', id)
    drive.core.on('append', changed)
    drive.core.on('peer-add', changed)
    drive.core.on('peer-remove', changed)
    // The own drive is announced so others can find it; followed drives are
    // looked up, and served back to anyone else who follows them
    this.swarm.join(drive.discoveryKey, { server: true, client: !own })
  }

  async _readConfig() {
    try {
      const { drives } = JSON.parse(await fs.promises.readFile(this.configFile, 'utf8'))
      if (!Array.isArray(drives)) return []
      // Older configs stored bare keys
      return drives.map((d) => (typeof d === 'string' ? { key: d } : d)).filter((d) => d.key)
    } catch {
      return []
    }
  }

  async _writeConfig() {
    const drives = [...this.drives.entries()]
      .filter(([, e]) => !e.own)
      .map(([key]) => ({ key, label: this.labels.get(key) || null }))
    await fs.promises.mkdir(this.dir, { recursive: true })
    await fs.promises.writeFile(this.configFile, JSON.stringify({ drives }, null, 2))
  }
}

// The folder the file came from plus its name keeps locations unique, so two
// songs with the same title never collide.
function segment(str) {
  return (
    String(str)
      .replace(/[\\/]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .trim() || 'untitled'
  )
}

function hash(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

async function exists(path) {
  try {
    await fs.promises.stat(path)
    return true
  } catch {
    return false
  }
}

module.exports = Peers
