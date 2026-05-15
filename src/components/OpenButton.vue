<script setup lang="ts">

import { ref } from 'vue'
import { open } from '@tauri-apps/plugin-dialog';
import { invoke } from '@tauri-apps/api/core';
import { useStore } from '../stores/files'
const fileStore = useStore()


async function openFile(_event: any) {
    const selected = await open({
        multiple: true,
        filters: [{
            name: 'Bellcore OTDR SOR File',
            extensions: ['sor']
        }]
    });
    if (selected === null) {
        // user cancelled the selection
    } else if (Array.isArray(selected)) {
        for (const path of selected) fileStore.openFile(path)
    } else if (typeof selected === "string") {
        fileStore.openFile(selected)
    }
}

</script>

<template>
    <button type="button" class="btn btn-primary" v-on:click="openFile">Open</button>
</template>

<style scoped>
</style>
