import { useState, type ComponentType } from 'react'
import { useStudio } from './state/context'
import type { StudioState } from './state/types'
import { Header } from './chrome/Header'
import { Hint } from './chrome/Hint'
import { Panel } from './chrome/Panel'
import { PanelBoundary } from './chrome/PanelBoundary'
import { PanelTabs } from './chrome/PanelTabs'
import { Tour } from './chrome/Tour'
import { useGlobalShortcuts } from './chrome/useGlobalShortcuts'
import { useLayoutMode } from './chrome/useLayoutMode'
import { Editor } from './editor/Editor'
import { EditDiffStrip } from './insight/EditDiffStrip'
import { ProfilePanel } from './insight/ProfilePanel'
import { BugFinder } from './panels/BugFinder'
import { CallStack } from './panels/CallStack'
import { Console } from './panels/Console'
import { HeapGraph } from './panels/HeapGraph'
import { Variables } from './panels/Variables'
import { StripChart } from './timeline/StripChart'
import { TapeCounter } from './timeline/TapeCounter'
import { Transport } from './timeline/Transport'
import './chrome/layout.css'

type PanelId = 'stack' | 'variables' | 'heap' | 'console' | 'bugs' | 'profile'

interface InstrumentPanel {
  readonly id: PanelId
  readonly title: string
  readonly Component: ComponentType
}

const CONSOLE: InstrumentPanel = { id: 'console', title: 'Console', Component: Console }

/** The desktop instrument column, top to bottom. Room is shared by weight in layout.css. */
const COLUMN_PANELS: readonly InstrumentPanel[] = [
  { id: 'stack', title: 'Call stack', Component: CallStack },
  { id: 'variables', title: 'Variables', Component: Variables },
  { id: 'heap', title: 'Heap', Component: HeapGraph },
  { id: 'bugs', title: 'Bug finder', Component: BugFinder },
  { id: 'profile', title: 'Profile', Component: ProfilePanel },
]

/** Tablet and phone show every panel, the console included, as tabs. */
const TABBED_PANELS: readonly InstrumentPanel[] = [...COLUMN_PANELS, CONSOLE]

/**
 * The studio: header, editor (with the console beneath it on desktop) and instruments,
 * transport, and the strip chart along the bottom.
 */
export function App() {
  useGlobalShortcuts()
  const mode = useLayoutMode()
  const [collapsed, toggle] = useCollapsedPanels(
    useStudio((s) => s.bugFinder.reveal),
    useStudio(tourOnVariables),
  )
  // The outlined control of the tour's step, until the user has used it.
  const pointing = useStudio((s) => (s.tour === null || s.tour.done ? undefined : s.tour.step))
  const touring = useStudio((s) => s.tour !== null)
  const desktop = mode === 'desktop'
  return (
    <div
      className="app"
      data-layout={mode}
      data-touring={touring || undefined}
      data-tour={pointing}
      data-console-collapsed={desktop && collapsed.has('console')}
    >
      <div className="app-header">
        <Header />
      </div>
      <section className="app-editor" aria-label="Program editor">
        <PanelBoundary name="The editor">
          <Editor />
        </PanelBoundary>
      </section>
      {desktop && (
        <div className="app-console">
          <Panel
            title={CONSOLE.title}
            className="app-panel app-panel-console"
            collapsed={collapsed.has('console')}
            onToggle={() => toggle('console')}
          >
            <Console />
          </Panel>
        </div>
      )}
      <div className="app-instruments">
        {desktop ? <StackedPanels collapsed={collapsed} toggle={toggle} /> : <TabbedPanels />}
      </div>
      <div className="app-hint">
        <Hint />
        <Tour />
        <PanelBoundary name="The behaviour diff">
          <EditDiffStrip />
        </PanelBoundary>
      </div>
      <div className="app-transport" role="group" aria-label="Transport">
        <PanelBoundary name="The transport">
          <Transport />
          <TapeCounter />
        </PanelBoundary>
      </div>
      <section className="app-chart" aria-label="Strip chart">
        <PanelBoundary name="The strip chart">
          <StripChart />
        </PanelBoundary>
      </section>
    </div>
  )
}

/**
 * The bug finder and the profile start collapsed (the profile is computed only while it is open);
 * the bug finder opens whenever it is revealed (`reveal` changes), and the variables when the
 * guided tour comes to them (`touring`).
 */
function useCollapsedPanels(
  reveal: number,
  touring: boolean,
): [ReadonlySet<PanelId>, (id: PanelId) => void] {
  const [collapsed, setCollapsed] = useState<ReadonlySet<PanelId>>(
    () => new Set(['bugs', 'profile']),
  )
  const [revealed, setRevealed] = useState(reveal)
  if (revealed !== reveal) {
    setRevealed(reveal)
    if (collapsed.has('bugs')) setCollapsed(without(collapsed, 'bugs'))
  }
  const [toured, setToured] = useState(touring)
  if (toured !== touring) {
    setToured(touring)
    if (touring) setCollapsed(without(collapsed, 'variables'))
  }
  const toggle = (id: PanelId) =>
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  return [collapsed, toggle]
}

function without(panels: ReadonlySet<PanelId>, id: PanelId): ReadonlySet<PanelId> {
  return new Set([...panels].filter((panel) => panel !== id))
}

/** The tour's steps after the first are about the Variables panel. */
function tourOnVariables(state: StudioState): boolean {
  return state.tour !== null && state.tour.step !== 'rewind'
}

function StackedPanels(props: { collapsed: ReadonlySet<PanelId>; toggle: (id: PanelId) => void }) {
  return (
    <div className="app-stack">
      {COLUMN_PANELS.map(({ id, title, Component }) => (
        <Panel
          key={id}
          title={title}
          className={`app-panel app-panel-${id}`}
          collapsed={props.collapsed.has(id)}
          onToggle={() => props.toggle(id)}
        >
          <Component />
        </Panel>
      ))}
    </div>
  )
}

function TabbedPanels() {
  // Revealing the bug finder (from the header) opens the tab strip on it; the guided tour opens it
  // on the variables. Each opening is a new strip.
  const reveal = useStudio((s) => s.bugFinder.reveal)
  const touring = useStudio(tourOnVariables)
  const [opened, setOpened] = useState<{
    reveal: number
    touring: boolean
    count: number
    on: PanelId
  }>({
    reveal,
    touring,
    count: 0,
    on: reveal > 0 && !touring ? 'bugs' : 'variables',
  })
  if (opened.reveal !== reveal || opened.touring !== touring) {
    const on = opened.reveal !== reveal ? 'bugs' : touring ? 'variables' : null
    setOpened({
      reveal,
      touring,
      count: opened.count + (on === null ? 0 : 1),
      on: on ?? opened.on,
    })
  }
  const panels = TABBED_PANELS.map(({ id, title, Component }) => ({
    id,
    title,
    content: <Component />,
  }))
  return <PanelTabs key={opened.count} panels={panels} initial={opened.on} />
}
