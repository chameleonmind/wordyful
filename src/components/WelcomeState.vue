<script setup lang="ts">
import type { RecentWorkspace } from '../domain/contracts'

defineProps<{
  recentWorkspaces: RecentWorkspace[]
  /** Why the last attempt to open a workspace failed. */
  openFailure?: string
}>()

const emit = defineEmits<{
  'open-workspace': [path?: string]
  'forget-workspace': [path: string]
}>()
</script>

<template>
  <section class="welcome-state" aria-labelledby="welcome-title">
    <div>
      <span class="welcome-mark" aria-hidden="true">S</span>
      <h1 id="welcome-title">Your words, in your folder.</h1>
      <p>
        A workspace is a folder on your computer. Open one to edit its Markdown documents without
        giving up ownership of them.
      </p>
      <div v-if="openFailure" class="open-failure" role="alert">{{ openFailure }}</div>
      <button class="welcome-action" type="button" @click="emit('open-workspace')">
        Open Workspace
      </button>
      <div v-if="recentWorkspaces.length" class="recent-workspaces">
        <h2>Recent workspaces</h2>
        <div
          v-for="recent in recentWorkspaces"
          :key="recent.canonicalPath"
          class="recent-workspace-row"
        >
          <button
            type="button"
            :disabled="!recent.available"
            @click="emit('open-workspace', recent.canonicalPath)"
          >
            <span>{{ recent.displayName }}</span><small>{{ recent.canonicalPath }}</small>
          </button>
          <button
            type="button"
            class="forget-recent"
            :aria-label="`Forget ${recent.displayName}`"
            @click="emit('forget-workspace', recent.canonicalPath)"
          >
            Forget
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped lang="scss">
.welcome-state {
  display: grid;
  min-height: 100%;
  place-items: center;
  padding: calc(var(--title-bar-height) + 1rem) 2rem;
  background: var(--paper);
}

.welcome-state > div {
  width: min(100%, 31rem);
}

.welcome-mark {
  display: grid;
  width: 2.25rem;
  height: 2.25rem;
  place-items: center;
  border-radius: 8px;
  color: var(--paper);
  background: var(--primary);
  font-family: var(--font-ui);
  font-size: 1.2rem;
}

.welcome-state h1 {
  margin-top: 1.5rem;
  font-family: var(--font-ui);
  font-size: 2rem;
  font-weight: 650;
  letter-spacing: -0.025em;
  line-height: 1.16;
  text-wrap: balance;
}

.welcome-state > div > p {
  max-width: 42ch;
  margin-top: 0.8rem;
  color: var(--muted);
  font-size: 0.95rem;
  line-height: 1.65;
}

.recent-workspaces {
  margin-top: 2.6rem;
  border-top: 1px solid var(--line);
  padding-top: 1rem;
}

.recent-workspaces h2 {
  margin-bottom: 0.4rem;
  color: var(--muted);
  font-size: 0.74rem;
  font-weight: 700;
}

.recent-workspace-row {
  display: flex;
  align-items: center;
  gap: 0.35rem;
}

.recent-workspace-row > button:first-child {
  display: grid;
  min-width: 0;
  width: 100%;
  min-height: 3rem;
  gap: 0.15rem;
  border-radius: 8px;
  padding: 0.55rem 0.65rem;
  text-align: left;
}

.recent-workspace-row > button:first-child:hover:not(:disabled) {
  background: var(--surface);
}

.recent-workspace-row > button:first-child:disabled {
  opacity: 0.55;
}

.forget-recent {
  min-height: 2.25rem;
  border-radius: 6px;
  padding: 0.35rem 0.5rem;
  color: var(--muted);
  font-size: 0.68rem;
}

.forget-recent:hover {
  color: var(--ink);
  background: var(--surface);
}

.recent-workspaces small {
  overflow: hidden;
  color: var(--muted);
  font-size: 0.68rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
