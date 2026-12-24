import type { KEdge, KNode } from '../types'

export const NODE_WIDTH = 220
export const NODE_HEIGHT = 60

// Numeric, so that web-2 comes before web-10.
export const byName = (a: { name: string }, b: { name: string }): number =>
  a.name.localeCompare(b.name, undefined, { numeric: true })

// Width to height of a packed block.
export const TARGET_ASPECT = 1.7
export const COMPONENT_GAP = 46

// A parent with at least this many leaf children gets them in a grid.
export const FANOUT_MIN = 5
export const LEAF_GAP_X = 18
export const LEAF_GAP_Y = 16
// Cards per column before an expanded block starts a new column.
export const LEAF_COL_MAX = 8
export const BLOCK_GAP = 30

// The shortest straight run before an edge may turn. It keeps the edge visibly leaving the right
// side and entering the left side of cards that are close together.
export const EDGE_STUB = 16

export const COLUMN_GAP = 80
export const COL_V_GAP = 18

export interface Point {
  x: number
  y: number
}

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

// A synthetic "+N more" pill, not a cluster object. Exclude it from counts, search, and keyboard
// steps.
export const COLLAPSE_KIND = '__collapse__'

export interface CollapseMeta {
  key: string // prefixed by container type, such as "kind:Pod"
  groupKind: string
  hidden: KNode[] // also set when expanded, although the cards are then visible
  expanded: boolean
  // The subtrees folded with `hidden`. The pill label does not count them, but the kind chips must.
  hiddenDescendants?: KNode[]
}

export interface PositionedNode extends KNode {
  // Center of the card, as in Dagre.
  x: number
  y: number
  width: number
  height: number
  collapse?: CollapseMeta
  // The fold that a visible card belongs to, so that one frame surrounds the siblings and their
  // pill.
  collapseGroup?: string
}

export interface PositionedEdge extends KEdge {
  points: Point[]
}

export interface Layout {
  nodes: PositionedNode[]
  edges: PositionedEdge[]
  width: number
  height: number
}

// Puts the current resource fields back on a layout that was computed from identities only, so a
// health change repaints the cards without a new layout.
export function withLiveNodes<L extends Layout>(layout: L, live: ReadonlyMap<string, KNode>): L {
  const current = (n: KNode) => live.get(n.id) ?? n
  return {
    ...layout,
    nodes: layout.nodes.map((n) =>
      n.collapse
        ? { ...n, collapse: { ...n.collapse, hidden: n.collapse.hidden.map(current), hiddenDescendants: n.collapse.hiddenDescendants?.map(current) } }
        : { ...n, ...live.get(n.id) },
    ),
  }
}

export interface Component {
  nodes: PositionedNode[]
  edges: PositionedEdge[]
  width: number
  height: number
}

// Room for the kind icon and label.
export const KIND_HEADER_HEIGHT = 30
