import { invoke, isTauri } from '@tauri-apps/api/core'
import { documentDir, join, sep } from '@tauri-apps/api/path'
import { exists, mkdir, readDir, readFile, readTextFile, remove, rename, stat, writeFile, writeTextFile } from '@tauri-apps/plugin-fs'
import { markdownToNote, noteToMarkdown, sanitizeSvg } from './content'
import { fileFingerprint } from './fileFingerprint'
import { DEFAULT_AI_PREFERENCES, isFlashcardStudyMode, type AiPreferences, type Flashcard, type FlashcardTrashEntry, type Note, type NoteAsset, type NoteAttachment, type NoteAttachmentHistory, type NoteAttachmentReference, type NoteCollection, type NoteTemplate, type NoteVersion, type OrganizationSettings, type ReviewSession, type ReviewSessionStatus, type SavedSearch, type SavedWorkspaceLayout, type TrashEntry } from './types'

const DATABASE = 'no-tie-notes'
const DATABASE_VERSION = 5
const NATIVE_NOTES_FOLDER = 'Notatki'
const FOLDER_COLORS_FILE = '.no-tie-folder-colors.json'
const REVIEW_SESSIONS_FILE = '.no-tie-review-sessions.json'
const NOTE_VERSIONS_FILE = '.no-tie-versions.json'
const SAVED_SEARCHES_FILE = '.no-tie-saved-searches.json'
const NOTE_TEMPLATES_FILE = '.no-tie-templates.json'
const NOTE_ATTACHMENT_HISTORY_FILE = '.no-tie-attachment-history.json'
const NOTE_ATTACHMENT_TRANSCRIPTS_FILE = '.no-tie-attachment-transcripts.json'
const NOTE_ATTACHMENT_METADATA_FILE = '.no-tie-attachment-metadata.json'
const NOTE_HEADER_INDEX_FILE = '.no-tie-note-index.json'
const ORGANIZATION_SETTINGS_FILE = '.no-tie-organization-settings.json'
const ADVANCED_DATA_FILE = '.no-tie-advanced.json'
const AUTO_BACKUP_FOLDER = '_kopie-zapasowe'
const MAX_NOTE_VERSIONS = 80

let databasePromise: Promise<IDBDatabase> | undefined
let nativeNotesRoot: Promise<string> | undefined
const nativeNoteDirectories = new Map<string, string>()
const nativeAssetDirectories = new Set<string>()
let nativeNoteIndexLoaded = false
let nativeNotesScanPromise: Promise<Note[]> | undefined
let nativeFolderMarkers: string[] = []
const noteVersionQueues = new Map<string, Promise<void>>()
const attachmentTranscriptQueues = new Map<string, Promise<void>>()
const nativeNoteFilePaths = new Map<string, string>()

function noteHeader(note: Note): Note {
  return { ...note, content: '', contentLoaded: false }
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, map: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const run = async () => {
    while (true) {
      const index = nextIndex++
      if (index >= items.length) return
      results[index] = await map(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(items.length, Math.max(1, concurrency)) }, run))
  return results
}

export const usesNativeFiles = isTauri()
const isAndroidApp = usesNativeFiles && typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)
export const storageLocationLabel = !usesNativeFiles ? 'Ta przeglądarka' : isAndroidApp ? 'Dokumenty aplikacji' : 'Dokumenty/No-Tie'

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, DATABASE_VERSION)
    request.onupgradeneeded = () => {
      const database = request.result
      if (!database.objectStoreNames.contains('notes')) {
        database.createObjectStore('notes', { keyPath: 'id' })
      }
      if (!database.objectStoreNames.contains('noteHeaders')) {
        const headers = database.createObjectStore('noteHeaders', { keyPath: 'id' })
        const cursor = request.transaction?.objectStore('notes').openCursor()
        if (cursor) cursor.onsuccess = () => {
          const item = cursor.result
          if (!item) return
          const note = item.value as Note
          headers.put(noteHeader(note))
          item.continue()
        }
      }
      if (!database.objectStoreNames.contains('assets')) {
        const assets = database.createObjectStore('assets', { keyPath: 'id' })
        assets.createIndex('noteId', 'noteId', { unique: false })
      }
      if (!database.objectStoreNames.contains('settings')) database.createObjectStore('settings')
      if (!database.objectStoreNames.contains('attachments')) {
        const attachments = database.createObjectStore('attachments', { keyPath: 'id' })
        attachments.createIndex('noteId', 'noteId', { unique: false })
      }
      if (!database.objectStoreNames.contains('noteVersions')) {
        const versions = database.createObjectStore('noteVersions', { keyPath: 'id' })
        versions.createIndex('noteId', 'noteId', { unique: false })
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })

  return databasePromise
}

async function withStore<T>(
  storeName: 'notes' | 'noteHeaders' | 'assets' | 'settings' | 'noteVersions' | 'attachments',
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, mode)
    const request = action(transaction.objectStore(storeName))
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    transaction.onabort = () => reject(transaction.error)
  })
}

function safeFilePart(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'notatka'
}

function safeAssetFileName(value: string): string {
  const base = value.split(/[\\/]/).at(-1)?.trim() ?? ''
  const safe = Array.from(base, character => {
    const code = character.charCodeAt(0)
    return /[<>:"|?*]/.test(character) || code < 32 ? '-' : character
  }).join('').replace(/^\.+/, '').replace(/[. ]+$/g, '')
  if (!safe) return 'schemat.svg'
  return safe.toLowerCase().endsWith('.svg') ? safe : `${safe}.svg`
}

function safeAttachmentFileName(value: string): string {
  const base = value.split(/[\\/]/).at(-1)?.trim() ?? ''
  const safe = Array.from(base, character => {
    const code = character.charCodeAt(0)
    return /[<>:"|?*]/.test(character) || code < 32 ? '-' : character
  }).join('').replace(/^\.+/, '').replace(/[. ]+$/g, '')
  return safe || 'zalacznik.bin'
}

async function getNativeNotesRoot(): Promise<string> {
  if (!nativeNotesRoot) {
    nativeNotesRoot = (async () => {
      const root = await join(await documentDir(), 'No-Tie', NATIVE_NOTES_FOLDER)
      await mkdir(root, { recursive: true })
      return root
    })()
  }
  return nativeNotesRoot
}

function joinNativePath(base: string, ...segments: string[]): string {
  const separator = sep()
  return segments.reduce((path, segment) => `${path.replace(/[\\/]+$/g, '')}${separator}${segment}`, base)
}

async function folderDirectory(folder: string): Promise<string> {
  const segments = folder.split('/').map(part => part.trim()).filter(Boolean).map(safeFilePart)
  return join(await getNativeNotesRoot(), ...segments)
}

async function noteDirectory(note: Note): Promise<string> {
  return join(await folderDirectory(note.folder), `${safeFilePart(note.title)}-${safeFilePart(note.id)}`)
}

async function removeEmptyParents(directory: string): Promise<void> {
  const root = await getNativeNotesRoot()
  const separator = Math.max(directory.lastIndexOf('/'), directory.lastIndexOf('\\'))
  let current = separator > 0 ? directory.slice(0, separator) : ''
  while (current && current !== root && current.startsWith(root)) {
    if (!await exists(current) || (await readDir(current)).length) break
    await remove(current)
    const parentSeparator = Math.max(current.lastIndexOf('/'), current.lastIndexOf('\\'))
    current = parentSeparator > 0 ? current.slice(0, parentSeparator) : ''
  }
}

const FOLDER_MARKER = '.no-tie-folder'

export async function getFolders(): Promise<string[]> {
  if (!usesNativeFiles) return (await withStore<string[] | undefined>('settings', 'readonly', store => store.get('folders'))) ?? []
  await ensureNativeNoteIndex()
  return [...nativeFolderMarkers]
}

export async function saveFolders(folders: string[]): Promise<void> {
  const normalized = [...new Set(folders.map(folder => folder.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean))]
  if (!usesNativeFiles) {
    await withStore<IDBValidKey>('settings', 'readwrite', store => store.put(normalized, 'folders'))
    return
  }
  await ensureNativeNoteIndex()
  const current = nativeFolderMarkers
  const currentSet = new Set(current)
  const normalizedSet = new Set(normalized)
  if (currentSet.size === normalizedSet.size && [...currentSet].every(folder => normalizedSet.has(folder))) {
    nativeFolderMarkers = normalized
    return
  }
  for (const folder of current) {
    if (!normalizedSet.has(folder)) {
      const marker = await join(await folderDirectory(folder), FOLDER_MARKER)
      if (await exists(marker)) await remove(marker)
    }
  }
  for (const folder of normalized) {
    if (currentSet.has(folder)) continue
    const directory = await folderDirectory(folder)
    await mkdir(directory, { recursive: true })
    await writeTextFile(await join(directory, FOLDER_MARKER), folder)
  }
  nativeFolderMarkers = normalized
}

function normalizeFolderColors(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).flatMap(([folder, color]) => {
    const path = folder.trim().replace(/^\/+|\/+$/g, '')
    return path && typeof color === 'string' && /^#[\da-f]{6}$/i.test(color) ? [[path, color]] : []
  }))
}

export async function getFolderColors(): Promise<Record<string, string>> {
  if (!usesNativeFiles) {
    const stored = await withStore<unknown>('settings', 'readonly', store => store.get('folderColors'))
    return normalizeFolderColors(stored)
  }
  const path = await join(await getNativeNotesRoot(), FOLDER_COLORS_FILE)
  if (!await exists(path)) return {}
  try {
    return normalizeFolderColors(JSON.parse(await readTextFile(path)))
  } catch {
    return {}
  }
}

export async function saveFolderColors(colors: Record<string, string>): Promise<void> {
  const normalized = normalizeFolderColors(colors)
  if (!usesNativeFiles) {
    await withStore<IDBValidKey>('settings', 'readwrite', store => store.put(normalized, 'folderColors'))
    return
  }
  const root = await getNativeNotesRoot()
  await writeTextFile(await join(root, FOLDER_COLORS_FILE), JSON.stringify(normalized, null, 2))
}

function normalizeReviewSessions(value: unknown): ReviewSession[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry): ReviewSession[] => {
    if (!entry || typeof entry !== 'object') return []
    const session = entry as Partial<ReviewSession>
    if (typeof session.id !== 'string' || !Array.isArray(session.noteIds)) return []
    const noteIds = [...new Set(session.noteIds.filter((id): id is string => typeof id === 'string'))]
    const noteTimes = session.noteTimesMs && typeof session.noteTimesMs === 'object' && !Array.isArray(session.noteTimesMs)
      ? Object.fromEntries(Object.entries(session.noteTimesMs as Record<string, unknown>)
        .filter(([id, milliseconds]) => noteIds.includes(id) && typeof milliseconds === 'number' && Number.isFinite(milliseconds) && milliseconds >= 0))
      : {}
    const status: ReviewSessionStatus = ['ready', 'running', 'paused', 'completed'].includes(session.status ?? '')
      ? session.status as ReviewSessionStatus
      : 'ready'
    return [{
      id: session.id,
      title: typeof session.title === 'string' ? session.title : 'Powtórka',
      noteIds,
      createdAt: typeof session.createdAt === 'number' ? session.createdAt : Date.now(),
      updatedAt: typeof session.updatedAt === 'number' ? session.updatedAt : Date.now(),
      totalTimeMs: typeof session.totalTimeMs === 'number' && Number.isFinite(session.totalTimeMs) ? Math.max(0, session.totalTimeMs) : 0,
      noteTimesMs: noteTimes as Record<string, number>,
      activeNoteId: typeof session.activeNoteId === 'string' && noteIds.includes(session.activeNoteId) ? session.activeNoteId : noteIds[0] ?? null,
      status: status === 'running' ? 'paused' : status,
    }]
  })
}

export async function getReviewSessions(): Promise<ReviewSession[]> {
  if (!usesNativeFiles) {
    const stored = await withStore<unknown>('settings', 'readonly', store => store.get('reviewSessions'))
    return normalizeReviewSessions(stored)
  }
  const path = await join(await getNativeNotesRoot(), REVIEW_SESSIONS_FILE)
  if (!await exists(path)) return []
  try {
    return normalizeReviewSessions(JSON.parse(await readTextFile(path)))
  } catch {
    return []
  }
}

export async function saveReviewSessions(sessions: ReviewSession[]): Promise<void> {
  const saved = sessions.map(session => ({
    ...session,
    status: session.status === 'running' ? 'paused' as const : session.status,
    runningSince: undefined,
  }))
  if (!usesNativeFiles) {
    await withStore<IDBValidKey>('settings', 'readwrite', store => store.put(saved, 'reviewSessions'))
    return
  }
  const root = await getNativeNotesRoot()
  await writeTextFile(await join(root, REVIEW_SESSIONS_FILE), JSON.stringify(saved, null, 2))
}

function normalizeSavedSearches(value: unknown): SavedSearch[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): SavedSearch[] => {
    if (!item || typeof item !== 'object') return []
    const entry = item as Partial<SavedSearch>
    if (typeof entry.id !== 'string' || typeof entry.name !== 'string') return []
    return [{ id: entry.id, name: entry.name, query: typeof entry.query === 'string' ? entry.query : '', tag: typeof entry.tag === 'string' ? entry.tag : '', folder: typeof entry.folder === 'string' ? entry.folder : '' }]
  })
}

export async function getSavedSearches(): Promise<SavedSearch[]> {
  if (!usesNativeFiles) return normalizeSavedSearches(await withStore<unknown>('settings', 'readonly', store => store.get('savedSearches')))
  const path = await join(await getNativeNotesRoot(), SAVED_SEARCHES_FILE)
  if (!await exists(path)) return []
  try { return normalizeSavedSearches(JSON.parse(await readTextFile(path))) } catch { return [] }
}

export async function saveSavedSearches(searches: SavedSearch[]): Promise<void> {
  const normalized = normalizeSavedSearches(searches)
  if (!usesNativeFiles) return withStore<IDBValidKey>('settings', 'readwrite', store => store.put(normalized, 'savedSearches')).then(() => {})
  await writeTextFile(await join(await getNativeNotesRoot(), SAVED_SEARCHES_FILE), JSON.stringify(normalized, null, 2))
}

function normalizeNoteTemplates(value: unknown): NoteTemplate[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): NoteTemplate[] => {
    if (!item || typeof item !== 'object') return []
    const entry = item as Partial<NoteTemplate>
    if (typeof entry.id !== 'string' || typeof entry.title !== 'string' || typeof entry.content !== 'string') return []
    return [{ id: entry.id, title: entry.title, content: entry.content, tags: Array.isArray(entry.tags) ? entry.tags.filter((tag): tag is string => typeof tag === 'string') : [] }]
  })
}

export async function getNoteTemplates(): Promise<NoteTemplate[]> {
  if (!usesNativeFiles) return normalizeNoteTemplates(await withStore<unknown>('settings', 'readonly', store => store.get('noteTemplates')))
  const path = await join(await getNativeNotesRoot(), NOTE_TEMPLATES_FILE)
  if (!await exists(path)) return []
  try { return normalizeNoteTemplates(JSON.parse(await readTextFile(path))) } catch { return [] }
}

export async function saveNoteTemplates(templates: NoteTemplate[]): Promise<void> {
  const normalized = normalizeNoteTemplates(templates)
  if (!usesNativeFiles) return withStore<IDBValidKey>('settings', 'readwrite', store => store.put(normalized, 'noteTemplates')).then(() => {})
  await writeTextFile(await join(await getNativeNotesRoot(), NOTE_TEMPLATES_FILE), JSON.stringify(normalized, null, 2))
}

const emptyOrganizationSettings = (): OrganizationSettings => ({ noteOrder: [], folderOrder: [], folderTemplateDefaults: {}, workspaces: [], collections: [], aiPreferences: DEFAULT_AI_PREFERENCES })

function normalizeOrganizationSettings(value: unknown): OrganizationSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyOrganizationSettings()
  const source = value as Partial<OrganizationSettings>
  const folderTemplateDefaults = source.folderTemplateDefaults && typeof source.folderTemplateDefaults === 'object' && !Array.isArray(source.folderTemplateDefaults)
    ? Object.fromEntries(Object.entries(source.folderTemplateDefaults).filter(([folder, templateId]) => folder.trim() && typeof templateId === 'string')) as Record<string, string>
    : {}
  const workspaces: SavedWorkspaceLayout[] = Array.isArray(source.workspaces) ? source.workspaces.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const layout = item as Partial<SavedWorkspaceLayout>
    if (typeof layout.id !== 'string' || typeof layout.name !== 'string') return []
    return [{
      id: layout.id,
      name: layout.name,
      selectedNoteId: typeof layout.selectedNoteId === 'string' ? layout.selectedNoteId : '',
      activeFilter: typeof layout.activeFilter === 'string' ? layout.activeFilter : 'all',
      activeReviewSessionId: typeof layout.activeReviewSessionId === 'string' ? layout.activeReviewSessionId : '',
      allNotesPreset: layout.allNotesPreset === 'favorites' || layout.allNotesPreset === 'recent' ? layout.allNotesPreset : 'all',
      allNotesFolderPreset: typeof layout.allNotesFolderPreset === 'string' ? layout.allNotesFolderPreset : '',
      noteGridEnabled: layout.noteGridEnabled === true,
      noteGridIds: Array.isArray(layout.noteGridIds) ? [...new Set(layout.noteGridIds.filter((id): id is string => typeof id === 'string'))].slice(0, 4) : [],
      editorMode: layout.editorMode === 'source' ? 'source' : 'rendered',
      showMainSidebar: layout.showMainSidebar !== false,
      showFoldersPanel: layout.showFoldersPanel !== false,
      showChat: layout.showChat === true,
      showSharedCommentsPanel: layout.showSharedCommentsPanel === true,
      createdAt: typeof layout.createdAt === 'number' && Number.isFinite(layout.createdAt) ? layout.createdAt : Date.now(),
    }]
  }) : []
  const collections: NoteCollection[] = Array.isArray(source.collections) ? source.collections.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const collection = item as Partial<NoteCollection>
    if (typeof collection.id !== 'string' || typeof collection.name !== 'string') return []
    return [{ id: collection.id, name: collection.name.trim(), noteIds: Array.isArray(collection.noteIds) ? [...new Set(collection.noteIds.filter((id): id is string => typeof id === 'string'))] : [] }]
  }).filter(collection => collection.name) : []
  const rawAi = source.aiPreferences && typeof source.aiPreferences === 'object' && !Array.isArray(source.aiPreferences) ? source.aiPreferences as Partial<AiPreferences> : {}
  const aiPreferences: AiPreferences = {
    promptProfiles: Array.isArray(rawAi.promptProfiles) ? rawAi.promptProfiles.flatMap(profile => {
      if (!profile || typeof profile !== 'object') return []
      const item = profile as AiPreferences['promptProfiles'][number]
      if (typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.prompt !== 'string' || !['chat', 'summary', 'tasks', 'flashcards', 'quiz', 'selection-edit', 'metadata', 'flashcard-assist', 'ocr'].includes(item.task)) return []
      return [{ id: item.id, task: item.task, name: item.name.slice(0, 80), prompt: item.prompt.slice(0, 8_000) }]
    }) : [],
    outputTemplates: Array.isArray(rawAi.outputTemplates) ? rawAi.outputTemplates.flatMap(template => {
      if (!template || typeof template !== 'object') return []
      const item = template as AiPreferences['outputTemplates'][number]
      if (typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.instruction !== 'string' || !['markdown', 'bullets', 'json', 'table'].includes(item.format)) return []
      return [{ id: item.id, name: item.name.slice(0, 80), format: item.format, instruction: item.instruction.slice(0, 8_000) }]
    }) : DEFAULT_AI_PREFERENCES.outputTemplates,
    folderAccessRestricted: rawAi.folderAccessRestricted === true,
    allowedFolders: Array.isArray(rawAi.allowedFolders) ? [...new Set(rawAi.allowedFolders.filter((folder): folder is string => typeof folder === 'string'))] : [],
    fallbackModel: typeof rawAi.fallbackModel === 'string' ? rawAi.fallbackModel.slice(0, 160) : '',
    ratings: Array.isArray(rawAi.ratings) ? rawAi.ratings.flatMap(rating => {
      if (!rating || typeof rating !== 'object') return []
      const item = rating as AiPreferences['ratings'][number]
      if (!['chat', 'summary', 'tasks', 'flashcards', 'quiz', 'selection-edit', 'metadata', 'flashcard-assist', 'ocr'].includes(item.task) || (item.rating !== 1 && item.rating !== -1) || typeof item.createdAt !== 'number') return []
      return [{ task: item.task, rating: item.rating, comment: typeof item.comment === 'string' ? item.comment.slice(0, 1_000) : '', createdAt: item.createdAt }]
    }).slice(-100) : [],
    lastDiagnostic: rawAi.lastDiagnostic && typeof rawAi.lastDiagnostic === 'object' ? rawAi.lastDiagnostic : undefined,
  }
  return {
    noteOrder: Array.isArray(source.noteOrder) ? [...new Set(source.noteOrder.filter((id): id is string => typeof id === 'string'))] : [],
    folderOrder: Array.isArray(source.folderOrder) ? [...new Set(source.folderOrder.filter((folder): folder is string => typeof folder === 'string'))] : [],
    folderTemplateDefaults,
    workspaces,
    collections,
    aiPreferences,
  }
}

export async function getOrganizationSettings(): Promise<OrganizationSettings> {
  if (!usesNativeFiles) return normalizeOrganizationSettings(await withStore<unknown>('settings', 'readonly', store => store.get('organizationSettings')))
  const path = await join(await getNativeNotesRoot(), ORGANIZATION_SETTINGS_FILE)
  if (!await exists(path)) return emptyOrganizationSettings()
  try { return normalizeOrganizationSettings(JSON.parse(await readTextFile(path))) } catch { return emptyOrganizationSettings() }
}

export async function saveOrganizationSettings(settings: OrganizationSettings): Promise<void> {
  const normalized = normalizeOrganizationSettings(settings)
  if (!usesNativeFiles) return withStore<IDBValidKey>('settings', 'readwrite', store => store.put(normalized, 'organizationSettings')).then(() => {})
  await writeTextFile(await join(await getNativeNotesRoot(), ORGANIZATION_SETTINGS_FILE), JSON.stringify(normalized, null, 2))
}

function normalizeTrashEntries(value: unknown): TrashEntry[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): TrashEntry[] => {
    if (!item || typeof item !== 'object') return []
    const entry = item as Partial<TrashEntry>
    const note = entry.note
    if (typeof entry.id !== 'string' || typeof entry.batchId !== 'string' || typeof entry.deletedAt !== 'number' || !note || typeof note.id !== 'string') return []
    return [{
      id: entry.id,
      batchId: entry.batchId,
      deletedAt: entry.deletedAt,
      note,
      assets: Array.isArray(entry.assets) ? entry.assets.filter(asset => asset && asset.noteId === note.id && typeof asset.svg === 'string') : [],
      attachments: Array.isArray(entry.attachments) ? entry.attachments.filter(attachment => attachment && attachment.noteId === note.id && typeof attachment.dataUrl === 'string') : [],
    }]
  }).sort((a, b) => b.deletedAt - a.deletedAt)
}

function normalizeFlashcards(value: unknown): Flashcard[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): Flashcard[] => {
    if (!item || typeof item !== 'object') return []
    const card = item as Partial<Flashcard>
    if (typeof card.id !== 'string' || typeof card.noteId !== 'string' || typeof card.question !== 'string' || typeof card.answer !== 'string') return []
    const imageOcclusion = card.imageOcclusion && typeof card.imageOcclusion.imageDataUrl === 'string' && Array.isArray(card.imageOcclusion.regions)
      ? { imageDataUrl: card.imageOcclusion.imageDataUrl, fileName: typeof card.imageOcclusion.fileName === 'string' ? card.imageOcclusion.fileName : 'obraz', regions: card.imageOcclusion.regions.flatMap(region => region && typeof region.id === 'string' && [region.x, region.y, region.width, region.height].every(value => typeof value === 'number' && Number.isFinite(value)) ? [{ id: region.id, x: Math.max(0, Math.min(1, region.x)), y: Math.max(0, Math.min(1, region.y)), width: Math.max(0, Math.min(1, region.width)), height: Math.max(0, Math.min(1, region.height)), label: typeof region.label === 'string' ? region.label : '' }] : []) }
      : undefined
    const validKinds = ['basic', 'cloze', 'image-occlusion', 'sequence', 'numeric', 'audio', 'video']
    const templateValues = ['definition', 'cause-effect', 'comparison', 'vocabulary', 'process', 'formula']
    const numericAnswer = card.numericAnswer && Number.isFinite(card.numericAnswer.value) && Number.isFinite(card.numericAnswer.tolerance)
      ? { value: card.numericAnswer.value, tolerance: Math.max(0, card.numericAnswer.tolerance), unit: typeof card.numericAnswer.unit === 'string' ? card.numericAnswer.unit.slice(0, 40) : '' }
      : undefined
    const mediaClip = card.mediaClip && typeof card.mediaClip.attachmentId === 'string' && Number.isFinite(card.mediaClip.startMs)
      ? { attachmentId: card.mediaClip.attachmentId, startMs: Math.max(0, card.mediaClip.startMs), endMs: Number.isFinite(card.mediaClip.endMs) ? Math.max(card.mediaClip.startMs, card.mediaClip.endMs!) : undefined }
      : undefined
    return [{
      id: card.id,
      noteId: card.noteId,
      question: card.question,
      answer: card.answer,
      kind: validKinds.includes(card.kind ?? '') ? card.kind : 'basic',
      studyMode: isFlashcardStudyMode(card.studyMode) ? card.studyMode : 'flip',
      trueFalseAnswer: typeof card.trueFalseAnswer === 'boolean' ? card.trueFalseAnswer : undefined,
      template: templateValues.includes(card.template ?? '') ? card.template : undefined,
      tags: Array.isArray(card.tags) ? card.tags.filter((tag): tag is string => typeof tag === 'string') : [],
      imageOcclusion,
      hints: Array.isArray(card.hints) ? card.hints.filter((hint): hint is string => typeof hint === 'string').slice(0, 10) : [],
      answerVariants: Array.isArray(card.answerVariants) ? card.answerVariants.filter((answer): answer is string => typeof answer === 'string').slice(0, 20) : [],
      sequenceItems: Array.isArray(card.sequenceItems) ? card.sequenceItems.filter((part): part is string => typeof part === 'string').slice(0, 40) : [],
      numericAnswer,
      mediaClip,
      aiDistractors: Array.isArray(card.aiDistractors) ? card.aiDistractors.filter((item): item is string => typeof item === 'string').slice(0, 12) : [],
      difficulty: card.difficulty === 'beginner' || card.difficulty === 'intermediate' || card.difficulty === 'advanced' ? card.difficulty : undefined,
      example: typeof card.example === 'string' ? card.example.slice(0, 10_000) : undefined,
      mnemonic: typeof card.mnemonic === 'string' ? card.mnemonic.slice(0, 10_000) : undefined,
      relatedCardIds: Array.isArray(card.relatedCardIds) ? [...new Set(card.relatedCardIds.filter((id): id is string => typeof id === 'string' && id !== card.id))].slice(0, 100) : [],
      glossaryTerms: Array.isArray(card.glossaryTerms) ? card.glossaryTerms.flatMap(item => item && typeof item.term === 'string' && typeof item.definition === 'string' ? [{ term: item.term.slice(0, 500), definition: item.definition.slice(0, 5000) }] : []).slice(0, 100) : [],
      suspended: card.suspended === true,
      dueAt: typeof card.dueAt === 'number' ? card.dueAt : Date.now(),
      intervalDays: typeof card.intervalDays === 'number' ? Math.max(0, card.intervalDays) : 0,
      ease: typeof card.ease === 'number' ? Math.max(1.3, card.ease) : 2.5,
      repetitions: typeof card.repetitions === 'number' ? Math.max(0, card.repetitions) : 0,
      lapses: typeof card.lapses === 'number' ? Math.max(0, card.lapses) : 0,
      lastReviewedAt: typeof card.lastReviewedAt === 'number' ? card.lastReviewedAt : undefined,
      reviewHistory: Array.isArray(card.reviewHistory) ? card.reviewHistory.flatMap(event => event && typeof event.at === 'number' && ['again', 'hard', 'good', 'easy'].includes(event.grade) ? [{ at: event.at, grade: event.grade as NonNullable<Flashcard['reviewHistory']>[number]['grade'], confidence: Number.isFinite(event.confidence) ? Math.max(1, Math.min(5, Math.round(event.confidence!))) : undefined, responseMs: Number.isFinite(event.responseMs) ? Math.max(0, event.responseMs!) : undefined }] : []).slice(-500) : [],
    }]
  })
}

function normalizeFlashcardTrash(value: unknown): FlashcardTrashEntry[] {
  if (!Array.isArray(value)) return []
  const cards = new Map(normalizeFlashcards(value.map((entry: unknown) => entry && typeof entry === 'object' ? (entry as Partial<FlashcardTrashEntry>).card : null)).map(card => [card.id, card]))
  return value.flatMap((entry: unknown): FlashcardTrashEntry[] => {
    if (!entry || typeof entry !== 'object') return []
    const item = entry as Partial<FlashcardTrashEntry>
    const card = item.card && typeof item.card.id === 'string' ? cards.get(item.card.id) : undefined
    return card && typeof item.id === 'string' && typeof item.deletedAt === 'number' ? [{ id: item.id, deletedAt: item.deletedAt, card }] : []
  }).sort((a, b) => b.deletedAt - a.deletedAt)
}

type AdvancedData = { trash: TrashEntry[]; flashcards: Flashcard[]; flashcardTrash: FlashcardTrashEntry[] }

async function getAdvancedData(): Promise<AdvancedData> {
  if (!usesNativeFiles) {
    const data = await withStore<unknown>('settings', 'readonly', store => store.get('advancedData'))
    if (!data || typeof data !== 'object') return { trash: [], flashcards: [], flashcardTrash: [] }
    const record = data as Partial<AdvancedData>
    return { trash: normalizeTrashEntries(record.trash), flashcards: normalizeFlashcards(record.flashcards), flashcardTrash: normalizeFlashcardTrash(record.flashcardTrash) }
  }
  const path = await join(await getNativeNotesRoot(), ADVANCED_DATA_FILE)
  if (!await exists(path)) return { trash: [], flashcards: [], flashcardTrash: [] }
  try {
    const data = JSON.parse(await readTextFile(path)) as Partial<AdvancedData>
    return { trash: normalizeTrashEntries(data.trash), flashcards: normalizeFlashcards(data.flashcards), flashcardTrash: normalizeFlashcardTrash(data.flashcardTrash) }
  } catch { return { trash: [], flashcards: [], flashcardTrash: [] } }
}

async function saveAdvancedData(data: AdvancedData): Promise<void> {
  const normalized = { trash: normalizeTrashEntries(data.trash), flashcards: normalizeFlashcards(data.flashcards), flashcardTrash: normalizeFlashcardTrash(data.flashcardTrash) }
  if (!usesNativeFiles) {
    await withStore<IDBValidKey>('settings', 'readwrite', store => store.put(normalized, 'advancedData'))
    return
  }
  await writeTextFile(await join(await getNativeNotesRoot(), ADVANCED_DATA_FILE), JSON.stringify(normalized, null, 2))
}

let advancedDataSaveQueue: Promise<void> = Promise.resolve()
function updateAdvancedData(update: (current: AdvancedData) => AdvancedData): Promise<void> {
  const operation = advancedDataSaveQueue.catch(() => undefined).then(async () => {
    const current = await getAdvancedData()
    await saveAdvancedData(update(current))
  })
  advancedDataSaveQueue = operation
  return operation
}

export async function getTrashEntries(): Promise<TrashEntry[]> { return (await getAdvancedData()).trash }
export function saveTrashEntries(trash: TrashEntry[]): Promise<void> { return updateAdvancedData(current => ({ ...current, trash })) }
export async function getFlashcards(): Promise<Flashcard[]> { return (await getAdvancedData()).flashcards }
export function saveFlashcards(flashcards: Flashcard[]): Promise<void> { return updateAdvancedData(current => ({ ...current, flashcards })) }
export async function getFlashcardTrash(): Promise<FlashcardTrashEntry[]> { return (await getAdvancedData()).flashcardTrash }
export function saveFlashcardTrash(flashcardTrash: FlashcardTrashEntry[]): Promise<void> { return updateAdvancedData(current => ({ ...current, flashcardTrash })) }
export function saveFlashcardsAndTrash(flashcards: Flashcard[], flashcardTrash: FlashcardTrashEntry[]): Promise<void> { return updateAdvancedData(current => ({ ...current, flashcards, flashcardTrash })) }

export type AutoBackupInfo = { fileName: string; createdAt: number; size: number }
type StoredAutoBackup = AutoBackupInfo & { bytes: Uint8Array }
const AUTO_BACKUPS_KEY = 'automaticBackups'

export async function getAutoBackups(): Promise<AutoBackupInfo[]> {
  if (!usesNativeFiles) {
    const stored = await withStore<StoredAutoBackup[] | undefined>('settings', 'readonly', store => store.get(AUTO_BACKUPS_KEY))
    return (stored ?? []).map(({ fileName, createdAt, size }) => ({ fileName, createdAt, size })).sort((a, b) => b.createdAt - a.createdAt)
  }
  const directory = await join(await getNativeNotesRoot(), AUTO_BACKUP_FOLDER)
  if (!await exists(directory)) return []
  const entries = await readDir(directory)
  return Promise.all(entries.filter(entry => entry.isFile && /^no-tie-auto-\d{8}-\d{6}\.zip$/.test(entry.name)).map(async entry => {
    const stamp = entry.name.match(/no-tie-auto-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.zip$/)
    const createdAt = stamp ? new Date(Number(stamp[1]), Number(stamp[2]) - 1, Number(stamp[3]), Number(stamp[4]), Number(stamp[5]), Number(stamp[6])).getTime() : 0
    const file = await stat(await join(directory, entry.name)).catch(() => undefined)
    return { fileName: entry.name, createdAt, size: file?.size ?? 0 }
  })).then(items => items.sort((a, b) => b.createdAt - a.createdAt))
}

export async function saveAutoBackup(bytes: Uint8Array, keep = 7): Promise<AutoBackupInfo> {
  const now = new Date()
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}-${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`
  const fileName = `no-tie-auto-${stamp}.zip`
  if (!usesNativeFiles) {
    const current = await withStore<StoredAutoBackup[] | undefined>('settings', 'readonly', store => store.get(AUTO_BACKUPS_KEY)) ?? []
    const saved = [{ fileName, createdAt: now.getTime(), size: bytes.byteLength, bytes: bytes.slice() }, ...current.filter(item => item.fileName !== fileName)].slice(0, keep)
    await withStore<IDBValidKey>('settings', 'readwrite', store => store.put(saved, AUTO_BACKUPS_KEY))
  } else {
    const directory = await join(await getNativeNotesRoot(), AUTO_BACKUP_FOLDER)
    await mkdir(directory, { recursive: true })
    await writeFile(await join(directory, fileName), bytes)
    const files = (await getAutoBackups()).sort((a, b) => b.createdAt - a.createdAt)
    for (const outdated of files.slice(keep)) await remove(await join(directory, outdated.fileName))
  }
  return { fileName, createdAt: now.getTime(), size: bytes.byteLength }
}

export async function readAutoBackup(fileName: string): Promise<Uint8Array> {
  if (!/^no-tie-auto-\d{8}-\d{6}\.zip$/.test(fileName)) throw new Error('Nieprawidłowa nazwa kopii zapasowej.')
  if (!usesNativeFiles) {
    const backups = await withStore<StoredAutoBackup[] | undefined>('settings', 'readonly', store => store.get(AUTO_BACKUPS_KEY)) ?? []
    const backup = backups.find(item => item.fileName === fileName)
    if (!backup) throw new Error('Nie znaleziono tej kopii zapasowej.')
    return backup.bytes
  }
  return readFile(await join(await getNativeNotesRoot(), AUTO_BACKUP_FOLDER, fileName))
}

export async function deleteAutoBackup(fileName: string): Promise<void> {
  if (!/^no-tie-auto-\d{8}-\d{6}\.zip$/.test(fileName)) return
  if (!usesNativeFiles) {
    const backups = await withStore<StoredAutoBackup[] | undefined>('settings', 'readonly', store => store.get(AUTO_BACKUPS_KEY)) ?? []
    await withStore<IDBValidKey>('settings', 'readwrite', store => store.put(backups.filter(item => item.fileName !== fileName), AUTO_BACKUPS_KEY))
    return
  }
  const path = await join(await getNativeNotesRoot(), AUTO_BACKUP_FOLDER, fileName)
  if (await exists(path)) await remove(path)
}

export async function removeFolderFromDisk(folder: string): Promise<void> {
  if (!usesNativeFiles || !folder.trim()) return
  const directory = await folderDirectory(folder)
  if (await exists(directory)) await remove(directory, { recursive: true })
  const prefix = `${directory.replace(/[\\/]+$/g, '')}${sep()}`
  for (const [noteId, noteDirectory] of nativeNoteDirectories) {
    if (noteDirectory === directory || noteDirectory.startsWith(prefix)) {
      nativeNoteDirectories.delete(noteId)
      nativeNoteFilePaths.delete(noteId)
    }
  }
  for (const assetsDirectory of nativeAssetDirectories) {
    if (assetsDirectory === directory || assetsDirectory.startsWith(prefix)) nativeAssetDirectories.delete(assetsDirectory)
  }
  nativeFolderMarkers = nativeFolderMarkers.filter(path => path !== folder && !path.startsWith(`${folder}/`))
}

function markdownHeader(markdown: string): string {
  const match = markdown.match(/^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/)
  return match?.[0] ?? ''
}

type NativeMarkdownHeader = { path: string; markdown?: string; modifiedAt?: number; size?: number }
type NativeHeaderCacheEntry = { modifiedAt: number; size: number; note: Note }

async function collectNativeFiles(directory: string): Promise<{ markdownPaths: NativeMarkdownHeader[]; folders: string[]; assetDirectories: string[] }> {
  try {
    const scan = await invoke<{ markdownPaths: NativeMarkdownHeader[]; folders: string[]; assetDirectories: string[] }>('scan_native_notes')
    if (Array.isArray(scan.markdownPaths) && Array.isArray(scan.folders) && Array.isArray(scan.assetDirectories)) {
      const nativeHasData = scan.markdownPaths.length || scan.folders.length || scan.assetDirectories.length
      const pluginHasData = nativeHasData || (await readDir(directory)).length === 0
      if (pluginHasData) {
        return {
          markdownPaths: scan.markdownPaths,
          folders: scan.folders,
          assetDirectories: scan.assetDirectories,
        }
      }
    }
  } catch {
    // Older shells and mobile builds can use the filesystem plugin fallback below.
  }

  const paths: NativeMarkdownHeader[] = []
  const folders: string[] = []
  const assetDirectories: string[] = []
  const pending = [directory]
  while (pending.length) {
    const batch = pending.splice(0, 12)
    const scanned = await Promise.all(batch.map(async current => {
      const childDirectories: string[] = []
      const markdown: NativeMarkdownHeader[] = []
      const marked: string[] = []
      for (const entry of await readDir(current)) {
        const path = joinNativePath(current, entry.name)
        if (entry.isDirectory && entry.name === 'assets') assetDirectories.push(path)
        else if (entry.isDirectory && entry.name === AUTO_BACKUP_FOLDER) continue
        else if (entry.isDirectory) childDirectories.push(path)
        else if (entry.isFile && entry.name === FOLDER_MARKER) {
          try { marked.push((await readTextFile(path)).trim()) } catch { /* Ignore malformed folder markers. */ }
        }
        else if (entry.isFile && entry.name.toLowerCase().endsWith('.md')) markdown.push({ path })
      }
      return { childDirectories, markdown, marked }
    }))
    for (const result of scanned) {
      pending.push(...result.childDirectories)
      paths.push(...result.markdown)
      folders.push(...result.marked)
    }
  }
  return {
    markdownPaths: paths.sort((a, b) => a.path.localeCompare(b.path, 'pl')),
    folders: [...new Set(folders.filter(Boolean))],
    assetDirectories,
  }
}

async function loadNativeNotes(): Promise<Note[]> {
  const root = await getNativeNotesRoot()
  const { markdownPaths: files, folders, assetDirectories } = await collectNativeFiles(root)
  const orderedFiles = [...files].sort((a, b) => a.path.localeCompare(b.path, 'pl'))
  const cachePath = await join(root, NOTE_HEADER_INDEX_FILE)
  let cachedEntries: Record<string, NativeHeaderCacheEntry> = {}
  try {
    if (await exists(cachePath)) cachedEntries = JSON.parse(await readTextFile(cachePath)) as Record<string, NativeHeaderCacheEntry>
  } catch { /* A bad cache is rebuilt from note headers. */ }
  const notes: Note[] = []
  const directories = new Map<string, string>()
  const noteFilePaths = new Map<string, string>()
  const nextCache: Record<string, NativeHeaderCacheEntry> = {}
  let cacheChanged = Object.keys(cachedEntries).length !== orderedFiles.length
  const parsedFiles = await mapWithConcurrency(orderedFiles, 16, async file => {
    const cached = cachedEntries[file.path]
    if (cached && file.modifiedAt && cached.modifiedAt === file.modifiedAt && cached.size === file.size) {
      nextCache[file.path] = cached
      return { file, note: { ...cached.note, content: '', contentLoaded: false } }
    }
    try {
      const markdown = file.markdown ?? markdownHeader(await readTextFile(file.path))
      const parentDirectory = file.path.slice(0, Math.max(file.path.lastIndexOf('/'), file.path.lastIndexOf('\\')))
      const fallbackId = parentDirectory.split(/[\\/]/).at(-1) ?? crypto.randomUUID()
      const note = markdownToNote(markdown, fallbackId)
      if (!markdown) note.title = fallbackId.replace(/[-_]+/g, ' ') || note.title
      note.content = ''
      note.contentLoaded = false
      if (file.modifiedAt && typeof file.size === 'number') nextCache[file.path] = { modifiedAt: file.modifiedAt, size: file.size, note }
      cacheChanged = true
      return { file, note }
    } catch {
      // Keep malformed files on disk; valid notes should still open normally.
      return null
    }
  })
  for (const result of parsedFiles) {
    if (!result) continue
    const { file, note } = result
    const parentDirectory = file.path.slice(0, Math.max(file.path.lastIndexOf('/'), file.path.lastIndexOf('\\')))
    if (directories.has(note.id)) continue
    directories.set(note.id, parentDirectory)
    noteFilePaths.set(note.id, file.path)
    notes.push(note)
  }
  if (!cacheChanged && Object.keys(cachedEntries).some(path => !nextCache[path])) cacheChanged = true
  if (cacheChanged) {
    try { await writeTextFile(cachePath, JSON.stringify(nextCache)) } catch { /* The cache is optional; notes remain available. */ }
  }
  nativeNoteDirectories.clear()
  for (const [noteId, directory] of directories) nativeNoteDirectories.set(noteId, directory)
  nativeNoteFilePaths.clear()
  for (const [noteId, path] of noteFilePaths) nativeNoteFilePaths.set(noteId, path)
  nativeAssetDirectories.clear()
  for (const directory of assetDirectories) nativeAssetDirectories.add(directory)
  nativeFolderMarkers = folders
  nativeNoteIndexLoaded = true
  return notes
}

async function getNativeNoteHeaders(): Promise<Note[]> {
  if (!nativeNotesScanPromise) {
    nativeNotesScanPromise = loadNativeNotes().finally(() => { nativeNotesScanPromise = undefined })
  }
  return nativeNotesScanPromise
}

async function ensureNativeNoteIndex(): Promise<void> {
  if (nativeNoteIndexLoaded) return
  await getNativeNoteHeaders()
}

async function readNativeAssets(noteId: string, directory: string): Promise<NoteAsset[]> {
  const assetsDirectory = joinNativePath(directory, 'assets')
  if (!nativeAssetDirectories.has(assetsDirectory)) return []
  const assets: NoteAsset[] = []
  for (const entry of await readDir(assetsDirectory)) {
    if (!entry.isFile || !entry.name.toLowerCase().endsWith('.svg')) continue
    try {
      assets.push({
        id: `${noteId}:${entry.name}`,
        noteId,
        fileName: entry.name,
        svg: sanitizeSvg(await readTextFile(joinNativePath(assetsDirectory, entry.name))),
      })
    } catch {
      // An invalid SVG remains available as a file but is omitted from the editor.
    }
  }
  return assets
}

export async function getNotes(): Promise<Note[]> {
  if (!usesNativeFiles) return withStore<Note[]>('notes', 'readonly', store => store.getAll())
  const headers = await getNativeNoteHeaders()
  return Promise.all(headers.map(async note => ({ ...note, content: await loadNoteContent(note.id), contentLoaded: true })))
}

export async function getNoteHeaders(): Promise<Note[]> {
  if (usesNativeFiles) return getNativeNoteHeaders()
  return withStore<Note[]>('noteHeaders', 'readonly', store => store.getAll())
}

export async function loadNoteContent(noteId: string): Promise<string> {
  if (!usesNativeFiles) {
    const note = await withStore<Note | undefined>('notes', 'readonly', store => store.get(noteId))
    return note?.content ?? ''
  }
  await ensureNativeNoteIndex()
  const path = nativeNoteFilePaths.get(noteId)
  if (!path) return ''
  const markdown = await readTextFile(path)
  return markdownToNote(markdown, noteId).content
}

export async function hasInitialized(): Promise<boolean> {
  if (usesNativeFiles) return exists(await join(await getNativeNotesRoot(), '.initialized'))
  return withStore<boolean | undefined>('settings', 'readonly', store => store.get('initialized')).then(value => value === true)
}

export async function markInitialized(): Promise<void> {
  if (usesNativeFiles) return writeTextFile(await join(await getNativeNotesRoot(), '.initialized'), '1')
  await withStore<IDBValidKey>('settings', 'readwrite', store => store.put(true, 'initialized'))
}

export async function saveNote(note: Note): Promise<IDBValidKey | void> {
  if (!usesNativeFiles) {
    const database = await openDatabase()
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(['notes', 'noteHeaders'], 'readwrite')
      const notes = transaction.objectStore('notes')
      const headers = transaction.objectStore('noteHeaders')
      let key: IDBValidKey | undefined
      const request = notes.get(note.id)
      request.onsuccess = () => {
        const previous = request.result as Note | undefined
        const stored = { ...note, content: note.contentLoaded === false && previous ? previous.content : note.content }
        delete stored.contentLoaded
        const put = notes.put(stored)
        put.onsuccess = () => { key = put.result }
        headers.put(noteHeader(stored))
      }
      request.onerror = () => reject(request.error)
      transaction.oncomplete = () => resolve(key)
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  }

  const newDirectory = await noteDirectory(note)
  const oldDirectory = nativeNoteDirectories.get(note.id)
  const content = note.contentLoaded === false ? await loadNoteContent(note.id) : note.content
  const noteToSave = { ...note, content }
  await mkdir(newDirectory.slice(0, Math.max(newDirectory.lastIndexOf('/'), newDirectory.lastIndexOf('\\'))), { recursive: true })
  if (oldDirectory && oldDirectory !== newDirectory && await exists(oldDirectory)) {
    if (await exists(newDirectory)) throw new Error(`Katalog notatki „${note.title}” już istnieje.`)
    await rename(oldDirectory, newDirectory)
    const oldAssetsDirectory = joinNativePath(oldDirectory, 'assets')
    if (nativeAssetDirectories.delete(oldAssetsDirectory)) nativeAssetDirectories.add(joinNativePath(newDirectory, 'assets'))
    await removeEmptyParents(oldDirectory)
  } else {
    await mkdir(newDirectory, { recursive: true })
  }
  const path = await join(newDirectory, 'notatka.md')
  await writeTextFile(path, noteToMarkdown(noteToSave))
  nativeNoteDirectories.set(note.id, newDirectory)
  nativeNoteFilePaths.set(note.id, path)
}

function normalizeNoteVersions(value: unknown, noteId: string): NoteVersion[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): NoteVersion[] => {
    if (!item || typeof item !== 'object') return []
    const record = item as Partial<NoteVersion>
    const snapshot = record.note
    if (typeof record.id !== 'string' || record.noteId !== noteId || typeof record.createdAt !== 'number' || !snapshot || snapshot.id !== noteId) return []
    if (typeof snapshot.title !== 'string' || typeof snapshot.content !== 'string' || typeof snapshot.folder !== 'string') return []
    const attachments = Array.isArray(record.attachments) ? record.attachments.flatMap((item): NoteAttachmentReference[] => {
      if (!item || typeof item !== 'object') return []
      const attachment = item as Partial<NoteAttachmentReference>
      if (typeof attachment.fileName !== 'string' || typeof attachment.mimeType !== 'string' || typeof attachment.size !== 'number') return []
      return [{ fileName: attachment.fileName, mimeType: attachment.mimeType, size: attachment.size, contentHash: typeof attachment.contentHash === 'string' ? attachment.contentHash : undefined }]
    }) : undefined
    return [{
      id: record.id,
      noteId,
      createdAt: record.createdAt,
      note: {
        id: noteId,
        title: snapshot.title,
        content: snapshot.content,
        folder: snapshot.folder,
        color: typeof snapshot.color === 'string' && /^#[\da-f]{6}$/i.test(snapshot.color) ? snapshot.color : undefined,
        aliases: Array.isArray(snapshot.aliases) ? snapshot.aliases.filter((alias): alias is string => typeof alias === 'string') : [],
        properties: snapshot.properties && typeof snapshot.properties === 'object' && !Array.isArray(snapshot.properties) ? Object.fromEntries(Object.entries(snapshot.properties).filter((entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string')) : {},
        tags: Array.isArray(snapshot.tags) ? snapshot.tags.filter((tag): tag is string => typeof tag === 'string') : [],
        favorite: snapshot.favorite === true,
        createdAt: typeof snapshot.createdAt === 'number' ? snapshot.createdAt : record.createdAt,
        updatedAt: typeof snapshot.updatedAt === 'number' ? snapshot.updatedAt : record.createdAt,
        dailyDate: typeof snapshot.dailyDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(snapshot.dailyDate) ? snapshot.dailyDate : undefined,
      },
      attachments,
    }]
  }).sort((a, b) => b.createdAt - a.createdAt)
}

async function readNoteVersions(noteId: string): Promise<NoteVersion[]> {
  if (usesNativeFiles) {
    const directory = nativeNoteDirectories.get(noteId)
    if (!directory) return []
    const path = await join(directory, NOTE_VERSIONS_FILE)
    if (!await exists(path)) return []
    try { return normalizeNoteVersions(JSON.parse(await readTextFile(path)), noteId) } catch { return [] }
  }
  return withStore<NoteVersion[]>('noteVersions', 'readonly', store => store.index('noteId').getAll(noteId))
    .then(versions => normalizeNoteVersions(versions, noteId))
}

export async function getNoteVersions(noteId: string): Promise<NoteVersion[]> {
  return readNoteVersions(noteId)
}

function sameVersionSnapshot(left: Note, right: Note, leftAttachments: NoteAttachmentReference[] = [], rightAttachments: NoteAttachmentReference[] = []) {
  return left.title === right.title && left.content === right.content && left.folder === right.folder && left.color === right.color
    && left.favorite === right.favorite && JSON.stringify(left.tags) === JSON.stringify(right.tags)
    && JSON.stringify(leftAttachments) === JSON.stringify(rightAttachments)
}

export async function saveNoteVersion(note: Note): Promise<void> {
  const previousQueue = noteVersionQueues.get(note.id) ?? Promise.resolve()
  const queue = previousQueue.catch(() => {}).then(async () => {
    const versions = await readNoteVersions(note.id)
    const attachments = (await getAttachmentsForNote(note.id)).map(attachment => ({
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      size: attachment.size,
      contentHash: attachment.contentHash ?? fileFingerprint(dataUrlBytes(attachment.dataUrl)),
    })).sort((a, b) => a.fileName.localeCompare(b.fileName, 'pl'))
    if (versions[0] && sameVersionSnapshot(versions[0].note, note, versions[0].attachments ?? [], attachments)) return
    const version: NoteVersion = {
      id: crypto.randomUUID(),
      noteId: note.id,
      createdAt: Date.now(),
      note: { ...note, tags: [...note.tags] },
      attachments,
    }
    const next = [version, ...versions].slice(0, MAX_NOTE_VERSIONS)
    if (usesNativeFiles) {
      const directory = nativeNoteDirectories.get(note.id)
      if (!directory) return
      await writeTextFile(await join(directory, NOTE_VERSIONS_FILE), JSON.stringify(next, null, 2))
      return
    }
    const versionDatabase = await openDatabase()
    await new Promise<void>((resolve, reject) => {
      const transaction = versionDatabase.transaction('noteVersions', 'readwrite')
      const store = transaction.objectStore('noteVersions')
      const retained = new Set(next.map(item => item.id))
      store.put(version)
      versions.forEach(item => { if (!retained.has(item.id)) store.delete(item.id) })
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  })
  noteVersionQueues.set(note.id, queue)
  try { await queue } finally {
    if (noteVersionQueues.get(note.id) === queue) noteVersionQueues.delete(note.id)
  }
}

export async function saveNoteVersions(noteId: string, importedVersions: NoteVersion[]): Promise<void> {
  const versions = normalizeNoteVersions(importedVersions, noteId).slice(0, MAX_NOTE_VERSIONS)
  const previousQueue = noteVersionQueues.get(noteId) ?? Promise.resolve()
  const queue = previousQueue.catch(() => {}).then(async () => {
    if (usesNativeFiles) {
      const directory = nativeNoteDirectories.get(noteId)
      if (!directory) return
      await writeTextFile(await join(directory, NOTE_VERSIONS_FILE), JSON.stringify(versions, null, 2))
      return
    }
    const database = await openDatabase()
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('noteVersions', 'readwrite')
      const store = transaction.objectStore('noteVersions')
      const request = store.index('noteId').getAll(noteId)
      request.onsuccess = () => {
        ;(request.result as NoteVersion[]).forEach(version => store.delete(version.id))
        versions.forEach(version => store.put(version))
      }
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
      request.onerror = () => reject(request.error)
    })
  })
  noteVersionQueues.set(noteId, queue)
  try { await queue } finally {
    if (noteVersionQueues.get(noteId) === queue) noteVersionQueues.delete(noteId)
  }
}

export async function removeNote(id: string): Promise<void> {
  if (!usesNativeFiles) {
    const database = await openDatabase()
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(['notes', 'noteHeaders'], 'readwrite')
      transaction.objectStore('notes').delete(id)
      transaction.objectStore('noteHeaders').delete(id)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    const versions = await readNoteVersions(id)
    if (!versions.length) return
    const versionDatabase = await openDatabase()
    await new Promise<void>((resolve, reject) => {
      const transaction = versionDatabase.transaction('noteVersions', 'readwrite')
      const store = transaction.objectStore('noteVersions')
      versions.forEach(version => store.delete(version.id))
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    return
  }
  const directory = nativeNoteDirectories.get(id)
  if (directory && await exists(directory)) await remove(directory, { recursive: true })
  nativeNoteDirectories.delete(id)
  nativeNoteFilePaths.delete(id)
  nativeAssetDirectories.delete(directory ? joinNativePath(directory, 'assets') : '')
}

export async function getAssets(): Promise<NoteAsset[]> {
  if (!usesNativeFiles) return withStore<NoteAsset[]>('assets', 'readonly', store => store.getAll())
  await ensureNativeNoteIndex()
  const notesWithAssets = [...nativeNoteDirectories.entries()].filter(([, directory]) => nativeAssetDirectories.has(joinNativePath(directory, 'assets')))
  const assets = await mapWithConcurrency(notesWithAssets, 12, ([noteId, directory]) => readNativeAssets(noteId, directory))
  return assets.flat()
}

export async function getAssetsForNote(noteId: string): Promise<NoteAsset[]> {
  if (!usesNativeFiles) {
    const database = await openDatabase()
    return new Promise((resolve, reject) => {
      const request = database.transaction('assets', 'readonly').objectStore('assets').index('noteId').getAll(noteId)
      request.onsuccess = () => resolve(request.result as NoteAsset[])
      request.onerror = () => reject(request.error)
    })
  }
  await ensureNativeNoteIndex()
  const directory = nativeNoteDirectories.get(noteId)
  return directory ? readNativeAssets(noteId, directory) : []
}

const attachmentTypes: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  pdf: 'application/pdf', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', webm: 'audio/webm', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/opus', '3gp': 'audio/3gpp', amr: 'audio/amr',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo', mpeg: 'video/mpeg', mpg: 'video/mpeg',
}

function attachmentMimeType(fileName: string) {
  return attachmentTypes[fileName.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'application/octet-stream'
}

function bytesToBase64(bytes: Uint8Array) {
  let binary = ''
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000))
  return btoa(binary)
}

async function readNativeAttachmentTranscripts(directory: string): Promise<Record<string, string>> {
  const path = joinNativePath(directory, NOTE_ATTACHMENT_TRANSCRIPTS_FILE)
  if (!await exists(path)) return {}
  try {
    const value = JSON.parse(await readTextFile(path)) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'))
  } catch { return {} }
}

type AttachmentExtraMetadata = Partial<Pick<NoteAttachment, 'extractedText' | 'transcriptSegments' | 'pdfAnnotations' | 'mimeType' | 'author' | 'documentDate' | 'description'>>
async function readNativeAttachmentMetadata(directory: string): Promise<Record<string, AttachmentExtraMetadata>> {
  const path = joinNativePath(directory, NOTE_ATTACHMENT_METADATA_FILE)
  if (!await exists(path)) return {}
  try {
    const value = JSON.parse(await readTextFile(path)) as unknown
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return value as Record<string, AttachmentExtraMetadata>
  } catch { return {} }
}

async function writeNativeAttachmentMetadata(directory: string, fileName: string, metadata: AttachmentExtraMetadata): Promise<void> {
  const key = `${directory}\u0000${fileName}`
  const previous = attachmentTranscriptQueues.get(key) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(async () => {
    const all = await readNativeAttachmentMetadata(directory)
    const merged = { ...(all[fileName] ?? {}), ...metadata }
    for (const [field, value] of Object.entries(merged)) if (value === undefined || value === '') delete merged[field as keyof typeof merged]
    if (Object.keys(merged).length) all[fileName] = merged
    else delete all[fileName]
    const path = await join(directory, NOTE_ATTACHMENT_METADATA_FILE)
    if (Object.keys(all).length) await writeTextFile(path, JSON.stringify(all, null, 2))
    else if (await exists(path)) await remove(path)
  })
  attachmentTranscriptQueues.set(key, current)
  try { await current } finally { if (attachmentTranscriptQueues.get(key) === current) attachmentTranscriptQueues.delete(key) }
}

async function writeNativeAttachmentTranscript(directory: string, fileName: string, transcript: string): Promise<void> {
  const key = `${directory}\u0000${fileName}`
  const previous = attachmentTranscriptQueues.get(key) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(async () => {
    const transcripts = await readNativeAttachmentTranscripts(directory)
    if (transcript.trim()) transcripts[fileName] = transcript
    else delete transcripts[fileName]
    const path = await join(directory, NOTE_ATTACHMENT_TRANSCRIPTS_FILE)
    if (Object.keys(transcripts).length) await writeTextFile(path, JSON.stringify(transcripts, null, 2))
    else if (await exists(path)) await remove(path)
  })
  attachmentTranscriptQueues.set(key, current)
  try { await current } finally { if (attachmentTranscriptQueues.get(key) === current) attachmentTranscriptQueues.delete(key) }
}

function dataUrlBytes(dataUrl: string) {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

async function readNativeAttachments(noteId: string, directory: string): Promise<NoteAttachment[]> {
  const assetsDirectory = joinNativePath(directory, 'assets')
  if (!nativeAssetDirectories.has(assetsDirectory)) return []
  const transcripts = await readNativeAttachmentTranscripts(directory)
  const metadata = await readNativeAttachmentMetadata(directory)
  const attachments: NoteAttachment[] = []
  for (const entry of await readDir(assetsDirectory)) {
    const storedMimeType = metadata[entry.name]?.mimeType ?? attachmentMimeType(entry.name)
    if (!entry.isFile || entry.name.toLowerCase().endsWith('.svg') || !storedMimeType.startsWith('image/') && storedMimeType !== 'application/pdf' && !storedMimeType.startsWith('audio/') && !storedMimeType.startsWith('video/')) continue
    try {
      const bytes = await readFile(joinNativePath(assetsDirectory, entry.name))
      const mimeType = metadata[entry.name]?.mimeType ?? attachmentMimeType(entry.name)
      attachments.push({ ...metadata[entry.name], id: `${noteId}:${entry.name}`, noteId, fileName: entry.name, mimeType, dataUrl: `data:${mimeType};base64,${bytesToBase64(bytes)}`, size: bytes.byteLength, contentHash: fileFingerprint(bytes), transcript: transcripts[entry.name] })
    } catch { /* Skip unreadable user attachments and keep the rest of the note library available. */ }
  }
  return attachments
}

export async function getAttachments(): Promise<NoteAttachment[]> {
  if (!usesNativeFiles) return withStore<NoteAttachment[]>('attachments', 'readonly', store => store.getAll())
  await ensureNativeNoteIndex()
  const notesWithAssets = [...nativeNoteDirectories.entries()].filter(([, directory]) => nativeAssetDirectories.has(joinNativePath(directory, 'assets')))
  return (await mapWithConcurrency(notesWithAssets, 8, ([noteId, directory]) => readNativeAttachments(noteId, directory))).flat()
}

export async function getAttachmentsForNote(noteId: string): Promise<NoteAttachment[]> {
  if (!usesNativeFiles) {
    const database = await openDatabase()
    return new Promise((resolve, reject) => {
      const request = database.transaction('attachments', 'readonly').objectStore('attachments').index('noteId').getAll(noteId)
      request.onsuccess = () => resolve(request.result as NoteAttachment[])
      request.onerror = () => reject(request.error)
    })
  }
  await ensureNativeNoteIndex()
  const directory = nativeNoteDirectories.get(noteId)
  return directory ? readNativeAttachments(noteId, directory) : []
}

const attachmentHistoryKey = (noteId: string) => `attachmentHistory:${noteId}`

function normalizeAttachmentHistory(value: unknown, noteId: string): NoteAttachmentHistory[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): NoteAttachmentHistory[] => {
    if (!item || typeof item !== 'object') return []
    const attachment = item as Partial<NoteAttachmentHistory>
    if (attachment.noteId !== noteId || typeof attachment.id !== 'string' || typeof attachment.fileName !== 'string' || typeof attachment.mimeType !== 'string' || typeof attachment.dataUrl !== 'string') return []
    if (typeof attachment.size !== 'number' || typeof attachment.deletedAt !== 'number') return []
    return [{
      id: attachment.id,
      noteId,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      dataUrl: attachment.dataUrl,
      size: attachment.size,
      contentHash: typeof attachment.contentHash === 'string' ? attachment.contentHash : fileFingerprint(dataUrlBytes(attachment.dataUrl)),
      author: typeof attachment.author === 'string' ? attachment.author : undefined,
      documentDate: typeof attachment.documentDate === 'string' ? attachment.documentDate : undefined,
      description: typeof attachment.description === 'string' ? attachment.description : undefined,
      transcript: typeof attachment.transcript === 'string' ? attachment.transcript : undefined,
      transcriptSegments: Array.isArray(attachment.transcriptSegments) ? attachment.transcriptSegments : undefined,
      extractedText: typeof attachment.extractedText === 'string' ? attachment.extractedText : undefined,
      pdfAnnotations: Array.isArray(attachment.pdfAnnotations) ? attachment.pdfAnnotations : undefined,
      deletedAt: attachment.deletedAt,
    }]
  }).sort((a, b) => b.deletedAt - a.deletedAt)
}

async function writeAttachmentHistory(noteId: string, history: NoteAttachmentHistory[]): Promise<void> {
  if (!usesNativeFiles) {
    await withStore<IDBValidKey>('settings', 'readwrite', store => store.put(history, attachmentHistoryKey(noteId)))
    return
  }
  const directory = nativeNoteDirectories.get(noteId)
  if (!directory) return
  await writeTextFile(await join(directory, NOTE_ATTACHMENT_HISTORY_FILE), JSON.stringify(history, null, 2))
}

export async function getAttachmentHistory(noteId: string): Promise<NoteAttachmentHistory[]> {
  if (!usesNativeFiles) {
    const value = await withStore<unknown>('settings', 'readonly', store => store.get(attachmentHistoryKey(noteId)))
    return normalizeAttachmentHistory(value, noteId)
  }
  const directory = nativeNoteDirectories.get(noteId)
  if (!directory) return []
  const path = await join(directory, NOTE_ATTACHMENT_HISTORY_FILE)
  if (!await exists(path)) return []
  try { return normalizeAttachmentHistory(JSON.parse(await readTextFile(path)), noteId) } catch { return [] }
}

export async function archiveAttachment(attachment: NoteAttachment): Promise<void> {
  const history = await getAttachmentHistory(attachment.noteId)
  const archived: NoteAttachmentHistory = {
    ...attachment,
    contentHash: attachment.contentHash ?? fileFingerprint(dataUrlBytes(attachment.dataUrl)),
    deletedAt: Date.now(),
  }
  await writeAttachmentHistory(attachment.noteId, [archived, ...history.filter(item => item.id !== archived.id || item.contentHash !== archived.contentHash)].slice(0, 80))
}

export async function saveArchivedAttachment(attachment: NoteAttachmentHistory): Promise<void> {
  const history = await getAttachmentHistory(attachment.noteId)
  await writeAttachmentHistory(attachment.noteId, [attachment, ...history.filter(item => item.id !== attachment.id || item.contentHash !== attachment.contentHash)].slice(0, 80))
}

export async function restoreArchivedAttachment(noteId: string, reference: NoteAttachmentReference): Promise<NoteAttachment | undefined> {
  const history = await getAttachmentHistory(noteId)
  const match = history.find(item => item.fileName === reference.fileName
    && (!reference.contentHash || item.contentHash === reference.contentHash)
    && item.mimeType === reference.mimeType
    && item.size === reference.size)
  if (!match) return undefined
  const { deletedAt: _deletedAt, ...attachment } = match
  await saveAttachment(attachment)
  await writeAttachmentHistory(noteId, history.filter(item => item.id !== match.id || item.contentHash !== match.contentHash || item.deletedAt !== match.deletedAt))
  return attachment
}

export async function saveAttachment(attachment: NoteAttachment): Promise<IDBValidKey | void> {
  if (!usesNativeFiles) return withStore<IDBValidKey>('attachments', 'readwrite', store => store.put(attachment))
  const directory = nativeNoteDirectories.get(attachment.noteId)
  if (!directory) throw new Error('Najpierw zapisz notatkę, do której dodajesz plik.')
  const assetsDirectory = joinNativePath(directory, 'assets')
  await mkdir(assetsDirectory, { recursive: true })
  nativeAssetDirectories.add(assetsDirectory)
  const fileName = safeAttachmentFileName(attachment.fileName)
  await writeFile(await join(assetsDirectory, fileName), dataUrlBytes(attachment.dataUrl))
  if (attachment.transcript !== undefined) await writeNativeAttachmentTranscript(directory, fileName, attachment.transcript)
  await writeNativeAttachmentMetadata(directory, fileName, { mimeType: attachment.mimeType, extractedText: attachment.extractedText, transcriptSegments: attachment.transcriptSegments, pdfAnnotations: attachment.pdfAnnotations, author: attachment.author, documentDate: attachment.documentDate, description: attachment.description })
}

export async function saveAttachmentMetadata(attachment: NoteAttachment, metadata: AttachmentExtraMetadata): Promise<void> {
  if (!usesNativeFiles) {
    const existing = await withStore<NoteAttachment | undefined>('attachments', 'readonly', store => store.get(attachment.id))
    if (!existing) throw new Error('Nie znaleziono załącznika do zapisania metadanych.')
    await withStore<IDBValidKey>('attachments', 'readwrite', store => store.put({ ...existing, ...metadata }))
    return
  }
  const directory = nativeNoteDirectories.get(attachment.noteId)
  if (!directory) throw new Error('Nie znaleziono katalogu notatki dla załącznika.')
  await writeNativeAttachmentMetadata(directory, safeAttachmentFileName(attachment.fileName), metadata)
}

export async function saveAttachmentTranscript(attachment: NoteAttachment, transcript: string): Promise<void> {
  if (!usesNativeFiles) {
    const existing = await withStore<NoteAttachment | undefined>('attachments', 'readonly', store => store.get(attachment.id))
    if (!existing) throw new Error('Nie znaleziono załącznika, do którego należy transkrypcja.')
    await withStore<IDBValidKey>('attachments', 'readwrite', store => store.put({ ...existing, transcript }))
    return
  }
  const directory = nativeNoteDirectories.get(attachment.noteId)
  if (!directory) throw new Error('Nie znaleziono katalogu notatki dla transkrypcji.')
  await writeNativeAttachmentTranscript(directory, safeAttachmentFileName(attachment.fileName), transcript)
}

export async function removeAttachment(attachment: NoteAttachment): Promise<void> {
  if (!usesNativeFiles) {
    await withStore<undefined>('attachments', 'readwrite', store => store.delete(attachment.id))
    return
  }
  const directory = nativeNoteDirectories.get(attachment.noteId)
  const fileName = safeAttachmentFileName(attachment.fileName)
  const path = directory ? await join(directory, 'assets', fileName) : ''
  if (path && await exists(path)) await remove(path)
  if (directory) {
    await writeNativeAttachmentTranscript(directory, fileName, '')
    await writeNativeAttachmentMetadata(directory, fileName, { extractedText: undefined, transcriptSegments: undefined, pdfAnnotations: undefined, author: undefined, documentDate: undefined, description: undefined })
  }
}

export async function removeAttachmentsForNote(noteId: string): Promise<void> {
  if (!usesNativeFiles) {
    const attachments = await withStore<NoteAttachment[]>('attachments', 'readonly', store => store.index('noteId').getAll(noteId))
    const database = await openDatabase()
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction('attachments', 'readwrite')
      attachments.forEach(attachment => transaction.objectStore('attachments').delete(attachment.id))
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    await withStore<undefined>('settings', 'readwrite', store => store.delete(attachmentHistoryKey(noteId)))
    return
  }
  const directory = nativeNoteDirectories.get(noteId)
  const assetsDirectory = directory ? await join(directory, 'assets') : undefined
  if (assetsDirectory && await exists(assetsDirectory)) {
    for (const entry of await readDir(assetsDirectory)) {
      if (entry.isFile && !entry.name.toLowerCase().endsWith('.svg') && attachmentMimeType(entry.name) !== 'application/octet-stream') await remove(await join(assetsDirectory, entry.name))
    }
  }
  if (!directory) return
  const historyPath = await join(directory, NOTE_ATTACHMENT_HISTORY_FILE)
  if (await exists(historyPath)) await remove(historyPath)
  const transcriptsPath = await join(directory, NOTE_ATTACHMENT_TRANSCRIPTS_FILE)
  if (await exists(transcriptsPath)) await remove(transcriptsPath)
  const metadataPath = await join(directory, NOTE_ATTACHMENT_METADATA_FILE)
  if (await exists(metadataPath)) await remove(metadataPath)
}

export async function saveAsset(asset: NoteAsset): Promise<IDBValidKey | void> {
  if (!usesNativeFiles) return withStore<IDBValidKey>('assets', 'readwrite', store => store.put(asset))
  const directory = nativeNoteDirectories.get(asset.noteId)
  if (!directory) throw new Error('Najpierw zapisz notatkę, do której należy schemat.')
  const assetsDirectory = joinNativePath(directory, 'assets')
  await mkdir(assetsDirectory, { recursive: true })
  nativeAssetDirectories.add(assetsDirectory)
  const fileName = safeAssetFileName(asset.fileName)
  await writeTextFile(await join(assetsDirectory, fileName), sanitizeSvg(asset.svg))
}

export async function removeAssetsForNote(noteId: string): Promise<void> {
  if (!usesNativeFiles) {
    const database = await openDatabase()
    return new Promise((resolve, reject) => {
      const transaction = database.transaction('assets', 'readwrite')
      const store = transaction.objectStore('assets')
      const request = store.index('noteId').openCursor(noteId)
      request.onsuccess = () => {
        const cursor = request.result
        if (cursor) {
          cursor.delete()
          cursor.continue()
        }
      }
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  }
  const directory = nativeNoteDirectories.get(noteId)
  const assetsDirectory = directory ? joinNativePath(directory, 'assets') : undefined
  if (assetsDirectory && await exists(assetsDirectory)) await remove(assetsDirectory, { recursive: true })
  if (assetsDirectory) nativeAssetDirectories.delete(assetsDirectory)
}
