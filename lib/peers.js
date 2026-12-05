const fs = require('bare-fs')
const { join, extname, basename } = require('bare-path')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const Hyperdrive = require('hyperdrive')
const DcentBeats = require('dcent-beats')
const idEnc = require('hypercore-id-encoding')
const ReadyResource = require('ready-resource')
const BlindPeering = require('blind-peering')
const { saveCover } = require('./covers.js')

const SONG_SUFFIX = DcentBeats.MP3_LOC // '/audio/audio.mp3'
const SYNC_TIMEOUT_MS = 20000
const PROFILE_TIMEOUT_MS = 15000

const PROFILE_FILE = '/profile.json'
const PROFILE_IMAGE = '/profile/image' // plus .jpg or .png
const MAX_NAME_LENGTH = 80
const MAX_IMAGE_BYTES = 1024 * 1024
const IMAGE_TYPES = { '.jpg': 'jpeg', '.jpeg': 'jpeg', '.png': 'png' }

class Peers extends ReadyResource {
  constructor(dir) {
    super()
    this.dir = dir
    this.cacheDir = join(dir, 'cache')
    this.configFile = join(dir, 'drives.json')
    this.settingsFile = join(dir, 'settings.json')
    this.store = new Corestore(join(dir, 'corestore'))
    this.swarm = null
    this.own = null
    this.drives = new Map() // key -> { drive, own }
    this.labels = new Map() // key -> a name to show, e.g. the drive's main artist
    this.profiles = new Map() // key -> { version, name, image } read from the drive
    this.mirrors = new Map() // key -> blind peers its owner listed in its profile
    this.settings = { relay: null, blindPeer: null } // normalised keys
    this.blind = null
    this.joinedPeers = new Set() // blind peers connected to directly, to read from
    this.profileLoads = new Map() // key -> whether to read again after the current read
  }

  async _open() {
    await this.store.ready()
    this.settings = await this._readSettings()
    this.swarm = new Hyperswarm()
    this.swarm.relayThrough = relayFunction(this.settings.relay)
    this.swarm.on('connection', (conn) => this.store.replicate(conn))

    this.own = new Hyperdrive(this.store.namespace('own-drive'))
    await this._track(this.own, true)
    await this._startBlindPeering()
    await this._publishBlindPeers()

    for (const { key, label, mirrors } of await this._readConfig()) {
      try {
        if (label) this.labels.set(key, label)
        if (parseKeys(mirrors).length) this.mirrors.set(key, parseKeys(mirrors))
        await this._track(new Hyperdrive(this.store, idEnc.decode(key)), false)
      } catch {}
    }
    this._joinMirrors()
  }

  async _close() {
    if (this.blind) await this.blind.close().catch(() => {})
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

  // An invitation is the drive key, plus the blind peers that keep a copy of
  // it: `<drive key>?blind-peer=<key>&blind-peer=<key>`. The blind peers
  // don't announce the drive, so without them a new follower could only get
  // it from its owner. A bare drive key is an invitation too.
  static parseInvite(text) {
    const [drive, query = ''] = String(text || '')
      .trim()
      .replace(/^["'<]+|["'>]+$/g, '')
      .split('?')
    const id = Peers.parseKey(drive)
    if (!id) return null
    const blindPeers = [...query.matchAll(/(?:^|&)blind-peer=([^&\s]+)/g)].map((m) => m[1])
    return { id, blindPeers: parseKeys(blindPeers) }
  }

  invite(id) {
    const blindPeers = this.drives.get(id)?.own
      ? [this.settings.blindPeer].filter(Boolean)
      : this.mirrors.get(id) || []
    if (!blindPeers.length) return id
    return id + '?' + blindPeers.map((key) => 'blind-peer=' + key).join('&')
  }

  async add(text) {
    const invite = Peers.parseInvite(text)
    if (!invite) throw new Error('Not a drive key')
    const { id, blindPeers } = invite
    if (!this.drives.has(id)) {
      await this._track(new Hyperdrive(this.store, idEnc.decode(id)), false)
    }
    // Until its profile is read, the drive's blind peers are the invitation's
    const known = this.mirrors.get(id) || []
    const merged = [...new Set([...known, ...blindPeers])]
    if (merged.length !== known.length) {
      this.mirrors.set(id, merged)
      this._joinMirrors()
    }
    await this._writeConfig()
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
    this.profiles.delete(id)
    this.mirrors.delete(id)
    this._joinMirrors()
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
      name: this.profiles.get(id)?.name || null,
      image: this.profiles.get(id)?.image || null,
      peers: entry.drive.core.peers.length
    }
  }

  async setNetwork({ relay, blindPeer }) {
    const next = {
      relay: optionalKey(relay, 'relay'),
      blindPeer: optionalKey(blindPeer, 'blind peer')
    }
    const changed = next.blindPeer !== this.settings.blindPeer
    this.settings = next
    this.swarm.relayThrough = relayFunction(next.relay)
    await this._writeSettings()
    if (!changed) return
    await this._startBlindPeering()
    this._joinMirrors()
    await this._publishBlindPeers()
  }

  async _publishBlindPeers() {
    const current = await this._readProfileFile(this.own)
    const wanted = this.settings.blindPeer ? [this.settings.blindPeer] : []
    if ((current?.blindPeers || []).join() === wanted.join()) return
    if (!current && !wanted.length) return
    await this._writeProfile({ name: current?.name, picture: await this._readOwnImage() })
  }

  // The blind peer keeps the own drive unannounced, but serves it to anyone
  // who connects to it, so followers connect to it directly (see _joinMirrors)
  async _startBlindPeering() {
    if (this.blind) {
      this.blind.stop?.()
      await this.blind.close().catch(() => {})
    }
    this.blind = null
    const key = this.settings.blindPeer
    if (!key) return
    const blind = new BlindPeering(this.swarm.dht, this.store, { blindPeers: [{ key }], pick: 1 })
    this.blind = blind
    const blobs = await this.own.getBlobs()
    if (this.blind !== blind) return
    const cores = [this.own.core, blobs.core]
    // Adding a core again after it grew makes the blind peer fetch the new data
    const add = () => {
      if (this.blind !== blind) return
      for (const core of cores) {
        blind.addCoreBackground(core, { target: this.own.key, announce: false })
      }
    }
    for (const core of cores) core.on('append', add)
    blind.stop = () => {
      for (const core of cores) core.off('append', add)
    }
    add()
  }

  _joinMirrors() {
    const wanted = new Set()
    for (const [id, keys] of this.mirrors) {
      if (this.drives.has(id)) for (const key of keys) wanted.add(key)
    }
    if (this.settings.blindPeer) wanted.delete(this.settings.blindPeer)
    for (const key of this.joinedPeers) {
      if (!wanted.has(key)) this.swarm.leavePeer(idEnc.decode(key))
    }
    for (const key of wanted) {
      console.log('joining', idEnc.decode(key))
      if (!this.joinedPeers.has(key)) this.swarm.joinPeer(idEnc.decode(key))
    }
    this.joinedPeers = wanted
  }

  async setProfile({ name, image }) {
    name = String(name || '')
      .trim()
      .slice(0, MAX_NAME_LENGTH)
    const current = await this._readProfileFile(this.own)
    if (image === undefined && (current?.name || '') === name) return
    let picture
    if (image === undefined) picture = await this._readOwnImage()
    else if (image) picture = await readImage(image)
    await this._writeProfile({ name, picture })
  }

  async _readOwnImage() {
    const current = await this._readProfileFile(this.own)
    if (!current?.image) return null
    const data = await this.own.get(current.image).catch(() => null)
    return data ? { ext: extname(current.image), data } : null
  }

  async _writeProfile({ name, picture }) {
    const batch = this.own.batch()
    try {
      for await (const { key } of this.own.list('/profile')) await batch.del(key)
      let image = null
      if (picture) {
        image = PROFILE_IMAGE + picture.ext
        await batch.put(image, picture.data)
      }
      const blindPeers = this.settings.blindPeer ? [this.settings.blindPeer] : []
      const profile = { name: name || null, image, blindPeers }
      await batch.put(PROFILE_FILE, Buffer.from(JSON.stringify(profile)))
      await batch.flush()
    } finally {
      await batch.close()
    }
    await this.loadProfile(this.ownKey)
  }

  // A drive syncing appends many times in a row, so one read runs at a time
  // and runs once more if the drive changed meanwhile.
  async loadProfile(id) {
    if (this.profileLoads.has(id)) return this.profileLoads.set(id, true)
    try {
      do {
        this.profileLoads.set(id, false)
        await this._loadProfile(id)
      } while (this.profileLoads.get(id))
    } finally {
      this.profileLoads.delete(id)
    }
  }

  async _loadProfile(id) {
    const entry = this.drives.get(id)
    if (!entry) return
    const { drive } = entry
    const version = drive.version
    if (this.profiles.get(id)?.version === version) return
    const raw = await this._readProfileFile(drive)
    let image = null
    if (raw?.image) {
      const data = await drive.get(raw.image, { timeout: PROFILE_TIMEOUT_MS }).catch(() => null)
      const format = IMAGE_TYPES[extname(raw.image).toLowerCase()]
      if (data && format) image = await saveCover({ data, format })
    }
    if (this.drives.get(id) !== entry) return // removed meanwhile
    const before = this.profiles.get(id)
    const next = { version, name: raw?.name || null, image }
    this.profiles.set(id, next)
    if (!entry.own && raw) await this._setMirrors(id, raw.blindPeers)
    if (before?.name !== next.name || before?.image !== next.image) this.emit('update', id)
  }

  async _readProfileFile(drive) {
    try {
      const data = await drive.get(PROFILE_FILE, { timeout: PROFILE_TIMEOUT_MS })
      if (!data) return null
      const { name, image, blindPeers } = JSON.parse(data.toString())
      return {
        name: typeof name === 'string' ? name.slice(0, MAX_NAME_LENGTH) : null,
        image: typeof image === 'string' && image.startsWith(PROFILE_IMAGE) ? image : null,
        blindPeers: parseKeys(blindPeers)
      }
    } catch {
      return null
    }
  }

  // Remembered in drives.json, so the drive can be read from its blind peers
  // after a restart even while its owner is offline
  async _setMirrors(id, keys) {
    const before = this.mirrors.get(id) || []
    // Never drop blind peers: a key from an invitation must survive a profile that doesn't list it
    keys = [...new Set([...before, ...keys])]
    if (before.join() === keys.join()) return
    this.mirrors.set(id, keys)
    this._joinMirrors()
    await this._writeConfig()
  }

  async _readSettings() {
    try {
      const { relay, blindPeer } = JSON.parse(await fs.promises.readFile(this.settingsFile, 'utf8'))
      return { relay: Peers.parseKey(relay), blindPeer: Peers.parseKey(blindPeer) }
    } catch {
      return { relay: null, blindPeer: null }
    }
  }

  async _writeSettings() {
    await fs.promises.mkdir(this.dir, { recursive: true })
    await fs.promises.writeFile(this.settingsFile, JSON.stringify(this.settings, null, 2))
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

  async clearOwn() {
    const profile = await this._readProfileFile(this.own)
    const picture = await this._readOwnImage()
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
    if (profile) await this._writeProfile({ name: profile.name, picture })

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
    const profile = () => this.loadProfile(id).catch(() => {})
    drive.core.on('append', changed)
    drive.core.on('append', profile)
    drive.core.on('peer-add', changed)
    drive.core.on('peer-remove', changed)
    this.swarm.join(drive.discoveryKey, { server: true, client: !own })
    profile()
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
      .map(([key]) => ({
        key,
        label: this.labels.get(key) || null,
        mirrors: this.mirrors.get(key) || []
      }))
    await fs.promises.mkdir(this.dir, { recursive: true })
    await fs.promises.writeFile(this.configFile, JSON.stringify({ drives }, null, 2))
  }
}

function segment(str) {
  return (
    String(str)
      .replace(/[\\/]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .trim() || 'untitled'
  )
}

function relayFunction(id) {
  if (!id) return null
  const key = idEnc.decode(id)
  return (force, swarm) => (force || swarm.dht.randomized ? key : null)
}

// A list of keys from a file someone else wrote: anything else is dropped
function parseKeys(list) {
  if (!Array.isArray(list)) return []
  return [
    ...new Set(
      list
        .slice(0, 4)
        .map((k) => Peers.parseKey(k))
        .filter(Boolean)
    )
  ]
}

function optionalKey(text, what) {
  if (!String(text || '').trim()) return null
  const id = Peers.parseKey(text)
  if (!id) throw new Error(`The ${what} key isn't a valid key`)
  return id
}

async function readImage(path) {
  const ext = extname(path).toLowerCase()
  if (!IMAGE_TYPES[ext]) throw new Error('The picture must be a JPEG or PNG file')
  const data = await fs.promises.readFile(path)
  if (data.length > MAX_IMAGE_BYTES) throw new Error('The picture must be 1 MB or smaller')
  return { ext: ext === '.jpeg' ? '.jpg' : ext, data }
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
