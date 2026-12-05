import { useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react'
import { MarkdownContextMenu, type MarkdownMenuAction, type MarkdownNoteAction } from './MarkdownContextMenu'
import { AI_REPLACE_SELECTION_EVENT, FLUSH_NOTE_EDITOR_EVENT, WIKI_EMBED_INSERT_EVENT, WIKI_LINK_INSERT_EVENT, type AiReplaceSelectionDetail, type FlushNoteEditorDetail, type WikiEmbedInsertDetail, type WikiLinkInsertDetail } from './wikiLinks'
import { useNoteAppearance } from './noteAppearance'

type ContextMenuPosition = { left: number; top: number; opensLeft: boolean; opensUp: boolean }

function selectedLineRange(markdown: string, from: number, to: number) {
  const start = from === 0 ? 0 : markdown.lastIndexOf('\n', from - 1) + 1
  const end = markdown.indexOf('\n', Math.max(from, to))
  return { start, end: end < 0 ? markdown.length : end }
}

function stripParagraphMarkers(line: string) {
  return line
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s*>\s?/, '')
    .replace(/^\s*(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
}

function stripInlineFormatting(value: string) {
  let cleaned = value
    .replace(/<\/?(?:u|mark|span)\b[^>]*>/gi, '')
    .replace(/!\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\[\[([^|\]]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')

  for (let pass = 0; pass < 3; pass++) {
    const previous = cleaned
    cleaned = cleaned
      .replace(/\*\*([\s\S]+?)\*\*|__([\s\S]+?)__/g, (_match, a: string | undefined, b: string | undefined) => a ?? b ?? '')
      .replace(/~~([\s\S]+?)~~/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*([^*\n]+)\*/g, '$1')
      .replace(/_([^_\n]+)_/g, '$1')
    if (cleaned === previous) break
  }
  return cleaned
}

export function MarkdownSourceEditor({
  noteId,
  markdown,
  onChange,
  onSelectionChange,
  noteActions,
  onNoteAction,
}: {
  noteId: string
  markdown: string
  onChange: (markdown: string) => void
  onSelectionChange: (text: string) => void
  noteActions: MarkdownNoteAction[]
  onNoteAction: (id: string) => void
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const contextRange = useRef({ from: 0, to: 0 })
  const selectionRange = useRef({ from: 0, to: 0 })
  const [draft, setDraft] = useState(markdown)
  const draftRef = useRef(markdown)
  const latestMarkdownProp = useRef(markdown)
  const latestNoteId = useRef(noteId)
  const onChangeRef = useRef(onChange)
  const onSelectionChangeRef = useRef(onSelectionChange)
  const pendingChange = useRef<string | null>(null)
  const changeTimer = useRef<number | null>(null)
  const emittedMarkdown = useRef(new Set<string>())
  const [contextMenu, setContextMenu] = useState<ContextMenuPosition | null>(null)
  const [focusMode, setFocusMode] = useState(false)
  const [noteAppearance] = useNoteAppearance()
  const [spellChecking, setSpellChecking] = useState(() => {
    try { return JSON.parse(localStorage.getItem('no-tie-editor-validation') || '{}').spelling !== false }
    catch { return true }
  })

  useEffect(() => { onChangeRef.current = onChange }, [onChange])
  useEffect(() => { onSelectionChangeRef.current = onSelectionChange }, [onSelectionChange])

  function flushPendingChange() {
    if (changeTimer.current !== null) {
      window.clearTimeout(changeTimer.current)
      changeTimer.current = null
    }
    const next = pendingChange.current
    pendingChange.current = null
    if (next === null) return
    emittedMarkdown.current.add(next)
    if (emittedMarkdown.current.size > 4) emittedMarkdown.current.delete(emittedMarkdown.current.values().next().value!)
    onChangeRef.current(next)
  }

  function updateDraft(next: string, immediate = false) {
    draftRef.current = next
    setDraft(next)
    pendingChange.current = next
    if (changeTimer.current !== null) window.clearTimeout(changeTimer.current)
    if (immediate) flushPendingChange()
    else changeTimer.current = window.setTimeout(flushPendingChange, 180)
  }

  useEffect(() => {
    const flushForNote = (event: Event) => {
      const detail = (event as CustomEvent<FlushNoteEditorDetail>).detail
      if (detail?.noteId === noteId) flushPendingChange()
    }
    window.addEventListener(FLUSH_NOTE_EDITOR_EVENT, flushForNote)
    return () => window.removeEventListener(FLUSH_NOTE_EDITOR_EVENT, flushForNote)
  }, [noteId])

  useEffect(() => {
    if (latestNoteId.current !== noteId) {
      flushPendingChange()
      latestNoteId.current = noteId
      latestMarkdownProp.current = markdown
      draftRef.current = markdown
      setDraft(markdown)
      emittedMarkdown.current.clear()
      return
    }
    if (latestMarkdownProp.current === markdown) return
    latestMarkdownProp.current = markdown
    if (emittedMarkdown.current.delete(markdown)) return
    if (changeTimer.current !== null) window.clearTimeout(changeTimer.current)
    changeTimer.current = null
    pendingChange.current = null
    emittedMarkdown.current.clear()
    draftRef.current = markdown
    setDraft(markdown)
  }, [noteId, markdown])

  useEffect(() => () => { flushPendingChange() }, [])

  useEffect(() => {
    const appShell = textareaRef.current?.closest('.app-shell')
    appShell?.classList.toggle('note-focus-mode', focusMode)
    return () => { appShell?.classList.remove('note-focus-mode') }
  }, [focusMode, noteId])

  useEffect(() => {
    const insertWikiLink = (event: Event) => {
      const detail = (event as CustomEvent<WikiLinkInsertDetail>).detail
      if (detail?.noteId !== noteId || !detail.target) return
      const input = textareaRef.current
      if (!input) return
      const { from, to } = contextRange.current
      const selected = input.value.slice(from, to)
      const wikiLink = selected ? `[[${detail.target}|${selected}]]` : `[[${detail.target}]]`
      const next = input.value.slice(0, from) + wikiLink + input.value.slice(to)
      const selectedStart = from + (selected ? detail.target.length + 3 : wikiLink.length)
      updateDraft(next, true)
      onSelectionChangeRef.current(selected ? next.slice(selectedStart, selectedStart + selected.length) : '')
      setContextMenu(null)
      requestAnimationFrame(() => {
        input.focus()
        input.setSelectionRange(selected ? selectedStart : from + wikiLink.length, selected ? selectedStart + selected.length : from + wikiLink.length)
      })
    }
    window.addEventListener(WIKI_LINK_INSERT_EVENT, insertWikiLink)
    return () => window.removeEventListener(WIKI_LINK_INSERT_EVENT, insertWikiLink)
  }, [noteId])

  useEffect(() => {
    const insertEmbed = (event: Event) => {
      const detail = (event as CustomEvent<WikiEmbedInsertDetail>).detail
      const input = textareaRef.current
      if (detail?.noteId !== noteId || !input) return
      const { from, to } = contextRange.current
      const line = selectedLineRange(input.value, from, to)
      const insertion = line.end
      const macro = `![[${detail.target}]]`
      const before = input.value.slice(0, insertion)
      const after = input.value.slice(insertion)
      const separator = before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n'
      const next = `${before}${separator}${macro}${after.startsWith('\n') ? '' : '\n'}${after}`
      const cursor = insertion + separator.length + macro.length
      updateDraft(next, true)
      requestAnimationFrame(() => { input.focus(); input.setSelectionRange(cursor, cursor) })
    }
    window.addEventListener(WIKI_EMBED_INSERT_EVENT, insertEmbed)
    return () => window.removeEventListener(WIKI_EMBED_INSERT_EVENT, insertEmbed)
  }, [noteId])

  useEffect(() => {
    const replaceSelection = (event: Event) => {
      const detail = (event as CustomEvent<AiReplaceSelectionDetail>).detail
      if (detail?.noteId !== noteId) return
      const input = textareaRef.current
      if (!input) return
      const { from, to } = contextRange.current
      const next = input.value.slice(0, from) + detail.replacement + input.value.slice(to)
      updateDraft(next, true)
      onSelectionChangeRef.current(detail.replacement)
      requestAnimationFrame(() => { input.focus(); input.setSelectionRange(from, from + detail.replacement.length) })
    }
    window.addEventListener(AI_REPLACE_SELECTION_EVENT, replaceSelection)
    return () => window.removeEventListener(AI_REPLACE_SELECTION_EVENT, replaceSelection)
  }, [noteId])

  function showContextMenu(event: ReactMouseEvent<HTMLTextAreaElement>) {
    event.preventDefault()
    const input = event.currentTarget
    contextRange.current = { from: input.selectionStart, to: input.selectionEnd }
    setContextMenu({
      left: Math.max(8, Math.min(event.clientX, window.innerWidth - 222)),
      top: Math.max(8, Math.min(event.clientY, window.innerHeight - 160)),
      opensLeft: event.clientX > window.innerWidth - 486,
      opensUp: event.clientY > window.innerHeight - 320,
    })
  }

  function applyAction(action: MarkdownMenuAction) {
    const currentMarkdown = draftRef.current
    const { from, to } = contextRange.current
    const start = Math.max(0, Math.min(from, currentMarkdown.length))
    const end = Math.max(start, Math.min(to, currentMarkdown.length))
    const selected = currentMarkdown.slice(start, end)
    setContextMenu(null)

    const commit = (next: string, selectionStart: number, selectionEnd: number) => {
      updateDraft(next, true)
      onSelectionChangeRef.current(next.slice(selectionStart, selectionEnd))
      requestAnimationFrame(() => {
        const input = textareaRef.current
        input?.focus()
        input?.setSelectionRange(selectionStart, selectionEnd)
      })
    }
    const replace = (replacement: string, selectionOffset = replacement.length, selectedLength = 0) => {
      const next = currentMarkdown.slice(0, start) + replacement + currentMarkdown.slice(end)
      const selectionStart = start + selectionOffset
      commit(next, selectionStart, selectionStart + selectedLength)
    }
    const wrap = (before: string, after: string, placeholder = 'tekst') => {
      const value = selected || placeholder
      replace(`${before}${value}${after}`, before.length, value.length)
    }

    switch (action) {
      case 'bold': wrap('**', '**'); break
      case 'italic': wrap('*', '*'); break
      case 'strike': wrap('~~', '~~'); break
      case 'underline': wrap('<u>', '</u>'); break
      case 'highlight': wrap('<mark data-no-tie-color="#fff176">', '</mark>'); break
      case 'code': wrap('`', '`', 'kod'); break
      case 'inline-math': wrap('$', '$', 'x'); break
      case 'comment': {
        if (!selected) { window.alert('Zaznacz tekst, do którego ma być przypięty komentarz.'); break }
        const text = window.prompt('Treść komentarza do zaznaczenia:')?.trim()
        if (!text) break
        const id = encodeURIComponent(crypto.randomUUID())
        const comment = encodeURIComponent(text)
        const openingTag = `<span data-no-tie-comment="true" data-no-tie-comment-id="${id}" data-no-tie-comment-text="${comment}" data-no-tie-comment-resolved="false">`
        replace(`${openingTag}${selected}</span>`, openingTag.length, selected.length)
        break
      }
      case 'clear-format': {
        const line = selectedLineRange(currentMarkdown, start, end)
        const target = selected || currentMarkdown.slice(line.start, line.end)
        const cleaned = stripInlineFormatting(target)
        if (selected) replace(cleaned, 0, cleaned.length)
        else {
          const next = currentMarkdown.slice(0, line.start) + cleaned + currentMarkdown.slice(line.end)
          commit(next, line.start, line.start + cleaned.length)
        }
        break
      }
      case 'bullet-list':
      case 'ordered-list':
      case 'task-list':
      case 'heading-1':
      case 'heading-2':
      case 'heading-3':
      case 'paragraph':
      case 'blockquote': {
        const line = selectedLineRange(currentMarkdown, start, end)
        const target = currentMarkdown.slice(line.start, line.end)
        const headingLevel = action === 'heading-1' ? 1 : action === 'heading-2' ? 2 : action === 'heading-3' ? 3 : 0
        const prefix = action === 'bullet-list' ? '- '
          : action === 'ordered-list' ? '1. '
            : action === 'task-list' ? '- [ ] '
              : headingLevel ? `${'#'.repeat(headingLevel)} `
                : action === 'blockquote' ? '> ' : ''
        const converted = target.split('\n').map(value => {
          const text = stripParagraphMarkers(value)
          return text ? `${prefix}${text}` : ''
        }).join('\n')
        const next = currentMarkdown.slice(0, line.start) + converted + currentMarkdown.slice(line.end)
        commit(next, line.start, line.start + converted.length)
        break
      }
      case 'footnote': {
        const labels = new Set([...currentMarkdown.matchAll(/\[\^([^\]]+)\]/g)].map(match => match[1] ?? ''))
        let number = 1
        while (labels.has(String(number))) number++
        const reference = `${selected}[^${number}]`
        const base = currentMarkdown.slice(0, start) + reference + currentMarkdown.slice(end)
        const definition = `\n\n[^${number}]: Treść przypisu\n`
        const separator = base.endsWith('\n\n') ? '' : base.endsWith('\n') ? '\n' : '\n\n'
        commit(base + separator + definition.slice(2), start + selected.length, 0)
        break
      }
      case 'table': {
        const firstHeader = selected.trim().replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ') || 'Kolumna 1'
        replace(`\n\n| ${firstHeader} | Kolumna 2 |\n| --- | --- |\n|  |  |\n\n`)
        break
      }
      case 'callout': {
        const lines = (selected || 'Wyróżniony tekst').split('\n').map(line => `> ${line}`).join('\n')
        replace(`\n\n> **Wyróżnienie**\n>\n${lines}\n\n`)
        break
      }
      case 'horizontal-rule': replace('\n\n---\n\n'); break
      case 'code-block': replace(`\n\n\`\`\`\n${selected}\n\`\`\`\n\n`); break
      case 'math-block': replace(`\n\n$$\n${selected || 'x'}\n$$\n\n`); break
    }
  }

  const appearanceStyle = {
    '--note-text-size': `${noteAppearance.fontSize}px`,
    '--note-line-height': `${noteAppearance.lineHeight}`,
    '--note-list-indent': `${noteAppearance.listIndent}px`,
    '--note-paragraph-spacing': `${noteAppearance.paragraphSpacing}px`,
  } as CSSProperties

  return <div className="markdown-source-editor-wrap" style={appearanceStyle}>
    <div className="markdown-source-toolbar"><span>Markdown źródłowy</span><label><input type="checkbox" checked={spellChecking} onChange={event => {
      const spelling = event.target.checked
      setSpellChecking(spelling)
      try {
        const current = JSON.parse(localStorage.getItem('no-tie-editor-validation') || '{}')
        localStorage.setItem('no-tie-editor-validation', JSON.stringify({ ...current, spelling }))
      } catch { /* Keep the browser preference for this session. */ }
    }} />Sprawdzaj pisownię</label><button type="button" className={focusMode ? 'active' : ''} onClick={() => setFocusMode(value => !value)}>{focusMode ? 'Wyjdź ze skupienia' : 'Tryb skupienia'}</button></div>
    <textarea
      ref={textareaRef}
      className="markdown-source-editor"
      aria-label="Surowy tekst Markdown"
      spellCheck={spellChecking}
      value={draft}
      style={{ fontSize: `${noteAppearance.fontSize}px`, lineHeight: noteAppearance.lineHeight, tabSize: Math.max(2, Math.round(noteAppearance.listIndent / 8)) }}
      onKeyDown={event => {
        if (event.key !== 'Tab' || event.ctrlKey || event.metaKey || event.altKey) return
        event.preventDefault()
        const input = event.currentTarget
        const value = input.value
        const active = input.selectionDirection === 'backward' ? input.selectionStart : input.selectionEnd
        const lineStart = value.lastIndexOf('\n', Math.max(-1, active - 1)) + 1
        let next: string
        let cursor: number
        if (event.shiftKey) {
          const indentation = /^(?:\t| {1,2})/.exec(value.slice(lineStart))?.[0]
          if (!indentation) return
          const remainingLine = value.slice(lineStart + indentation.length).split('\n', 1)[0]
          const removedLastListIndent = !/^[\t ]/.test(remainingLine) && /^(?:[-+*]|\d+[.)])\s/.test(remainingLine)
          next = `${value.slice(0, lineStart)}${value.slice(lineStart + indentation.length)}`
          cursor = removedLastListIndent ? lineStart : active >= lineStart + indentation.length ? active - indentation.length : lineStart
        } else {
          next = `${value.slice(0, lineStart)}\t${value.slice(lineStart)}`
          cursor = active >= lineStart ? active + 1 : lineStart + 1
        }
        updateDraft(next)
        selectionRange.current = { from: cursor, to: cursor }
        onSelectionChangeRef.current('')
        requestAnimationFrame(() => {
          if (textareaRef.current === input) input.setSelectionRange(cursor, cursor)
        })
      }}
      onBlur={flushPendingChange}
      onContextMenu={showContextMenu}
      onSelect={event => {
        const input = event.currentTarget
        selectionRange.current = { from: input.selectionStart, to: input.selectionEnd }
        onSelectionChangeRef.current(input.value.slice(input.selectionStart, input.selectionEnd))
      }}
      onChange={event => {
        const input = event.currentTarget
        selectionRange.current = { from: input.selectionStart, to: input.selectionEnd }
        updateDraft(input.value)
        onSelectionChangeRef.current(input.value.slice(input.selectionStart, input.selectionEnd))
      }}
    />
    {contextMenu && <MarkdownContextMenu {...contextMenu} noteActions={noteActions} onNoteAction={action => { setContextMenu(null); onNoteAction(action) }} onAction={applyAction} onDismiss={() => setContextMenu(null)} />}
  </div>
}
