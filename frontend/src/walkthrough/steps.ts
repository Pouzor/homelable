/**
 * Declarative Getting Started steps.
 *
 * `anchor` is a CSS selector for the element to ring/spotlight (undefined → the
 * overlay lights any open modal, or centers the card). `action` is a key resolved
 * against the walkthrough actions context on step enter (opens a modal, injects
 * demo data, selects nodes, …). `mode: 'full'` marks a backend-only step that is
 * filtered out of the standalone/public build. `link` renders a link in the card
 * (used for the closing "questions?" step).
 */
export type StepPlacement = 'center' | 'top' | 'bottom' | 'left' | 'right' | 'auto'

export interface TourStep {
  id: string
  title: string
  body: string
  anchor?: string
  placement?: StepPlacement
  action?: string
  mode?: 'full' | 'all'
  link?: { label: string; href: string }
}

export const STEPS: TourStep[] = [
  {
    id: 'welcome',
    title: 'Welcome to Homelable',
    body: 'Take a quick tour of the main features : scanning your network, managing devices, and building your canvas. You can skip anytime and restart later from Settings.',
    placement: 'center',
    mode: 'all',
  },
  {
    id: 'scan',
    title: 'Scan your network',
    body: 'Start here: run an IP scan to auto-discover devices on your network. Pick the ranges and ports, then launch, discovered devices land in your inventory for review.',
    anchor: '[data-tour="scan-network"]',
    placement: 'right',
    action: 'openScanConfig',
    mode: 'full',
  },
  {
    id: 'scan-history',
    title: 'Follow scan progress',
    body: 'Scan History shows every run live. A running scan updates in place with elapsed time and device count. You can stop it here too. (This is example data.)',
    placement: 'left',
    action: 'openScanHistoryDemo',
    mode: 'full',
  },
  {
    id: 'inventory',
    title: 'Review discovered devices',
    body: 'Discovered devices wait in your inventory. For each one you can approve it onto the canvas, hide it, or delete it, with detected services and vendor shown. (Example devices.)',
    placement: 'left',
    action: 'openInventoryDemo',
    mode: 'full',
  },
  {
    id: 'nodes',
    title: 'Your devices on the canvas',
    body: 'Devices you put in the canvas become nodes. Each shows live status, IP, hostname and running services. Drag to arrange them and draw links between them.',
    anchor: '.react-flow__node',
    placement: 'auto',
    mode: 'all',
  },
  {
    id: 'node-edit',
    title: 'Edit a device',
    body: 'Double-click any node to edit it: name, type, IP, the status-check method, appearance, and its parent (e.g. a VM inside a Proxmox host). Changes are yours until you Save.',
    placement: 'left',
    action: 'editFirstNode',
    mode: 'all',
  },
  {
    id: 'text-zone',
    title: 'Annotate with text & zones',
    body: 'Add free Text labels and Zones (colored rectangles) to document your layout to group a rack, mark a VLAN, or leave a note. Both live under the canvas actions.',
    anchor: '[data-tour="add-zone"]',
    placement: 'right',
    mode: 'all',
  },
  {
    id: 'grouping',
    title: 'Group related devices',
    body: 'Select multiple nodes, then Create Group to box them together and drag them as one. Perfect for a rack, a site, or a subnet.',
    anchor: '[data-tour="create-group"]',
    placement: 'left',
    action: 'selectTwoNodes',
    mode: 'all',
  },
  {
    id: 'rack',
    title: 'Map the physical side',
    body: 'A canvas can also be a Rack: real racks, the gear mounted in them, and the patch cables between their ports. Create one from the canvas switcher (New Canvas, Kind: Rack), drop a rack, mount devices with + Device, then hit Patch and drag from one port to another.',
    anchor: '[data-tour="canvas-switcher"]',
    placement: 'right',
    mode: 'all',
  },
  {
    id: 'docs',
    title: 'Document your homelab',
    body: 'Documentation sits beside the canvas, not inside a design: every device gets its own page, and the Library holds the runbooks, overviews and decisions that span several of them. A device is documented once and reads the same wherever it is drawn.',
    anchor: '[data-tour="documentation"]',
    placement: 'right',
    action: 'openDocumentation',
    mode: 'full',
  },
  {
    id: 'docs-write',
    title: 'Start from a template',
    body: 'New document opens a template picker — Runbook, Incident, Decision (ADR), Network overview and more, each with its sections already laid out. Write in Markdown, type [[ to link another document, and every page lists what links back to it. Earlier versions stay one click away.',
    anchor: '[data-tour="docs-new"]',
    placement: 'right',
    action: 'openDocumentation',
    mode: 'full',
  },
  {
    id: 'docs-devices',
    title: 'A page per device',
    body: 'Under Devices, every inventory entry has a page whose header is generated from the database — regenerate it after a change (the old body is kept in the history). Pivot the tree by zone, type, subnet, rack or tag, and reach a page straight from a node or an inventory row.',
    anchor: '[data-tour="docs-devices"]',
    placement: 'right',
    action: 'openDocumentation',
    mode: 'full',
  },
  {
    id: 'style',
    title: 'Make it yours',
    body: 'Switch the canvas theme from Style, or fine-tune colors, borders and fonts per node type. Your homelab, your look.',
    anchor: '[data-tour="style"]',
    placement: 'bottom',
    action: 'openStyle',
    mode: 'all',
  },
  {
    id: 'imports',
    title: 'Import from your stack',
    body: 'Already running Zigbee2MQTT, Z-Wave JS, Proxmox or UniFi? Import devices straight from them instead of scanning — pick a source and the whole topology comes in.',
    anchor: '[data-tour="imports"]',
    placement: 'right',
    action: 'openImportPicker',
    mode: 'full',
  },
  {
    id: 'end',
    title: "You're all set",
    body: "That's the tour! Build your map, save it, and share a read-only view. In full mode you also get network scanning, a device inventory, and Zigbee / Z-Wave / Proxmox / UniFi import. Have a question or an idea?",
    placement: 'center',
    mode: 'all',
    link: { label: 'Ask on GitHub', href: 'https://github.com/Pouzor/homelable/issues' },
  },
]

/** Backend-only steps the live demo keeps: they point at a button it shows. */
const DEMO_STEPS = new Set(['scan', 'docs', 'imports'])

/**
 * Steps for the current build — backend-only steps are dropped in standalone.
 * The live demo keeps a few, without opening what it cannot run; the import
 * picker is a plain menu, so it still opens.
 */
export function getSteps(standalone: boolean, demo = false): TourStep[] {
  if (demo) {
    return STEPS
      .filter((s) => s.mode !== 'full' || DEMO_STEPS.has(s.id))
      .map((s) => (s.mode === 'full' && s.id !== 'imports' ? { ...s, action: undefined } : s))
  }
  return STEPS.filter((s) => s.mode !== 'full' || !standalone)
}
