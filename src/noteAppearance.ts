import { useEffect, useRef, useState } from 'react'

export type NoteAppearanceSettings = {
  fontSize: number
  lineHeight: number
  listIndent: number
  paragraphSpacing: number
}

export type NoteAppearancePatch = Partial<NoteAppearanceSettings>

export const DEFAULT_NOTE_APPEARANCE: NoteAppearanceSettings = {
  fontSize: 14,
  lineHeight: 1.75,
  listIndent: 22,
  paragraphSpacing: 14,
}

const STORAGE_KEY = 'no-tie-note-appearance'
const CHANGE_EVENT = 'no-tie-note-appearance-change'

export function normalizeNoteAppearance(value: unknown): NoteAppearanceSettings {
  const candidate = value && typeof value === 'object' ? value as Partial<NoteAppearanceSettings> : {}
  const numberOr = (entry: unknown, fallback: number) => Number.isFinite(Number(entry)) ? Number(entry) : fallback
  return {
    fontSize: Math.min(24, Math.max(12, numberOr(candidate.fontSize, DEFAULT_NOTE_APPEARANCE.fontSize))),
    lineHeight: Math.min(2.2, Math.max(1.2, numberOr(candidate.lineHeight, DEFAULT_NOTE_APPEARANCE.lineHeight))),
    listIndent: Math.min(52, Math.max(14, numberOr(candidate.listIndent, DEFAULT_NOTE_APPEARANCE.listIndent))),
    paragraphSpacing: Math.min(32, Math.max(0, numberOr(candidate.paragraphSpacing, DEFAULT_NOTE_APPEARANCE.paragraphSpacing))),
  }
}

function parseNoteAppearance(value: string | null): NoteAppearanceSettings {
  if (!value) return DEFAULT_NOTE_APPEARANCE
  try { return normalizeNoteAppearance(JSON.parse(value)) }
  catch { return DEFAULT_NOTE_APPEARANCE }
}

function readNoteAppearance(): NoteAppearanceSettings {
  try { return parseNoteAppearance(localStorage.getItem(STORAGE_KEY)) }
  catch { return DEFAULT_NOTE_APPEARANCE }
}

export function useNoteAppearance(): [NoteAppearanceSettings, (patch: NoteAppearancePatch) => void] {
  const [settings, setSettings] = useState(readNoteAppearance)
  const current = useRef(settings)

  useEffect(() => {
    const apply = (nextValue: unknown) => {
      const next = normalizeNoteAppearance(nextValue)
      current.current = next
      setSettings(next)
    }
    const onChange = (event: Event) => apply((event as CustomEvent<NoteAppearanceSettings>).detail)
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY) apply(parseNoteAppearance(event.newValue))
    }
    window.addEventListener(CHANGE_EVENT, onChange)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(CHANGE_EVENT, onChange)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  const update = (patch: NoteAppearancePatch) => {
    const next = normalizeNoteAppearance({ ...current.current, ...patch })
    current.current = next
    setSettings(next)
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)) } catch { /* Keep the setting for this session. */ }
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: next }))
  }

  return [settings, update]
}
