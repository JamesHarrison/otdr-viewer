<script setup lang="ts">
import OpenButton from './OpenButton.vue';
import { useStore } from '../stores/files'
import { DateTime } from 'luxon'
const fileStore = useStore()

function basename(p: string): string {
  return p.replace(/^.*[\\\/]/, '')
}

function metaLine(file: string): string {
  const data: any = fileStore.files.get(file)
  const parts: string[] = []
  const ts = data?.fixed_parameters?.date_time_stamp
  if (ts) parts.push(DateTime.fromSeconds(ts).toFormat('yyyy-LL-dd HH:mm'))
  const wl = data?.fixed_parameters?.actual_wavelength
  if (wl) parts.push(`${wl / 10}nm`)
  return parts.join(' · ')
}

function duplicateOf(file: string): string | null {
  return fileStore.duplicates.get(file) ?? null
}
</script>

<template>
  <OpenButton></OpenButton>

  <div v-if="fileStore.loadErrors.size > 0" class="mt-2">
    <div v-for="[file, err] in fileStore.loadErrors" :key="file"
         class="alert alert-danger py-2 px-2 mb-1 small">
      <div class="d-flex justify-content-between align-items-start gap-2">
        <div style="overflow: hidden">
          <div class="fw-semibold">Failed to load {{ basename(file) }}</div>
          <div class="text-muted" style="word-break: break-all">{{ err }}</div>
        </div>
        <button class="btn-close btn-sm" v-on:click="fileStore.dismissLoadError(file)"
                aria-label="Dismiss"></button>
      </div>
    </div>
  </div>

  <div v-if="fileStore.compareCount > 0" class="mt-2 mb-2 d-flex align-items-center gap-2">
    <span class="badge bg-info text-dark">{{ fileStore.compareCount }} selected for compare</span>
    <button class="btn btn-sm btn-outline-secondary" v-on:click="fileStore.clearCompare()">Clear</button>
  </div>

  <table class="table table-sm mt-2">
    <thead>
      <tr>
        <th scope="col" style="width: 2rem;" title="Add to comparison">Cmp</th>
        <th scope="col">File</th>
        <th scope="col" style="width: 2rem;"></th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="[file] in fileStore.files" :key="file"
          :class="{ 'table-active': fileStore.currentFile === file }">
        <td class="text-center align-middle">
          <input type="checkbox"
                 :checked="fileStore.selectedForCompare.has(file)"
                 v-on:click.stop="fileStore.toggleCompare(file)">
        </td>
        <td v-on:click="fileStore.setCurrentFile(file)" style="cursor: pointer;">
          <div class="d-flex align-items-center gap-2">
            <span>{{ basename(file) }}</span>
            <button v-if="fileStore.selectedForCompare.has(file)"
                    class="btn btn-sm p-0 border-0 lh-1"
                    style="font-size: 0.9rem"
                    :title="fileStore.hiddenTraces.has(file) ? 'Show on chart' : 'Hide from chart'"
                    v-on:click.stop="fileStore.toggleTraceHidden(file)">
              {{ fileStore.hiddenTraces.has(file) ? '🚫' : '👁' }}
            </button>
            <span v-if="duplicateOf(file)"
                  class="badge bg-warning text-dark"
                  :title="`Trace data matches ${basename(duplicateOf(file)!)}`">dup</span>
          </div>
          <small class="text-muted">{{ metaLine(file) }}</small>
          <div v-if="fileStore.unitDbm" class="mt-1" v-on:click.stop>
            <label class="form-label small mb-0 me-1">Launch:</label>
            <input type="number" step="0.1" class="form-control form-control-sm d-inline-block"
                   style="width: 5.5rem"
                   :value="fileStore.launchPowers.get(file) ?? 0"
                   v-on:input="fileStore.setLaunchPower(file, Number(($event.target as HTMLInputElement).value))">
            <span class="small text-muted ms-1">dBm</span>
          </div>
        </td>
        <td class="align-middle text-center">
          <button class="btn btn-sm btn-outline-secondary border-0 p-1 lh-1"
                  v-on:click.stop="fileStore.closeFile(file)"
                  title="Close file">×</button>
        </td>
      </tr>
    </tbody>
  </table>
</template>

<style scoped>
</style>
