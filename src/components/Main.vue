<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useStore, type Marker } from '../stores/files'
import { DateTime } from 'luxon'
import { save as saveDialog } from '@tauri-apps/plugin-dialog'
import { invoke } from '@tauri-apps/api/core'
import html2canvas from 'html2canvas'
import jsPDF from 'jspdf'

const cursorPalette = ['#1971c2', '#e8590c', '#2f9e44', '#9c36b5', '#c92a2a', '#0c8599', '#5c940d', '#e67700']
function cursorColor(label: string): string {
  const code = label.charCodeAt(0) - 65
  return cursorPalette[((code % cursorPalette.length) + cursorPalette.length) % cursorPalette.length]
}

// Distance conversions. Internal storage is always meters; slope always dB/km.
// 1 mile = 1609.344 m, 1 foot = 0.3048 m
type DistUnit = 'm' | 'km' | 'ft' | 'mi'
function toDist(m: number, unit: DistUnit): number {
  switch (unit) {
    case 'm': return m
    case 'km': return m / 1000
    case 'ft': return m * 3.28084
    case 'mi': return m / 1609.344
  }
}
function isImperial(unit: DistUnit): boolean { return unit === 'ft' || unit === 'mi' }
function slopeUnitFor(unit: DistUnit): string { return isImperial(unit) ? 'dB/mi' : 'dB/km' }
function toSlopeDisp(dB_per_km: number, unit: DistUnit): number {
  return isImperial(unit) ? dB_per_km * 1.609344 : dB_per_km
}

const fileStore = useStore()

const showSettings = ref(false)
const unitLabel = computed(() => fileStore.distanceUnit)
const slopeLabel = computed(() => slopeUnitFor(fileStore.distanceUnit))

// One unified distance formatter. Decimals scale by unit so "12345.67 m" and
// "12.345 km" and "7.674 mi" and "40500 ft" all read naturally.
function decimalsFor(unit: DistUnit): number {
  switch (unit) {
    case 'm': return 2
    case 'km': return 4
    case 'ft': return 1
    case 'mi': return 4
  }
}
// Number with fixed decimals; thousands separator toggleable via the user setting.
function fmtNum(v: number | null | undefined, digits = 0): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return v.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: fileStore.useThousandsSeparator,
  })
}
function fmtDistVal(meters: number | null | undefined, digits?: number): string {
  if (meters == null || !Number.isFinite(meters)) return '—'
  const unit = fileStore.distanceUnit
  const d = digits ?? decimalsFor(unit)
  return fmtNum(toDist(meters, unit), d)
}
function fmtDist(meters: number | null | undefined, digits?: number): string {
  if (meters == null || !Number.isFinite(meters)) return '—'
  return `${fmtDistVal(meters, digits)} ${fileStore.distanceUnit}`
}
function fmtSlopeUnit(dB_per_km: number | null | undefined, digits = 3): string {
  if (dB_per_km == null || !Number.isFinite(dB_per_km)) return '—'
  return `${toSlopeDisp(dB_per_km, fileStore.distanceUnit).toFixed(digits)} ${slopeLabel.value}`
}

// Chip / mark-line color for a key event. Matches what we render in the
// events table so the eye can dart between chart and row.
//   '0' → non-reflective (blue)
//   '1' → reflective (orange)
//   '2' → saturated reflective (red)
// End-of-fibre is colored separately by the caller using endOfFibreChipColor.
function eventChipColor(ev: any): string {
  const k = ev?.event_code?.[0]
  if (k === '1') return '#fd7e14'   // bs orange
  if (k === '2') return '#dc3545'   // bs danger
  return '#0d6efd'                  // bs primary
}
function endOfFibreChipColor(): string { return '#198754' /* bs success */ }

function eventCodeToHuman(ec: string) {
  let rets = "";
  if (ec[1] == "E") rets += "End of fibre"
  else if (ec[1] == "O") rets += "No end of fibre found - out of range"
  else if (ec[1] == "F") rets += "Found event"
  else if (ec[1] == "A") rets += "Added event"
  else if (ec[1] == "M") rets += "Moved event"
  if (ec[0] == "0") rets += " - non-reflective"
  else if (ec[0] == "1") rets += " - reflective"
  else if (ec[0] == "2") rets += " - saturated or clipped reflection"
  return rets
}

function distCentipsToMeters(file: any, val: number): number {
  const speed_of_light = 299792458.0
  const ior = file['fixed_parameters']['group_index'] / 100000.0
  const speed_of_light_in_fibre = speed_of_light / ior
  return (val / 1e10) * speed_of_light_in_fibre
}

function basename(p: string): string {
  return p.replace(/^.*[\\\/]/, '')
}

function seriesLabelFor(file: string): string {
  // Compact label for the chart legend — keep it short so 6+ traces don't wrap into
  // multiple rows and crowd the zoom slider. The full filename + date are in the sidebar.
  const data = fileStore.files.get(file) as any
  const ts = data?.fixed_parameters?.date_time_stamp
  const wl = data?.fixed_parameters?.actual_wavelength
  const time = ts ? DateTime.fromSeconds(ts).toFormat('HH:mm') : ''
  const wlStr = wl ? `${wl / 10}nm` : basename(file)
  return time ? `${wlStr} · ${time}` : wlStr
}

// Returns the trace's data points with dBm offset applied if enabled.
// In dBm mode each trace's first sample is re-referenced to its launchPower input.
function effectiveGraph(file: string): number[][] {
  const summary = fileStore.summaryData.get(file) as any
  const raw = (summary?.graph ?? []) as number[][]
  if (!fileStore.unitDbm || raw.length === 0) return raw
  const launchPower = fileStore.launchPowers.get(file) ?? 0
  const offset = launchPower - (raw[0][1] as number)
  return raw.map(([x, y]) => [x, y + offset])
}

// Linear interpolation of trace dB at a given distance. graph is [[x,y], ...] sorted by x.
function dbAt(distance_m: number, graph: number[][] | undefined | null): number | null {
  if (!graph || graph.length === 0) return null
  if (distance_m <= graph[0][0]) return graph[0][1]
  const last = graph.length - 1
  if (distance_m >= graph[last][0]) return graph[last][1]
  let lo = 0, hi = last
  while (lo < hi - 1) {
    const mid = (lo + hi) >> 1
    if (graph[mid][0] <= distance_m) lo = mid
    else hi = mid
  }
  const [x0, y0] = graph[lo]
  const [x1, y1] = graph[hi]
  if (x1 === x0) return y0
  const t = (distance_m - x0) / (x1 - x0)
  return y0 + t * (y1 - y0)
}

// Threshold predicate. Returns true if the event passes the user's filters.
// End-of-fibre events (event_code[1] == 'E') are always kept regardless.
function eventPassesThresholds(ev: any): boolean {
  if (!ev?.event_code) return true
  if (ev.event_code[1] === 'E') return true                        // End of fibre — always keep
  const isReflective = ev.event_code[0] === '1' || ev.event_code[0] === '2'
  if (isReflective) {
    const r_dB = (ev.event_reflectance ?? 0) / 1000
    // SOR stores reflectance as negative dB. Threshold is also negative (e.g. -65).
    // Keep events whose reflectance is ≥ the threshold (i.e. stronger or equal).
    return r_dB >= fileStore.reflectanceThresholdDb
  } else {
    const l_dB = (ev.event_loss ?? 0) / 1000
    return l_dB >= fileStore.lossThresholdDb
  }
}

function filteredKeyEvents(file: any): any[] {
  if (!file?.key_events?.key_events) return []
  return file.key_events.key_events.filter(eventPassesThresholds)
}

function isLaunchEvent(file: any, ev: any): boolean {
  // Heuristic: the first reflective event in the trace is typically the end of the launch cable.
  if (!file?.key_events?.key_events?.length) return false
  if (!ev?.event_code || ev.event_code[0] !== '1') return false
  const firstReflective = file.key_events.key_events.find((e: any) => e?.event_code?.[0] === '1')
  return firstReflective && firstReflective.event_number === ev.event_number
}

function eventsAsMeters(file: any): { distance_m: number, event: any }[] {
  if (!file?.key_events) return []
  const out = filteredKeyEvents(file).map((e: any) => ({
    distance_m: distCentipsToMeters(file, e.event_propogation_time),
    event: e,
  }))
  out.push({
    distance_m: distCentipsToMeters(file, file.key_events.last_key_event.event_propogation_time),
    event: file.key_events.last_key_event,
  })
  return out
}

// Build series for chart. In comparison mode, one per selected file.
// Otherwise just the currentFile.
const chartConfig = computed(() => {
  const filesToPlot: string[] = fileStore.isComparing
    ? Array.from(fileStore.selectedForCompare)
    : (fileStore.currentFile ? [fileStore.currentFile] : [])

  if (filesToPlot.length === 0) return {}

  const series: any[] = []
  // Cursor lines for the primary file (each file owns its own cursor set).
  const primaryCursors = fileStore.currentCursors
  const cursor_lines: any[] = []
  for (const c of primaryCursors) {
    const color = cursorColor(c.label)
    cursor_lines.push({
      xAxis: c.distance_m,
      name: c.label,
      lineStyle: { type: 'solid', color, width: 2 },
      label: { show: true, formatter: c.label, color, fontWeight: 'bold', position: 'insideEndTop' },
    })
  }
  // Shaded bands between adjacent cursors (sorted by distance)
  const sortedCursors = [...primaryCursors].sort((a, b) => a.distance_m - b.distance_m)
  const cursor_areas: any[] = []
  for (let i = 0; i < sortedCursors.length - 1; i++) {
    cursor_areas.push([
      { xAxis: sortedCursors[i].distance_m },
      { xAxis: sortedCursors[i + 1].distance_m },
    ])
  }

  for (const f of filesToPlot) {
    if (fileStore.hiddenTraces.has(f)) continue
    const summary = fileStore.summaryData.get(f) as any
    if (!summary?.graph) continue
    const isPrimary = f === fileStore.currentFile
    const data = fileStore.files.get(f) as any
    const event_lines: any[] = []
    if (isPrimary && !fileStore.isComparing && data?.key_events) {
      const showChips = fileStore.showEventChips
      // Per-event chip rendered as the markLine label. `silent: true` keeps
      // hover events on the chart trace instead of the label, and explicit
      // per-item `label.show` overrides the series-level default below.
      const chipLabel = (text: string, color: string) => ({
        show: true,
        formatter: text,
        position: 'end',
        distance: 6,
        color: '#fff',
        backgroundColor: color,
        borderRadius: 9,
        padding: [2, 7],
        fontWeight: 'bold',
        fontSize: 11,
      })
      // event_propogation_time is the actual time-from-front-panel of the event.
      // marker_location_2 is the OTDR's analysis cursor and is often 0 for the
      // last_key_event, which collapses every chip to x=0.
      for (const e of filteredKeyEvents(data)) {
        const color = eventChipColor(e)
        event_lines.push({
          xAxis: distCentipsToMeters(data, e.event_propogation_time),
          name: `#${e.event_number}`,
          label: showChips ? chipLabel(String(e.event_number), color) : { show: false },
        })
      }
      const lke = data.key_events.last_key_event
      const lkeColor = endOfFibreChipColor()
      event_lines.push({
        xAxis: distCentipsToMeters(data, lke.event_propogation_time),
        name: `#${lke.event_number}`,
        label: showChips ? chipLabel(String(lke.event_number), lkeColor) : { show: false },
      })
    }
    // Markers on the current file's series (always shown, even in compare mode)
    const marker_lines: any[] = []
    if (isPrimary) {
      const ms = fileStore.markers.get(f) ?? []
      for (const m of ms) {
        marker_lines.push({
          xAxis: m.distance_m,
          name: m.tag || 'marker',
          lineStyle: { type: 'dashed', color: '#d6336c', width: 2 },
          label: { show: true, formatter: m.tag || 'marker', color: '#d6336c', fontWeight: 'bold' },
        })
      }
    }
    // Only the primary series owns the A/B cursors + span area (avoids duplication)
    const series_cursor_lines = isPrimary ? cursor_lines : []
    const series_cursor_areas = isPrimary ? cursor_areas : []
    const allLines = [...event_lines, ...marker_lines, ...series_cursor_lines]
    series.push({
      name: seriesLabelFor(f),
      type: 'line',
      data: effectiveGraph(f),
      symbol: 'none',
      smooth: false,
      sampling: 'lttb',
      lineStyle: isPrimary ? { width: 2 } : { width: 1 },
      ...(allLines.length > 0
        ? { markLine: { symbol: ['none', 'none'], data: allLines } }
        : {}),
      ...(series_cursor_areas.length > 0
        ? {
          markArea: {
            itemStyle: { color: 'rgba(100, 100, 200, 0.12)' },
            data: series_cursor_areas,
          }
        }
        : {}),
      animation: false,
    })
  }

  return {
    legend: {
      show: filesToPlot.length > 1,
      type: 'scroll',           // horizontal scrolling instead of wrapping to multiple rows
      top: 0,
      left: 0,
      right: 90,                // leave room for the toolbox icons on the right
    },
    tooltip: { trigger: 'axis', axisPointer: { type: 'cross' } },
    toolbox: {
      feature: {
        dataZoom: { title: { zoom: 'Box zoom', back: 'Undo zoom' } },
        restore: { title: 'Reset zoom' },
      },
      right: 10,
      top: 0,
    },
    dataZoom: [
      { id: 'dataZoomX', type: 'slider', xAxisIndex: [0], filterMode: 'filter' },
      { id: 'dataZoomY', type: 'slider', yAxisIndex: [0], filterMode: 'empty' },
    ],
    grid: { top: filesToPlot.length > 1 ? 40 : 35, bottom: 65, right: 65 },
    xAxis: {
      type: 'value',
      name: `Distance (${unitLabel.value})`,
      axisLabel: {
        formatter: (val: number) => fmtNum(toDist(val, fileStore.distanceUnit), 0),
      },
    },
    yAxis: {
      type: 'value',
      name: fileStore.unitDbm ? 'dBm' : 'dB',
      nameLocation: 'middle',
      nameGap: 35,
      nameRotate: 90,
    },
    series,
  }
})

// Click-mode state machine: what does a chart click do next?
type ClickMode = 'none' | 'cursor' | 'marker'
const clickMode = ref<ClickMode>('none')
const pendingMarker = ref<null | { distance_m: number, tag: string, note: string }>(null)

function toggleMode(mode: ClickMode) {
  clickMode.value = clickMode.value === mode ? 'none' : mode
  if (clickMode.value !== 'marker') pendingMarker.value = null
}

// Chart instance ref. vue-echarts v6 exposes convertFromPixel/containPixel directly.
// Native DOM click on a wrapping div is more reliable than vue-echarts' zr:click
// (which can fail to register in some build configurations).
const chartRef = ref<any>(null)

function handleChartClickAt(distance_m: number) {
  if (!fileStore.currentFile) return
  switch (clickMode.value) {
    case 'cursor':
      fileStore.addCursor(fileStore.currentFile, distance_m)
      // stay in cursor mode for batch placement; user clicks the button again to exit
      break
    case 'marker':
      pendingMarker.value = { distance_m, tag: '', note: '' }
      break
  }
}

// Export: render the print-only report DOM with html2canvas. PNG saves the canvas;
// PDF wraps it in a paginated jsPDF document. Both go through Rust save_png (which is
// a base64 binary writer — file extension determines format, not the function name).
const lastSaved = ref<string | null>(null)

async function renderReportCanvas(): Promise<HTMLCanvasElement | null> {
  const reportEl = document.querySelector('.report-page') as HTMLElement | null
  if (!reportEl) return null

  // Inject the chart as a PNG into the report's mount slot (ECharts canvas doesn't
  // capture cleanly through html2canvas).
  const inst = chartRef.value
  const mount = reportEl.querySelector('.chart-print-mount') as HTMLElement | null
  if (inst && mount) {
    const chartDataUrl: string = inst.getDataURL({ pixelRatio: 2, backgroundColor: '#fff' })
    const img = document.createElement('img')
    img.src = chartDataUrl
    img.className = 'chart-print-image'
    img.style.maxWidth = '100%'
    img.style.height = 'auto'
    img.style.display = 'block'
    img.style.margin = '0 auto'
    mount.innerHTML = ''
    mount.appendChild(img)
    await new Promise<void>(resolve => {
      if (img.complete) return resolve()
      img.onload = () => resolve()
      img.onerror = () => resolve()
    })
  }

  // The report is display:none on screen. Temporarily render it offscreen so html2canvas
  // can measure + capture it without flashing on the user.
  const orig = {
    display: reportEl.style.display,
    position: reportEl.style.position,
    left: reportEl.style.left,
    top: reportEl.style.top,
    width: reportEl.style.width,
    background: reportEl.style.background,
  }
  reportEl.style.display = 'block'
  reportEl.style.position = 'fixed'
  reportEl.style.left = '-99999px'
  reportEl.style.top = '0'
  reportEl.style.width = '816px' // ~ Letter at 96dpi minus margins
  reportEl.style.background = '#fff'

  try {
    return await html2canvas(reportEl, {
      scale: 2,
      backgroundColor: '#fff',
      logging: false,
      useCORS: true,
    })
  } finally {
    Object.assign(reportEl.style, orig)
    if (mount) mount.innerHTML = ''
  }
}

function defaultReportName(ext: string): string {
  const base = fileStore.currentFile
    ? basename(fileStore.currentFile).replace(/\.sor$/i, '')
    : 'otdr-report'
  return `${base}-report.${ext}`
}

async function exportPng() {
  const canvas = await renderReportCanvas()
  if (!canvas) return
  const filePath = await saveDialog({
    defaultPath: defaultReportName('png'),
    filters: [{ name: 'PNG image', extensions: ['png'] }],
  })
  if (!filePath || typeof filePath !== 'string') return
  const dataUrl = canvas.toDataURL('image/png')
  const dataB64 = dataUrl.replace(/^data:image\/png;base64,/, '')
  try {
    await invoke('save_png', { path: filePath, dataB64 })
    lastSaved.value = filePath
  } catch (e) {
    console.error('save_png failed', e)
  }
}

async function exportPdf() {
  const canvas = await renderReportCanvas()
  if (!canvas) return

  const pdf = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'letter' })
  const pageWidth = pdf.internal.pageSize.getWidth()
  const pageHeight = pdf.internal.pageSize.getHeight()
  const imgWidth = pageWidth
  const imgHeight = canvas.height * (pageWidth / canvas.width)
  const dataUrl = canvas.toDataURL('image/png')

  // Paginate: draw the same image at progressively negative Y offsets on each page.
  let y = 0
  pdf.addImage(dataUrl, 'PNG', 0, y, imgWidth, imgHeight)
  let heightLeft = imgHeight - pageHeight
  while (heightLeft > 0) {
    y -= pageHeight
    pdf.addPage()
    pdf.addImage(dataUrl, 'PNG', 0, y, imgWidth, imgHeight)
    heightLeft -= pageHeight
  }

  const filePath = await saveDialog({
    defaultPath: defaultReportName('pdf'),
    filters: [{ name: 'PDF document', extensions: ['pdf'] }],
  })
  if (!filePath || typeof filePath !== 'string') return
  const pdfDataUri = pdf.output('datauristring')
  const dataB64 = pdfDataUri.replace(/^data:application\/pdf;[^,]*,/, '')
  try {
    await invoke('save_png', { path: filePath, dataB64 })
    lastSaved.value = filePath
  } catch (e) {
    console.error('save_pdf failed', e)
  }
}

async function revealLastSaved() {
  if (!lastSaved.value) return
  try { await invoke('reveal_in_finder', { path: lastSaved.value }) }
  catch (e) { console.error(e) }
}

function fitTraces() {
  const inst: any = chartRef.value
  if (!inst) return
  try { inst.dispatchAction({ type: 'restore' }) } catch (_e) {}
}

function csvEscape(s: string | number | null | undefined): string {
  if (s == null) return ''
  const str = String(s)
  return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str
}

async function exportCsv() {
  const d: any = fileStore.currentData
  if (!d?.key_events) return
  const rows: string[] = []
  rows.push(['Event#', `Distance (${unitLabel.value})`, 'Type', 'Loss (dB)', 'Reflectance (dB)', `Slope (${slopeLabel.value})`].map(csvEscape).join(','))
  for (const ev of filteredKeyEvents(d)) {
    rows.push([
      ev.event_number,
      toDist(distCentipsToMeters(d, ev.event_propogation_time), fileStore.distanceUnit).toFixed(3),
      eventCodeToHuman(ev.event_code),
      (ev.event_loss / 1000).toFixed(3),
      (ev.event_reflectance / 1000).toFixed(2),
      toSlopeDisp(ev.attenuation_coefficient_lead_in_fiber / 1000, fileStore.distanceUnit).toFixed(3),
    ].map(csvEscape).join(','))
  }
  const lke = d.key_events.last_key_event
  rows.push([
    lke.event_number,
    toDist(distCentipsToMeters(d, lke.event_propogation_time), fileStore.distanceUnit).toFixed(3),
    eventCodeToHuman(lke.event_code),
    (lke.event_loss / 1000).toFixed(3),
    (lke.event_reflectance / 1000).toFixed(2),
    '',
  ].map(csvEscape).join(','))

  const filePath = await saveDialog({
    defaultPath: defaultReportName('csv'),
    filters: [{ name: 'CSV file', extensions: ['csv'] }],
  })
  if (!filePath || typeof filePath !== 'string') return
  // save_png is a base64-bytes writer; the file extension determines format.
  const csvText = rows.join('\n') + '\n'
  const dataB64 = btoa(unescape(encodeURIComponent(csvText)))
  try {
    await invoke('save_png', { path: filePath, dataB64 })
    lastSaved.value = filePath
  } catch (e) {
    console.error('save_csv failed', e)
  }
}

function onWrapperClick(event: MouseEvent) {
  if (clickMode.value === 'none') return
  const inst = chartRef.value
  if (!inst) return
  // vue-echarts v6 exposes `root` (ShallowRef<HTMLElement>) on the component proxy.
  const rootRef = (inst as any).root
  const chartEl: HTMLElement | undefined = rootRef?.value ?? (inst as any).$el
  if (!chartEl) return
  const rect = chartEl.getBoundingClientRect()
  const offsetX = event.clientX - rect.left
  const offsetY = event.clientY - rect.top
  // Try several finder shapes — older ECharts builds return null for xAxisIndex-only
  // finders even when seriesIndex/gridIndex work fine on the same chart.
  const tryFinders: any[] = [
    { seriesIndex: 0 },
    { gridIndex: 0 },
    { xAxisIndex: 0 },
  ]
  let pt: number[] | null = null
  for (const f of tryFinders) {
    try {
      const p: any = inst.convertFromPixel(f, [offsetX, offsetY])
      if (Array.isArray(p) && Number.isFinite(p[0])) { pt = p as number[]; break }
      if (typeof p === 'number' && Number.isFinite(p)) { pt = [p, NaN]; break }
    } catch (_e) { /* try next */ }
  }
  if (!pt || !Number.isFinite(pt[0])) return
  const x = Number(pt[0])
  if (x < 0) return
  handleChartClickAt(x)
}

function savePendingMarker() {
  if (!pendingMarker.value || !fileStore.currentFile) return
  const m: Marker = {
    distance_m: pendingMarker.value.distance_m,
    tag: pendingMarker.value.tag || 'marker',
    note: pendingMarker.value.note,
    created_at: Math.floor(Date.now() / 1000),
  }
  fileStore.addMarker(fileStore.currentFile, m)
  pendingMarker.value = null
  clickMode.value = 'none'
}

function cancelPendingMarker() {
  pendingMarker.value = null
  clickMode.value = 'none'
}

function deleteMarker(idx: number) {
  if (!fileStore.currentFile) return
  fileStore.removeMarker(fileStore.currentFile, idx)
}

function updateMarkerTag(idx: number, tag: string) {
  if (!fileStore.currentFile) return
  fileStore.updateMarker(fileStore.currentFile, idx, { tag })
}
function updateMarkerNote(idx: number, note: string) {
  if (!fileStore.currentFile) return
  fileStore.updateMarker(fileStore.currentFile, idx, { note })
}

// Comparison event diff: collect events from each selected file, group by distance
interface DiffRow {
  distance_m: number
  perFile: Map<string, { event_loss: number, event_reflectance: number, event_code: string } | null>
}

const diffTolerance = 10 // meters

const comparisonDiff = computed<DiffRow[]>(() => {
  if (!fileStore.isComparing) return []
  const filesToPlot = Array.from(fileStore.selectedForCompare)
  // Collect all events from all files
  const all: { file: string, distance_m: number, event: any }[] = []
  for (const f of filesToPlot) {
    const data = fileStore.files.get(f)
    if (!data) continue
    for (const ev of eventsAsMeters(data)) {
      all.push({ file: f, distance_m: ev.distance_m, event: ev.event })
    }
  }
  // Group by proximity
  all.sort((a, b) => a.distance_m - b.distance_m)
  const rows: DiffRow[] = []
  for (const item of all) {
    const last = rows[rows.length - 1]
    if (last && Math.abs(last.distance_m - item.distance_m) <= diffTolerance) {
      last.perFile.set(item.file, {
        event_loss: item.event.event_loss,
        event_reflectance: item.event.event_reflectance,
        event_code: item.event.event_code,
      })
    } else {
      const m = new Map<string, any>()
      for (const f of filesToPlot) m.set(f, null)
      m.set(item.file, {
        event_loss: item.event.event_loss,
        event_reflectance: item.event.event_reflectance,
        event_code: item.event.event_code,
      })
      rows.push({ distance_m: item.distance_m, perFile: m })
    }
  }
  return rows
})

watch(() => fileStore.currentFile, () => {
  // When the user picks a different "primary" file, reset any in-progress marker placement.
  // A/B cursors persist intentionally so the same distance can be inspected on the new trace.
  pendingMarker.value = null
  if (clickMode.value === 'marker') clickMode.value = 'none'
})

const showSinglePanels = computed(() =>
  !fileStore.isComparing && fileStore.currentFile != null && fileStore.currentData != null
    && fileStore.currentData.key_events && fileStore.currentData.fixed_parameters
    && fileStore.currentData.general_parameters && fileStore.currentData.supplier_parameters
)

function visibleFiles(): string[] {
  return fileStore.isComparing
    ? Array.from(fileStore.selectedForCompare)
    : (fileStore.currentFile ? [fileStore.currentFile] : [])
}

// Per-cursor row: label, distance, and dB value on each visible trace.
interface CursorRow {
  label: string
  distance_m: number
  dbByFile: Map<string, number | null>
}
const cursorRows = computed<CursorRow[]>(() => {
  const files = visibleFiles()
  // Display sorted by distance so the chart and table read in the same order.
  return [...fileStore.currentCursors]
    .sort((a, b) => a.distance_m - b.distance_m)
    .map(c => {
      const dbByFile = new Map<string, number | null>()
      for (const f of files) {
        dbByFile.set(f, dbAt(c.distance_m, effectiveGraph(f)))
      }
      return { label: c.label, distance_m: c.distance_m, dbByFile }
    })
})

// Section measurement between each adjacent pair of cursors (in sorted order).
interface SectionRow {
  from: CursorRow
  to: CursorRow
  dX_km: number
  perFile: Map<string, { dY: number | null, slope: number | null }>
}
const sectionRows = computed<SectionRow[]>(() => {
  const rows = cursorRows.value
  if (rows.length < 2) return []
  const out: SectionRow[] = []
  for (let i = 0; i < rows.length - 1; i++) {
    const from = rows[i]
    const to = rows[i + 1]
    const dX_km = Math.abs(to.distance_m - from.distance_m) / 1000
    const perFile = new Map<string, { dY: number | null, slope: number | null }>()
    for (const [file, _v] of from.dbByFile) {
      const a = from.dbByFile.get(file)
      const b = to.dbByFile.get(file)
      const dY = (a != null && b != null) ? b - a : null
      const slope = (dY != null && dX_km > 0) ? Math.abs(dY) / dX_km : null
      perFile.set(file, { dY, slope })
    }
    out.push({ from, to, dX_km, perFile })
  }
  return out
})

// Index lookup so the cursor table's delete button can hit the right element
// in the unsorted fileStore.cursors array.
function originalCursorIndex(label: string): number {
  return fileStore.currentCursors.findIndex(c => c.label === label)
}

// Aggregated data for the print-only report page — pulls together everything
// the SOR file carries that's worth surfacing in a one-page summary.
const reportData = computed(() => {
  const d: any = fileStore.currentData
  if (!d) return null
  const gp = d.general_parameters
  const sp = d.supplier_parameters
  const fp = d.fixed_parameters
  const ke = d.key_events
  const fiberEndM = ke?.last_key_event ? distCentipsToMeters(d, ke.last_key_event.event_propogation_time) : null
  const rangeM = fp ? distCentipsToMeters(d, fp.acquisition_range) : null
  return {
    cable_id: gp?.cable_id || '—',
    fiber_id: gp?.fiber_id || '—',
    origin: gp?.originating_location || '—',
    term: gp?.terminating_location || '—',
    operator: gp?.operator || '—',
    acquired: fp?.date_time_stamp
      ? DateTime.fromSeconds(fp.date_time_stamp).toLocal().toFormat("yyyy-LL-dd HH:mm 'UTC'ZZZ")
      : '—',
    wavelength: fp ? fp.actual_wavelength / 10 : null,
    pulsewidth: fp?.pulse_widths_used?.[0] ?? null,
    rangeM,
    avgTime: fp?.averaging_time ?? null,
    ior: fp ? (fp.group_index / 100000).toFixed(5) : '—',
    scatter: fp ? (fp.backscatter_coefficient / 10).toFixed(1) : '—',
    supplier: sp?.supplier_name || '',
    mainframe: sp?.otdr_mainframe_id || '',
    mainframeSN: sp?.otdr_mainframe_sn || '',
    module: sp?.optical_module_id || '',
    moduleSN: sp?.optical_module_sn || '',
    linkLoss: ke?.last_key_event ? (ke.last_key_event.end_to_end_loss / 1000).toFixed(3) : '—',
    linkORL: ke?.last_key_event ? (ke.last_key_event.optical_return_loss / 1000).toFixed(2) : '—',
    fiberEndM,
    eventCount: (ke?.key_events?.length ?? 0) + (ke?.last_key_event ? 1 : 0),
  }
})

const printDate = computed(() => DateTime.now().toFormat('yyyy-LL-dd HH:mm'))
const appVersion = __APP_VERSION__

function fmt(n: number | null | undefined, digits: number): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return n.toFixed(digits)
}
</script>

<template>
  <div v-if="fileStore.currentFile == null && !fileStore.isComparing">
    <h2>No file selected</h2>
    <p>Open or select a file to get started.</p>
  </div>
  <div v-else>
    <div class="screen-only">
    <div class="d-flex justify-content-between align-items-center mb-2 flex-wrap gap-2">
      <div class="d-flex align-items-center gap-3 flex-wrap">
        <h2 v-if="fileStore.isComparing" class="mb-0">Comparing {{ fileStore.compareCount }} traces</h2>
        <h2 v-else-if="fileStore.currentFile" class="mb-0">{{ basename(fileStore.currentFile) }}</h2>
        <div class="d-flex align-items-center gap-2">
          <label class="form-label small mb-0">Units</label>
          <select class="form-select form-select-sm" style="width: auto"
                  :value="fileStore.distanceUnit"
                  v-on:change="fileStore.setDistanceUnit(($event.target as HTMLSelectElement).value as any)">
            <option value="m">Meters (m)</option>
            <option value="km">Kilometers (km)</option>
            <option value="ft">Feet (ft)</option>
            <option value="mi">Miles (mi)</option>
          </select>
        </div>
        <div class="form-check form-check-inline mb-0">
          <input class="form-check-input" type="checkbox" id="dbm-toggle"
                 :checked="fileStore.unitDbm"
                 v-on:change="fileStore.setUnitDbm(($event.target as HTMLInputElement).checked)">
          <label class="form-check-label small" for="dbm-toggle">dBm</label>
        </div>
        <div class="form-check form-check-inline mb-0">
          <input class="form-check-input" type="checkbox" id="event-chips-toggle"
                 :checked="fileStore.showEventChips"
                 v-on:change="fileStore.setShowEventChips(($event.target as HTMLInputElement).checked)">
          <label class="form-check-label small" for="event-chips-toggle">Event #</label>
        </div>
        <button class="btn btn-sm" :class="showSettings ? 'btn-secondary' : 'btn-outline-secondary'"
                v-on:click="showSettings = !showSettings"
                title="Trace analysis thresholds + debug">
          ⚙ Settings
        </button>
      </div>
      <div class="btn-toolbar gap-2">
        <button class="btn btn-sm"
                :class="clickMode === 'cursor' ? 'btn-primary' : 'btn-outline-primary'"
                v-on:click="toggleMode('cursor')"
                :disabled="!fileStore.currentFile">
          {{ clickMode === 'cursor' ? 'Click to add cursors (click button to stop)' : `+ Add cursor${fileStore.currentCursors.length ? ` (${fileStore.currentCursors.length})` : ''}` }}
        </button>
        <button class="btn btn-sm btn-outline-secondary"
                v-on:click="fileStore.currentFile && fileStore.clearCursors(fileStore.currentFile)"
                :disabled="fileStore.currentCursors.length === 0">
          Clear cursors
        </button>
        <button class="btn btn-sm"
                :class="clickMode === 'marker' ? 'btn-warning' : 'btn-outline-secondary'"
                v-on:click="toggleMode('marker')"
                :disabled="!fileStore.currentFile">
          {{ clickMode === 'marker' ? 'Click trace to place marker' : '+ Add marker' }}
        </button>
        <button class="btn btn-sm btn-outline-secondary"
                v-on:click="fitTraces"
                :disabled="!fileStore.currentFile"
                title="Reset zoom to fit all data">
          Fit Traces
        </button>
        <div class="vr mx-1"></div>
        <button class="btn btn-sm btn-outline-success"
                v-on:click="exportPng"
                :disabled="!fileStore.currentFile"
                title="Save the full report as a PNG image">
          PNG
        </button>
        <button class="btn btn-sm btn-outline-success"
                v-on:click="exportPdf"
                :disabled="!fileStore.currentFile"
                title="Save the full report as a PDF">
          PDF
        </button>
        <button class="btn btn-sm btn-outline-success"
                v-on:click="exportCsv"
                :disabled="!fileStore.currentFile"
                title="Save the event table as CSV">
          CSV
        </button>
      </div>
    </div>

    <div v-if="showSettings" class="card mb-2">
      <div class="card-body py-2">
        <div class="d-flex justify-content-between align-items-center mb-2 flex-wrap gap-2">
          <h5 class="mb-0">Settings</h5>
          <div class="d-flex align-items-center gap-3">
            <div class="form-check form-check-inline mb-0">
              <input class="form-check-input" type="checkbox" id="thousands-toggle"
                     :checked="fileStore.useThousandsSeparator"
                     v-on:change="fileStore.setUseThousandsSeparator(($event.target as HTMLInputElement).checked)">
              <label class="form-check-label small" for="thousands-toggle">Show thousands separator (1,234)</label>
            </div>
            <button class="btn btn-sm btn-outline-secondary" v-on:click="fileStore.resetThresholds()">Reset thresholds</button>
          </div>
        </div>
        <h6 class="mb-1 text-muted text-uppercase" style="font-size: 0.7rem;">Trace Analysis</h6>
        <p class="text-muted small mb-2">
          Filter events in the events tables based on these thresholds. Events that don't meet a
          threshold are hidden from the chart and tables (the underlying SOR data is untouched).
        </p>
        <div class="row g-3">
          <div class="col-sm-4">
            <label class="form-label small mb-1"><strong>Loss Threshold</strong> (dB)</label>
            <input type="number" step="0.01" min="0.01" max="1" class="form-control form-control-sm"
                   :value="fileStore.lossThresholdDb"
                   v-on:input="fileStore.setLossThreshold(Number(($event.target as HTMLInputElement).value))">
            <div class="form-text small">Minimum non-reflective event loss (range 0.01–1)</div>
          </div>
          <div class="col-sm-4">
            <label class="form-label small mb-1"><strong>Reflectance Threshold</strong> (dB)</label>
            <input type="number" step="1" min="-70" max="-10" class="form-control form-control-sm"
                   :value="fileStore.reflectanceThresholdDb"
                   v-on:input="fileStore.setReflectanceThreshold(Number(($event.target as HTMLInputElement).value))">
            <div class="form-text small">Minimum reflectance (range -10 to -70)</div>
          </div>
          <div class="col-sm-4">
            <label class="form-label small mb-1"><strong>End of Fiber Threshold</strong> (dB)</label>
            <input type="number" step="0.1" min="1" max="10" class="form-control form-control-sm"
                   :value="fileStore.endOfFiberThresholdDb"
                   v-on:input="fileStore.setEndOfFiberThreshold(Number(($event.target as HTMLInputElement).value))">
            <div class="form-text small">Minimum end-of-fiber loss (range 1–10)</div>
          </div>
        </div>
      </div>
    </div>

    <div v-if="lastSaved" class="alert alert-success py-2 px-3 mb-2 d-flex align-items-start justify-content-between flex-wrap gap-2">
      <span class="small" style="min-width: 0; overflow-wrap: anywhere; word-break: break-all; flex: 1 1 60%;">
        Saved: <code>{{ lastSaved }}</code>
      </span>
      <div class="d-flex gap-2 flex-shrink-0">
        <button class="btn btn-sm btn-primary" v-on:click="revealLastSaved">Reveal in Finder</button>
        <button class="btn btn-sm btn-outline-secondary" v-on:click="lastSaved = null">Dismiss</button>
      </div>
    </div>

    <div class="chart-wrap" @click.capture="onWrapperClick">
      <v-chart ref="chartRef" class="chart" :option="chartConfig" :autoresize="true"
               :class="{ 'chart-crosshair': clickMode !== 'none' }" />
    </div>

    <div v-if="cursorRows.length > 0" class="card mt-2 mb-3">
      <div class="card-body py-2">
        <h5 class="mb-2">Cursors</h5>
        <div class="table-responsive">
          <table class="table table-sm mb-2">
            <thead>
              <tr>
                <th style="width: 3rem">#</th>
                <th class="text-end" style="width: 9rem">Distance</th>
                <th v-for="f in visibleFiles()" :key="f" class="text-end col-filename">
                  dB <small class="text-muted d-block">({{ basename(f) }})</small>
                </th>
                <th style="width: 3rem"></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in cursorRows" :key="row.label">
                <td><strong :style="{ color: cursorColor(row.label) }">{{ row.label }}</strong></td>
                <td class="text-end font-monospace">{{ fmtDist(row.distance_m) }}</td>
                <td v-for="f in visibleFiles()" :key="f" class="text-end font-monospace">
                  {{ fmt(row.dbByFile.get(f) ?? null, 2) }}
                </td>
                <td>
                  <button class="btn btn-sm btn-outline-danger"
                          v-on:click="fileStore.currentFile && fileStore.removeCursor(fileStore.currentFile, originalCursorIndex(row.label))"
                          title="Remove cursor">✕</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <template v-if="sectionRows.length > 0">
          <h6 class="mb-2 text-muted text-uppercase" style="font-size: 0.75rem;">Section measurements (adjacent pairs)</h6>
          <div class="table-responsive">
            <table class="table table-sm mb-0">
              <thead>
                <tr>
                  <th style="width: 6rem">Section</th>
                  <th class="text-end" style="width: 9rem">Δ Distance</th>
                  <th v-for="f in visibleFiles()" :key="f" class="text-end col-filename">
                    Δ Loss / Slope <small class="text-muted d-block">({{ basename(f) }})</small>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(s, i) in sectionRows" :key="i">
                  <td>
                    <strong :style="{ color: cursorColor(s.from.label) }">{{ s.from.label }}</strong>
                    →
                    <strong :style="{ color: cursorColor(s.to.label) }">{{ s.to.label }}</strong>
                  </td>
                  <td class="text-end font-monospace">{{ fmtDist(s.dX_km * 1000) }}</td>
                  <td v-for="f in visibleFiles()" :key="f" class="text-end font-monospace">
                    {{ fmt(s.perFile.get(f)?.dY ?? null, 2) }} dB
                    <span class="text-muted">/ {{ fmtSlopeUnit(s.perFile.get(f)?.slope ?? null) }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </div>
    </div>

    <div v-if="pendingMarker" class="card mt-2 mb-3 border-warning">
      <div class="card-header bg-warning-subtle">New marker at {{ fmtDist(pendingMarker.distance_m) }}</div>
      <div class="card-body">
        <div class="row g-2 mb-2">
          <div class="col-sm-4">
            <label class="form-label">Tag</label>
            <input class="form-control form-control-sm" type="text" v-model="pendingMarker.tag"
                   placeholder="e.g. splice-J12, patch panel, suspect bend">
          </div>
          <div class="col-sm-8">
            <label class="form-label">Note</label>
            <textarea class="form-control form-control-sm" rows="2" v-model="pendingMarker.note"
                      placeholder="Free-form note"></textarea>
          </div>
        </div>
        <button class="btn btn-sm btn-primary me-2" v-on:click="savePendingMarker">Save marker</button>
        <button class="btn btn-sm btn-outline-secondary" v-on:click="cancelPendingMarker">Cancel</button>
      </div>
    </div>

    <div v-if="fileStore.currentMarkers.length > 0" class="mt-3">
      <h4>Markers <small class="text-muted">({{ fileStore.currentMarkers.length }})</small></h4>
      <table class="table table-sm">
        <thead>
          <tr>
            <th class="text-end" style="width: 9rem">Distance ({{ unitLabel }})</th>
            <th style="width: 14rem">Tag</th>
            <th>Note</th>
            <th style="width: 4rem"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(m, idx) in fileStore.currentMarkers" :key="`${m.created_at}-${idx}`">
            <td class="text-end font-monospace">{{ fmtDistVal(m.distance_m, 2) }}</td>
            <td>
              <input class="form-control form-control-sm" type="text"
                     :value="m.tag" v-on:change="updateMarkerTag(idx, ($event.target as HTMLInputElement).value)">
            </td>
            <td>
              <input class="form-control form-control-sm" type="text"
                     :value="m.note" v-on:change="updateMarkerNote(idx, ($event.target as HTMLInputElement).value)">
            </td>
            <td>
              <button class="btn btn-sm btn-outline-danger" v-on:click="deleteMarker(idx)" title="Delete marker">✕</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="fileStore.isComparing" class="mt-4">
      <h3>Event comparison</h3>
      <p class="text-muted small">Events from each trace grouped by distance (±{{ diffTolerance }} m tolerance). Empty cells = event absent in that trace.</p>
      <div class="table-responsive">
        <table class="table table-sm">
          <thead>
            <tr>
              <th class="text-end">Distance ({{ unitLabel }})</th>
              <th v-for="f in Array.from(fileStore.selectedForCompare)" :key="f" class="text-end col-filename">
                {{ basename(f) }}<br>
                <small class="text-muted">loss / refl (dB)</small>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, i) in comparisonDiff" :key="i">
              <td class="text-end font-monospace">{{ fmtDistVal(row.distance_m, 1) }}</td>
              <td v-for="f in Array.from(fileStore.selectedForCompare)" :key="f"
                  class="text-end font-monospace"
                  :class="row.perFile.get(f) ? '' : 'table-warning'">
                <template v-if="row.perFile.get(f)">
                  {{ (row.perFile.get(f)!.event_loss / 1000).toFixed(3) }} /
                  {{ (row.perFile.get(f)!.event_reflectance / 1000).toFixed(2) }}
                </template>
                <template v-else>—</template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="showSinglePanels && fileStore.currentData">
      <div class="card-group mb-3 mt-3">
        <div class="card">
          <div class="card-header">End-to-End Loss</div>
          <ul class="list-group list-group-flush">
            <li class="list-group-item">
              {{ fileStore.currentData.key_events!.last_key_event.end_to_end_loss / 1000.0 }} dB
              ({{ fmtDist(distCentipsToMeters(fileStore.currentData, fileStore.currentData.key_events!.last_key_event.end_to_end_marker_position_1)) }}
              – {{ fmtDist(distCentipsToMeters(fileStore.currentData, fileStore.currentData.key_events!.last_key_event.end_to_end_marker_position_2)) }})
            </li>
          </ul>
        </div>
        <div class="card">
          <div class="card-header">Optical Return Loss</div>
          <ul class="list-group list-group-flush">
            <li class="list-group-item">
              {{ fileStore.currentData.key_events!.last_key_event.optical_return_loss / 1000.0 }} dB
            </li>
          </ul>
        </div>
        <div class="card">
          <div class="card-header">Distance</div>
          <ul class="list-group list-group-flush">
            <li class="list-group-item">
              {{ fmtDist(distCentipsToMeters(fileStore.currentData, fileStore.currentData.key_events!.last_key_event.event_propogation_time)) }}
            </li>
          </ul>
        </div>
      </div>
      <h3>Test Parameters</h3>
      <div class="card-group mb-3">
        <div class="card">
          <div class="card-header">Basic Information</div>
          <ul class="list-group list-group-flush">
            <li class="list-group-item">Wavelength: {{ fileStore.currentData.fixed_parameters!.actual_wavelength / 10 }} nm</li>
            <li class="list-group-item">Pulsewidth: {{ fileStore.currentData.fixed_parameters!.pulse_widths_used[0] }} ns</li>
            <li class="list-group-item">Range: {{ fmtDist(distCentipsToMeters(fileStore.currentData, fileStore.currentData.fixed_parameters!.acquisition_range)) }}</li>
            <li class="list-group-item">Averaging Time: {{ fileStore.currentData.fixed_parameters!.averaging_time }} s</li>
            <li class="list-group-item">Timestamp: {{ DateTime.fromSeconds(fileStore.currentData.fixed_parameters!.date_time_stamp).toLocal().toLocaleString(DateTime.DATETIME_FULL) }}</li>
          </ul>
        </div>
        <div class="card">
          <div class="card-header">Context</div>
          <ul class="list-group list-group-flush">
            <li class="list-group-item">Operator: {{ fileStore.currentData.general_parameters!.operator }}</li>
            <li class="list-group-item">Fiber ID: {{ fileStore.currentData.general_parameters!.fiber_id }}</li>
            <li class="list-group-item">Cable ID: {{ fileStore.currentData.general_parameters!.cable_id }}</li>
            <li class="list-group-item">Originating: {{ fileStore.currentData.general_parameters!.originating_location }}</li>
            <li class="list-group-item">Terminating: {{ fileStore.currentData.general_parameters!.terminating_location }}</li>
          </ul>
        </div>
        <div class="card">
          <div class="card-header">Test Equipment</div>
          <ul class="list-group list-group-flush">
            <li class="list-group-item">Optical Module: {{ fileStore.currentData.supplier_parameters!.optical_module_id }}</li>
            <li class="list-group-item">Serial Number: {{ fileStore.currentData.supplier_parameters!.optical_module_sn }}</li>
            <li class="list-group-item">Mainframe: {{ fileStore.currentData.supplier_parameters!.otdr_mainframe_id }}</li>
            <li class="list-group-item">Supplier: {{ fileStore.currentData.supplier_parameters!.supplier_name }}</li>
          </ul>
        </div>
      </div>

      <h3>
        Link Events
        <small v-if="fileStore.currentData && fileStore.currentData.key_events" class="text-muted fs-6">
          ({{ filteredKeyEvents(fileStore.currentData).length }} shown<template v-if="(fileStore.currentData.key_events.key_events.length - filteredKeyEvents(fileStore.currentData).length) > 0">
          , {{ fileStore.currentData.key_events.key_events.length - filteredKeyEvents(fileStore.currentData).length }} hidden by thresholds</template>)
        </small>
      </h3>
      <table class="table">
        <thead>
          <tr>
            <th scope="col" style="width: 3em">#</th>
            <th scope="col" class="text-end">Distance ({{ unitLabel }})</th>
            <th scope="col">Type</th>
            <th scope="col" class="text-end">Reflectance (dB)</th>
            <th scope="col" class="text-end">Loss (dB)</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="event in filteredKeyEvents(fileStore.currentData)" :key="event.event_number">
            <td>
              <span class="badge"
                    :style="{ backgroundColor: eventChipColor(event), color: '#fff', fontWeight: 'bold' }">
                {{ event.event_number }}
              </span>
            </td>
            <td class="text-end font-monospace">{{ fmtDistVal(distCentipsToMeters(fileStore.currentData, event.event_propogation_time), 2) }}</td>
            <td>
              {{ eventCodeToHuman(event.event_code) }}
              <span v-if="isLaunchEvent(fileStore.currentData, event)" class="badge bg-info text-dark ms-1" style="font-weight: 500">launch</span>
            </td>
            <td class="text-end font-monospace">{{ (event.event_reflectance / 1000.0).toFixed(2) }}</td>
            <td class="text-end font-monospace">{{ (event.event_loss / 1000.0).toFixed(3) }}</td>
          </tr>
          <tr>
            <td>
              <span class="badge"
                    :style="{ backgroundColor: endOfFibreChipColor(), color: '#fff', fontWeight: 'bold' }">
                {{ fileStore.currentData.key_events!.last_key_event.event_number }}
              </span>
            </td>
            <td class="text-end font-monospace">{{ fmtDistVal(distCentipsToMeters(fileStore.currentData, fileStore.currentData.key_events!.last_key_event.event_propogation_time), 2) }}</td>
            <td>{{ eventCodeToHuman(fileStore.currentData.key_events!.last_key_event.event_code) }}</td>
            <td class="text-end font-monospace">{{ (fileStore.currentData.key_events!.last_key_event.event_reflectance / 1000.0).toFixed(2) }}</td>
            <td class="text-end font-monospace">{{ (fileStore.currentData.key_events!.last_key_event.event_loss / 1000.0).toFixed(3) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    </div><!-- /.screen-only -->

    <div class="print-only report-page" v-if="fileStore.currentFile && reportData">
      <header class="report-head">
        <div>
          <h1 class="mb-0">OTDR Trace Report</h1>
          <div class="text-muted small">by markw · v{{ appVersion }} · printed {{ printDate }}</div>
        </div>
        <div class="text-end small text-muted">
          <div><strong>{{ basename(fileStore.currentFile) }}</strong></div>
          <div>Acquired: {{ reportData.acquired }}</div>
        </div>
      </header>

      <section class="report-section">
        <table class="report-kv">
          <tbody>
            <tr>
              <th>Cable ID</th><td>{{ reportData.cable_id }}</td>
              <th>Fiber ID</th><td>{{ reportData.fiber_id }}</td>
              <th>Operator</th><td>{{ reportData.operator }}</td>
            </tr>
            <tr>
              <th>Location A</th><td>{{ reportData.origin }}</td>
              <th>Location B</th><td>{{ reportData.term }}</td>
              <th></th><td></td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="report-section">
        <h3>Test Setup</h3>
        <table class="report-kv">
          <tbody>
            <tr>
              <th>Wavelength</th><td>{{ reportData.wavelength }} nm</td>
              <th>Pulsewidth</th><td>{{ reportData.pulsewidth }} ns</td>
              <th>Range</th><td>{{ fmtDist(reportData.rangeM) }}</td>
            </tr>
            <tr>
              <th>Avg Time</th><td>{{ reportData.avgTime }} s</td>
              <th>IOR</th><td>{{ reportData.ior }}</td>
              <th>Scatter</th><td>{{ reportData.scatter }} dB</td>
            </tr>
            <tr>
              <th>Equipment</th>
              <td colspan="5">
                {{ reportData.supplier }} {{ reportData.mainframe }}
                <span v-if="reportData.mainframeSN">(S/N {{ reportData.mainframeSN }})</span>
                <span v-if="reportData.module"> / {{ reportData.module }}</span>
                <span v-if="reportData.moduleSN">(S/N {{ reportData.moduleSN }})</span>
              </td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="report-section">
        <h3>Summary</h3>
        <table class="report-kv">
          <tbody>
            <tr>
              <th>Link Loss</th><td>{{ reportData.linkLoss }} dB</td>
              <th>Link ORL</th><td>{{ reportData.linkORL }} dB</td>
              <th>Fiber End</th><td>{{ fmtDist(reportData.fiberEndM) }}</td>
              <th>Events</th><td>{{ reportData.eventCount }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="report-section">
        <div class="chart-print-mount"></div>
      </section>

      <section class="report-section" v-if="cursorRows.length > 0">
        <h3>Cursor Measurements</h3>
        <table class="report-table">
          <thead><tr><th>Cursor</th><th class="text-end">Distance</th><th class="text-end">dB</th></tr></thead>
          <tbody>
            <tr v-for="row in cursorRows" :key="row.label">
              <td><strong :style="{ color: cursorColor(row.label) }">{{ row.label }}</strong></td>
              <td class="text-end">{{ fmtDist(row.distance_m) }}</td>
              <td class="text-end">{{ fmt(row.dbByFile.get(fileStore.currentFile!) ?? null, 2) }}</td>
            </tr>
          </tbody>
        </table>
        <table v-if="sectionRows.length > 0" class="report-table mt-2">
          <thead><tr><th>Section</th><th class="text-end">Δ Distance</th><th class="text-end">Δ Loss</th><th class="text-end">Slope</th></tr></thead>
          <tbody>
            <tr v-for="(s, i) in sectionRows" :key="i">
              <td>
                <strong :style="{ color: cursorColor(s.from.label) }">{{ s.from.label }}</strong>
                → <strong :style="{ color: cursorColor(s.to.label) }">{{ s.to.label }}</strong>
              </td>
              <td class="text-end">{{ fmtDist(s.dX_km * 1000) }}</td>
              <td class="text-end">{{ fmt(s.perFile.get(fileStore.currentFile!)?.dY ?? null, 2) }} dB</td>
              <td class="text-end">{{ fmtSlopeUnit(s.perFile.get(fileStore.currentFile!)?.slope ?? null) }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="report-section" v-if="fileStore.currentMarkers.length > 0">
        <h3>Annotations</h3>
        <table class="report-table">
          <thead><tr><th>Tag</th><th class="text-end">Distance</th><th>Note</th></tr></thead>
          <tbody>
            <tr v-for="(m, idx) in fileStore.currentMarkers" :key="idx">
              <td>{{ m.tag }}</td>
              <td class="text-end">{{ fmtDist(m.distance_m) }}</td>
              <td>{{ m.note }}</td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="report-section" v-if="fileStore.currentData?.key_events">
        <h3>Link Events</h3>
        <table class="report-table report-events">
          <thead>
            <tr>
              <th class="text-end">#</th>
              <th class="text-end">Distance ({{ unitLabel }})</th>
              <th>Type</th>
              <th class="text-end">Loss (dB)</th>
              <th class="text-end">Reflect. (dB)</th>
              <th class="text-end">Slope ({{ slopeLabel }})</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="event in filteredKeyEvents(fileStore.currentData)" :key="event.event_number">
              <td class="text-end">
                <span class="badge"
                      :style="{ backgroundColor: eventChipColor(event), color: '#fff', fontWeight: 'bold' }">
                  {{ event.event_number }}
                </span>
              </td>
              <td class="text-end">{{ fmtDistVal(distCentipsToMeters(fileStore.currentData, event.event_propogation_time), 2) }}</td>
              <td>
                {{ eventCodeToHuman(event.event_code) }}<span v-if="isLaunchEvent(fileStore.currentData, event)"> (launch)</span>
              </td>
              <td class="text-end">{{ (event.event_loss / 1000.0).toFixed(3) }}</td>
              <td class="text-end">{{ (event.event_reflectance / 1000.0).toFixed(2) }}</td>
              <td class="text-end">{{ toSlopeDisp(event.attenuation_coefficient_lead_in_fiber / 1000, fileStore.distanceUnit).toFixed(3) }}</td>
            </tr>
            <tr>
              <td class="text-end">
                <span class="badge"
                      :style="{ backgroundColor: endOfFibreChipColor(), color: '#fff', fontWeight: 'bold' }">
                  {{ fileStore.currentData.key_events.last_key_event.event_number }}
                </span>
              </td>
              <td class="text-end">{{ fmtDistVal(distCentipsToMeters(fileStore.currentData, fileStore.currentData.key_events.last_key_event.event_propogation_time), 2) }}</td>
              <td>{{ eventCodeToHuman(fileStore.currentData.key_events.last_key_event.event_code) }}</td>
              <td class="text-end">{{ (fileStore.currentData.key_events.last_key_event.event_loss / 1000.0).toFixed(3) }}</td>
              <td class="text-end">{{ (fileStore.currentData.key_events.last_key_event.event_reflectance / 1000.0).toFixed(2) }}</td>
              <td></td>
            </tr>
          </tbody>
        </table>
      </section>
    </div><!-- /.print-only -->
  </div>
</template>

<style scoped>
.chart {
  height: 600px;
}
/* Greenbar zebra striping for data tables (screen + report) */
.table > tbody > tr:nth-of-type(odd) > * {
  background-color: #e8f3df !important;
  box-shadow: none !important;
  --bs-table-bg-state: #e8f3df;
}
.report-table tbody tr:nth-child(odd) {
  background-color: #e8f3df;
}
/* Tabular numerals on every right-aligned cell so columns line up on the decimal */
.table td.text-end,
.table th.text-end,
.report-table td.text-end,
.report-table th.text-end {
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum";
}
/* Wrap long filenames in compare-mode column headers so they don't push the table wide */
.table th.col-filename,
.report-table th.col-filename {
  max-width: 12rem;
  white-space: normal;
  word-break: break-all;
  overflow-wrap: anywhere;
}
.chart-crosshair :deep(canvas) {
  cursor: crosshair !important;
}
.chart-print-image {
  max-width: 100%;
  height: auto;
  display: block;
  margin: 0 auto;
}
.print-only {
  display: none;
}
@media print {
  .screen-only { display: none !important; }
  .print-only { display: block !important; }
}

/* ---------- report page layout ---------- */
.report-page {
  font-family: -apple-system, system-ui, sans-serif;
  font-size: 10pt;
  color: #111;
  /* breathing room around the content when captured for PNG/PDF (~0.5in @ 96dpi) */
  padding: 48px 56px;
  box-sizing: border-box;
}
.report-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-end;
  border-bottom: 2px solid #111;
  padding-bottom: 0.4rem;
  margin-bottom: 0.6rem;
}
.report-head h1 {
  font-size: 16pt;
  font-weight: 600;
}
.report-section {
  margin-bottom: 0.7rem;
  page-break-inside: avoid;
}
.report-section h3 {
  font-size: 11pt;
  font-weight: 600;
  margin-bottom: 0.25rem;
  padding-bottom: 0.1rem;
  border-bottom: 1px solid #999;
}
.report-kv,
.report-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 9.5pt;
}
.report-kv th {
  text-align: left;
  font-weight: 600;
  color: #555;
  padding: 0.15rem 0.5rem 0.15rem 0;
  white-space: nowrap;
  width: 1%;
}
.report-kv td {
  padding: 0.15rem 1.2rem 0.15rem 0;
}
.report-table th,
.report-table td {
  border-bottom: 1px solid #ddd;
  padding: 0.2rem 0.4rem;
  text-align: left;
}
.report-table th {
  background: #f3f3f3;
  font-weight: 600;
  border-bottom: 1.5px solid #888;
}
.report-events {
  font-size: 8.5pt;
}
.report-events tr {
  page-break-inside: avoid;
}
</style>
