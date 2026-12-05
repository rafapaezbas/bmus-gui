// Builds dcentBeats.app for this machine, or for $HOST, into out/dcentbeats-<host>/.
// In CI (holepunchto/actions/make-pear-app) the signing identity and the
// notarization profile come from the environment, and the action zips
// out/*-darwin-*/*.app for the release.
const fsp = require('fs/promises')
const path = require('path')
const os = require('os')
const { spawn } = require('child_process')

const { env, platform, arch } = process
const isWindows = platform === 'win32'

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', shell: isWindows })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${cmd} failed with ${signal || 'exit code ' + code}`))
    })
  })
}

async function make() {
  const host = env.HOST || `${platform}-${arch}`
  const out = path.join('out', `dcentbeats-${host}`)
  const app = path.join(out, 'dcentBeats.app')

  const flags = []
  const sign = !!(env.MAC_CODESIGN_IDENTITY || env.KEYCHAIN_PROFILE)
  if (sign) {
    flags.push('--sign')
    if (env.MAC_CODESIGN_IDENTITY) {
      flags.push('--hardened-runtime')
      flags.push('--entitlements', path.resolve(__dirname, '..', 'entitlements.plist'))
      flags.push('--identity', env.MAC_CODESIGN_IDENTITY)
    }
    if (env.KEYCHAIN_PROFILE) flags.push('--keychain', env.KEYCHAIN_PROFILE)
  }

  await fsp.rm(out, { recursive: true, force: true })
  console.log(`Building dcentBeats.app for ${host}${sign ? ' (signed)' : ''}`)
  await run('npx', [
    'bare-build',
    '--base',
    '.',
    '--name',
    'dcentBeats',
    '--identifier',
    'to.holepunch.dcentbeats',
    '--description',
    'Native desktop music player',
    '--icon',
    'assets/icon.png',
    '--runtime',
    'bare-native/runtime',
    '--host',
    host,
    '--out',
    out,
    ...flags,
    'index.js'
  ])

  // Notarize the whole bundle and staple the ticket to it, so it opens
  // without a Gatekeeper warning even offline
  if (sign && env.KEYCHAIN_PROFILE && platform === 'darwin') {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'dcentbeats-notarize-'))
    try {
      const zip = path.join(tmp, 'dcentbeats.zip')
      await run('ditto', ['-c', '-k', '--keepParent', app, zip])
      console.log('Notarizing…')
      await run('xcrun', [
        'notarytool',
        'submit',
        zip,
        '--keychain-profile',
        env.KEYCHAIN_PROFILE,
        '--wait'
      ])
      await run('xcrun', ['stapler', 'staple', app])
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true })
    }
  }

  console.log(`Built ${app}`)
}

make().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
