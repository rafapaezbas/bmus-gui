# bmus-gui

A native desktop music player for audio files, built on [`bare-native`](https://github.com/holepunchto/bare-native), which draws with the platform's own UI toolkit. It is the desktop counterpart of [`bmus`](https://github.com/rafapaezbas/bmus), the terminal player.

## Build

```bash
npm install
npm start
```

`npm start` builds the app and runs it from the terminal, so its logs and errors show up there. `npm run make` only builds it, to `out/bmus-<platform>-<arch>/bmus.app`.

The app can't be run with `bare index.js`: bare-native needs its own runtime, which provides the native UI and the macOS event loop, and that runtime only loads an app bundled by bare-build. Plain `bare` fails with `symbol not found … _bare_native_…`.

`npm run make` builds for the current platform with [`bare-build`](https://github.com/holepunchto/bare-build) and the `bare-native` runtime.

The app icon is `assets/icon.svg`. After editing it, regenerate the PNG the build uses with `rsvg-convert -w 1024 -h 1024 assets/icon.svg -o assets/icon.png`.

## Usage

The window has a library sidebar, the open folder in the middle, a now-playing panel with the album art and the queue on the right, and the playback controls along the bottom.

- **Browse:** click a folder in the sidebar to open it. **‹ Back**, **Home** and **Music** jump around. It starts in `~/Music` when that folder exists.
- **Play:** double-click a track to play the folder from that track, or press **▶ Play** to play the folder from the top. Either one replaces the queue.
- **Queue:** press a track's **+**, or **+ Add to queue** for the whole folder, to add without interrupting what is playing. In the queue, double-click a track to jump to it and press **×** to remove it.
- **Include subfolders:** lists every audio file under the open folder.
- **Controls:** shuffle, previous (restarts the track after its first seconds), play/stop and next.

Titles, artists, durations and cover art come from each file's ID3 tags. Covers fall back to a `cover.jpg`, `folder.jpg` or `front.jpg` next to the files. Embedded artwork is extracted to a cache folder in the system temp directory.

Supported formats: `.mp3`, `.wav` and `.flac`. Tags and embedded art are read from MP3 files only.

## Sharing with dcent-beats

bmus-gui reads and publishes [dcent-beats](https://gitlab.com/HDegroote/dcent-beats) songs: MP3s with their tags and cover, stored in a [Hyperdrive](https://github.com/holepunchto/hyperdrive) and shared peer-to-peer over [Hyperswarm](https://github.com/holepunchto/hyperswarm). No server is involved.

- **Share:** open a folder and press **Share with friends**. Its MP3s are added to **★ My shared songs** (under _Shared music_ in the sidebar), and your key is copied to the clipboard so you can send it to someone. Sharing the same folder again skips the songs already there.
- **Listen:** press **+ Add** next to _Shared music_. The panel explains what a key is and where your friend finds it; paste the key they sent you (⌘V, or **Paste from clipboard**) and press **Add**. A key already on your clipboard is filled in for you. The drive appears in the sidebar, named after its artist once its songs load; play or queue them like local files. A song is downloaded from your friend the first time it plays.
- **Copy my key** (on ★ My shared songs) copies your key again. On a friend's music, **Copy key** copies theirs and **Remove** stops following it.
- **Clear drive** (on ★ My shared songs) removes every song you shared, for you and for everyone following you. Your key stays the same, so you can share again later. Hyperdrives are append-only, so anyone who already downloaded a song keeps their copy.

Your drive is only reachable while bmus-gui is running, and a followed drive is only playable while someone who has it is online. Followed drives, downloads and your own drive are kept in `~/Library/Application Support/bmus-gui` (`~/.config/bmus-gui` on Linux).

dcent-beats needs a title, an artist and a year in a song's tags, and the embedded cover (if any) must be a JPEG of at most 1 MB. Files that don't meet that are skipped and reported. Only the name of a song's folder is published with it, not its full path.

## Updates

bmus-gui updates itself peer-to-peer with [`pear-runtime-updater`](https://github.com/holepunchto/pear-runtime-updater), the same way bmus does. Each release is published to a Hyperdrive, and the `upgrade` link in `package.json` points to it. When the app finds a newer version there, it downloads it from peers in the background and swaps it in for the installed `bmus.app`. The bottom bar shows the progress, and the new version is what opens the next time you start bmus. Nothing is restarted for you.

Updates only run in an installed app (e.g. in `/Applications`) whose `package.json` has an `upgrade` link. Builds run from `out/` with `npm start` never update.

### Releasing

`.github/workflows/build.yml` builds, signs and notarizes `bmus.app` for macOS (arm64, and optionally Intel) with `holepunchto/actions/make-pear-app`. `scripts/build-stage-artifact.sh` lays the apps out as `by-arch/<platform>-<arch>/app/bmus.app` next to `package.json`, and `holepunchto/actions/pear-ci` stages that into the `bmus-gui` drive.

1. Add the same secrets as bmus to the repository's `release` environment: `PEAR_PRIMARY_KEY` and the `MACOS_*` signing and notarization secrets.
2. Bump `version` in `package.json`, then run the workflow with **run-stage** enabled.
3. After the first stage, set `upgrade` in `package.json` to the drive's `pear://` link (its key is recorded in `ci/snapshot.json`). Apps released before the link was set can't update, so ship that version before relying on updates.
4. Keep the release drive seeded, like bmus's, so apps can find the update.

## License

MIT
