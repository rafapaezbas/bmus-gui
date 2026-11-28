// Building blocks on top of bare-native, which only ships primitives (View,
// Text, Image, ScrollView, ...): no buttons or lists.
const { View, Text, Image, ScrollView } = require('bare-native')

const theme = {
  bg: '#16171d',
  sidebar: '#1b1c23',
  surface: '#202129',
  raised: '#2a2b35',
  border: '#2e2f3a',
  rowAlt: '#1d1e25',
  selected: '#33344a',
  text: '#ececf1',
  muted: '#8b8da3',
  faint: '#5d5f73',
  accent: '#a78bfa',
  accentText: '#16171d',
  danger: '#f87171',
  clear: '#00000000' // there are no named colours
}

const DOUBLE_CLICK_MS = 350
const MAX_ROWS = 1000 // native views are not virtualised, keep huge folders snappy

function view(style, children = []) {
  const v = new View()
  v.style = style
  for (const c of children) if (c) v.appendChild(c)
  return v
}

function text(str, style = {}, lines = 1) {
  const t = new Text(str)
  t.style = { color: theme.text, fontSize: 13, ...style }
  t.numberOfLines = lines
  return t
}

function label(str) {
  return text(str, {
    color: theme.faint,
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: 1,
    textTransform: 'uppercase'
  })
}

function spacer() {
  return view({ flex: 1 })
}

// Text does not receive pointer events, so a transparent view laid over the
// node catches the click. It is appended last, which puts it on top.
function clickable(node, onPress) {
  const overlay = new View()
  overlay.style = { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, cursor: 'pointer' }
  let pressed = false
  overlay.on('pointerdown', () => {
    pressed = true
  })
  overlay.on('pointercancel', () => {
    pressed = false
  })
  overlay.on('pointerup', ({ x, y }) => {
    if (!pressed) return
    pressed = false
    const { width, height } = overlay.measure()
    if (x >= 0 && y >= 0 && x <= width && y <= height) onPress()
  })
  node.appendChild(overlay)
  return node
}

const BUTTON_VARIANTS = {
  primary: { bg: theme.accent, fg: theme.accentText },
  default: { bg: theme.raised, fg: theme.text },
  ghost: { bg: theme.clear, fg: theme.muted },
  active: { bg: theme.selected, fg: theme.accent }
}

class Button {
  constructor(title, onPress, { variant = 'default', size = 12, round = 0, style = {} } = {}) {
    this.variant = variant
    this.size = size
    this.round = round
    this.extra = style
    this.text = text(title, { fontSize: size, fontWeight: 600 })
    this.root = clickable(view({}, [this.text]), () => onPress())
    this._paint()
  }

  set title(value) {
    this.text.text = value
  }

  setVariant(variant) {
    if (variant === this.variant) return
    this.variant = variant
    this._paint()
  }

  setVisible(visible) {
    if (visible === !this.hidden) return
    this.hidden = !visible
    this._paint()
  }

  _paint() {
    const { bg, fg } = BUTTON_VARIANTS[this.variant]
    const shape = this.round
      ? { width: this.round, height: this.round, borderRadius: this.round / 2 }
      : { paddingHorizontal: 12, height: 28, borderRadius: 6 }
    this.root.style = {
      display: this.hidden ? 'none' : 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: bg,
      ...shape,
      ...this.extra
    }
    this.text.style = { color: fg, fontSize: this.size, fontWeight: 600 }
  }
}

// Album art with a placeholder while there is none (or it fails to decode).
class Cover {
  constructor(size, radius = 6) {
    this.size = size
    this.source = null
    this.placeholder = text('♪', { color: theme.faint, fontSize: Math.round(size * 0.4) })
    this.image = new Image()
    this.image.on('error', () => this._show(false))
    this.root = view(
      {
        width: size,
        height: size,
        borderRadius: radius,
        backgroundColor: theme.raised,
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
        flexShrink: 0
      },
      [this.placeholder, this.image]
    )
    this._show(false)
  }

  set(path) {
    path = path || null
    if (path === this.source) return
    this.source = path
    this.image.source = path
    this._show(path !== null)
  }

  _show(visible) {
    this.placeholder.style = {
      color: theme.faint,
      fontSize: Math.round(this.size * 0.4),
      display: visible ? 'none' : 'flex'
    }
    this.image.style = {
      position: 'absolute',
      top: 0,
      left: 0,
      width: this.size,
      height: this.size,
      // Not 'cover': on macOS bare-native 0.3.8 never passes the laid out box
      // to the cover fit, so the picture is drawn at its pixel size and cropped.
      // 'contain' is scaled by AppKit itself, and album art is square anyway.
      resizeMode: 'contain',
      display: visible ? 'flex' : 'none'
    }
  }
}

// A scrolling, mouse driven list.
// Items are { prefix?, title, sub?, detail? }.
class List {
  constructor({ empty = '', action = null, onActivate = null, onPress = null, rowHeight = 32 }) {
    this.items = []
    this.selected = -1
    this.playing = -1
    this.empty = empty
    this.action = action // { title, onPress(index) } at the end of each row
    this.onActivate = onActivate // double click
    this.onPress = onPress // single click; replaces selection when set
    this.rowHeight = rowHeight
    this._rows = []
    this._lastClick = { index: -1, at: 0 }

    this.root = new ScrollView()
    this.root.style = { flex: 1 }
  }

  setItems(items, { resetScroll = false, playing = -1 } = {}) {
    this.items = items
    this.playing = playing
    if (this.selected >= items.length) this.selected = -1
    for (const child of this.root.content.children) child.destroy()
    this._rows = []

    if (items.length === 0 && this.empty) {
      this.root.appendChild(
        view({ paddingHorizontal: 16, paddingVertical: 20 }, [
          text(this.empty, { color: theme.faint, textAlign: 'center' }, 3)
        ])
      )
    }

    const shown = Math.min(items.length, MAX_ROWS)
    for (let i = 0; i < shown; i++) {
      const row = this._row(i)
      this._rows.push(row)
      this.root.appendChild(row.root)
    }

    if (items.length > shown) {
      this.root.appendChild(
        view({ padding: 12 }, [
          text(`…and ${items.length - shown} more`, { color: theme.faint, textAlign: 'center' })
        ])
      )
    }

    if (resetScroll) this.root.contentOffset = { x: 0, y: 0 }
  }

  updateItem(i, item) {
    this.items[i] = item
    const row = this._rows[i]
    if (!row) return
    row.title.text = item.title
    if (row.sub) row.sub.text = item.sub || ''
    if (row.detail) row.detail.text = item.detail || ''
  }

  select(i) {
    const prev = this.selected
    this.selected = i
    this._restyle(prev)
    this._restyle(i)
  }

  setPlaying(i) {
    const prev = this.playing
    if (prev === i) return
    this.playing = i
    this._restyle(prev)
    this._restyle(i)
  }

  _restyle(i) {
    const row = this._rows[i]
    if (!row) return
    const playing = i === this.playing
    row.root.style = this._rowStyle(i)
    row.title.style = this._titleStyle(playing)
    if (row.prefix) {
      row.prefix.text = playing ? '♪' : this.items[i].prefix || ''
      row.prefix.style = this._prefixStyle(playing)
    }
  }

  _rowStyle(i) {
    return {
      flexDirection: 'row',
      alignItems: 'center',
      height: this.rowHeight,
      paddingRight: 6,
      backgroundColor: i === this.selected ? theme.selected : i % 2 ? theme.rowAlt : theme.clear
    }
  }

  _titleStyle(playing) {
    return {
      color: playing ? theme.accent : theme.text,
      fontSize: 13,
      fontWeight: playing ? 600 : 400,
      flexShrink: 1
    }
  }

  _prefixStyle(playing) {
    return {
      color: playing ? theme.accent : theme.faint,
      fontSize: 12,
      width: 28,
      textAlign: 'right',
      marginRight: 12
    }
  }

  _row(i) {
    const item = this.items[i]
    const playing = i === this.playing
    const row = {}

    const parts = []
    if (item.prefix !== undefined) {
      row.prefix = text(playing ? '♪' : item.prefix, this._prefixStyle(playing))
      parts.push(row.prefix)
    }
    row.title = text(item.title, this._titleStyle(playing))
    parts.push(row.title)
    if (item.sub !== undefined) {
      row.sub = text(item.sub, { color: theme.muted, fontSize: 12, marginLeft: 8, flexShrink: 2 })
      parts.push(row.sub)
    }
    parts.push(spacer())
    if (item.detail !== undefined) {
      row.detail = text(item.detail, { color: theme.faint, fontSize: 12, marginLeft: 12 })
      parts.push(row.detail)
    }

    const main = view(
      {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        height: this.rowHeight,
        paddingLeft: item.prefix !== undefined ? 4 : 14,
        paddingRight: 8
      },
      parts
    )
    clickable(main, () => this._click(i))

    row.root = view(this._rowStyle(i), [main])
    if (this.action) {
      const b = new Button(this.action.title, () => this.action.onPress(i), {
        variant: 'ghost',
        size: 14,
        round: 24
      })
      row.root.appendChild(b.root)
    }
    return row
  }

  _click(i) {
    const now = Date.now()
    const double = this._lastClick.index === i && now - this._lastClick.at < DOUBLE_CLICK_MS
    this._lastClick = { index: i, at: double ? 0 : now }

    if (this.onPress) return this.onPress(i)
    this.select(i)
    if (double && this.onActivate) this.onActivate(i)
  }
}

module.exports = { theme, view, text, label, spacer, clickable, Button, Cover, List }
