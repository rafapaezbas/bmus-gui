const fs = require('bare-fs')
const os = require('bare-os')
const { join, dirname, basename, relative } = require('bare-path')
const { Window, Clipboard, Alert, TextInput } = require('bare-native')
const Player = require('./lib/player.js')
const Peers = require('./lib/peers.js')
const Updates = require('./lib/updates.js')
const pkg = require('./package.json')
const { saveCover } = require('./lib/covers.js')
const {
  listDirectory,
  searchAudioFiles,
  readTrackMetadata,
  mapLimit,
  formatDuration,
  stripExtension
} = require('./lib/utils.js')
const {
  theme,
  view,
  text,
  label,
  spacer,
  clickable,
  Button,
  Cover,
  List
} = require('./lib/native-ui.js')

const METADATA_CONCURRENCY = 4
const METADATA_LIMIT = 300
const SIDEBAR_WIDTH = 240
const NOW_PLAYING_WIDTH = 300
const STATUS_MS = 4000

const MAIN_STYLE = { flex: 1, flexDirection: 'column' }
const PANEL_STYLE = (visible) => ({
  ...MAIN_STYLE,
  display: visible ? 'flex' : 'none',
  alignItems: 'center',
  padding: 40
})

const HOME = os.homedir()
const MUSIC = join(HOME, 'Music')

class App {
  constructor() {
    this.cwd = null
    this.folders = []
    this.tracks = []
    this.includeSubfolders = false
    this.generation = 0 // bumped on every navigation so late results are dropped
    this.meta = new Map() // file -> { value, promise }
    this.folderCovers = new Map() // dir -> cover image next to the files
    this.playing = false
    this.loading = false // a remote song is being downloaded before it plays
    this.playToken = 0 // bumped on every play request, so a slow download can't win
    this.elapsed = 0
    this._statusTimer = null
    this._queueSync = null

    this.mode = 'folder'
    this.driveId = null
    this.drives = [] // sidebar rows, from peers.list()
    this.peers = new Peers(storageDir())

    this.player = new Player(
      () => this._onTrackEnded(),
      (e, track) => {
        this.playing = false
        this._render()
        this._status(`Can't play “${this._info(track).title}”`, true)
      }
    )

    this.root = view({ flex: 1, flexDirection: 'column', backgroundColor: theme.bg }, [
      view({ flex: 1, flexDirection: 'row' }, [
        this._buildSidebar(),
        divider('vertical'),
        this._buildBrowser(),
        divider('vertical'),
        this._buildNowPlaying()
      ]),
      divider('horizontal'),
      this._buildTransport()
    ])

    setInterval(() => this._tick(), 1000)
  }

  async start() {
    try {
      await this.player.ready()
    } catch (e) {
      this._status('No audio device available', true)
    }
    await this.open((await exists(MUSIC)) ? MUSIC : HOME)

    try {
      await this.peers.ready()
      this.peers.on('update', (id) => this._onDriveUpdate(id))
      this._startUpdates()
    } catch (e) {
      this._status('Sharing unavailable — is dcentBeats already running?', true)
    }
    this._renderDrives()
  }

  _buildSidebar() {
    this.folderName = text('', { fontSize: 15, fontWeight: 700, marginTop: 14 })
    this.folderPath = text('', { color: theme.faint, fontSize: 11, marginTop: 3 }, 2)

    const nav = view({ flexDirection: 'row', gap: 6, marginTop: 12 }, [
      new Button('‹  Back', () => this.open(dirname(this.cwd))).root,
      new Button('Home', () => this.open(HOME), { variant: 'ghost' }).root,
      new Button('Music', () => this.open(MUSIC), { variant: 'ghost' }).root
    ])

    this.folderList = new List({
      empty: 'No subfolders',
      rowHeight: 30,
      onPress: (i) => this.open(join(this.cwd, this.folders[i]))
    })

    this.driveList = new List({
      empty: 'Starting…',
      rowHeight: 30,
      onPress: (i) => this.openDrive(this.drives[i].id)
    })

    return view({ width: SIDEBAR_WIDTH, backgroundColor: theme.sidebar }, [
      view({ paddingHorizontal: 16, paddingTop: 18, paddingBottom: 12 }, [
        label('Library'),
        nav,
        // The current folder is a way back to it from a shared drive
        clickable(view({}, [this.folderName, this.folderPath]), () => this.open(this.cwd))
      ]),
      divider('horizontal'),
      this.folderList.root,
      divider('horizontal'),
      view({ flexDirection: 'row', alignItems: 'center', paddingLeft: 16, paddingRight: 8 }, [
        label('Shared music'),
        spacer(),
        new Button('+  Add', () => this.openAddPanel(), { variant: 'ghost' }).root
      ]),
      view({ height: 160 }, [this.driveList.root]),
      divider('horizontal'),
      view({ flexDirection: 'row', paddingHorizontal: 12, paddingVertical: 10 }, [
        new Button('⚙  Settings', () => this.openSettings(), { variant: 'ghost' }).root
      ])
    ])
  }

  _buildBrowser() {
    this.headerCover = new Cover(132, 8)
    this.headerKind = label('Folder')
    this.headerTitle = text('', { fontSize: 26, fontWeight: 800, marginTop: 4 }, 2)
    this.headerMeta = text('', { color: theme.muted, fontSize: 12, marginTop: 6 })
    this.headerHint = text('', { color: theme.faint, fontSize: 12, marginTop: 4 }, 2)

    this.subfoldersButton = new Button('Include subfolders', () => this.toggleSubfolders(), {
      variant: 'ghost'
    })

    this.shareButton = new Button('Share with friends', () => this.share(), { variant: 'ghost' })
    this.copyKeyButton = new Button('Copy key', () => this.copyKey(), { variant: 'ghost' })
    this.unfollowButton = new Button('Remove', () => this.removeDrive(), { variant: 'ghost' })
    this.clearDriveButton = new Button('Clear drive', () => this.clearDrive(), { variant: 'ghost' })

    const actions = view({ flexDirection: 'row', gap: 8, marginTop: 16 }, [
      new Button('▶  Play', () => this.playFrom(0), { variant: 'primary' }).root,
      new Button('+  Add to queue', () => this.enqueue(this.tracks)).root,
      this.subfoldersButton.root,
      this.shareButton.root,
      this.copyKeyButton.root,
      this.unfollowButton.root,
      this.clearDriveButton.root
    ])
    this._showActions()

    const header = view(
      { flexDirection: 'row', alignItems: 'flex-end', padding: 24, paddingBottom: 18, gap: 20 },
      [
        this.headerCover.root,
        view({ flex: 1, flexDirection: 'column' }, [
          this.headerKind,
          this.headerTitle,
          this.headerMeta,
          this.headerHint,
          actions
        ])
      ]
    )

    const columns = view(
      { flexDirection: 'row', alignItems: 'center', height: 28, paddingLeft: 4, paddingRight: 44 },
      [
        text('#', { color: theme.faint, fontSize: 11, width: 28, textAlign: 'right' }),
        text('TITLE', { color: theme.faint, fontSize: 11, marginLeft: 12, letterSpacing: 1 }),
        spacer(),
        text('TIME', { color: theme.faint, fontSize: 11, letterSpacing: 1 })
      ]
    )

    this.trackList = new List({
      empty: 'No audio files in this folder.\nOpen a folder on the left, or include subfolders.',
      action: { title: '+', onPress: (i) => this.enqueue([this.tracks[i]]) },
      onActivate: (i) => this.playFrom(i)
    })

    this.browserMain = view(MAIN_STYLE, [
      header,
      view({ paddingHorizontal: 12 }, [columns, divider('horizontal')]),
      view({ flex: 1, paddingHorizontal: 12, paddingBottom: 8 }, [this.trackList.root])
    ])
    this.addPanel = this._buildAddPanel()
    this.settingsPanel = this._buildSettingsPanel()

    return view({ flex: 1, flexDirection: 'column', backgroundColor: theme.bg }, [
      this.browserMain,
      this.addPanel,
      this.settingsPanel
    ])
  }

  _buildAddPanel() {
    const step = (n, str) =>
      view({ flexDirection: 'row', gap: 12, marginTop: n === 1 ? 0 : 10 }, [
        view(
          {
            width: 22,
            height: 22,
            borderRadius: 11,
            backgroundColor: theme.selected,
            alignItems: 'center',
            justifyContent: 'center'
          },
          [text(String(n), { color: theme.accent, fontSize: 12, fontWeight: 700 })]
        ),
        text(str, { color: theme.text, fontSize: 13, flex: 1, marginTop: 3 }, 0)
      ])

    this.keyInput = input('Paste the key here (⌘V)', { marginTop: 22 })
    this.keyInput.on('change', () => this._checkKey())
    this.keyInput.on('submit', () => this.submitKey())
    this.keyFeedback = text('', { fontSize: 12, marginTop: 8 }, 2)

    return view(PANEL_STYLE(false), [
      view({ width: '100%', maxWidth: 540 }, [
        label('Shared music'),
        text("Listen to a friend's music", { fontSize: 26, fontWeight: 800, marginTop: 6 }),
        text(
          'Friends who use dcentBeats can share songs with you straight from their computer. ' +
            'There is no account or server: all you need is their key.',
          { color: theme.muted, fontSize: 13, marginTop: 10, lineHeight: 19 },
          0
        ),
        view({ backgroundColor: theme.surface, borderRadius: 10, padding: 18, marginTop: 22 }, [
          step(
            1,
            'Your friend opens dcentBeats, clicks ★ My shared songs and presses Copy my key.'
          ),
          step(2, 'They send you the key. It is a long code of letters and numbers.'),
          step(3, 'Paste it below and press Add.')
        ]),
        this.keyInput,
        this.keyFeedback,
        view({ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 14 }, [
          new Button('Paste from clipboard', () => this.pasteKey()).root,
          spacer(),
          new Button('Cancel', () => this._showPanel(null), { variant: 'ghost' }).root,
          new Button('Add', () => this.submitKey(), { variant: 'primary' }).root
        ]),
        text(
          "Songs load while your friend's computer is on and dcentBeats is open there. " +
            'Once you have played a song, it stays available to you.',
          { color: theme.faint, fontSize: 12, marginTop: 26, lineHeight: 17 },
          0
        )
      ])
    ])
  }

  _buildSettingsPanel() {
    const hint = (str) =>
      text(str, { color: theme.faint, fontSize: 12, marginTop: 6, lineHeight: 17 }, 0)
    const fieldLabel = (str, marginTop = 16) =>
      text(str, { fontSize: 13, fontWeight: 600, marginTop })

    this.nameInput = input('My shared songs', { marginTop: 8 })
    this.nameInput.on('submit', () => this.saveSettings())
    this.relayInput = input('No relay', { marginTop: 8 })
    this.relayInput.on('submit', () => this.saveSettings())
    this.blindPeerInput = input('No blind peer', { marginTop: 8 })
    this.blindPeerInput.on('submit', () => this.saveSettings())

    this.profileCover = new Cover(72, 8)
    this.removeImageButton = new Button('Remove', () => this._setPendingImage(null), {
      variant: 'ghost'
    })
    this.settingsFeedback = text('', { fontSize: 12, marginTop: 12 }, 2)

    return view(PANEL_STYLE(false), [
      view({ width: '100%', maxWidth: 540 }, [
        label('Settings'),
        text('Your shared drive', { fontSize: 22, fontWeight: 800, marginTop: 6 }),
        hint('Friends who follow your drive see its name and picture.'),
        fieldLabel('Name'),
        this.nameInput,
        fieldLabel('Picture'),
        view({ flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 8 }, [
          this.profileCover.root,
          new Button('Choose…', () => this.chooseImage()).root,
          this.removeImageButton.root
        ]),
        hint('A JPEG or PNG of at most 1 MB.'),
        text('Network', { fontSize: 22, fontWeight: 800, marginTop: 26 }),
        fieldLabel('Relay key', 10),
        this.relayInput,
        hint('Connections go through this relay when your network blocks direct ones.'),
        fieldLabel('Blind peer key'),
        this.blindPeerInput,
        hint(
          'A blind peer keeps a copy of your drive, so friends can listen while dcentBeats is ' +
            'closed. Friends who follow you connect to it too.'
        ),
        this.settingsFeedback,
        view({ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 14 }, [
          spacer(),
          new Button('Cancel', () => this._showPanel(null), { variant: 'ghost' }).root,
          new Button('Save', () => this.saveSettings(), { variant: 'primary' }).root
        ])
      ])
    ])
  }

  _buildNowPlaying() {
    const coverSize = NOW_PLAYING_WIDTH - 48
    this.bigCover = new Cover(coverSize, 10)
    this.npTitle = text('', { fontSize: 17, fontWeight: 700, marginTop: 16 }, 2)
    this.npArtist = text('', { color: theme.muted, fontSize: 13, marginTop: 4 })
    this.npAlbum = text('', { color: theme.faint, fontSize: 12, marginTop: 2 })

    this.queueCount = text('', { color: theme.faint, fontSize: 11, marginLeft: 8 })
    this.queueList = new List({
      empty: 'Your queue is empty.\nDouble-click a track to play it, or press + to queue it.',
      rowHeight: 30,
      action: { title: '×', onPress: (i) => this.remove(i) },
      onActivate: (i) => this.play(i)
    })

    return view({ width: NOW_PLAYING_WIDTH, backgroundColor: theme.sidebar }, [
      view({ padding: 24, paddingBottom: 16 }, [
        label('Now playing'),
        view({ height: 14 }),
        this.bigCover.root,
        this.npTitle,
        this.npArtist,
        this.npAlbum
      ]),
      divider('horizontal'),
      view(
        {
          flexDirection: 'row',
          alignItems: 'center',
          paddingLeft: 24,
          paddingRight: 12,
          height: 40
        },
        [
          label('Up next'),
          this.queueCount,
          spacer(),
          new Button('Clear', () => this.clear(), { variant: 'ghost' }).root
        ]
      ),
      this.queueList.root
    ])
  }

  _buildTransport() {
    this.miniCover = new Cover(52, 6)
    this.miniTitle = text('', { fontSize: 13, fontWeight: 600 })
    this.miniArtist = text('', { color: theme.muted, fontSize: 12, marginTop: 3 })

    this.playButton = new Button('▶', () => this.togglePlay(), {
      variant: 'primary',
      size: 15,
      round: 40
    })
    this.shuffleButton = new Button('⇄', () => this.toggleShuffle(), {
      variant: 'ghost',
      size: 15,
      round: 32
    })

    this.elapsedText = text('0:00', { color: theme.faint, fontSize: 11, width: 40 })
    this.totalText = text('0:00', {
      color: theme.faint,
      fontSize: 11,
      width: 40,
      textAlign: 'right'
    })
    this.progressFill = view(fillStyle(0))

    const controls = view({ flexDirection: 'row', alignItems: 'center', gap: 14 }, [
      this.shuffleButton.root,
      new Button('⏮', () => this.previous(), { variant: 'ghost', size: 15, round: 32 }).root,
      this.playButton.root,
      new Button('⏭', () => this.next(), { variant: 'ghost', size: 15, round: 32 }).root,
      view({ width: 32 }) // balances the shuffle button so play stays centred
    ])

    const progress = view(
      { flexDirection: 'row', alignItems: 'center', gap: 8, width: '100%', maxWidth: 560 },
      [
        this.elapsedText,
        view({ flex: 1, height: 4, borderRadius: 2, backgroundColor: theme.raised }, [
          this.progressFill
        ]),
        this.totalText
      ]
    )

    this.statusText = text('', { color: theme.faint, fontSize: 12, textAlign: 'right' })
    this.updateText = text('', { color: theme.faint, fontSize: 12, textAlign: 'right' })

    return view(
      {
        flexDirection: 'row',
        alignItems: 'center',
        height: 88,
        paddingHorizontal: 16,
        backgroundColor: theme.surface
      },
      [
        view({ width: 280, flexDirection: 'row', alignItems: 'center', gap: 12 }, [
          this.miniCover.root,
          view({ flex: 1 }, [this.miniTitle, this.miniArtist])
        ]),
        view({ flex: 1, alignItems: 'center', gap: 8 }, [controls, progress]),
        view({ width: 280, alignItems: 'flex-end', gap: 4 }, [this.updateText, this.statusText])
      ]
    )
  }

  async open(dir) {
    const generation = ++this.generation
    this.cwd = dir

    const { folders, tracks, cover } = await listDirectory(dir)
    if (generation !== this.generation) return

    this.mode = 'folder'
    this.driveId = null
    this._showPanel(null)
    this._showActions()
    this.driveList.select(-1)
    this.trackList.empty =
      'No audio files in this folder.\nOpen a folder on the left, or include subfolders.'
    this.folders = folders
    this.folderCovers.set(dir, cover)
    this.folderName.text = basename(dir) || dir
    this.folderPath.text = prettyPath(dir)
    this.folderList.setItems(
      folders.map((name) => ({ title: `▸  ${name}` })),
      { resetScroll: true }
    )

    if (this.includeSubfolders) return this._loadSubfolders(generation)
    this._showTracks(tracks, generation)
  }

  toggleSubfolders() {
    this.includeSubfolders = !this.includeSubfolders
    this.subfoldersButton.setVariant(this.includeSubfolders ? 'active' : 'ghost')
    this.open(this.cwd)
  }

  async openDrive(id, { quiet = false } = {}) {
    const info = this.peers.info(id)
    if (!info) return
    const generation = quiet ? this.generation : ++this.generation
    this.mode = 'drive'
    this.driveId = id
    this._showActions()
    this.driveList.select(this.drives.findIndex((d) => d.id === id))
    this._showPanel(null)
    this.trackList.empty = info.own
      ? "You haven't shared any songs yet.\nOpen a folder with MP3s and press Share with friends."
      : "Looking for your friend's computer…\nThis can take a few seconds."
    this.headerKind.text = info.own ? 'Your shared music' : 'Shared with you'
    this.headerTitle.text = driveName(info)
    if (!quiet) this.headerCover.set(info.image)
    this.headerHint.text = info.own
      ? 'Friends can listen when you send them your key and keep dcentBeats open.'
      : "Streaming from a friend's computer. Remove stops following it."

    const synced = await this.peers.sync(id)
    if (generation !== this.generation || this.driveId !== id) return
    const songs = await this.peers.songs(id)
    if (generation !== this.generation || this.driveId !== id) return
    if (!synced && songs.length === 0) {
      this.trackList.empty =
        "Your friend's computer isn't reachable right now.\n" +
        'The songs will appear by themselves once they open dcentBeats.'
    } else if (!info.own) {
      this.trackList.empty = "Your friend hasn't shared any songs yet."
    }
    if (!info.own && songs.length) {
      await this.peers.setLabel(id, labelFor(songs))
      this.headerTitle.text = driveName(this.peers.info(id))
      this._renderDrives()
    }

    for (const song of songs) this._rememberRemote(song)
    this.tracks = songs
    const image = this.peers.info(id)?.image
    if (image) this.headerCover.set(image)
    else if (!quiet) this.headerCover.set(null)
    this._renderHeaderMeta()
    this.trackList.setItems(
      songs.map((t, i) => this._trackRow(t, i)),
      { resetScroll: !quiet, playing: this._indexOfCurrent(songs) }
    )
    // Covers come from the network, so they fill in as they arrive
    await mapLimit(songs.slice(0, METADATA_LIMIT), METADATA_CONCURRENCY, async (t) => {
      const value = await this._loadInfo(t)
      if (this.driveId !== id) return
      if (!this.headerCover.source && value.cover) this.headerCover.set(value.cover)
    })
  }

  async openAddPanel() {
    this._showPanel('add')
    this.keyInput.value = ''
    this._checkKey()
    this.keyInput.focus()
    const clip = await Clipboard.getString().catch(() => '')
    const id = Peers.parseInvite(clip)?.id
    if (id && !this.keyInput.value && id !== this._ownKey()) {
      this.keyInput.value = clip.trim()
      this._checkKey('Found a key on your clipboard. Press Add to listen.')
    }
  }

  async pasteKey() {
    const clip = await Clipboard.getString().catch(() => '')
    if (!clip.trim()) return this._feedback('Your clipboard is empty. Copy the key first.', true)
    this.keyInput.value = clip.trim()
    this._checkKey()
  }

  _checkKey(ok = 'That looks like a valid key.') {
    const value = this.keyInput.value.trim()
    if (!value) {
      this._feedback('')
      return null
    }
    const id = Peers.parseInvite(value)?.id
    if (!id) {
      this._feedback(
        "That doesn't look like a key. A key starts with a 52 letter code — ask your friend to " +
          'copy it again with Copy my key.',
        true
      )
      return null
    }
    if (id === this._ownKey()) {
      this._feedback('That is your own key. Your songs are in ★ My shared songs.', true)
      return null
    }
    const known = this.drives.some((d) => d.id === id)
    this._feedback(known ? 'You already follow this one. Press Add to open it.' : '✓ ' + ok)
    return id
  }

  async submitKey() {
    if (!this.peers.opened) return this._feedback('Sharing is unavailable right now.', true)
    if (!this.keyInput.value.trim()) return this._feedback('Paste a key first.', true)
    if (!this._checkKey()) return
    const id = await this.peers.add(this.keyInput.value)
    this._renderDrives()
    this._showPanel(null)
    this.openDrive(id)
    this._status("Added. Looking for your friend's computer…")
  }

  _feedback(message, error = false) {
    this.keyFeedback.text = message
    this.keyFeedback.style = {
      color: error ? theme.danger : theme.accent,
      fontSize: 12,
      marginTop: 8
    }
  }

  _showPanel(panel) {
    this.addPanel.style = PANEL_STYLE(panel === 'add')
    this.settingsPanel.style = PANEL_STYLE(panel === 'settings')
    this.browserMain.style = { ...MAIN_STYLE, display: panel ? 'none' : 'flex' }
  }

  openSettings() {
    this._showPanel('settings')
    this._settingsFeedback('')
    if (!this.peers.opened) {
      this._settingsFeedback('Sharing is unavailable, so settings can’t be changed now.', true)
    }
    const own = this.peers.opened ? this.peers.info(this.peers.ownKey) : null
    const settings = this.peers.settings
    this.nameInput.value = own?.name || ''
    this.relayInput.value = settings.relay || ''
    this.blindPeerInput.value = settings.blindPeer || ''
    this.pendingImage = undefined // undefined keeps the current picture
    this._renderProfileImage(own?.image || null)
  }

  chooseImage() {
    if (os.platform() !== 'darwin') {
      return this._settingsFeedback('Choosing a picture is only available on macOS.', true)
    }
    const { OpenPanel, ContentType } = require('bare-app-kit')
    const panel = new OpenPanel()
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    panel.allowedContentTypes = ['jpeg', 'jpg', 'png']
      .map((ext) => ContentType.withFilenameExtension(ext))
      .filter(Boolean)
    if (panel.runModal() !== OpenPanel.MODAL_RESPONSE.OK) return
    const url = panel.urls[0]
    if (url) this._setPendingImage(fileFromURL(url))
  }

  _setPendingImage(path) {
    this.pendingImage = path
    this._renderProfileImage(path)
  }

  _renderProfileImage(path) {
    this.profileCover.set(path)
    this.removeImageButton.setVisible(!!path)
  }

  async saveSettings() {
    if (!this.peers.opened) return this._settingsFeedback('Sharing is unavailable right now.', true)
    try {
      await this.peers.setNetwork({
        relay: this.relayInput.value,
        blindPeer: this.blindPeerInput.value
      })
      await this.peers.setProfile({ name: this.nameInput.value, image: this.pendingImage })
    } catch (e) {
      return this._settingsFeedback(e.message, true)
    }
    this._renderDrives()
    if (this.mode === 'drive' && this.driveId === this.peers.ownKey) {
      this.openDrive(this.driveId, { quiet: true })
    }
    this._showPanel(null)
    this._status('Settings saved')
  }

  _settingsFeedback(message, error = false) {
    this.settingsFeedback.text = message
    this.settingsFeedback.style = {
      color: error ? theme.danger : theme.accent,
      fontSize: 12,
      marginTop: 12,
      display: message ? 'flex' : 'none'
    }
  }

  _ownKey() {
    return this.peers.opened ? this.peers.ownKey : null
  }

  async clearDrive() {
    if (!this.peers.opened) return
    const choice = await Alert.alert(
      'Clear your drive?',
      'Every song you shared is removed, for you and for everyone following your drive. ' +
        'Your key stays the same. People who already downloaded a song keep their copy.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Clear drive', style: 'destructive' }
      ]
    )
    if (choice !== 1) return

    const own = this.peers.ownKey
    const current = this.player.current
    if (current && current.remote && current.remote.id === own) this.stop()
    for (let i = this.player.playlist.length - 1; i >= 0; i--) {
      const t = this.player.playlist[i]
      if (t.remote && t.remote.id === own) this.player.remove(i)
    }
    this._render()

    const songs = await this.peers.clearOwn()
    this._status(`Removed ${songs} song${songs === 1 ? '' : 's'} from your drive`)
    if (this.mode === 'drive' && this.driveId === own) this.openDrive(own, { quiet: true })
  }

  async removeDrive() {
    if (this.mode !== 'drive') return
    await this.peers.remove(this.driveId)
    this._renderDrives()
    this._status('Drive removed')
    this.open(this.cwd)
  }

  copyKey() {
    if (!this.driveId) return
    Clipboard.setString(this.peers.invite(this.driveId))
    this._status(
      this.driveId === this._ownKey() ? 'Your key is copied. Send it to a friend.' : 'Key copied'
    )
  }

  async share() {
    if (!this.peers.opened) return this._status('Sharing is unavailable', true)
    const tracks = this.tracks
    if (tracks.length === 0) return
    const result = await this.peers.publish(tracks, (done, total) => {
      this._status(`Sharing ${done} of ${total}…`)
    })
    Clipboard.setString(this.peers.invite(this.peers.ownKey))
    const parts = []
    if (result.shared) parts.push(`Shared ${result.shared}`)
    if (result.existing) parts.push(`${result.existing} already shared`)
    if (result.skipped) parts.push(`${result.skipped} skipped (needs MP3 tags)`)
    this._status(
      `${parts.join(', ')} · your key is copied, send it to a friend`,
      result.shared === 0 && result.skipped > 0
    )
    this._renderDrives()
  }

  async _startUpdates() {
    this.updates = new Updates({
      dir: storageDir(),
      store: this.peers.store,
      swarm: this.peers.swarm,
      pkg
    })
    this.updates.on('change', () => this._renderUpdate())
    try {
      await this.updates.ready()
    } catch {
      this.updates = null
    }
  }

  async _shutdown() {
    this.player.stop()
    if (this.updates) await this.updates.close().catch(() => {})
    await this.peers.close().catch(() => {})
  }

  _renderUpdate() {
    const { state, progress, nextVersion } = this.updates
    if (state === 'downloading') {
      const pct = progress === null ? '' : ` ${Math.round(progress * 100)}%`
      this.updateText.text = `Downloading update…${pct}`
    } else if (state === 'installed') {
      const version = nextVersion ? `Version ${nextVersion}` : 'An update'
      this.updateText.text = `${version} opens next time you start dcentBeats`
    } else {
      this.updateText.text = ''
    }
  }

  _onDriveUpdate(id) {
    this._renderDrives()
    if (this.mode === 'drive' && this.driveId === id) {
      clearTimeout(this._driveRefresh)
      this._driveRefresh = setTimeout(() => this.openDrive(id, { quiet: true }), 300)
    }
  }

  _renderDrives() {
    if (!this.peers.opened) {
      this.driveList.empty = 'Sharing is unavailable'
      this.driveList.setItems([])
      return
    }
    this.drives = this.peers.list()
    const selected =
      this.mode === 'drive' ? this.drives.findIndex((d) => d.id === this.driveId) : -1
    this.driveList.setItems(
      this.drives.map((d) => ({
        title: `${d.own ? '★' : '◆'}  ${driveName(d)}`,
        detail: d.peers ? `${d.peers} peer${d.peers === 1 ? '' : 's'}` : ''
      }))
    )
    this.driveList.select(selected)
  }

  _showActions() {
    const drive = this.mode === 'drive'
    const own = drive && this.peers.info(this.driveId)?.own
    this.copyKeyButton.title = own ? 'Copy my key' : 'Copy key'
    this.headerHint.style = {
      color: theme.faint,
      fontSize: 12,
      marginTop: 4,
      display: drive ? 'flex' : 'none'
    }
    this.subfoldersButton.setVisible(!drive)
    this.shareButton.setVisible(!drive)
    this.copyKeyButton.setVisible(drive)
    this.unfollowButton.setVisible(drive && !own)
    this.clearDriveButton.setVisible(drive && !!own)
  }

  _rememberRemote(song) {
    const key = join(song.path, song.name)
    const existing = this.meta.get(key)
    if (existing) {
      if (existing.value) existing.value = { ...existing.value, ...song.info }
      return
    }
    const entry = { value: { ...song.info, cover: null }, promise: null }
    entry.promise = this.peers.cover(song).then(async (cover) => {
      entry.value = { ...entry.value, cover: await saveCover(cover) }
      this._scheduleQueueSync()
      return entry.value
    })
    this.meta.set(key, entry)
  }

  async _loadSubfolders(generation) {
    this.headerMeta.text = 'Scanning subfolders…'
    const tracks = await searchAudioFiles(this.cwd)
    if (generation !== this.generation) return
    this._showTracks(tracks, generation)
  }

  _showTracks(tracks, generation) {
    this.tracks = tracks
    this.headerKind.text = this.includeSubfolders ? 'Folder + subfolders' : 'Folder'
    this.headerTitle.text = basename(this.cwd) || this.cwd
    this.headerCover.set(this.folderCovers.get(this.cwd))
    this._renderHeaderMeta()
    this.trackList.setItems(
      tracks.map((t, i) => this._trackRow(t, i)),
      { resetScroll: true, playing: this._indexOfCurrent(tracks) }
    )
    this._loadTags(tracks, generation)
  }

  async _loadTags(tracks, generation) {
    await mapLimit(tracks.slice(0, METADATA_LIMIT), METADATA_CONCURRENCY, async (t, i) => {
      if (generation !== this.generation) return
      const info = await this._loadInfo(t)
      if (generation !== this.generation) return
      this.trackList.updateItem(i, this._trackRow(t, i))
      if (!this.headerCover.source && info.cover) this.headerCover.set(info.cover)
    })
    if (generation === this.generation) this._renderHeaderMeta()
  }

  _renderHeaderMeta() {
    const n = this.tracks.length
    const parts = [`${n} ${this.mode === 'drive' ? 'song' : 'track'}${n === 1 ? '' : 's'}`]
    const seconds = this.tracks.reduce((sum, t) => sum + (this._info(t).duration || 0), 0)
    if (seconds > 0) parts.push(formatLong(seconds))
    const artists = new Set(this.tracks.map((t) => this._info(t).artist).filter(Boolean))
    if (artists.size === 1) parts.unshift([...artists][0])
    if (this.mode === 'drive') {
      const info = this.peers.info(this.driveId)
      if (info && !info.own) parts.push(`${info.peers} peer${info.peers === 1 ? '' : 's'}`)
    }
    this.headerMeta.text = parts.join('  ·  ')
  }

  _trackRow(t, i) {
    const info = this._info(t)
    const nested = this.includeSubfolders && !t.remote
    const sub = info.artist || (nested ? relative(this.cwd, t.path) : '')
    return {
      prefix: String(i + 1),
      title: info.title,
      sub,
      detail: info.duration ? formatDuration(info.duration) : ''
    }
  }

  _info(t) {
    const cached = this.meta.get(join(t.path, t.name))
    if (cached && cached.value) return cached.value
    return {
      title: stripExtension(t.name),
      artist: '',
      album: '',
      duration: 0,
      cover: this.folderCovers.get(t.path) || null
    }
  }

  _loadInfo(t) {
    const key = join(t.path, t.name)
    let entry = this.meta.get(key)
    if (!entry) {
      entry = { value: null, promise: null }
      entry.promise = readInfo(t, this.folderCovers.get(t.path)).then((value) => {
        entry.value = value
        this._scheduleQueueSync()
        return value
      })
      this.meta.set(key, entry)
    }
    return entry.promise
  }

  playFrom(index) {
    if (this.tracks.length === 0) return
    this.player.clear()
    for (const t of this.tracks) {
      this.player.add(t)
      this._loadInfo(t)
    }
    this.play(index)
  }

  enqueue(tracks) {
    tracks = tracks.filter(Boolean)
    if (tracks.length === 0) return
    for (const t of tracks) {
      this.player.add(t)
      this._loadInfo(t)
    }
    this._status(
      tracks.length === 1
        ? `Added “${this._info(tracks[0]).title}”`
        : `Added ${tracks.length} tracks`
    )
    this._render()
  }

  play(index) {
    if (this.player.playlist.length === 0) return this._status('The queue is empty')
    return this._start(index)
  }

  async _start(index) {
    const track = this.player.playlist[index]
    if (!track) return
    const token = ++this.playToken
    this.elapsed = 0
    this.playing = true

    if (track.remote) {
      this.player.stop()
      this.player.currentIndex = index
      this.loading = true
      this._render()
      this._status(`Downloading “${this._info(track).title}”…`)
      try {
        await this.peers.fetch(track)
      } catch (e) {
        if (token !== this.playToken) return
        this.loading = false
        this.playing = false
        this._render()
        return this._status(e.message, true)
      }
      if (token !== this.playToken) return // the user picked something else meanwhile
      this.loading = false
      this.elapsed = 0
      this._status('')
    }

    // The queue may have changed while downloading
    const at = this.player.playlist.indexOf(track)
    if (at === -1) {
      this.playing = false
      return this._render()
    }
    this.player.play(at)
    this._render()
  }

  togglePlay() {
    if (this.playing) return this.stop()
    const selected = this.queueList.selected
    const current = this.player.currentIndex
    this.play(selected >= 0 ? selected : Math.max(current, 0))
  }

  stop() {
    this.playToken++
    this.loading = false
    this.playing = false
    this.elapsed = 0
    this.player.stop()
    this._render()
  }

  next() {
    if (this.player.playlist.length === 0) return
    this._start(this.player.nextIndex())
  }

  previous() {
    const { playlist, currentIndex } = this.player
    if (playlist.length === 0) return
    if (this.elapsed > 3 || currentIndex <= 0) return this.play(Math.max(currentIndex, 0))
    this.play(currentIndex - 1)
  }

  toggleShuffle() {
    const on = this.player.toggleRandom()
    this.shuffleButton.setVariant(on ? 'active' : 'ghost')
    this._status(on ? 'Shuffle on' : 'Shuffle off')
  }

  remove(index) {
    if (index === this.player.currentIndex) this.playing = false
    this.player.remove(index)
    this._render()
  }

  clear() {
    this.playToken++
    this.loading = false
    this.player.clear()
    this.playing = false
    this.elapsed = 0
    this._render()
  }

  _onTrackEnded() {
    this.next()
  }

  _render() {
    const { playlist, currentIndex } = this.player
    if (!this.player.current) this.playing = false

    this.queueCount.text = playlist.length ? String(playlist.length) : ''
    this.queueList.setItems(
      playlist.map((t, i) => this._queueRow(t, i)),
      { playing: currentIndex }
    )
    this.trackList.setPlaying(this._indexOfCurrent(this.tracks))
    this.playButton.title = this.playing ? '■' : '▶'
    this._renderNowPlaying()
    this._renderProgress()
  }

  _queueRow(t, i) {
    const info = this._info(t)
    return {
      prefix: String(i + 1),
      title: info.title,
      detail: info.duration ? formatDuration(info.duration) : ''
    }
  }

  _scheduleQueueSync() {
    if (this._queueSync) return
    this._queueSync = setTimeout(() => {
      this._queueSync = null
      this.player.playlist.forEach((t, i) => this.queueList.updateItem(i, this._queueRow(t, i)))
      this._renderNowPlaying()
    }, 100)
  }

  _renderNowPlaying() {
    const current = this.player.current
    if (!current) {
      this.bigCover.set(null)
      this.miniCover.set(null)
      this.npTitle.text = 'Nothing playing'
      this.npArtist.text = 'Pick a folder and press Play'
      this.npAlbum.text = ''
      this.miniTitle.text = 'Not playing'
      this.miniArtist.text = ''
      return
    }
    const info = this._info(current)
    this.bigCover.set(info.cover)
    this.miniCover.set(info.cover)
    this.npTitle.text = info.title
    this.npArtist.text = info.artist || 'Unknown artist'
    const source = current.remote ? 'From a shared drive' : prettyPath(current.path)
    this.npAlbum.text = info.album || source
    this.miniTitle.text = info.title
    this.miniArtist.text = this.loading
      ? 'Downloading…'
      : info.artist || (current.remote ? 'Shared drive' : basename(current.path))
  }

  _tick() {
    if (!this.playing || this.loading) return
    this.elapsed++
    this._renderProgress()
  }

  _renderProgress() {
    const current = this.player.current
    const duration = current ? this._info(current).duration : 0
    const elapsed = this.playing ? this.elapsed : 0
    this.elapsedText.text = formatDuration(duration ? Math.min(elapsed, duration) : elapsed)
    this.totalText.text = duration ? formatDuration(duration) : '–:––'
    this.progressFill.style = fillStyle(duration ? (elapsed / duration) * 100 : 0)
  }

  _indexOfCurrent(tracks) {
    const current = this.player.current
    if (!current) return -1
    return tracks.findIndex((t) => t.path === current.path && t.name === current.name)
  }

  _status(message, error = false) {
    clearTimeout(this._statusTimer)
    this.statusText.text = message
    this.statusText.style = {
      color: error ? theme.danger : theme.muted,
      fontSize: 12,
      textAlign: 'right'
    }
    this._statusTimer = setTimeout(() => {
      this.statusText.text = ''
    }, STATUS_MS)
  }
}

async function readInfo(t, folderCover) {
  const metadata = await readTrackMetadata(t)
  const common = metadata?.common || {}
  const duration = metadata?.format?.duration
  return {
    title: clean(common.title) || stripExtension(t.name),
    artist: clean(common.artist),
    album: clean(common.album),
    duration: Number.isFinite(duration) ? duration : 0,
    // The embedded picture is written to disk and dropped, so the cache stays small
    cover: (await saveCover(common.picture)) || folderCover || null
  }
}

function clean(value) {
  return typeof value === 'string' ? value.replace(/\0/g, '').trim() : ''
}

// No macOS focus ring (a square blue outline that ignores the rounded
// corners); the border turns to the accent colour while typing instead.
function input(placeholder, extra = {}) {
  const field = new TextInput()
  field.placeholder = placeholder
  field.autoCorrect = false
  field.autoCapitalize = 'none'
  field.focusRing = false
  // bare-native leaves the AppKit field wrapping, so long invites spill onto a second line
  if (os.platform() === 'darwin') {
    const { LINE_BREAK_MODE } = require('bare-app-kit/control')
    field._text.lineBreakMode = LINE_BREAK_MODE.TRUNCATING_TAIL
  }
  const style = (focused) => ({
    height: 40,
    // The native field draws its text at the top, so the vertical padding
    // shrinks it to one line and centres it
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 14,
    color: theme.text,
    backgroundColor: theme.surface,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: focused ? theme.accent : theme.border,
    ...extra
  })
  field.style = style(false)
  field.on('focus', () => (field.style = style(true)))
  field.on('blur', () => (field.style = style(false)))
  return field
}

function fileFromURL(url) {
  return url.startsWith('file://') ? decodeURIComponent(url.slice('file://'.length)) : url
}

function divider(direction) {
  return view(
    direction === 'vertical'
      ? { width: 1, backgroundColor: theme.border }
      : { height: 1, backgroundColor: theme.border }
  )
}

function fillStyle(percent) {
  const width = Math.max(0, Math.min(100, percent))
  return { width: `${width}%`, height: 4, borderRadius: 2, backgroundColor: theme.accent }
}

function formatLong(seconds) {
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} min`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}

function driveName({ id, own, label, name }) {
  if (name) return name
  if (own) return 'My shared songs'
  return label || `Shared music ${id.slice(0, 6)}`
}

function labelFor(songs) {
  const counts = new Map()
  for (const s of songs) {
    if (s.info.artist) counts.set(s.info.artist, (counts.get(s.info.artist) || 0) + 1)
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a)
  if (top.length === 0) return null
  return top.length === 1 ? top[0] : `${top[0]}, ${top[1]}${top.length > 2 ? '…' : ''}`
}

function storageDir() {
  const platform = os.platform()
  if (platform === 'win32') return join(HOME, 'AppData', 'Roaming', 'dcentbeats')
  if (platform === 'linux') return join(HOME, '.config', 'dcentbeats')
  return join(HOME, 'Library', 'Application Support', 'dcentbeats')
}

function prettyPath(dir) {
  return dir === HOME || dir.startsWith(HOME + '/') ? '~' + dir.slice(HOME.length) : dir
}

async function exists(path) {
  try {
    await fs.promises.stat(path)
    return true
  } catch {
    return false
  }
}

if (os.platform() === 'darwin') {
  const Application = require('bare-app-kit/application')
  const defaultMenu = require('bare-app-kit/default-menu')
  Application.mainMenu = defaultMenu('dcentBeats')
}

const app = new App()
const window = new Window(1240, 780)
if (window.native && 'title' in window.native) window.native.title = 'dcentBeats'
window.content(app.root).show()

if (window.native && typeof window.native.on === 'function') {
  window.native.on('willClose', () => {
    app.player.stop()
    app._shutdown()
  })
}

app.start()
