import { useId, useState, type FormEvent } from 'react'
import { MessageSquare, Plus, Trash2, X } from 'lucide-react'

export type SharedComment = { id: string; text: string }

export function readSharedComments(): SharedComment[] {
  try {
    const stored = JSON.parse(localStorage.getItem('no-tie-shared-comments') ?? '[]') as unknown
    if (!Array.isArray(stored)) return []
    return stored.filter((item): item is SharedComment => Boolean(
      item && typeof item === 'object'
      && typeof (item as SharedComment).id === 'string'
      && typeof (item as SharedComment).text === 'string',
    )).map(item => ({ id: item.id, text: item.text.slice(0, 4000) }))
  } catch { return [] }
}

export function SharedCommentsPanel({
  comments,
  onChange,
  onClose,
  embedded = false,
}: {
  comments: SharedComment[]
  onChange: (comments: SharedComment[]) => void
  onClose?: () => void
  embedded?: boolean
}) {
  const [draft, setDraft] = useState('')
  const draftId = useId()

  function addComment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!text) return
    onChange([...comments, { id: crypto.randomUUID(), text: text.slice(0, 4000) }])
    setDraft('')
  }

  function updateComment(id: string, text: string) {
    onChange(comments.map(comment => comment.id === id ? { ...comment, text: text.slice(0, 4000) } : comment))
  }

  function removeComment(id: string) {
    onChange(comments.filter(comment => comment.id !== id))
  }

  const content = <>
    <header className="shared-comments-header">
      <div className="shared-comments-identity">
        <span className="shared-comments-mark"><MessageSquare size={16} /></span>
        <div><strong>{embedded ? 'Wspólne zapiski' : 'Szybkie zapiski'}</strong><small>Dostępne w notatkach i SVG</small></div>
      </div>
      <div className="shared-comments-header-actions"><span className="shared-comments-count">{comments.length}</span>{onClose && <button className="chat-icon-button" type="button" onClick={onClose} aria-label="Ukryj panel komentarzy" title="Ukryj panel komentarzy"><X size={15} /></button>}</div>
    </header>
    <div className="shared-comments-panel-body">
      <form className="shared-comments-composer" onSubmit={addComment}>
        <label htmlFor={draftId}>Nowy komentarz</label>
        <textarea id={draftId} value={draft} onChange={event => setDraft(event.target.value)} placeholder="Zapisz treść do szybkiego wglądu…" maxLength={4000} rows={3} />
        <button className="button primary" type="submit" disabled={!draft.trim()}><Plus size={14} />Dodaj</button>
      </form>
      <div className="shared-comments-list">
        {comments.length ? comments.map((comment, index) => <article className="shared-comment-item" key={comment.id}>
          <label className="sr-only" htmlFor={`${draftId}-${comment.id}`}>Edytuj komentarz {index + 1}</label>
          <textarea id={`${draftId}-${comment.id}`} value={comment.text} onChange={event => updateComment(comment.id, event.target.value)} aria-label={`Edytuj komentarz ${index + 1}`} maxLength={4000} rows={Math.min(7, Math.max(2, comment.text.split('\n').length))} />
          <button type="button" className="chat-icon-button shared-comment-delete" onClick={() => removeComment(comment.id)} aria-label={`Usuń komentarz ${index + 1}`} title="Usuń komentarz"><Trash2 size={14} /></button>
        </article>) : <div className="shared-comments-empty"><MessageSquare size={21} /><strong>Brak komentarzy</strong><span>Dodaj krótką treść, do której chcesz wrócić podczas pracy.</span></div>}
      </div>
    </div>
  </>
  return embedded
    ? <section className="shared-comments-panel embedded" aria-label="Wspólne szybkie zapiski">{content}</section>
    : <aside className="shared-comments-panel mobile-visible" aria-label="Wspólny panel komentarzy">{content}</aside>
}
