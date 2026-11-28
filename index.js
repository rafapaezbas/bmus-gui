// Desktop (native window) version of bmus, built on bare-native.
// Build with: npm run make
const fs = require('bare-fs')
const os = require('bare-os')
const { join, dirname, basename } = require('bare-path')
const { Window, Switch, TextInput } = require('bare-native')
const Player = require('./lib/player.js')
const {
  filterAudioFiles,
  searchAudioFiles,
  readTrackMetadata,
  formatDuration,
  mapLimit
} = require('./lib/utils.js')
const { theme, view, text, button, List } = require('./lib/native-ui.js')

const METADATA_CONCURRENCY = 8

class App {
  constructor() {
    this.cwd = os.homedir()
    this.folders = []
    this.tracks = [] // every audio file of the current folder (or search)
    this.filter = ''
    this.searching = false
    this.playing = false
    this.elapsed = 0
    this.player = new Player(
      () => this._onTrackEnded(),
      (e, track) => this._status(`Cannot play ${track.name}: ${e.message || e}`, true)
    )

    this._build()
    setInterval(() => this._tick(), 1000)
  }

  async start() {
    try {
      await this.player.ready()
    } catch (e) {
      this._status(`Audio device unavailable: ${e.message}`, true)
    }
    await this.open(this.cwd)
  }

  // --- layout ---------------------------------------------------------------

  _build() {
    // Now playing bar
    this.nowTitle = text('Nothing playing', { fontSize: 16, fontWeight: 700 })
    this.nowSub = text('Add tracks to the queue and press play', {
      color: theme.muted,
      fontSize: 12,
      marginTop: 2
    })
    this.time = text('0:00', { color: theme.muted, fontSize: 13, marginRight: 12 })
    this.progress = view({ height: 3, width: '0%', backgroundColor: theme.accent })

    this.shuffle = new Switch()
    this.shuffle.on('change', (on) => {
      if (on !== this.player.random) this.player.toggleRandom()
    })

    const header = view(
      {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 8
      },
      [
        view({ flex: 1, flexDirection: 'column' }, [this.nowTitle, this.nowSub]),
        this.time,
        button('▶  Play', () => this.play(), { backgroundColor: theme.accent }),
        button('■  Stop', () => this.stop()),
        button('⏭  Next', () => this.next()),
        view({ flexDirection: 'row', alignItems: 'center', marginLeft: 8, gap: 6 }, [
          text('Shuffle', { color: theme.muted, fontSize: 12 }),
          this.shuffle
        ])
      ]
    )

    // Panels
    this.foldersList = new List({
      title: 'Folders',
      empty: 'No subfolders',
      onPress: (i) => this.open(join(this.cwd, this.folders[i]))
    })
    this.foldersList.addTool(button('↑ Up', () => this.open(dirname(this.cwd))))
    this.foldersList.addTool(button('~', () => this.open(os.homedir())))

    this.tracksList = new List({
      title: 'Tracks',
      empty: 'No audio files here',
      action: { label: '+', onPress: (i) => this.addTracks([this._visibleTracks()[i]]) },
      onActivate: (i) => this.addTracks([this._visibleTracks()[i]])
    })
    this.tracksList.addTool(button('Add all', () => this.addTracks(this._visibleTracks())))
    this.tracksList.addTool(button('Search', () => this.search()))

    this.queueList = new List({
      title: 'Queue',
      empty: 'Queue is empty — double-click a track to add it',
      action: { label: '×', onPress: (i) => this.remove(i) },
      onActivate: (i) => this.play(i)
    })
    this.queueList.addTool(button('Clear', () => this.clear()))

    const foldersPane = view({ width: '26%', minWidth: 180 }, [this.foldersList.root])
    const body = view({ flex: 1, flexDirection: 'row', gap: 10, padding: 10, paddingTop: 0 }, [
      foldersPane,
      view({ flex: 1 }, [this.tracksList.root]),
      view({ flex: 1 }, [this.queueList.root])
    ])

    // Command / filter bar
    this.input = new TextInput()
    this.input.placeholder = 'Filter tracks… or /add-all, /clear, /search'
    this.input.style = {
      flex: 1,
      height: 28,
      paddingHorizontal: 8,
      fontSize: 13,
      color: theme.text,
      backgroundColor: theme.panel,
      borderRadius: 6
    }
    this.input.on('change', (value) => {
      if (value.startsWith('/')) return
      this.filter = value.trim().toLowerCase()
      this._renderTracks(true)
    })
    this.input.on('submit', (value) => this._command(value))

    this.statusText = text('', { color: theme.muted, fontSize: 12, marginLeft: 10, maxWidth: 360 })
    const footer = view(
      { flexDirection: 'row', alignItems: 'center', padding: 10, paddingTop: 0 },
      [this.input, this.statusText]
    )

    this.root = view({ flex: 1, flexDirection: 'column', backgroundColor: theme.bg }, [
      header,
      view({ height: 3, backgroundColor: theme.header, marginBottom: 10 }, [this.progress]),
      body,
      footer
    ])
  }

  // --- browsing ---------------------------------------------------------------

  async open(dir) {
    this.cwd = dir
    this.searching = false
    this.foldersList.setTitle(basename(dir) || dir)
    this.tracksList.setTitle('Tracks')

    const [folders, tracks] = await Promise.all([listFolders(dir), filterAudioFiles(dir)])
    if (dir !== this.cwd) return // stale, the user moved on

    this.folders = folders
    this.tracks = tracks
    this.foldersList.setItems(
      folders.map((name) => ({ label: `▸  ${name}` })),
      { resetScroll: true }
    )
    this._renderTracks(true)
    this._status(dir)
  }

  async search() {
    const dir = this.cwd
    this.searching = true
    this.tracksList.setTitle('Searching…')
    const tracks = await searchAudioFiles(dir)
    if (dir !== this.cwd || !this.searching) return
    this.tracks = tracks
    this.tracksList.setTitle(`Search: ${tracks.length} files`)
    this._renderTracks(true)
  }

  _visibleTracks() {
    if (!this.filter) return this.tracks
    return this.tracks.filter((t) => join(t.path, t.name).toLowerCase().includes(this.filter))
  }

  _renderTracks(resetScroll = false) {
    const current = this.player.current
    const tracks = this._visibleTracks()
    this.tracksList.setItems(
      tracks.map((t) => ({
        label: this.searching ? join(t.path, t.name).slice(this.cwd.length + 1) : t.name,
        playing: !!current && current.path === t.path && current.name === t.name
      })),
      { resetScroll }
    )
  }

  // --- queue & playback -------------------------------------------------------

  async addTracks(tracks) {
    tracks = tracks.filter(Boolean)
    if (tracks.length === 0) return
    if (tracks.length > 1) this._status(`Reading ${tracks.length} tracks…`)
    const entries = await mapLimit(tracks, METADATA_CONCURRENCY, async (t) => ({
      ...t,
      metadata: await readTrackMetadata(t)
    }))
    for (const e of entries) this.player.add(e)
    this._status(`Added ${entries.length} track${entries.length === 1 ? '' : 's'}`)
    this._refresh()
  }

  play(index) {
    const queue = this.player.playlist
    if (queue.length === 0) return this._status('The queue is empty')
    if (index === undefined) {
      index = this.queueList.selected >= 0 ? this.queueList.selected : this.player.currentIndex
      if (index < 0) index = 0
    }
    this.elapsed = 0
    this.playing = true
    this.player.play(index)
    this._refresh()
  }

  stop() {
    this.playing = false
    this.elapsed = 0
    this.player.stop()
    this._refresh()
  }

  next() {
    if (this.player.playlist.length === 0) return
    this.elapsed = 0
    this.playing = true
    this.player.next()
    this._refresh()
  }

  remove(index) {
    const wasCurrent = index === this.player.currentIndex
    this.player.remove(index)
    if (wasCurrent) this.playing = false
    this._refresh()
  }

  clear() {
    this.player.clear()
    this.playing = false
    this.elapsed = 0
    this._refresh()
  }

  _onTrackEnded() {
    this.elapsed = 0
    this.player.next()
    this._refresh()
  }

  _command(value) {
    const command = value.trim().replace(/^\//, '').split(' ')[0]
    const commands = {
      'add-all': () => this.addTracks(this._visibleTracks()),
      clear: () => this.clear(),
      search: () => this.search()
    }
    if (!value.startsWith('/')) return // plain text is a filter
    const fn = commands[command]
    if (!fn) return this._status(`Unknown command: ${command}`, true)
    this.input.value = ''
    this.filter = ''
    fn()
  }

  // --- rendering ----------------------------------------------------------------

  _refresh() {
    const current = this.player.current
    if (!current) this.playing = false

    this.queueList.setTitle(`Queue (${this.player.playlist.length})`)
    this.queueList.setItems(
      this.player.playlist.map((t, i) => {
        const { label, duration } = describe(t)
        return {
          label: i === this.player.currentIndex ? `♪  ${label}` : label,
          detail: duration,
          playing: i === this.player.currentIndex
        }
      })
    )
    this._renderTracks()

    if (current) {
      const common = current.metadata?.common || {}
      this.nowTitle.text = common.title || current.name
      this.nowSub.text = [common.artist, common.album].filter(Boolean).join(' — ') || current.path
    } else {
      this.nowTitle.text = 'Nothing playing'
      this.nowSub.text = 'Add tracks to the queue and press play'
    }
    this._renderTime()
  }

  _tick() {
    if (!this.playing) return
    this.elapsed++
    this._renderTime()
  }

  _renderTime() {
    const duration = this.player.current?.metadata?.format?.duration
    const elapsed = formatDuration(this.elapsed)
    if (Number.isFinite(duration) && duration > 0) {
      this.time.text = `${elapsed} / ${formatDuration(duration)}`
      const pct = Math.min(100, (this.elapsed / duration) * 100)
      this.progress.style = {
        height: 3,
        width: `${this.playing ? pct : 0}%`,
        backgroundColor: theme.accent
      }
    } else {
      this.time.text = this.playing ? elapsed : '0:00'
    }
  }

  _status(msg, error = false) {
    this.statusText.text = msg
    this.statusText.style = {
      color: error ? theme.danger : theme.muted,
      fontSize: 12,
      marginLeft: 10,
      maxWidth: 360
    }
  }
}

function describe(track) {
  const common = track.metadata?.common || {}
  const format = track.metadata?.format || {}
  const title = common.title || track.name
  return {
    label: common.artist ? `${common.artist} - ${title}` : title,
    duration: Number.isFinite(format.duration) ? formatDuration(format.duration) : ''
  }
}

async function listFolders(dir) {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  } catch {
    return []
  }
}

const app = new App()
const window = new Window(1100, 680)
window.content(app.root).show()

// AppKit quits when the last window closes; make sure audio stops with it.
if (window.native && typeof window.native.on === 'function') {
  window.native.on('willClose', () => app.player.stop())
}

app.start()
