import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import type { Tab } from './App'
import type { Highlight, HlColor, Note, Paper } from './types'
import { locateSnippet, locateByKeywords, flashHit } from './locate'
import { buildRefIndex, resolveRefClick, resolveRefHover, invalidateRefLayout, lookupEntry, type RefIndex } from './reflink'
import RefPopup from './RefPopup'
import {
  useAnnotations,
  useNotes,
  loadAnnotations,
  addAnnotation,
  updateAnnotation,
  removeAnnotation,
  upsertNote,
  removeNote,
  getLastColor,
  setLastColor
} from './annotations'
import { AnnotationPopup, PageNotePopover, type Anchor } from './AnnotationPopup'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

export interface ViewerHandle {
  scrollToPage: (n: number) => void
  // 用指定颜色高亮当前选区，返回新建的批注（没有选区 / 没打开论文时为 null）
  highlight: (color?: HlColor) => Promise<Highlight | null>
  // 高亮当前选区并立刻弹出批注卡
  annotate: () => Promise<void>
  // 滚到某条批注并让它闪一下（笔记页点条目用）
  focusAnnotation: (id: number) => void
  getCurrentPage: () => number
  zoomBy: (delta: number) => void
  zoomReset: () => void
}

// ---------- 全文搜索 ----------
// 索引项：PDF 单位坐标（scale=1 viewport），匹配时按页面尺寸归一化
interface FindItem {
  str: string
  x: number
  y: number
  w: number
  h: number
  eol: boolean
}
interface NormRect {
  x: number
  y: number
  w: number
  h: number
}
interface FindHit {
  page: number
  rects: NormRect[]
}

// 单页匹配：把该页全部文本 run 拼成一条大字符串（y 跳变处插换行隔断跨栏/跨行误连），
// 命中区间再按 run 切回矩形（等宽近似：字符宽 = run 宽 / 字符数）
function findInPage(items: FindItem[], q: string, pageW: number, pageH: number): NormRect[] {
  if (!q || !items.length) return []
  const ql = q.toLowerCase()
  let text = ''
  const owner: number[] = [] // text[i] 属于哪个 item（-1 = 换行占位）
  const chAt: number[] = [] // text[i] 在其 item 内的字符偏移
  let prevY: number | null = null
  items.forEach((it, i) => {
    if (prevY !== null && Math.abs(it.y - prevY) > Math.max(it.h, 2) * 0.6) {
      text += '\n'
      owner.push(-1)
      chAt.push(0)
    }
    for (let c = 0; c < it.str.length; c++) {
      text += it.str[c]
      owner.push(i)
      chAt.push(c)
    }
    if (it.eol) {
      text += '\n'
      owner.push(-1)
      chAt.push(0)
    }
    prevY = it.y
  })
  const tl = text.toLowerCase()
  const out: NormRect[] = []
  let from = 0
  for (;;) {
    const at = tl.indexOf(ql, from)
    if (at < 0) break
    const end = at + ql.length
    let i = at
    while (i < end) {
      const seg = owner[i]
      if (seg < 0) {
        i++
        continue
      }
      let j = i
      while (j + 1 < end && owner[j + 1] === seg) j++
      const item = items[seg]
      const n = Math.max(1, item.str.length)
      const c0 = chAt[i]
      const c1 = chAt[j]
      out.push({
        x: (item.x + (item.w * c0) / n) / pageW,
        y: 1 - (item.y + item.h * 0.85) / pageH,
        w: (item.w * (c1 - c0 + 1)) / n / pageW,
        h: (item.h * 1.12) / pageH
      })
      i = j + 1
    }
    from = at + 1
  }
  return out
}

async function buildFindIndex(doc: any): Promise<Map<number, FindItem[]>> {
  const m = new Map<number, FindItem[]>()
  for (let n = 1; n <= doc.numPages; n++) {
    const pg = await doc.getPage(n)
    const tc = await pg.getTextContent()
    m.set(
      n,
      (tc.items as Array<{ str: string; transform: number[]; width: number; height: number; hasEOL?: boolean }>)
        .filter((it) => typeof it.str === 'string' && it.transform)
        .map((it) => ({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: it.height, eol: !!it.hasEOL }))
    )
  }
  return m
}

interface Props {
  tabs: Tab[]
  activeId: number | null
  onActivate: (id: number) => void
  onCloseTab: (id: number) => void
  pendingJump: { slug: string; page: number; snippet?: string; probe?: string } | null
  onJumped: () => void
  // 当前页文本 + 页码（侧栏翻译的上下文 / 新建页面笔记用）
  onPageContext: (text: string, page: number) => void
  onSelect: (text: string, x: number, y: number) => void
  // 批注卡上的「解释 / 翻译」：转给侧栏
  onAsk: (kind: 'explain' | 'translate', text: string) => void
  // 工具栏「笔记」：打开侧栏笔记页
  onOpenNotes: () => void
  // 面板常驻但 chat 模式下隐藏：隐藏时全局缩放快捷键不生效（让位给引用面板）
  visible: boolean
  // 参考文献弹窗：本地库比对「是否已在文库」+ 导入完成后打开
  papers: Paper[]
  onOpenPaperBySlug: (slug: string) => void
}

interface PageTextMap {
  [num: number]: string
}

const isMacKey = (): string => (/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl')

// PDF 文本层选区整理：浏览器按 span 抽文本，会在行末/换行处多插换行（如
// 「are bound to\nplay」）。规则：行末连字符断词只删换行（control-\noriented →
// control-oriented，真连字符与断词无法区分，保守保留连字符）；换行两侧都是 CJK
// 直接合并，其余补空格；压缩连续空白
function normalizeSelText(raw: string): string {
  const isCjk = (ch: string): boolean => {
    const c = ch.codePointAt(0) ?? 0
    return (
      (c >= 0x3000 && c <= 0x303f) || // CJK 标点
      (c >= 0x3400 && c <= 0x9fff) || // 汉字
      (c >= 0xf900 && c <= 0xfaff) || // 兼容汉字
      (c >= 0xff00 && c <= 0xffef) || // 全角字符
      (c >= 0x3040 && c <= 0x30ff) || // 假名
      (c >= 0xac00 && c <= 0xd7af) // 谚文
    )
  }
  let out = ''
  const s = raw.replace(/\r\n?/g, '\n')
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch !== '\n') {
      out += ch
      continue
    }
    if (out.endsWith('-')) continue
    const prev = out.slice(-1)
    const next = s[i + 1] ?? ''
    if (prev && next && isCjk(prev) && isCjk(next)) continue
    out += ' '
  }
  return out.replace(/[ \t]{2,}/g, ' ').trim()
}

const PdfViewer = forwardRef<ViewerHandle, Props>(function PdfViewer(
  { tabs, activeId, onActivate, onCloseTab, pendingJump, onJumped, onPageContext, onSelect, onAsk, onOpenNotes, visible, papers, onOpenPaperBySlug },
  ref
): JSX.Element {
  const active = tabs.find((t) => t.paper.id === activeId) ?? null
  const [doc, setDoc] = useState<any>(null)
  const [pageDims, setPageDims] = useState<Array<{ w: number; h: number }>>([])
  const [error, setError] = useState('')
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const pageRefs = useRef(new Map<number, HTMLDivElement>())
  const textCache = useRef<PageTextMap>({})
  const baseVwRef = useRef(0)
  const curPageRef = useRef(1)
  // 批注与笔记：与侧栏笔记页、文献列表角标共用同一份镜像（见 annotations.ts）
  const hls = useAnnotations()
  const notes = useNotes()
  // 正在弹出批注卡的高亮 / 正在就地编辑的页面笔记
  const [annPop, setAnnPop] = useState<number | null>(null)
  const [notePop, setNotePop] = useState<number | null>(null)
  const closePops = useCallback((): void => {
    setAnnPop(null)
    setNotePop(null)
  }, [])
  const [zoom, setZoom] = useState(1)
  const [baseScale, setBaseScale] = useState(1)
  const [curPage, setCurPage] = useState(1)
  const [numPages, setNumPages] = useState(0)
  // 已打开文献的下拉选择（替代顶部标签条）：点开列表切换/关闭
  const [tabsOpen, setTabsOpen] = useState(false)
  useEffect(() => {
    if (!tabsOpen) return
    const h = (e: MouseEvent): void => {
      if (!(e.target as HTMLElement).closest('.tabselect')) setTabsOpen(false)
    }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [tabsOpen])

  // 全文搜索：索引惰性构建（首次打开搜索框时取全文），同 doc 复用
  const [findOpen, setFindOpen] = useState(false)
  const [findQ, setFindQ] = useState('')
  const [findHits, setFindHits] = useState<FindHit[]>([])
  const [findIdx, setFindIdx] = useState(0)
  const [findPhase, setFindPhase] = useState<'idle' | 'indexing' | 'ready'>('idle')
  const findIndexRef = useRef<Map<number, FindItem[]> | null>(null)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const docRef = useRef<any>(null)
  useEffect(() => {
    docRef.current = doc
  }, [doc])

  // ---------- 参考文献弹窗 ----------
  // 点击 PDF 里的 [n] 标记或文献表条目行 → 弹出该文献的元数据卡片（reflink.ts 负责解析与命中）
  const [refPop, setRefPop] = useState<{ x: number; y: number; num: number; raw: string } | null>(null)
  const refIdxRef = useRef<{ doc: any; index?: RefIndex; building?: Promise<RefIndex | null> } | null>(null)
  // 调试句柄：CDP 冒烟时直接读应用内索引（仅一个 ref 引用，运行时开销可忽略）
  ;(window as any).__refIdx = refIdxRef

  // References 索引按文档惰性构建（首次点击时），构建中/已建复用同一份
  const ensureRefIndex = useCallback((): Promise<RefIndex | null> => {
    const doc = docRef.current
    if (!doc) return Promise.resolve(null)
    let c = refIdxRef.current
    if (!c || c.doc !== doc) {
      c = { doc }
      refIdxRef.current = c
    }
    const cc = c
    if (!cc.building) {
      cc.building = buildRefIndex(doc)
        .then((idx) => {
          if (refIdxRef.current === cc) cc.index = idx
          return idx
        })
        .catch((e) => {
          console.error('[refidx] build failed:', e)
          return null
        })
    }
    return cc.building ?? Promise.resolve(cc.index ?? null)
  }, [])

  // 点击点落在哪条批注上。高亮层不拦截鼠标（选区可以跨过高亮起选），所以自己按矩形命中测试；
  // 后创建的叠在上面，倒序找
  const annotationAt = useCallback(
    (cx: number, cy: number): Highlight | null => {
      for (const [n, el] of pageRefs.current) {
        const r = el.getBoundingClientRect()
        if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) continue
        const x = (cx - r.left) / r.width
        const y = (cy - r.top) / r.height
        for (let i = hls.length - 1; i >= 0; i--) {
          const h = hls[i]
          if (h.page !== n) continue
          if (h.rects.some((rc) => x >= rc.x && x <= rc.x + rc.w && y >= rc.y && y <= rc.y + rc.h)) return h
        }
        return null
      }
      return null
    },
    [hls]
  )

  const onViewerClick = useCallback(
    (e: React.MouseEvent) => {
      // 搜索层与各类浮层有自己的交互；拖选（非折叠选区）不是点击
      if ((e.target as Element).closest('.find-layer, .pop, .page-note-mark')) return
      const sel = window.getSelection()
      if (sel && !sel.isCollapsed) return
      // 点在批注上：弹出批注卡（换色 / 写批注 / 解释翻译 / 删除）。
      // 以前是「点击即删」——想擦掉高亮的同时，选区里的字也选不了，误触即丢
      const ann = annotationAt(e.clientX, e.clientY)
      if (ann) {
        setNotePop(null)
        setAnnPop(ann.id)
        return
      }
      const hit = resolveRefClick(e.clientX, e.clientY)
      if (!hit) return
      void (async () => {
        const idx = await ensureRefIndex()
        if (!idx) return
        // 行内编号优先，其次整行反查条目（精确 → 模糊，文献表任意行可点）
        const entry = lookupEntry(idx, hit.num, hit.lineText)
        if (!entry) return
        closePops()
        setRefPop({ x: e.clientX, y: e.clientY, num: entry.num, raw: entry.raw })
      })()
    },
    [ensureRefIndex, annotationAt, closePops]
  )

  // ---------- 引用悬停高亮 ----------
  // 与点击共用同一套装配/匹配（高亮即所得）；索引在文档加载后台预热，悬停走同步路径
  const [refHover, setRefHover] = useState<{ x: number; y: number; w: number; h: number } | null>(null)
  const hotSpanRef = useRef<HTMLElement | null>(null)
  const lastHoverAt = useRef(0)
  const clearHover = useCallback(() => {
    setRefHover(null)
    if (hotSpanRef.current) {
      hotSpanRef.current.classList.remove('ref-hot')
      hotSpanRef.current = null
    }
  }, [])
  const onViewerMouseMove = useCallback(
    (e: React.MouseEvent) => {
      const now = Date.now()
      if (now - lastHoverAt.current < 40) return
      lastHoverAt.current = now
      if ((e.target as Element).closest('.hl, .find-layer')) {
        clearHover()
        return
      }
      const sel = window.getSelection()
      if (sel && !sel.isCollapsed) {
        clearHover()
        return
      }
      const idx = refIdxRef.current?.index
      if (!idx) {
        ensureRefIndex() // 首次悬停触发后台构建（加载文档后也会预热一次）
        clearHover()
        return
      }
      const hit = resolveRefHover(e.clientX, e.clientY, idx)
      if (hit) {
        setRefHover(hit.rect)
        if (hotSpanRef.current !== hit.span) {
          hotSpanRef.current?.classList.remove('ref-hot')
          hit.span.classList.add('ref-hot')
          hotSpanRef.current = hit.span
        }
      } else {
        clearHover()
      }
    },
    [clearHover, ensureRefIndex]
  )

  // ---------- 视图记忆（缩放 bug 修复）----------
  // 每篇文献记住自己的 baseScale/zoom/滚动位置：切走时快照，切回时原样恢复。
  // 窗口大小、侧栏开合在期间怎么变都不影响恢复值——「同一篇的缩放比例不变」由这条不变量保证；
  // 切换标签不再按当前窗宽重新适应宽度（旧实现切回即 refit + 回顶部，缩放和阅读位置全丢）
  const viewStateRef = useRef(new Map<number, { baseScale: number; zoom: number; scrollTop: number; page: number }>())
  const prevIdRef = useRef<number | null>(null)
  const zoomRef = useRef(1)
  const baseScaleRef = useRef(1)
  useEffect(() => {
    zoomRef.current = zoom
  }, [zoom])
  useEffect(() => {
    baseScaleRef.current = baseScale
  }, [baseScale])

  // 挂载滚动容器：Ctrl+滚轮缩放；不再在 resize 时重缩放/回跳（保持阅读位置）
  const attachScrollEl = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      setZoom((z) => Math.max(0.4, Math.min(3, z - e.deltaY * 0.0018)))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
  }, [])

  // 打开搜索框：立即聚焦输入；索引构建由下方 effect 兜底（doc 可能尚未就绪）
  const openFind = useCallback(() => {
    setFindOpen(true)
    setTimeout(() => findInputRef.current?.focus(), 30)
  }, [])

  // 搜索框开着但索引未建（首次打开 / 文档刚加载完）：后台逐页取全文建索引。
  // 只在 idle 态启动，失败停在 ready（无索引）不重试。
  // 不能用 cleanup cancelled：setFindPhase('indexing') 会触发本 effect 重跑，cleanup 把
  // 刚建好的索引丢掉（界面永远停在「建立索引…」）；过期索引用 docRef 比对丢弃
  useEffect(() => {
    if (!findOpen || !doc || findIndexRef.current || findPhase !== 'idle') return
    setFindPhase('indexing')
    void buildFindIndex(doc)
      .then((m) => {
        if (docRef.current !== doc) return // 已切文档：丢弃过期索引（新文档会重建）
        findIndexRef.current = m
        setFindPhase('ready')
      })
      .catch(() => {
        if (docRef.current === doc && !findIndexRef.current) setFindPhase('ready')
      })
  }, [findOpen, doc, findPhase])

  // 适应宽度：按「当前」阅读窗宽度重算基准比例（窗口缩放/侧栏拖宽后基准会过期）
  const fitWidth = useCallback(() => {
    const w = scrollRef.current?.clientWidth ?? 800
    const base = baseVwRef.current || 612
    setBaseScale(Math.max(0.5, Math.min(2.2, (w - 56) / base)))
    setZoom(1)
  }, [])

  // Cmd/Ctrl + -/=/0 缩放、Ctrl/Cmd+F 搜索（仅阅读模式可见时生效；chat 模式下快捷键归引用面板）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!visible) return
      if (!(e.ctrlKey || e.metaKey)) return
      if (e.key === '=' || e.key === '+') {
        e.preventDefault()
        setZoom((z) => Math.min(3, z + 0.15))
      } else if (e.key === '-') {
        e.preventDefault()
        setZoom((z) => Math.max(0.4, z - 0.15))
      } else if (e.key === '0') {
        e.preventDefault()
        fitWidth()
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault()
        openFind()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [visible, openFind, fitWidth])

  // 关键词（防抖）→ 全部命中：逐页跑等宽匹配，按页序输出
  useEffect(() => {
    const q = findQ.trim()
    if (!findOpen || !q) {
      setFindHits([])
      setFindIdx(0)
      return
    }
    if (findPhase !== 'ready') return
    const t = setTimeout(() => {
      const idx = findIndexRef.current
      if (!idx) return
      const hits: FindHit[] = []
      for (let n = 1; n <= (pageDims.length || 0); n++) {
        const items = idx.get(n)
        const dim = pageDims[n - 1]
        if (!items || !dim) continue
        const rects = findInPage(items, q, dim.w, dim.h)
        if (rects.length) hits.push({ page: n, rects })
      }
      setFindHits(hits)
      setFindIdx(0)
    }, 220)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findQ, findPhase, findOpen, doc, pageDims])

  const closeFind = useCallback(() => {
    setFindOpen(false)
    setFindQ('')
    setFindHits([])
    setFindIdx(0)
  }, [])

  const gotoHit = useCallback(
    (dir: 1 | -1) => {
      if (!findHits.length) return
      setFindIdx((i) => (i + dir + findHits.length) % findHits.length)
    },
    [findHits]
  )

  // 跳到当前命中（与引用跳转同款定位：页内 y 焦点 + 页码同步）
  const scrollToHit = useCallback(
    (hit: FindHit) => {
      const sc = scrollRef.current
      const el = pageRefs.current.get(hit.page)
      if (!sc || !el) return
      const scTop = sc.getBoundingClientRect().top
      const elTop = el.getBoundingClientRect().top - scTop + sc.scrollTop
      const focus = elTop + hit.rects[0].y * el.offsetHeight - sc.clientHeight * 0.35
      sc.scrollTo({ top: Math.max(0, focus), behavior: 'auto' })
      setCurPage(hit.page)
      curPageRef.current = hit.page
      onPageContext(textCache.current[hit.page] ?? '', hit.page)
    },
    [onPageContext]
  )

  const curHit = findHits.length ? findHits[Math.min(findIdx, findHits.length - 1)] : null
  useEffect(() => {
    if (curHit) scrollToHit(curHit)
    // 只在命中项/序号变化时跳转
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findIdx, findHits])

  // 按页分组的搜索高亮（当前命中单独一组渲染强调色）
  const findMap = useMemo(() => {
    const m = new Map<number, { rects: NormRect[]; cur: NormRect[] }>()
    if (!findOpen) return m
    for (const h of findHits) {
      const e = m.get(h.page) ?? { rects: [], cur: [] }
      e.rects.push(...h.rects)
      if (curHit === h) e.cur.push(...h.rects)
      m.set(h.page, e)
    }
    return m
  }, [findOpen, findHits, curHit])

  useEffect(() => {
    // 切走时快照上一篇的视图：此刻 DOM 还是旧文档，scrollTop/缩放状态都仍属于它
    const prevId = prevIdRef.current
    prevIdRef.current = active?.paper.id ?? null
    if (prevId !== null && prevId !== (active?.paper.id ?? null)) {
      const m = viewStateRef.current
      if (m.size > 40) m.delete(m.keys().next().value as number)
      m.set(prevId, {
        baseScale: baseScaleRef.current,
        zoom: zoomRef.current,
        scrollTop: scrollRef.current?.scrollTop ?? 0,
        page: curPageRef.current
      })
    }
    setDoc(null)
    setPageDims([])
    setNumPages(0)
    setError('')
    closePops()
    textCache.current = {}
    // 换文档：搜索索引作废、结果清空（搜索框保持打开状态便于连续检索新文档）
    findIndexRef.current = null
    setFindPhase('idle')
    setFindHits([])
    setFindIdx(0)
    setRefPop(null)
    refIdxRef.current = null
    invalidateRefLayout()
    // 批注与笔记镜像跟着换论文（没有打开的论文就清空）
    void loadAnnotations(active ? active.paper.id : null)
    if (!active) return
    let cancelled = false
    void (async () => {
      try {
        const buf = await window.api.readPdf(active.paper.path)
        // 兼容 dev(http) 与打包(file://) 两种环境的静态资源基路径
        const assetBase = window.location.href.replace(/[^/]*$/, '')
        const d = await pdfjsLib.getDocument({
          data: new Uint8Array(buf),
          standardFontDataUrl: `${assetBase}standard_fonts/`,
          cMapUrl: `${assetBase}cmaps/`,
          cMapPacked: true
        }).promise
        if (cancelled) {
          void d.destroy()
          return
        }
        // 预取每页尺寸：未渲染页也能占出真实高度，页码跳转/滚动条才准确
        const metas: Array<{ w: number; h: number }> = []
        for (let n = 1; n <= d.numPages; n++) {
          const pg = await d.getPage(n)
          const vp = pg.getViewport({ scale: 1 })
          metas.push({ w: vp.width, h: vp.height })
        }
        if (cancelled) {
          void d.destroy()
          return
        }
        setPageDims(metas)
        // 适应宽度按「最宽页」计算：混排尺寸的 PDF（横版插页等）在 100% 时也不会溢出横向滚动
        baseVwRef.current = metas.reduce((m, x) => Math.max(m, x.w), 0) || 612
        const saved = viewStateRef.current.get(active.paper.id)
        setDoc(d)
        setNumPages(d.numPages)
        // 文献索引后台预热：悬停/点击首击即有高亮与元数据（构建在 pdf.js worker，不卡 UI）
        setTimeout(() => {
          if (docRef.current === d) void ensureRefIndex()
        }, 1200)
        if (saved) {
          // 切回已打开过的文献：缩放与滚动位置原样恢复（哪怕窗口/面板已变——这正是「比例不变」）
          setBaseScale(saved.baseScale)
          setZoom(saved.zoom)
          setCurPage(saved.page)
          curPageRef.current = saved.page
          requestAnimationFrame(() => {
            const sc = scrollRef.current
            if (!sc || docRef.current !== d) return
            sc.scrollTo({ top: Math.max(0, saved.scrollTop) })
          })
        } else {
          const w = scrollRef.current?.clientWidth ?? 800
          setBaseScale(Math.max(0.5, Math.min(2.2, (w - 56) / baseVwRef.current)))
          setCurPage(1)
          scrollRef.current?.scrollTo({ top: 0 })
          curPageRef.current = 1
          // 首次打开 fit 时纵向滚动条尚未出现，算出的基准会宽出一个滚动条宽度；
          // 布局稳定后校正一次（仅首开这一次，之后窗口/面板怎么变都不再自动缩放）
          requestAnimationFrame(() => {
            const sc = scrollRef.current
            if (!sc || docRef.current !== d) return
            const w1 = sc.clientWidth
            if (w1 > 0 && Math.abs(w1 - w) > 1) {
              setBaseScale(Math.max(0.5, Math.min(2.2, (w1 - 56) / baseVwRef.current)))
            }
          })
        }
      } catch (e) {
        setError(String(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [active?.paper.id])

  const scale = baseScale * zoom

  // 换论文后销毁上一份 pdf.js 文档：它持有 worker 与页面缓存，不销毁的话这次会话里开过的每篇
  // 都会留在内存里。等 doc 状态变了再销毁——此时页面组件已经换成新文档（或空态），不会打断渲染
  const prevDocRef = useRef<any>(null)
  useEffect(() => {
    const prev = prevDocRef.current
    prevDocRef.current = doc
    if (prev && prev !== doc) void prev.destroy().catch(() => {})
  }, [doc])
  // 关掉最后一个标签页导致 PdfViewer 卸载时：销毁最后一份文档并清空批注镜像（避免侧栏残留角标）
  useEffect(
    () => () => {
      if (prevDocRef.current) {
        void prevDocRef.current.destroy().catch(() => {})
        prevDocRef.current = null
      }
      void loadAnnotations(null)
    },
    []
  )

  // 缩放变化时弹窗锚点已失效（内容重排），直接关闭；悬停高亮与矩形缓存同样作废
  useEffect(() => {
    invalidateRefLayout()
    setRefPop(null)
    closePops()
    clearHover()
  }, [zoom, baseScale, clearHover, closePops])

  // 横向滚动按需开启：最宽页放得下时禁止横滚（消除 fit 状态下右侧空白可滑的问题）。
  // ResizeObserver 盯容器本身：窗口缩放、侧栏拖宽都会触发重算
  const [xScroll, setXScroll] = useState(false)
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !pageDims.length) return
    const check = (): void => {
      const maxW = pageDims.reduce((m, d) => Math.max(m, d.w), 0)
      setXScroll(maxW * scale > el.clientWidth - 56 + 2)
    }
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [scale, pageDims])

  // 只滚动 .viewer-scroll 自身：scrollIntoView 会连带滚动 overflow:hidden 的祖先
  // （.shell/.workspace），把标题栏顶出窗口外。长距离跳页用瞬时滚动（平滑滚动
  // 在懒渲染内容变化时会被 Chromium 静默取消）
  const scrollToPage = useCallback(
    (n: number) => {
      const sc = scrollRef.current
      const el = pageRefs.current.get(n)
      if (!sc || !el) return
      const top = el.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop
      const dist = Math.abs(top - sc.scrollTop)
      sc.scrollTo({ top, behavior: dist > sc.clientHeight * 2 ? 'auto' : 'smooth' })
      // 跳页立即同步页码指示（窗口被遮挡时 scroll 事件不会触发）
      setCurPage(n)
      curPageRef.current = n
      onPageContext(textCache.current[n] ?? '', n)
    },
    [onPageContext]
  )

  const goToPage = useCallback(
    (n: number) => {
      if (!numPages) return
      scrollToPage(Math.max(1, Math.min(numPages, n)))
    },
    [numPages, scrollToPage]
  )

  // 把当前选区保存为批注（高亮）。颜色缺省用上次用过的——连续划词不必每次重选
  const highlight = useCallback(
    async (color?: HlColor): Promise<Highlight | null> => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || !active) return null
      const range = sel.getRangeAt(0)
      let node: Node | null = range.startContainer
      let wrap: HTMLElement | null = null
      while (node) {
        if (node instanceof HTMLElement && node.classList.contains('page-wrap')) {
          wrap = node
          break
        }
        node = node.parentNode
      }
      if (!wrap) return null
      let pageNum = 0
      for (const [n, el] of pageRefs.current.entries()) if (el === wrap) pageNum = n
      if (!pageNum) return null
      const wrapRect = wrap.getBoundingClientRect()
      const rects = [...range.getClientRects()]
        .filter((r) => r.width > 1 && r.height > 1 && r.bottom >= wrapRect.top - 2 && r.top <= wrapRect.bottom + 2)
        .map((r) => ({
          x: (r.left - wrapRect.left) / wrapRect.width,
          y: (r.top - wrapRect.top) / wrapRect.height,
          w: r.width / wrapRect.width,
          h: r.height / wrapRect.height
        }))
      if (rects.length === 0) return null
      const text = normalizeSelText(sel.toString())
      sel.removeAllRanges()
      const c = color ?? getLastColor()
      setLastColor(c)
      closePops()
      return addAnnotation(pageNum, rects, text, c)
    },
    [active, closePops]
  )

  useImperativeHandle(ref, () => ({
    scrollToPage,
    highlight,
    async annotate() {
      const item = await highlight()
      if (item) setAnnPop(item.id)
    },
    focusAnnotation(id: number) {
      const h = hls.find((x) => x.id === id)
      if (!h) return
      const sc = scrollRef.current
      const pageEl = pageRefs.current.get(h.page)
      const r0 = h.rects[0]
      if (sc && pageEl && r0) {
        const scTop = sc.getBoundingClientRect().top
        const elTop = pageEl.getBoundingClientRect().top - scTop + sc.scrollTop
        const focus = elTop + r0.y * pageEl.offsetHeight - sc.clientHeight * 0.35
        sc.scrollTo({ top: Math.max(0, focus), behavior: Math.abs(focus - sc.scrollTop) > sc.clientHeight * 2 ? 'auto' : 'smooth' })
        setCurPage(h.page)
        curPageRef.current = h.page
        onPageContext(textCache.current[h.page] ?? '', h.page)
      } else {
        scrollToPage(h.page)
      }
      // 滚到位后让这条高亮闪两下（不弹批注卡：笔记页里本来就能直接编辑）
      window.setTimeout(() => {
        const el = pageRefs.current.get(h.page)?.querySelector(`[data-ann="${id}"]`)
        if (!el) return
        el.classList.add('pulse')
        window.setTimeout(() => el.classList.remove('pulse'), 1900)
      }, 260)
    },
    getCurrentPage: () => curPageRef.current,
    zoomBy(delta: number) {
      setZoom((z) => Math.max(0.4, Math.min(3, z + delta)))
    },
    zoomReset() {
      fitWidth()
    }
  }))

  // 引用跳转：snippet 精确定位到页内被引段落（多行高亮带渐隐）→ 无 snippet /
  // 未命中时用「问题 + 回答上下文」关键词定位（可能落到相邻页），否则停在该页顶部
  useEffect(() => {
    if (doc && pendingJump && active && pendingJump.slug === active.paper.slug) {
      let cancelled = false
      const t = setTimeout(() => {
        const pg = Math.max(1, Math.min(numPages || pendingJump.page, pendingJump.page))
        const sc = scrollRef.current
        if (!sc) return
        void (async () => {
          let hitPage = pg
          let el = pageRefs.current.get(hitPage)
          let hit = pendingJump.snippet ? await locateSnippet(doc, pg, pendingJump.snippet).catch(() => null) : null
          if (!hit && pendingJump.probe) {
            const kh = await locateByKeywords(doc, pg, pendingJump.probe).catch(() => null)
            if (kh) {
              hit = kh.hit
              hitPage = kh.page
              el = pageRefs.current.get(hitPage) ?? el
            }
          }
          if (cancelled) return
          if (!el) return
          const scTop = sc.getBoundingClientRect().top
          const elTop = el.getBoundingClientRect().top - scTop + sc.scrollTop
          const focus = hit ? elTop + hit.top * el.offsetHeight - sc.clientHeight * 0.3 : elTop
          sc.scrollTo({ top: Math.max(0, focus), behavior: 'auto' })
          setCurPage(hitPage)
          curPageRef.current = hitPage
          onPageContext(textCache.current[hitPage] ?? '', hitPage)
          if (hit) flashHit(el, hit)
          onJumped()
        })()
      }, 350)
      return () => {
        cancelled = true
        clearTimeout(t)
      }
    }
  }, [doc, pendingJump, active, numPages, onPageContext, onJumped])

  const onScroll = useCallback(() => {
    clearHover() // 悬停高亮与弹窗都是固定定位，滚动即失效
    setRefPop(null)
    closePops()
    const sc = scrollRef.current
    if (!sc) return
    // 用视口相对位置判定当前页（offsetTop 受 offsetParent 影响，不可靠）
    const scTop = sc.getBoundingClientRect().top
    for (let n = 1; n <= numPages; n++) {
      const el = pageRefs.current.get(n)
      if (el && el.getBoundingClientRect().bottom > scTop + 80) {
        setCurPage(n)
        curPageRef.current = n
        onPageContext(textCache.current[n] ?? '', n)
        return
      }
    }
  }, [numPages, onPageContext, clearHover, closePops])

  const onMouseUp = useCallback(
    (e: React.MouseEvent) => {
      const sel = window.getSelection()
      const text = normalizeSelText(sel?.toString() ?? '')
      if (!sel || sel.isCollapsed || text.length < 2) return
      // 重新划选 = 换了一处关注点，收起上一条的批注卡
      closePops()
      const range = sel.getRangeAt(0)
      const rect = range.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) return
      // 浮条放选区上方（页顶放不下则放下方），x 用选区左缘——居中偏移会盖住下一行文字
      const barTop = rect.top > 54 ? rect.top - 42 : rect.bottom + 8
      onSelect(text, rect.left, barTop)
    },
    [onSelect, closePops]
  )

  // 正在弹出的批注卡 / 页面笔记（批注刚被删掉时镜像里找不到，浮层随之消失）
  const annPopItem = annPop !== null ? (hls.find((x) => x.id === annPop) ?? null) : null
  const notePopItem = notePop !== null ? (notes.find((x) => x.id === notePop) ?? null) : null
  // 批注卡的锚点：高亮首行矩形在视口里的位置（由页面元素实测，与缩放无关）
  const anchorOf = (a: Highlight): Anchor => {
    const el = pageRefs.current.get(a.page)
    const r = a.rects[0]
    if (!el || !r) return { left: window.innerWidth / 2, top: 96, bottom: 96 }
    const pr = el.getBoundingClientRect()
    return { left: pr.left + r.x * pr.width, top: pr.top + r.y * pr.height, bottom: pr.top + (r.y + r.h) * pr.height }
  }
  // 页面笔记浮层的锚点：页面右上角的笔记标记处
  const noteAnchorOf = (page: number): Anchor => {
    const pr = pageRefs.current.get(page)?.getBoundingClientRect()
    return pr ? { left: pr.right - 40, top: pr.top + 34, bottom: pr.top + 34 } : { left: 120, top: 96, bottom: 96 }
  }
  // 批注按页归组（渲染时每页只取自己那组）
  const hlsByPage = useMemo(() => {
    const m = new Map<number, Highlight[]>()
    for (const h of hls) m.set(h.page, [...(m.get(h.page) ?? []), h])
    return m
  }, [hls])
  const pageNotesByPage = useMemo(() => {
    const m = new Map<number, Note[]>()
    for (const n of notes) if (n.page != null) m.set(n.page, [...(m.get(n.page) ?? []), n])
    return m
  }, [notes])

  if (!active) {
    return (
      <div className="pdf-pane">
        <div className="empty-viewer">
          <div className="big-icon">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <path d="M14 2.5H7a2 2 0 0 0-2 2v15a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7.5l-5-5z" />
              <path d="M14 2.5v5h5" />
              <path d="M9 13h6M9 17h4" />
            </svg>
          </div>
          <div className="headline">从左侧选择一篇论文开始阅读</div>
          <div className="tip">
            选中文字即可 <span className="kbd">翻译</span> <span className="kbd">解释</span> <span className="kbd">追问</span>；右侧面板支持当前论文与全库 RAG 问答，回答自带页码引用。
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="pdf-pane">
      <div className="viewer-toolbar">
        <div
          className="tabselect"
          onClick={() => setTabsOpen((o) => !o)}
          title={tabs.length > 1 ? `已打开 ${tabs.length} 篇，点击切换` : '当前文献'}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.7 }}>
            <path d="M8 6h13M8 12h13M8 18h13" />
            <path d="M3.5 6h.01M3.5 12h.01M3.5 18h.01" />
          </svg>
          <b>{active.paper.title}</b>
          {tabs.length > 1 && <span className="tabselect-n">{tabs.length}</span>}
          <svg className={`chev ${tabsOpen ? 'open' : ''}`} width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M9 18l6-6-6-6" />
          </svg>
          {tabsOpen && (
            <div className="tabselect-menu">
              {tabs.map((t) => (
                <div
                  key={t.paper.id}
                  className={`tabselect-item ${t.paper.id === activeId ? 'on' : ''}`}
                  onClick={() => {
                    onActivate(t.paper.id)
                    setTabsOpen(false)
                  }}
                >
                  <span className="ts-title">{t.paper.title}</span>
                  <span
                    className="x"
                    title="关闭"
                    onClick={(e) => {
                      e.stopPropagation()
                      onCloseTab(t.paper.id)
                    }}
                  >
                    ✕
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
        <span style={{ flex: 1 }} />
        <div className="seg" title="页面导航">
          <button onClick={() => goToPage(1)} disabled={curPage <= 1} title="首页">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 17l-5-5 5-5M18 17l-5-5 5-5" /></svg>
          </button>
          <button onClick={() => goToPage(curPage - 1)} disabled={curPage <= 1} title="上一页">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 18l-6-6 6-6" /></svg>
          </button>
          <span className="page-ind">
            {curPage} / {numPages || '…'}
          </span>
          <button onClick={() => goToPage(curPage + 1)} disabled={!numPages || curPage >= numPages} title="下一页">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 6l6 6-6 6" /></svg>
          </button>
          <button onClick={() => goToPage(numPages)} disabled={!numPages || curPage >= numPages} title="末页">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M13 7l5 5-5 5M6 7l5 5-5 5" /></svg>
          </button>
        </div>
        <div className="seg" title="缩放">
          <button onClick={() => setZoom((z) => Math.max(0.4, z - 0.15))}>−</button>
          <button onClick={fitWidth} title="适应宽度（点击自适应当前阅读窗）">{Math.round(scale * 100)}%</button>
          <button onClick={() => setZoom((z) => Math.min(3, z + 0.15))}>+</button>
        </div>
        <button className="tool-btn" title="笔记与批注（在右侧面板打开）" onClick={onOpenNotes}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M20 14.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h8.5z" />
            <path d="M15 20v-4a1 1 0 0 1 1-1h4M8 9h8M8 13h5" />
          </svg>
        </button>
        <button
          className={`tool-btn ${findOpen ? 'on' : ''}`}
          title={`搜索（${isMacKey()}F）`}
          onClick={() => (findOpen ? closeFind() : openFind())}
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" />
          </svg>
        </button>
      </div>
      {findOpen && (
        <div className="pdf-searchbar">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.55 }}>
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-3.5-3.5" />
          </svg>
          <input
            ref={findInputRef}
            className="pdf-search-input"
            placeholder="在本文档中搜索…"
            value={findQ}
            onChange={(e) => setFindQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                gotoHit(e.shiftKey ? -1 : 1)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                closeFind()
              }
            }}
          />
          <span className="pdf-search-count">
            {findPhase === 'indexing'
              ? '建立索引…'
              : !findQ.trim()
                ? `${numPages || '…'} 页`
                : findHits.length
                  ? `${Math.min(findIdx + 1, findHits.length)} / ${findHits.length}`
                  : findPhase === 'ready'
                    ? '无匹配'
                    : ''}
          </span>
          <button className="tool-btn" title="上一个（Shift+Enter）" disabled={!findHits.length} onClick={() => gotoHit(-1)}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M18 15l-6-6-6 6" /></svg>
          </button>
          <button className="tool-btn" title="下一个（Enter）" disabled={!findHits.length} onClick={() => gotoHit(1)}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>
          </button>
          <button className="tool-btn" title="关闭搜索（Esc）" onClick={closeFind}>✕</button>
        </div>
      )}
      <div
        className={`viewer-scroll ${xScroll ? 'x-auto' : ''}`}
        ref={attachScrollEl}
        onMouseUp={onMouseUp}
        onClick={onViewerClick}
        onMouseMove={onViewerMouseMove}
        onMouseLeave={clearHover}
        onScroll={onScroll}
      >
        {error && <div className="empty-viewer">PDF 打开失败：{error}</div>}
        {doc &&
          Array.from({ length: numPages }, (_, i) => (
            <PageView
              key={`${active.paper.id}-${i + 1}`}
              doc={doc}
              num={i + 1}
              scale={scale}
              dim={pageDims[i]}
              hls={hlsByPage.get(i + 1) ?? []}
              notes={pageNotesByPage.get(i + 1) ?? []}
              activeAnn={annPop}
              find={findMap.get(i + 1) ?? null}
              registerRef={(el) => {
                if (el) pageRefs.current.set(i + 1, el)
                else pageRefs.current.delete(i + 1)
              }}
              onPageText={(n, txt) => {
                textCache.current[n] = txt
                if (n === curPage) onPageContext(txt, n)
              }}
              onOpenNote={(id) => {
                setAnnPop(null)
                setNotePop(id)
              }}
              onOpenAnn={(id) => {
                setNotePop(null)
                setAnnPop(id)
              }}
            />
          ))}
      </div>
      {refHover && <div className="ref-hover" style={{ left: refHover.x, top: refHover.y, width: refHover.w, height: refHover.h }} />}
      {refPop && active && (
        <RefPopup
          x={refPop.x}
          y={refPop.y}
          num={refPop.num}
          raw={refPop.raw}
          papers={papers}
          category={active.paper.category}
          onOpenPaper={onOpenPaperBySlug}
          onClose={() => setRefPop(null)}
        />
      )}
      {annPopItem && (
        <AnnotationPopup
          key={annPopItem.id}
          annotation={annPopItem}
          anchor={anchorOf(annPopItem)}
          onChange={(patch) => void updateAnnotation(annPopItem.id, patch)}
          onDelete={() => void removeAnnotation(annPopItem.id)}
          onExplain={(t) => onAsk('explain', t)}
          onTranslate={(t) => onAsk('translate', t)}
          onClose={() => setAnnPop(null)}
        />
      )}
      {notePopItem && notePopItem.page != null && (
        <PageNotePopover
          key={notePopItem.id}
          note={notePopItem}
          anchor={noteAnchorOf(notePopItem.page)}
          onSave={(content) => void upsertNote({ id: notePopItem.id, page: notePopItem.page, content })}
          onDelete={() => void removeNote(notePopItem.id)}
          onClose={() => setNotePop(null)}
        />
      )}
    </div>
  )
})

interface PageViewProps {
  doc: any
  num: number
  scale: number
  dim?: { w: number; h: number }
  // 本页的批注 / 页面笔记，以及正弹出批注卡的那条
  hls: Highlight[]
  notes: Note[]
  activeAnn: number | null
  find: { rects: NormRect[]; cur: NormRect[] } | null
  registerRef: (el: HTMLDivElement | null) => void
  onPageText: (n: number, text: string) => void
  onOpenNote: (id: number) => void
  onOpenAnn: (id: number) => void
}

function PageView({ doc, num, scale, dim, hls, notes, activeAnn, find, registerRef, onPageText, onOpenNote, onOpenAnn }: PageViewProps): JSX.Element {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const textRef = useRef<HTMLDivElement>(null)
  const taskRef = useRef<any>(null)
  const [visible, setVisible] = useState(num <= 2)
  const renderedFor = useRef(0)

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => entries.forEach((en) => en.isIntersecting && setVisible(true)),
      { root: el.closest('.viewer-scroll'), rootMargin: '600px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [])

  useEffect(() => {
    if (!visible || !doc || renderedFor.current === scale) return
    let cancelled = false
    const prevTask = taskRef.current
    if (prevTask) {
      try { prevTask.cancel() } catch { /* already done */ }
    }
    void (async () => {
      try {
      const page = await doc.getPage(num)
      if (cancelled) return
      const viewport = page.getViewport({ scale })
      const canvas = canvasRef.current!
      const dpr = window.devicePixelRatio || 1
      canvas.width = Math.floor(viewport.width * dpr)
      canvas.height = Math.floor(viewport.height * dpr)
      canvas.style.width = `${Math.floor(viewport.width)}px`
      canvas.style.height = `${Math.floor(viewport.height)}px`
      const ctx = canvas.getContext('2d')!
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      const renderTask = page.render({
        canvas,
        canvasContext: ctx,
        viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined
      } as any)
      taskRef.current = renderTask
      await renderTask.promise
      if (cancelled) return
      // 文本层（划词的关键）：includeMarkedContent 默认 false——开启后 marked 容器嵌套
      // 会让部分 PDF 的 span 定位错乱（选区/高亮整体漂移），不跟随官方 viewer 的非常规用法
      const container = textRef.current!
      container.innerHTML = ''
      container.style.setProperty('--scale-factor', String(viewport.scale))
      const tl = new (pdfjsLib as any).TextLayer({
        textContentSource: page.streamTextContent({ includeMarkedContent: false, disableNormalization: true }),
        container,
        viewport
      })
      await tl.render()
      // 选择体验三处修正：
      // ① 移除 endOfContent（pdf.js 的「点空白全选」辅助层）——轻微向下过划就会
      //    扩展成整页选中，我们不需要该特性；
      // ② 剔除页边行号：两栏正文外侧极左/极右的短纯数字（1-4 位）；
      // ③ 剔除页边的纯空白 run：透明但占位，拖选扫过会出现「莫名的选中高亮」
      // （全文搜索/引用定位走 getTextContent，不受 DOM 清理影响）
      try {
        container.querySelector('.endOfContent')?.remove()
        const cw = container.clientWidth || 1
        for (const el of [...container.querySelectorAll('span')] as HTMLElement[]) {
          if (el.classList.contains('markedContent')) continue
          const txt = (el.textContent ?? '').trim()
          const isMarginJunk = txt === '' || /^\d{1,4}$/.test(txt)
          if (!isMarginJunk) {
            // 整段就是一个 [n] 标记：给个可点的视觉提示（解析/命中不依赖它，纯光标提示）
            if (/^\[\d{1,4}\]$/.test(txt)) el.classList.add('cite-mark')
            continue
          }
          const leftPct = parseFloat(el.style.left)
          const ratio = (!isNaN(leftPct) && el.style.left.includes('%') ? leftPct / 100 : el.offsetLeft / cw)
          if (ratio < 0.03 || ratio > 0.965) el.remove()
        }
      } catch {
        /* 文本层清理失败不影响阅读 */
      }
      if (cancelled) return
      const tc = await page.getTextContent()
      const txt = (tc.items as Array<{ str: string; hasEOL?: boolean }>)
        .map((it) => it.str + (it.hasEOL ? '\n' : ''))
        .join('')
        .replace(/[ \t]+\n/g, '\n')
      renderedFor.current = scale
      onPageText(num, txt)
      } catch (e) {
        if (!String(e).toLowerCase().includes('cancel')) {
          console.error(`[page ${num}] render failed:`, e)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [visible, doc, scale, num])

  // 卸载时取消进行中的渲染任务
  useEffect(() => {
    return () => {
      try { taskRef.current?.cancel() } catch { /* noop */ }
    }
  }, [])

  return (
    <div
      className="page-wrap"
      data-page={num}
      ref={(el) => { registerRef(el); (wrapRef as any).current = el }}
      style={dim ? { width: Math.floor(dim.w * scale), height: Math.floor(dim.h * scale) } : undefined}
    >
      <canvas ref={canvasRef} style={dim ? { width: Math.floor(dim.w * scale), height: Math.floor(dim.h * scale) } : undefined} />
      <div className="textLayer" ref={textRef} />
      {/* 高亮层置于文本层之上，但不拦截鼠标：选区可以跨过高亮起选；
          点击由阅读器按矩形命中（annotationAt）后弹出批注卡 */}
      <div className="hl-layer" data-n={hls.length}>
        {hls.map((h) => (
          <div key={h.id} className={`hl-group ${activeAnn === h.id ? 'active' : ''}`} data-ann={h.id}>
            {h.rects.map((r, i) => (
              <div
                key={i}
                className="hl"
                data-color={h.color}
                style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }}
              />
            ))}
            {/* 写了批注的高亮在行尾挂一枚小标记：一眼看得出这里有话，点击直达批注卡 */}
            {h.note.trim() && h.rects[0] && (
              <span
                className="hl-note-mark"
                data-color={h.color}
                title={h.note.slice(0, 80)}
                style={{ left: `${Math.min(h.rects[0].x + h.rects[0].w + 0.004, 0.982) * 100}%`, top: `${h.rects[0].y * 100}%` }}
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenAnn(h.id)
                }}
              />
            )}
          </div>
        ))}
        {/* 页面笔记：页面右上角的标记，点击就地编辑 */}
        {notes.map((n, i) => (
          <button
            key={n.id}
            type="button"
            className="page-note-mark"
            style={{ right: `${8 + i * 22}px` }}
            title={`第 ${num} 页笔记（点击编辑）：${n.content.slice(0, 80)}`}
            onClick={(e) => {
              e.stopPropagation()
              onOpenNote(n.id)
            }}
          >
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M19 12.5V6a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5.5z" />
              <path d="M14 20v-4a1 1 0 0 1 1-1h4" />
            </svg>
          </button>
        ))}
      </div>
      {/* 全文搜索高亮层：全部命中淡黄，当前命中强调 */}
      {find && (
        <div className="find-layer">
          {find.rects.map((r, i) => (
            <div key={`a${i}`} className="find-hl" style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }} />
          ))}
          {find.cur.map((r, i) => (
            <div key={`c${i}`} className="find-hl cur" style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` }} />
          ))}
        </div>
      )}
    </div>
  )
}

export default PdfViewer
