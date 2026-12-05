import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

function clampScrollTop(top: number, height: number, itemCount: number, itemHeight: number) {
  return Math.max(0, Math.min(top, Math.max(0, itemCount * itemHeight - height)))
}

export function VirtualizedList<T>({
  items,
  itemHeight,
  className,
  dataDropFolder,
  keyOf,
  renderItem,
  footer,
  onItemsRendered,
  overscan = 6,
}: {
  items: T[]
  itemHeight: number
  className: string
  dataDropFolder?: string
  keyOf: (item: T, index: number) => string
  renderItem: (item: T, index: number) => ReactNode
  footer?: ReactNode
  onItemsRendered?: (start: number, end: number) => void
  overscan?: number
}) {
  const container = useRef<HTMLDivElement>(null)
  const callback = useRef(onItemsRendered)
  const frame = useRef(0)
  const itemCountRef = useRef(items.length)
  const [viewport, setViewport] = useState({ height: 0, top: 0 })
  const top = clampScrollTop(viewport.top, viewport.height, items.length, itemHeight)
  const start = Math.min(items.length, Math.max(0, Math.floor(top / itemHeight) - overscan))
  const visibleCount = Math.max(1, Math.ceil(viewport.height / itemHeight) + overscan * 2)
  const end = Math.min(items.length, start + visibleCount)

  useEffect(() => { callback.current = onItemsRendered }, [onItemsRendered])
  useLayoutEffect(() => {
    itemCountRef.current = items.length
    const element = container.current
    if (!element) return
    window.cancelAnimationFrame(frame.current)
    const measure = () => setViewport(current => {
      const height = element.clientHeight
      const next = { height, top: clampScrollTop(element.scrollTop, height, items.length, itemHeight) }
      return current.height === next.height && current.top === next.top ? current : next
    })
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [itemHeight, items.length])
  useLayoutEffect(() => { callback.current?.(start, end) }, [start, end, items])
  useEffect(() => () => window.cancelAnimationFrame(frame.current), [])

  return <div className={className} data-drop-folder={dataDropFolder} ref={container} onScroll={event => {
    const element = event.currentTarget
    window.cancelAnimationFrame(frame.current)
    frame.current = window.requestAnimationFrame(() => {
      const height = element.clientHeight
      const top = clampScrollTop(element.scrollTop, height, itemCountRef.current, itemHeight)
      setViewport(current => current.height === height && current.top === top ? current : { height, top })
    })
  }}>
    <div className="virtualized-spacer" style={{ height: start * itemHeight }} aria-hidden="true" />
    {items.slice(start, end).map((item, offset) => {
      const index = start + offset
      return <div className="virtualized-row" style={{ height: itemHeight }} key={keyOf(item, index)}>{renderItem(item, index)}</div>
    })}
    <div className="virtualized-spacer" style={{ height: Math.max(0, (items.length - end) * itemHeight) }} aria-hidden="true" />
    {footer}
  </div>
}
