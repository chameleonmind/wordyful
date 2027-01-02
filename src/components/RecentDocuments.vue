<script setup lang="ts">
import { displayName } from '../domain/entry-names'

import type { TreeEntry } from '../domain/contracts'

defineProps<{
  /** The last used one first. */
  documents: TreeEntry[]
  activePath?: string
  /** Stands in for the folder of a document at the top of the workspace. */
  workspaceName?: string
}>()

const emit = defineEmits<{ choose: [document: TreeEntry] }>()
</script>

<template>
  <section class="recent-documents" aria-labelledby="recent-documents-title">
    <h2 id="recent-documents-title">Recent documents</h2>
    <ul v-if="documents.length">
      <li v-for="document in documents" :key="document.path">
        <button
          type="button"
          class="recent-document"
          :aria-current="document.path === activePath || undefined"
          @click="emit('choose', document)"
        >
          <span class="recent-document-name">{{ displayName(document) }}</span>
          <span class="recent-document-folder">{{ document.parentPath ?? workspaceName }}</span>
          <span v-if="document.path === activePath" class="active-indicator" aria-hidden="true" />
        </button>
      </li>
    </ul>
    <p v-else>Documents you open will be listed here.</p>
  </section>
</template>
