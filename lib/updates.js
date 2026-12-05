const os = require('bare-os')
const { resolve, basename } = require('bare-path')
const PearRuntimeUpdater = require('pear-runtime-updater')
const ReadyResource = require('ready-resource')

class Updates extends ReadyResource {
  constructor({ dir, store, swarm, pkg }) {
    super()
    this.app = installedApp()
    this.state = 'idle' // idle | downloading | installed
    this.progress = null // 0..1 while downloading, when known
    this.nextVersion = null
    this.enabled = !!(pkg.upgrade && this.app)
    this.updater = this.enabled
      ? new PearRuntimeUpdater({
          dir,
          store,
          upgrade: pkg.upgrade,
          version: pkg.version,
          app: this.app,
          name: basename(this.app)
        })
      : null
    this._swarm = swarm
  }

  async _open() {
    if (!this.enabled) return
    const u = this.updater
    u.on('updating', () => this._set('downloading'))
    u.on('updating-progress', (stats) => {
      const p = stats?.download?.progress
      this.progress = Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : null
      this.emit('change')
    })
    u.on('updated', () => this._install())
    u.on('error', () => this._set('idle'))

    await u.ready()
    this._swarm.join(u.drive.core.discoveryKey, { client: true, server: true })
  }

  async _close() {
    if (this.updater) await this.updater.close()
  }

  async _install() {
    try {
      await this.updater.applyUpdate()
      this.nextVersion = this.updater.nextVersion
      this._set('installed')
    } catch (err) {
      this.emit('error', err)
      this._set('idle')
    }
  }

  _set(state) {
    this.state = state
    if (state !== 'downloading') this.progress = null
    this.emit('change')
  }
}

function installedApp() {
  const exe = os.execPath()
  const platform = os.platform()
  if (platform === 'darwin') {
    // .../dcentBeats.app/Contents/MacOS/dcentBeats
    const app = resolve(exe, '..', '..', '..')
    if (!app.endsWith('.app')) return null
    if (app.split('/').includes('out')) return null // a development build
    return app
  }
  // TODO appimage? if (platform === 'linux') return os.getEnv('APPIMAGE') || null
  // TODO to clarify windows too
  return null
}

module.exports = Updates
