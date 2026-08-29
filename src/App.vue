<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { RouterView } from "vue-router";
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useStore as useFilesStore } from './stores/files'
const appWindow = getCurrentWebviewWindow()

const version = __APP_VERSION__
const buildDate = __BUILD_DATE__
const contactEmail = 'otdr@tvmtech.com'
const emailCopied = ref(false)

async function copyEmail() {
  try {
    await navigator.clipboard.writeText(contactEmail)
    emailCopied.value = true
    setTimeout(() => { emailCopied.value = false }, 1800)
  } catch (e) {
    // Fallback: show the address inline for the user to copy manually.
    console.error('clipboard write failed', e)
  }
}

function isSor(path: string): boolean {
  return path.toLowerCase().endsWith('.sor')
}

function openPath(path: string) {
  const fileStore = useFilesStore()
  fileStore.openFile(path)
  fileStore.setCurrentFile(path)
}

onMounted(async () => {
  // Cold-launch double-click: macOS delivered the file path before this
  // listener was registered, so the Rust side queued it. Drain on mount.
  try {
    const pending = (await invoke<string[]>('take_pending_opens'))
    pending.filter(isSor).forEach(openPath)
  } catch (e) {
    console.error('take_pending_opens failed', e)
  }

  // Warm double-click / "Open With" while the app is already running.
  await listen<string>('file-open', (event) => {
    const path = event.payload
    if (path && isSor(path)) openPath(path)
  })

  // Drag-and-drop into the window.
  await appWindow.onDragDropEvent((event) => {
    if (event.payload.type === 'drop') {
      event.payload.paths.filter(isSor).forEach(openPath)
    }
  })
})
</script>

<template>
<div class="container-fluid">
  <div class="row">
    <div class="col d-flex align-items-baseline gap-2 flex-wrap">
      <h1 class="mb-0">OTDR Viewer</h1>
      <small class="text-muted">
        v{{ version }} <span class="text-secondary">·</span>
        built {{ buildDate }} <span class="text-secondary">·</span>
        by
        <span class="text-decoration-underline"
              style="cursor: pointer"
              :title="emailCopied ? 'Copied!' : `Click to copy ${contactEmail}`"
              v-on:click="copyEmail">markw</span><span v-if="emailCopied" class="text-success ms-1">✓ copied {{ contactEmail }}</span>
      </small>
    </div>
  </div>
  <div class="row">
    <div class="col">
      <router-view></router-view>
    </div>
  </div>

</div>

</template>

<style>
@media print {
  /* Hide interactive UI elements when printing/saving as PDF */
  button,
  .btn,
  .btn-toolbar,
  .form-check,
  .form-control,
  .alert,
  /* File list sidebar */
  .row > .col-3 {
    display: none !important;
  }
  /* Expand the main panel to full width when printing */
  .row > .col-9 {
    flex: 0 0 100% !important;
    max-width: 100% !important;
  }
  /* Trim cards/tables for print density */
  .card-group { page-break-inside: avoid; }
  .table { font-size: 0.85rem; page-break-inside: auto; }
  .table tr { page-break-inside: avoid; page-break-after: auto; }
  h1, h2, h3, h4, h5 { page-break-after: avoid; }
  /* Drop the operating chrome that doesn't belong in a report */
  .chart-wrap { page-break-inside: avoid; }
}
</style>
