// Small building blocks on top of bare-native, which only ships primitives
// (View, Text, ScrollView, ...): no buttons or lists.
const { View, Text, ScrollView } = require('bare-native')

const theme = {
  bg: '#1e1f29',
  panel: '#282a36',
  border: '#3a3d4d',
  header: '#21222c',
  text: '#f8f8f2',
  muted: '#8a90b4',
  accent: '#bd93f9',
  playing: '#50fa7b',
  selected: '#44475a',
  button: '#3a3d4d',
  buttonText: '#f8f8f2',
  danger: '#ff5555'
}

const DOUBLE_CLICK_MS = 350
const MAX_ROWS = 1000 // native views are not virtualised, keep huge folders snappy

function view(style, children = []) {
  const v = new View()
  v.style = style
  for (const c of children) v.appendChild(c)
  return v
}

function text(str, style = {}) {
  const t = new Text(str)
  t.style = { color: theme.text, fontSize: 13, ...style }
  t.numberOfLines = 1
  return t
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

function button(label, onPress, style = {}) {
  const b = view(
    {
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 5,
      backgroundColor: theme.button,
      alignItems: 'center',
      justifyContent: 'center',
      ...style
    },
    [text(label, { color: theme.buttonText, fontSize: 12, fontWeight: 600 })]
  )
  return clickable(b, onPress)
}

// A scrolling, mouse driven list. Rows are { label, detail?, playing? }.
class List {
  constructor({ title, empty = '', action = null, onActivate = null, onPress = null }) {
    this.items = []
    this.selected = -1
    this.empty = empty
    this.action = action // { label, onPress(index) } shown at the end of each row
    this.onActivate = onActivate // double click
    this.onPress = onPress // single click; replaces selection when set
    this._rows = []
    this._lastClick = { index: -1, at: 0 }

    this.title = text(title, { color: theme.accent, fontWeight: 700, flex: 1 })
    this.tools = view({ flexDirection: 'row', gap: 6 })
    this.header = view(
      {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 10,
        height: 34,
        backgroundColor: theme.header
      },
      [this.title, this.tools]
    )
    this.scroll = new ScrollView()
    this.scroll.style = { flex: 1 }

    this.root = view(
      {
        flex: 1,
        flexDirection: 'column',
        backgroundColor: theme.panel,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.border,
        overflow: 'hidden'
      },
      [this.header, this.scroll]
    )
  }

  setTitle(str) {
    this.title.text = str
  }

  addTool(node) {
    this.tools.appendChild(node)
  }

  setItems(items, { resetScroll = false } = {}) {
    this.items = items
    if (this.selected >= items.length) this.selected = items.length - 1
    for (const child of this.scroll.content.children) child.destroy()
    this._rows = []

    if (items.length === 0 && this.empty) {
      this.scroll.appendChild(
        view({ padding: 12 }, [text(this.empty, { color: theme.muted, fontStyle: 'italic' })])
      )
    }

    const shown = Math.min(items.length, MAX_ROWS)
    for (let i = 0; i < shown; i++) {
      const row = this._row(items[i], i)
      this._rows.push(row)
      this.scroll.appendChild(row)
    }

    if (items.length > shown) {
      this.scroll.appendChild(
        view({ padding: 10 }, [
          text(`…and ${items.length - shown} more (filter to narrow down)`, { color: theme.muted })
        ])
      )
    }

    if (resetScroll) this.scroll.contentOffset = { x: 0, y: 0 }
  }

  select(index) {
    const prev = this.selected
    this.selected = index
    if (this._rows[prev]) this._rows[prev].style = this._rowStyle(prev)
    if (this._rows[index]) this._rows[index].style = this._rowStyle(index)
  }

  _rowStyle(i) {
    return {
      flexDirection: 'row',
      alignItems: 'center',
      minHeight: 28,
      paddingRight: 6,
      backgroundColor: i === this.selected ? theme.selected : i % 2 ? '#2c2e3b' : theme.panel
    }
  }

  _row(item, i) {
    const label = text(item.label, {
      color: item.playing ? theme.playing : theme.text,
      fontWeight: item.playing ? 600 : 400,
      flexShrink: 1
    })
    const parts = [label]
    if (item.detail) {
      parts.push(text(item.detail, { color: theme.muted, fontSize: 12, marginLeft: 8 }))
    }
    const main = view(
      { flex: 1, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, height: 28 },
      [view({ flex: 1, flexDirection: 'row', alignItems: 'center' }, parts)]
    )
    clickable(main, () => this._click(i))

    const row = view(this._rowStyle(i), [main])
    if (this.action) {
      row.appendChild(
        button(this.action.label, () => this.action.onPress(i), {
          paddingHorizontal: 8,
          paddingVertical: 2,
          backgroundColor: '#00000000' // there are no named colours
        })
      )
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

module.exports = { theme, view, text, button, clickable, List }
