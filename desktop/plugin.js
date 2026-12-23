/**
 * «Контекст сессии» — значок в правом верхнем углу области чата (chat.overlay).
 * По клику открывается панель заполнения контекстного окна фокусированного
 * чата в духе OpenCode: процент и токены, попадания в кэш промпта, карта
 * категорий (treemap), прирост по ходам и две группы категорий — «Сессия»
 * (терминал, рассуждения, файлы, изображения, сообщения, …) и «Настройка и
 * правила» (системный промпт, определения инструментов, правила, навыки, MCP,
 * память).
 *
 * Источники данных:
 *  - host.state.focusedUsage — живые счётчики фокусированной сессии (без RPC);
 *  - RPC session.context_breakdown — системная часть (оценка Hermes);
 *  - ctx.rest('/breakdown?session_id=…') — разбивка разговора по частям
 *    сообщений (Python-бэкенд плагина, читает state.db только на чтение).
 * Итог калибруется по измеренному заполнению окна (gauge.context_used): если
 * оценка ниже замера — остаток уходит в «Нераспределено», если выше —
 * масштабируется к замеру.
 *
 * Путь: <hermes home>/desktop-plugins/context-window/plugin.js
 * ESM без сборки — только jsx() из react/jsx-runtime, не JSX-синтаксис.
 */

import {
  Button,
  Codicon,
  compactNumber,
  cn,
  host,
  Popover,
  PopoverContent,
  PopoverTrigger,
  useQuery,
  useValue,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useMemo, useState } from 'react'

const ID = 'context-window'

let pluginCtx = null

const CATEGORY_ICONS = {
  // «Сессия» (бэкенд /breakdown)
  shell: 'terminal',
  reasoning: 'sparkle',
  files: 'file-code',
  media: 'file-media',
  chat: 'comment-discussion',
  tools: 'tools',
  skills: 'lightbulb',
  agents: 'organization',
  notices: 'info',
  unattributed: 'question',
  // «Настройка и правила» (session.context_breakdown)
  conversation: 'comment-discussion',
  mcp: 'plug',
  memory: 'database',
  rules: 'law',
  subagent_definitions: 'organization',
  system_prompt: 'settings-gear',
  tool_definitions: 'tools',
}

const CATEGORY_LABELS = {
  conversation: 'Диалог',
  mcp: 'MCP',
  memory: 'Память',
  rules: 'Правила',
  skills: 'Навыки',
  subagent_definitions: 'Определения субагентов',
  system_prompt: 'Системный промпт',
  tool_definitions: 'Определения инструментов',
  unattributed: 'Нераспределено',
}

const TITLE = 'Контекст'
const ICON_LABEL = 'Контекст сессии'
const SESSION_GROUP = 'Сессия'
const SETUP_GROUP = 'Настройка и правила'

const isNum = value => typeof value === 'number' && Number.isFinite(value)

const fmtTokens = value => (isNum(value) ? compactNumber(value) : '—')

/** Процент заполнения окна: живой счётчик бэкенда, иначе считаем от used/max. */
function contextPercent(gauge) {
  if (!gauge.context_max || !isNum(gauge.context_used)) {
    return null
  }

  const raw = isNum(gauge.context_percent)
    ? gauge.context_percent
    : (gauge.context_used / gauge.context_max) * 100

  return Math.max(0, Math.min(100, Math.round(raw)))
}

/** `96.77%` — две цифры после запятой, как в панели OpenCode; 100% без хвоста. */
function cacheHitText(usage) {
  const pct = usage && usage.cache_hit_pct

  if (!isNum(pct)) {
    return ''
  }

  if (pct >= 99.995) {
    return '100%'
  }

  return `${pct.toFixed(2)}%`
}

/** Состояние кэша промпта: warmUntil — epoch-секунды, когда кэш остынет. */
function cacheState(warmUntil, nowMs) {
  if (!isNum(warmUntil)) {
    return null
  }

  const leftSec = Math.round(warmUntil - nowMs / 1000)

  if (leftSec <= 0) {
    return { live: false }
  }

  const minutes = Math.floor(leftSec / 60)
  const seconds = leftSec % 60

  return { live: true, text: minutes > 0 ? `${minutes}м` : `${seconds}с` }
}

/** Слияние живого счётчика и оценки бэкенда — как в штатной панели Hermes:
 *  оценка размера промпта (breakdown) уточняет занятость, но нулевое окно
 *  без агента не должно затирать живой замер. */
function mergeGauge(usage, breakdown) {
  if (!breakdown || (!breakdown.context_max && usage.context_used)) {
    return usage
  }

  const estimateOnly = !breakdown.context_max && !breakdown.context_used

  return {
    ...usage,
    ...breakdown,
    context_estimated: estimateOnly || breakdown.context_estimated,
    context_used: estimateOnly ? breakdown.estimated_total : breakdown.context_used,
  }
}

function sharePercent(tokens, total) {
  if (!isNum(tokens) || !isNum(total) || tokens <= 0 || total <= 0) {
    return 0
  }

  return Math.min(100, (tokens / total) * 100)
}

function formatSharePercent(tokens, total) {
  const percent = sharePercent(tokens, total)

  if (percent <= 0) {
    return '0%'
  }

  return percent < 1 ? '<1%' : `${Math.round(percent)}%`
}

// --- Treemap (slice-and-dice по процентам кадра, без замеров DOM) ---------

function layoutTreemap(items) {
  const rects = []

  const visit = (group, x, y, width, height) => {
    if (!group.length || width <= 0 || height <= 0) {
      return
    }

    if (group.length === 1) {
      rects.push({ ...group[0], height, width, x, y })
      return
    }

    const total = group.reduce((sum, item) => sum + item.tokens, 0) || 1
    let split = 1
    let running = group[0].tokens
    let bestDiff = Math.abs(running - total / 2)

    for (let index = 1; index < group.length - 1; index++) {
      running += group[index].tokens
      const diff = Math.abs(running - total / 2)

      if (diff < bestDiff) {
        bestDiff = diff
        split = index + 1
      }
    }

    const first = group.slice(0, split)
    const second = group.slice(split)
    const ratio = first.reduce((sum, item) => sum + item.tokens, 0) / total

    if (width >= height) {
      visit(first, x, y, width * ratio, height)
      visit(second, x + width * ratio, y, width * (1 - ratio), height)
    } else {
      visit(first, x, y, width, height * ratio)
      visit(second, x, y + height * ratio, width, height * (1 - ratio))
    }
  }

  visit(items, 0, 0, 100, 100)

  return rects
}

function Treemap({ categories, contextTotal }) {
  const items = useMemo(() => {
    const used = categories
      .filter(category => category.tokens > 0)
      .map(category => ({
        color: category.color,
        id: category.id,
        label: category.label,
        tokens: category.tokens,
      }))
      .sort((left, right) => right.tokens - left.tokens)

    const free = Math.max(0, contextTotal - used.reduce((sum, item) => sum + item.tokens, 0))

    return free > 0 ? [...used, { id: '__free__', label: 'Свободное место', tokens: free }] : used
  }, [categories, contextTotal])

  const rects = useMemo(() => layoutTreemap(items), [items])

  return jsx('div', {
    'aria-label': 'Карта контекста',
    className:
      'relative h-24 w-full overflow-hidden rounded-md border border-(--ui-stroke-tertiary) bg-(--ui-bg-elevated)',
    role: 'group',
    children: rects.map(rect => {
      const isFree = rect.id === '__free__'
      const label = `${rect.label}: ${isFree ? '' : '~'}${compactNumber(rect.tokens)} (${Math.max(
        0,
        Math.round(sharePercent(rect.tokens, contextTotal))
      )}%)`

      return jsx(
        'span',
        {
          'aria-label': label,
          className: 'absolute rounded-[3px] p-px',
          style: { height: `${rect.height}%`, left: `${rect.x}%`, top: `${rect.y}%`, width: `${rect.width}%` },
          title: label,
          children: jsx('span', {
            className: cn('block size-full rounded-[2px]', isFree && 'dither bg-(--ui-bg-elevated)'),
            style: isFree ? undefined : { background: rect.color },
          }),
        },
        rect.id
      )
    }),
  })
}

function TurnHistory({ history }) {
  const peak = Math.max(1, ...history.map(turn => turn.tokens))

  return jsxs('section', {
    className: 'flex flex-col gap-1.5',
    children: [
      jsxs('div', {
        className: 'flex items-baseline justify-between gap-2',
        children: [
          jsx('span', { className: 'font-medium text-foreground', children: 'Прирост по ходу диалога' }),
          jsx('span', {
            className: 'text-[0.6875rem] text-muted-foreground',
            children: `${history.length} ${history.length === 1 ? 'ход' : 'ходов'}`,
          }),
        ],
      }),
      jsx('div', {
        className: 'flex h-12 items-end gap-1',
        role: 'list',
        children: history.map(turn => {
          const label = `Ход ${turn.turn}: +${compactNumber(turn.tokens)}`
          const height = Math.max(turn.tokens > 0 ? 8 : 3, Math.round((turn.tokens / peak) * 100))

          return jsx(
            'div',
            {
              className: 'flex h-full min-w-0 flex-1 items-end',
              role: 'listitem',
              children: jsx('span', {
                'aria-label': label,
                className:
                  'block w-full min-w-px rounded-t-[3px] bg-(--ui-accent) opacity-80 transition-opacity hover:opacity-100',
                style: { height: `${Math.min(100, height)}%` },
                title: label,
              }),
            },
            turn.turn
          )
        }),
      }),
    ],
  })
}

function CategoryRows({ categories, contextTotal }) {
  return jsx('ul', {
    className: 'flex flex-col gap-2',
    children: categories.map(category => {
      const share = sharePercent(category.tokens, contextTotal)

      return jsxs(
        'li',
        {
          className: 'flex flex-col gap-1',
          children: [
            jsxs('div', {
              className: 'flex items-center justify-between gap-2',
              children: [
                jsxs('span', {
                  className: 'flex min-w-0 items-center gap-1.5',
                  children: [
                    jsx(Codicon, {
                      name: CATEGORY_ICONS[category.id] || 'symbol-misc',
                      size: '0.8125rem',
                      style: { color: category.color },
                    }),
                    jsx('span', { className: 'truncate text-foreground', children: category.label }),
                  ],
                }),
                jsxs('span', {
                  className: 'flex shrink-0 items-baseline gap-2 tabular-nums',
                  children: [
                    jsx('span', {
                      className: 'text-[0.6875rem] text-muted-foreground',
                      children: `~${compactNumber(category.tokens)}`,
                    }),
                    jsx('span', {
                      className: 'w-8 text-right text-[0.6875rem] font-medium text-foreground',
                      children: formatSharePercent(category.tokens, contextTotal),
                    }),
                  ],
                }),
              ],
            }),
            jsx('div', {
              className: 'h-1 overflow-hidden rounded-full bg-(--ui-bg-elevated)',
              children: jsx('span', {
                className: 'block h-full rounded-full',
                style: { background: category.color, width: `${share}%` },
              }),
            }),
          ],
        },
        category.id
      )
    }),
  })
}

function CategoryGroup({ categories, contextTotal, title }) {
  const total = categories.reduce((sum, category) => sum + Math.max(0, category.tokens), 0)

  return jsxs('section', {
    className: 'flex flex-col gap-2',
    children: [
      jsxs('div', {
        className: 'flex items-baseline justify-between gap-2',
        children: [
          jsx('span', { className: 'font-medium text-foreground', children: title }),
          jsx('span', {
            className: 'text-[0.6875rem] tabular-nums text-muted-foreground',
            children: `~${compactNumber(total)}`,
          }),
        ],
      }),
      jsx(CategoryRows, { categories, contextTotal }),
    ],
  })
}

function SegmentedBar({ categories, segmentTotal }) {
  return jsx('div', {
    className: cn(
      'flex h-1.5 overflow-hidden rounded-full',
      categories.length ? 'bg-(--ui-stroke-tertiary)' : 'dither bg-(--ui-bg-elevated)'
    ),
    children: categories.map(category =>
      jsx(
        'span',
        {
          className: 'h-full min-w-px',
          style: { background: category.color, width: `${(category.tokens / segmentTotal) * 100}%` },
        },
        category.id
      )
    ),
  })
}

// --- Панель ----------------------------------------------------------------

/** Системную часть считает Hermes (session.context_breakdown). */
function useSystemBreakdown(sessionId, busy, compressions) {
  const query = useQuery({
    queryKey: [ID, 'breakdown', sessionId || '', compressions],
    queryFn: () => host.request('session.context_breakdown', { session_id: sessionId }),
    enabled: Boolean(sessionId) && !busy,
    staleTime: 0,
    retry: 1,
  })
  const raw = query.data
  const breakdown = raw && (raw.context_max > 0 || (raw.categories && raw.categories.length)) ? raw : null

  return { breakdown, loading: query.isLoading }
}

/** Разговорную часть раскладывает Python-бэкенд плагина (state.db, read-only). */
function useConversationBuckets(storedId, busy, compressions) {
  const query = useQuery({
    queryKey: [ID, 'conversation', storedId || '', compressions],
    queryFn: () =>
      pluginCtx.rest(`/breakdown?session_id=${encodeURIComponent(storedId)}`, { timeoutMs: 15000 }),
    enabled: Boolean(storedId) && Boolean(pluginCtx) && !busy,
    staleTime: 0,
    retry: 1,
  })
  const data = query.data
  const ok = data && data.ok && Array.isArray(data.buckets)

  return {
    buckets: ok ? data.buckets : [],
    turns: ok && Array.isArray(data.turn_history) ? data.turn_history : [],
    loading: query.isLoading,
    error: data && data.ok === false ? String(data.error || '') : '',
  }
}

function ContextPanel() {
  const sessionId = useValue(host.state.focusedSessionId)
  const storedId = useValue(host.state.focusedStoredSessionId)
  const busy = useValue(host.state.busy)
  const usage = useValue(host.state.focusedUsage) || {}
  const compressions = usage.compressions || 0

  // Тик для обратного отсчёта кэша промпта (раз в 20 с, пока панель открыта).
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 20000)
    return () => clearInterval(timer)
  }, [])

  const { breakdown } = useSystemBreakdown(sessionId, busy, compressions)
  const conv = useConversationBuckets(storedId || sessionId, busy, compressions)

  const gauge = useMemo(() => mergeGauge(usage, breakdown), [usage, breakdown])

  // Системная группа: категории Hermes (системный промпт, инструменты, правила…).
  // «Диалог» Hermes выбрасываем: разговорную часть этот плагин раскладывает сам
  // (иначе транскрипт считался бы дважды — в обеих группах).
  const setupBase = useMemo(
    () =>
      ((breakdown && breakdown.categories) || [])
        .filter(category => category.id !== 'conversation')
        .map(category => ({
          ...category,
          label: category.label || CATEGORY_LABELS[category.id] || category.id,
        })),
    [breakdown]
  )

  // Калибровка «оценка → замер»: сумма всех категорий приводится к
  // измеренному заполнению окна (gauge.context_used), как в OpenCode.
  // Оценка по символам может отличаться от реальной токенизации провайдера в
  // любую сторону (кириллица, JSON, нестандартные токенизаторы), поэтому
  // масштабируем всегда, когда замер есть, — доли остаются, а сумма совпадает.
  const measured = isNum(gauge.context_used) ? gauge.context_used : 0

  const calibrated = useMemo(() => {
    const raw = [...conv.buckets, ...setupBase].filter(item => item.tokens > 0)
    const estimated = raw.reduce((sum, item) => sum + item.tokens, 0)
    const scale = measured > 0 && estimated > 0 ? measured / estimated : 1

    const convItems = conv.buckets
      .filter(item => item.tokens > 0)
      .map(item => ({ ...item, tokens: Math.max(1, Math.round(item.tokens * scale)) }))

    const setupItems = setupBase
      .filter(item => item.tokens > 0)
      .map(item => ({ ...item, tokens: Math.max(1, Math.round(item.tokens * scale)) }))

    convItems.sort((left, right) => right.tokens - left.tokens)
    setupItems.sort((left, right) => right.tokens - left.tokens)

    const rescaled = Boolean(measured > 0 && estimated > 0) && Math.abs(scale - 1) > 0.05

    return { convItems, setupItems, estimated, rescaled, scale }
  }, [conv.buckets, setupBase, measured])

  const categories = useMemo(
    () => [...calibrated.convItems, ...calibrated.setupItems],
    [calibrated]
  )

  const history = conv.turns
  const percent = contextPercent(gauge)
  const categoryTotal = categories.reduce((sum, category) => sum + Math.max(0, category.tokens), 0)
  const contextTotal = Math.max(gauge.context_max || 0, categoryTotal, measured || 0, 1)
  const segmentTotal = categoryTotal || measured || 1

  const summary = isNum(gauge.context_used)
    ? `${gauge.context_estimated ? '~' : ''}${fmtTokens(gauge.context_used)} / ${gauge.context_max ? fmtTokens(gauge.context_max) : '?'} токенов`
    : ''

  const hit = cacheHitText(usage)
  const cache = cacheState(usage.cache_warm_until, nowMs)
  const showCache = hit !== '' || cache !== null
  const loading = !calibrated.estimated && !categoryTotal

  return jsxs('div', {
    className: 'flex w-80 flex-col gap-3 p-3 text-[0.75rem]',
    children: [
      // Заголовок + строка «65% · 131k / 200k»
      jsxs('div', {
        className: 'flex flex-col gap-1.5',
        children: [
          jsxs('div', {
            className: 'flex items-center justify-between gap-2',
            children: [
              jsxs('span', {
                className: 'flex min-w-0 items-center gap-1.5 font-medium text-foreground',
                children: [
                  jsx(Codicon, { name: 'dashboard', size: '0.8125rem', className: 'shrink-0 text-muted-foreground' }),
                  jsx('span', { className: 'truncate', children: TITLE }),
                ],
              }),
              jsx('span', {
                className: 'shrink-0 text-[0.6875rem] tabular-nums text-muted-foreground',
                children: summary,
              }),
            ],
          }),
          jsx('div', {
            className: 'flex items-end gap-2',
            children:
              percent !== null
                ? jsxs('span', {
                    className: 'flex items-baseline gap-1 text-lg leading-none font-semibold tabular-nums text-foreground',
                    children: [
                      gauge.context_estimated
                        ? jsx('span', { className: 'text-[0.875rem] text-muted-foreground', children: '~' })
                        : null,
                      jsx('span', { children: `${percent}%` }),
                      jsx('span', { className: 'text-[0.6875rem] font-normal text-muted-foreground', children: 'занято' }),
                    ],
                  })
                : jsx('span', { className: 'text-[0.6875rem] text-muted-foreground', children: 'Нет данных о заполнении' }),
          }),
        ],
      }),

      jsx(SegmentedBar, { categories, segmentTotal }),

      showCache
        ? jsxs('div', {
            className:
              'flex items-center justify-between gap-2 rounded-md border border-(--ui-stroke-tertiary) bg-(--ui-bg-elevated) px-2 py-1.5',
            children: [
              jsxs('span', {
                className: 'flex min-w-0 items-center gap-1.5 text-[0.6875rem] text-muted-foreground',
                children: [
                  jsx(Codicon, { name: 'database', size: '0.75rem' }),
                  jsx('span', { className: 'truncate', children: 'Кэш промпта' }),
                ],
              }),
              jsxs('span', {
                className: 'flex shrink-0 items-center gap-2 text-[0.6875rem] tabular-nums',
                children: [
                  hit !== ''
                    ? jsxs('span', {
                        children: [
                          jsx('span', { className: 'font-medium text-foreground', children: hit }),
                          ' ',
                          jsx('span', { className: 'text-muted-foreground', children: 'попаданий' }),
                        ],
                      })
                    : null,
                  cache !== null
                    ? jsxs('span', {
                        className: cn(
                          'inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-medium',
                          cache.live ? 'bg-(--ui-green)/15 text-(--ui-green)' : 'bg-(--ui-bg-card) text-muted-foreground'
                        ),
                        children: [
                          jsx(Codicon, { name: cache.live ? 'flame' : 'circle-outline', size: '0.6875rem' }),
                          cache.live ? (cache.text ? `Активен · ${cache.text}` : 'Активен') : 'Холодный',
                        ],
                      })
                    : null,
                ],
              }),
            ],
          })
        : null,

      categories.length > 0 ? jsx(Treemap, { categories, contextTotal }) : null,
      history.length > 0 ? jsx(TurnHistory, { history }) : null,

      calibrated.convItems.length > 0
        ? jsx(CategoryGroup, { categories: calibrated.convItems, contextTotal, title: SESSION_GROUP })
        : null,

      calibrated.setupItems.length > 0
        ? jsx(CategoryGroup, { categories: calibrated.setupItems, contextTotal, title: SETUP_GROUP })
        : null,

      calibrated.rescaled
        ? jsx('p', {
            className: 'text-[0.6875rem] text-muted-foreground',
            children: `Доли — оценка по символам (${fmtTokens(calibrated.estimated)}), приведённая к замеру ${fmtTokens(measured)} токенов.`,
          })
        : null,

      loading && !usage.context_used
        ? jsx('p', { className: 'text-[0.6875rem] text-muted-foreground', children: 'Загрузка разбивки…' })
        : null,

      !loading && categories.length === 0 && !usage.context_used
        ? jsx('p', { className: 'text-[0.6875rem] text-muted-foreground', children: 'Данных контекста пока нет' })
        : null,
    ].filter(Boolean),
  })
}

function ContextIcon() {
  const [open, setOpen] = useState(false)

  return jsxs(Popover, {
    open,
    onOpenChange: setOpen,
    children: [
      jsx(PopoverTrigger, {
        asChild: true,
        children: jsx(Button, {
          'aria-label': ICON_LABEL,
          title: ICON_LABEL,
          className: 'portal-chrome-button',
          size: 'icon-titlebar',
          type: 'button',
          variant: 'ghost',
          children: jsx(Codicon, { name: 'dashboard', size: '0.9375rem' }),
        }),
      }),
      jsx(PopoverContent, {
        align: 'end',
        className: 'w-80 p-0',
        sideOffset: 8,
        children: jsx(ContextPanel, {}),
      }),
    ],
  })
}

/** Значок живёт в слое chat.overlay — он есть и в «портальном» (новом)
 *  оформлении, и в классическом, а titleBar.right в новом оформлении
 *  припаркован (скрыт). Слой растянут по области чата и
 *  `pointer-events-none`, поэтому кнопке нужны absolute-позиция в верхнем
 *  правом углу и pointer-events: auto. */
function ContextOverlayIcon() {
  return jsx('div', {
    className: 'pointer-events-auto',
    style: { position: 'absolute', right: 10, top: 6 },
    children: jsx(ContextIcon, {}),
  })
}

export default {
  id: ID,
  name: 'Контекст сессии',
  defaultEnabled: true,
  register(ctx) {
    pluginCtx = ctx
    ctx.register({ id: 'context-icon', area: 'chat.overlay', order: 100, render: () => jsx(ContextOverlayIcon, {}) })
  },
}
