// bare-native's Image loads from a file, so embedded ID3 artwork is written to
// a cache folder once and referenced by path. Files are named by a hash of the
// image, so every track of an album shares one file.
const fs = require('bare-fs')
const os = require('bare-os')
const { join } = require('bare-path')

const DIR = join(os.tmpdir(), 'dcentbeats-covers')
const written = new Map() // file -> Promise

function hash(data) {
  // FNV-1a over the length and a sample of at most ~64k bytes
  let h = 0x811c9dc5 ^ data.length
  const step = Math.max(1, Math.floor(data.length / 65536))
  for (let i = 0; i < data.length; i += step) {
    h ^= data[i]
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0') + data.length.toString(16)
}

async function saveCover(picture) {
  if (!picture || !picture.data || picture.data.length === 0) return null
  const ext = /png/i.test(picture.format || '') ? '.png' : '.jpg'
  const file = join(DIR, hash(picture.data) + ext)

  let pending = written.get(file)
  if (!pending) {
    pending = (async () => {
      await fs.promises.mkdir(DIR, { recursive: true })
      await fs.promises.writeFile(file, picture.data)
    })()
    written.set(file, pending)
  }

  try {
    await pending
    return file
  } catch {
    written.delete(file)
    return null
  }
}

module.exports = { saveCover }
