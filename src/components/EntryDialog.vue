<script setup lang="ts">
import { onMounted, ref, useId } from 'vue'

import ModalDialog from './ModalDialog.vue'

/** Asks before something is done to a document or a folder. Render it with `v-if`. */
const props = defineProps<{
  title: string
  /** What the button that does it says. */
  action: string
  /** For what the writer may regret. Enter then cancels, unless they move to the other button. */
  danger?: boolean
  /** Does it. Returns why it could not, and the dialog then stays open and says so. */
  submit: () => Promise<string | undefined>
}>()

const emit = defineEmits<{ cancel: [] }>()

const titleId = useId()
const form = ref<HTMLFormElement>()
const problem = ref('')
const busy = ref(false)

// What is in the field can be replaced by typing. WebKit only selects it once the dialog is open.
onMounted(() => form.value?.querySelector('input')?.select())

async function onSubmit() {
  if (busy.value) return
  busy.value = true
  problem.value = ''
  problem.value = (await props.submit()) ?? ''
  busy.value = false
}
</script>

<template>
  <ModalDialog :title-id="titleId" @cancel="emit('cancel')">
    <form ref="form" @submit.prevent="onSubmit">
      <h2 :id="titleId">{{ title }}</h2>
      <slot />
      <p v-if="problem" class="dialog-problem" role="alert">{{ problem }}</p>
      <div class="dialog-actions">
        <button type="button" :autofocus="danger" @click="emit('cancel')">Cancel</button>
        <button type="submit" :class="danger ? 'danger-confirm' : 'confirm-action'">
          {{ action }}
        </button>
      </div>
    </form>
  </ModalDialog>
</template>
