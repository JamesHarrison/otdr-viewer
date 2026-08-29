import { defineStore } from 'pinia'

interface Summary {
  graph: Number[][],
}
interface GeneralParameters {
  language_code: string,
  cable_id: string,
  fiber_id: string,
  fiber_type: number,
  nominal_wavelength: number,
  originating_location: string,
  terminating_location: string,
  cable_code: string,
  current_data_flag: string,
  user_offset: number,
  user_offset_distance: number,
  operator: string,
  comment: string,
}
interface SupplierParameters {
  supplier_name: string,
  otdr_mainframe_id: string,
  otdr_mainframe_sn: string,
  optical_module_id: string,
  optical_module_sn: string,
  software_revision: string,
  other: string,
}
interface FixedParameters {
  date_time_stamp: number,
  units_of_distance: string,
  actual_wavelength: number,
  acquisition_offset: number,
  acquisition_offset_distance: number,
  total_n_pulse_widths_used: number,
  pulse_widths_used: number[],
  data_spacing: number[],
  n_data_points_for_pulse_widths_used: number[],
  group_index: number,
  backscatter_coefficient: number,
  number_of_averages: number,
  averaging_time: number,
  acquisition_range: number,
  acquisition_range_distance: number,
  front_panel_offset: number,
  noise_floor_level: number,
  noise_floor_scale_factor: number,
  power_offset_first_point: number,
  loss_threshold: number,
  reflectance_threshold: number,
  end_of_fibre_threshold: number,
  trace_type: string,
  window_coordinate_1: number,
  window_coordinate_2: number,
  window_coordinate_3: number,
  window_coordinate_4: number,
}
interface KeyEvent {
  event_number: number,
  event_propogation_time: number,
  attenuation_coefficient_lead_in_fiber: number,
  event_loss: number,
  event_reflectance: number,
  event_code: string,
  loss_measurement_technique: string,
  marker_location_1: number,
  marker_location_2: number,
  marker_location_3: number,
  marker_location_4: number,
  marker_location_5: number,
  comment: string,
}
interface LastKeyEvent {
  event_number: number,
  event_propogation_time: number,
  attenuation_coefficient_lead_in_fiber: number,
  event_loss: number,
  event_reflectance: number,
  event_code: string,
  loss_measurement_technique: string,
  marker_location_1: number,
  marker_location_2: number,
  marker_location_3: number,
  marker_location_4: number,
  marker_location_5: number,
  comment: string,
  end_to_end_loss: number,
  end_to_end_marker_position_1: number,
  end_to_end_marker_position_2: number,
  optical_return_loss: number,
  optical_return_loss_marker_position_1: number,
  optical_return_loss_marker_position_2: number,
}
interface KeyEvents {
  number_of_key_events: number,
  key_events: KeyEvent[],
  last_key_event: LastKeyEvent,
}
interface SORFile {
  map: object,
  general_parameters: null | GeneralParameters,
  supplier_parameters: null | SupplierParameters,
  fixed_parameters: null | FixedParameters,
  key_events: null | KeyEvents,
  link_parameters: null | object,
  data_points: null | object,
  proprietary_blocks: object
}

export interface Marker {
  distance_m: number,
  tag: string,
  note: string,
  created_at: number,
}

export interface Cursor {
  label: string,        // 'A', 'B', 'C', ...
  distance_m: number,
}

import { invoke } from '@tauri-apps/api/core';

export const useStore = defineStore('files', {
  state: () => {
    return {
      openFiles: new Set<String>(),
      files: new Map<string, SORFile>(),
      currentFile: null as null | string,
      summaryData: new Map<string, Summary>(),
      selectedForCompare: new Set<string>(),
      markers: new Map<string, Marker[]>(),
      cursors: new Map<string, Cursor[]>(),
      // Distance unit applied throughout the UI: chart axis, tables, cursor readouts, report.
      distanceUnit: 'm' as 'm' | 'km' | 'ft' | 'mi',
      // Event detection thresholds — applied as DISPLAY filters on the SOR's pre-detected
      // key_events list. Defaults mirror the conventions used by OnlineOTDR / Viavi tooling.
      lossThresholdDb: 0.05,
      reflectanceThresholdDb: -65.0,
      endOfFiberThresholdDb: 3.0,
      // Display preference: insert thousands separators in numbers (12,345.6 vs 12345.6).
      useThousandsSeparator: true,
      // dBm conversion: when on, each trace's Y values are re-referenced so its first
      // sample reads at `launchPowers[file]` dBm (defaults to 0).
      unitDbm: false,
      // Show numbered chips on the chart at each key-event line, matching the
      // events-table # column. Default on; users can suppress for dense traces.
      showEventChips: true,
      launchPowers: new Map<string, number>(),
      // Per-trace visibility in compare overlay (filename in set = hidden from chart).
      hiddenTraces: new Set<string>(),
      // Duplicate-trace detection (computed on summary load).
      traceHashes: new Map<string, string>(),
      duplicates: new Map<string, string>(),
      // Load failure tracking so users see why a file didn't open.
      loadErrors: new Map<string, string>(),
    }
  },
  actions: {
    setCurrentFile(filename: string) {
      this.currentFile = filename
    },
    openFile(filename: string) {
      // Clear any prior error for this path; success will leave it empty, failures will refill it.
      this.$patch((state) => { state.loadErrors.delete(filename) })
      invoke('open_sorfile', { path: filename })
        .then(() => this.$patch((state) => {
          state.openFiles.add(filename)
        }))
        .catch((error) => this.$patch((state) => {
          state.loadErrors.set(filename, `open_sorfile: ${String(error)}`)
          console.error('open_sorfile failed for', filename, error)
        }))
      invoke('get_sorfile', { path: filename })
        .then((message) => this.$patch((state) => {
          state.files.set(filename, message as SORFile)
        }))
        .catch((error) => this.$patch((state) => {
          // Prefer the open_sorfile error if it already failed (more informative)
          if (!state.loadErrors.has(filename)) {
            state.loadErrors.set(filename, `get_sorfile: ${String(error)}`)
          }
          console.error('get_sorfile failed for', filename, error)
        }))
      invoke('get_summary', { path: filename })
        .then((message) => this.$patch((state) => {
          const summary = message as Summary
          state.summaryData.set(filename, summary)
          // Compute a quick FNV-1a-style hash of subsampled Y values for duplicate detection.
          const graph = (summary.graph ?? []) as number[][]
          let h = 0x811c9dc5
          const step = Math.max(1, Math.floor(graph.length / 200))
          for (let i = 0; i < graph.length; i += step) {
            const v = Math.round((graph[i][1] as number) * 1000)
            h = Math.imul(h ^ v, 0x01000193)
          }
          const hash = (h >>> 0).toString(16)
          state.traceHashes.set(filename, hash)
          state.duplicates.delete(filename)
          for (const [otherFile, otherHash] of state.traceHashes) {
            if (otherFile !== filename && otherHash === hash) {
              state.duplicates.set(filename, otherFile)
              break
            }
          }
        }))
        .catch((error) => this.$patch((state) => {
          if (!state.loadErrors.has(filename)) {
            state.loadErrors.set(filename, `get_summary: ${String(error)}`)
          }
          console.error('get_summary failed for', filename, error)
        }))
      this.loadAnnotations(filename)
    },
    closeFile(filename: string) {
      this.$patch((state) => {
        state.openFiles.delete(filename)
        state.files.delete(filename)
        state.summaryData.delete(filename)
        state.markers.delete(filename)
        state.cursors.delete(filename)
        state.selectedForCompare.delete(filename)
        state.hiddenTraces.delete(filename)
        state.traceHashes.delete(filename)
        state.duplicates.delete(filename)
        state.launchPowers.delete(filename)
        state.loadErrors.delete(filename)
        // Drop duplicate-pointer entries that pointed AT this file too
        for (const [k, v] of state.duplicates) {
          if (v === filename) state.duplicates.delete(k)
        }
        if (state.currentFile === filename) state.currentFile = null
      })
    },
    dismissLoadError(filename: string) {
      this.$patch((state) => { state.loadErrors.delete(filename) })
    },
    toggleCompare(filename: string) {
      this.$patch((state) => {
        if (state.selectedForCompare.has(filename)) {
          state.selectedForCompare.delete(filename)
        } else {
          state.selectedForCompare.add(filename)
        }
      })
    },
    clearCompare() {
      this.$patch((state) => {
        state.selectedForCompare.clear()
      })
    },
    loadAnnotations(filename: string) {
      invoke('load_annotations', { path: filename })
        .then((message: any) => this.$patch((state) => {
          state.markers.set(filename, (message?.markers ?? []) as Marker[])
          state.cursors.set(filename, (message?.cursors ?? []) as Cursor[])
        }))
        .catch((error) => console.error(error))
    },
    persistAnnotations(filename: string) {
      const annotations = {
        markers: this.markers.get(filename) ?? [],
        cursors: this.cursors.get(filename) ?? [],
      }
      invoke('save_annotations', { path: filename, annotations })
        .catch((error) => console.error(error))
    },
    addMarker(filename: string, marker: Marker) {
      this.$patch((state) => {
        const existing = state.markers.get(filename) ?? []
        state.markers.set(filename, [...existing, marker].sort((a, b) => a.distance_m - b.distance_m))
      })
      this.persistAnnotations(filename)
    },
    updateMarker(filename: string, index: number, patch: Partial<Marker>) {
      this.$patch((state) => {
        const existing = state.markers.get(filename) ?? []
        if (index < 0 || index >= existing.length) return
        const next = existing.slice()
        next[index] = { ...next[index], ...patch }
        state.markers.set(filename, next.sort((a, b) => a.distance_m - b.distance_m))
      })
      this.persistAnnotations(filename)
    },
    removeMarker(filename: string, index: number) {
      this.$patch((state) => {
        const existing = state.markers.get(filename) ?? []
        if (index < 0 || index >= existing.length) return
        const next = existing.slice()
        next.splice(index, 1)
        state.markers.set(filename, next)
      })
      this.persistAnnotations(filename)
    },
    addCursor(filename: string, distance_m: number) {
      this.$patch((state) => {
        const existing = state.cursors.get(filename) ?? []
        const used = new Set(existing.map(c => c.label))
        let label = 'A'
        for (let i = 0; i < 26; i++) {
          const candidate = String.fromCharCode(65 + i)
          if (!used.has(candidate)) { label = candidate; break }
          if (i === 25) label = `A${existing.length + 1}`
        }
        state.cursors.set(filename, [...existing, { label, distance_m }])
      })
      this.persistAnnotations(filename)
    },
    removeCursor(filename: string, index: number) {
      this.$patch((state) => {
        const existing = state.cursors.get(filename) ?? []
        if (index < 0 || index >= existing.length) return
        const next = existing.slice()
        next.splice(index, 1)
        state.cursors.set(filename, next)
      })
      this.persistAnnotations(filename)
    },
    clearCursors(filename: string) {
      this.$patch((state) => {
        state.cursors.set(filename, [])
      })
      this.persistAnnotations(filename)
    },
    setDistanceUnit(u: 'm' | 'km' | 'ft' | 'mi') {
      this.distanceUnit = u
    },
    setLossThreshold(v: number) { this.lossThresholdDb = v },
    setReflectanceThreshold(v: number) { this.reflectanceThresholdDb = v },
    setEndOfFiberThreshold(v: number) { this.endOfFiberThresholdDb = v },
    resetThresholds() {
      this.lossThresholdDb = 0.05
      this.reflectanceThresholdDb = -65.0
      this.endOfFiberThresholdDb = 3.0
    },
    setUseThousandsSeparator(v: boolean) {
      this.useThousandsSeparator = v
    },
    setUnitDbm(v: boolean) {
      this.unitDbm = v
    },
    setShowEventChips(v: boolean) {
      this.showEventChips = v
    },
    setLaunchPower(filename: string, dbm: number) {
      this.$patch((state) => { state.launchPowers.set(filename, dbm) })
    },
    toggleTraceHidden(filename: string) {
      this.$patch((state) => {
        if (state.hiddenTraces.has(filename)) state.hiddenTraces.delete(filename)
        else state.hiddenTraces.add(filename)
      })
    },
  },
  getters: {
    currentData(state) {
      if (state.currentFile) {
        return state.files.get(state.currentFile)
      }
      return null
    },
    currentSummaryData(state) {
      if (state.currentFile) {
        return state.summaryData.get(state.currentFile)
      }
      return null
    },
    currentMarkers(state): Marker[] {
      if (state.currentFile) {
        return state.markers.get(state.currentFile) ?? []
      }
      return []
    },
    currentCursors(state): Cursor[] {
      if (state.currentFile) {
        return state.cursors.get(state.currentFile) ?? []
      }
      return []
    },
    compareCount(state): number {
      return state.selectedForCompare.size
    },
    isComparing(state): boolean {
      return state.selectedForCompare.size >= 2
    },
  }
})
