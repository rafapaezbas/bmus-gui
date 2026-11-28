# bmus-gui

A native desktop music player for audio files, built on [`bare-native`](https://github.com/holepunchto/bare-native), which draws with the platform's own UI toolkit. It is the desktop counterpart of [`bmus`](https://github.com/rafapaezbas/bmus), the terminal player.

## Build

```bash
npm install
npm run make
open out/bmus.app
```

`npm run make` builds for the current platform with [`bare-build`](https://github.com/holepunchto/bare-build) and the `bare-native` runtime.

## Usage

The window has three panels (folders, tracks and the queue) and a now-playing bar.

- Click a folder to open it, and use **↑ Up** / **~** to go to the parent or home folder.
- Double-click a track, or press its **+**, to queue it. **Add all** queues every track listed, and **Search** lists every audio file under the current folder.
- Double-click a queued track to play it, and press **×** to remove it.
- **Play**, **Stop**, **Next** and **Shuffle** are in the top bar.
- Type in the bottom field to filter tracks. `/add-all`, `/clear` and `/search` work as commands.

Supported formats: `.mp3`, `.wav` and `.flac`.

## License

MIT
