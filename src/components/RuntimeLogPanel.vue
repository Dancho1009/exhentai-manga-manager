<template>
  <section class="runtime-log-panel" @click.stop>
    <header class="runtime-log-header">
      <el-button v-if="collapsible" class="runtime-log-toggle" text :aria-expanded="expanded" @click="expanded = !expanded">
        <el-icon :class="{ 'is-expanded': expanded }"><ArrowRight /></el-icon>
        <span class="runtime-log-title">
          <strong>运行日志</strong>
          <el-tag size="small" effect="plain">{{ filteredLogs.length }}/{{ logs.length }}</el-tag>
          <el-tag v-if="activeTasks.length" size="small" type="warning" effect="plain">活动任务 {{ activeTasks.length }}</el-tag>
        </span>
      </el-button>
      <div v-else class="runtime-log-title">
        <strong>运行日志</strong>
        <el-tag size="small" effect="plain">{{ filteredLogs.length }}/{{ logs.length }}</el-tag>
        <el-tag v-if="activeTasks.length" size="small" type="warning" effect="plain">活动任务 {{ activeTasks.length }}</el-tag>
      </div>
      <span v-if="activeTasks.length" class="runtime-log-task-summary">
        {{ activeTasks.map(task => `${task.task || task.module} ${task.phase || 'starting'} ${task.completed}/${task.total || 0} · ${elapsedText(task)}`).join(' · ') }}
      </span>
    </header>

    <div v-show="!collapsible || expanded" class="runtime-log-body">
      <div class="runtime-log-toolbar">
        <el-select v-model="levelFilter" size="small" clearable placeholder="等级" style="width: 120px">
          <el-option label="全部等级" value="all" />
          <el-option label="信息" value="info" />
          <el-option label="警告" value="warn" />
          <el-option label="错误" value="error" />
          <el-option label="调试" value="debug" />
        </el-select>
        <el-select v-model="moduleFilter" size="small" clearable placeholder="模块" style="width: 140px">
          <el-option label="全部模块" value="all" />
          <el-option v-for="module in modules" :key="module" :label="module" :value="module" />
        </el-select>
        <el-button size="small" plain @click="clearDisplay">清空显示</el-button>
      </div>

      <div v-if="activeTasks.length" class="runtime-log-tasks">
        <div v-for="task in activeTasks" :key="task.operationId" class="runtime-log-task">
          <div class="runtime-log-task-line">
            <strong>{{ task.task || task.module }}</strong>
            <span>{{ task.phase || 'starting' }} · {{ task.completed || 0 }}/{{ task.total || 0 }} · 已运行 {{ elapsedText(task) }}</span>
            <el-tag v-if="task.status === 'cancelling'" size="small" type="warning" effect="plain">正在停止</el-tag>
            <el-button
              v-else-if="task.status === 'running' && task.cancellable"
              size="small"
              type="warning"
              plain
              :loading="isCancelPending(task.operationId)"
              :disabled="isCancelPending(task.operationId)"
              @click="emit('cancel-task', task.operationId)"
            >停止</el-button>
            <span v-else-if="task.status === 'running' && task.cancellable === false" class="runtime-log-task-locked">当前操作需完成后结束</span>
          </div>
          <el-progress :percentage="task.total > 0 ? Math.min(100, Math.round((task.completed || 0) / task.total * 100)) : 0" :indeterminate="!(task.total > 0)" :show-text="false" :stroke-width="8" />
          <small v-if="task.current">{{ task.current }}</small>
        </div>
      </div>

      <AiTracePanel v-if="showAiTrace" />

      <div ref="logContainer" class="runtime-log-content" @scroll="handleScroll">
        <div v-for="(entry, index) in filteredLogs" :key="`${entry.at}-${entry.module}-${entry.event}-${index}`" class="runtime-log-entry" :class="`runtime-log-level-${entry.level || 'info'}`">
          <time>{{ formatTime(entry.at) }}</time>
          <strong>{{ entry.module }} · {{ entry.event }}</strong>
          <span class="runtime-log-message">{{ entry.message }}</span>
          <code v-if="entry.progress || entry.details" class="runtime-log-details">{{ detailText(entry) }}</code>
        </div>
        <el-empty v-if="filteredLogs.length === 0" description="暂无运行日志" :image-size="48" />
      </div>
    </div>
  </section>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowRight } from '@element-plus/icons-vue'
import { formatBeijingLogTime } from '../audit/logTime.mjs'
import AiTracePanel from '../audit/AiTracePanel.vue'

const props = defineProps({
  logs: { type: Array, default: () => [] },
  tasks: { type: Array, default: () => [] },
  cancelPending: { type: Array, default: () => [] },
  showAiTrace: { type: Boolean, default: false },
  collapsible: { type: Boolean, default: false }
})
const emit = defineEmits(['cancel-task'])

const levelFilter = ref('all')
const moduleFilter = ref('all')
const logContainer = ref(null)
const followLatest = ref(true)
const clearedEntries = ref(new WeakSet())
const now = ref(Date.now())
const expanded = ref(false)
let clockTimer

const activeTasks = computed(() => props.tasks.filter(task => ['running', 'cancelling'].includes(task?.status)))
const isCancelPending = operationId => props.cancelPending.includes(operationId)
const modules = computed(() => [...new Set(props.logs.map(entry => entry?.module).filter(Boolean))].sort())
const logs = computed(() => props.logs.slice(-400).filter(entry => !clearedEntries.value.has(entry)))
const filteredLogs = computed(() => logs.value.filter(entry =>
  (levelFilter.value === 'all' || !levelFilter.value || entry.level === levelFilter.value) &&
  (moduleFilter.value === 'all' || !moduleFilter.value || entry.module === moduleFilter.value)
))

watch(() => props.logs[props.logs.length - 1], entry => {
  if (props.collapsible && entry?.level === 'error') expanded.value = true
}, { immediate: true })

const formatTime = value => formatBeijingLogTime(value)
const elapsedText = task => {
  const startedAt = Date.parse(task.startedAt)
  if (!Number.isFinite(startedAt)) return '-'
  const seconds = Math.max(0, Math.floor((now.value - startedAt) / 1000))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  return hours ? `${hours}小时${minutes}分` : `${minutes}分${rest}秒`
}
const detailText = entry => {
  const values = []
  if (entry.progress) {
    const progress = entry.progress
    if (progress.phase) values.push(`阶段=${progress.phase}`)
    if (progress.completed !== undefined || progress.total !== undefined) values.push(`${progress.completed || 0}/${progress.total || 0}`)
    if (progress.current) values.push(`当前=${progress.current}`)
  }
  for (const [key, value] of Object.entries(entry.details || {})) {
    if (value !== null && value !== undefined) values.push(`${key}=${typeof value === 'object' ? JSON.stringify(value) : value}`)
  }
  return values.join(' · ')
}
const clearDisplay = () => { clearedEntries.value = new WeakSet(props.logs.slice(-400)) }
const handleScroll = event => {
  const target = event.currentTarget
  followLatest.value = target.scrollHeight - target.scrollTop - target.clientHeight < 24
}

watch(() => props.logs[props.logs.length - 1], async () => {
  if (!followLatest.value) return
  await nextTick()
  const target = logContainer.value
  if (target) target.scrollTop = target.scrollHeight
}, { immediate: true })

onMounted(() => { clockTimer = window.setInterval(() => { now.value = Date.now() }, 1000) })
onBeforeUnmount(() => window.clearInterval(clockTimer))
</script>

<style scoped>
.runtime-log-panel { display: flex; flex-direction: column; margin: 12px 18px; overflow: hidden; border: 1px solid var(--el-border-color); border-radius: 6px; background: var(--el-bg-color-overlay); }
.runtime-log-header, .runtime-log-toolbar, .runtime-log-task-line { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.runtime-log-header { min-height: 44px; padding: 0 14px; background: var(--el-fill-color-light); }
.runtime-log-title { display: flex; align-items: center; gap: 8px; }
.runtime-log-toggle { height: 100%; justify-content: flex-start; padding: 0; color: inherit; }
.runtime-log-toggle .el-icon { transition: transform 160ms ease; }
.runtime-log-toggle .el-icon.is-expanded { transform: rotate(90deg); }
.runtime-log-task-summary { overflow: hidden; color: var(--el-text-color-secondary); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.runtime-log-toolbar { justify-content: flex-start; padding: 8px 12px; border-top: 1px solid var(--el-border-color); border-bottom: 1px solid var(--el-border-color); }
.runtime-log-tasks { display: grid; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--el-border-color); background: var(--el-fill-color-lighter); }
.runtime-log-task { display: grid; gap: 4px; }
.runtime-log-task-line { font-size: 12px; }
.runtime-log-task small { overflow: hidden; color: var(--el-text-color-secondary); text-overflow: ellipsis; white-space: nowrap; }
.runtime-log-task-locked { grid-column: 3; }
.runtime-log-content { max-height: 260px; overflow: auto; background: var(--el-bg-color); }
.runtime-log-entry { display: grid; grid-template-columns: 170px 190px minmax(0, 1fr) minmax(0, 1fr); gap: 10px; align-items: baseline; min-height: 28px; padding: 5px 10px; border-left: 3px solid var(--el-color-primary); font-size: 12px; }
.runtime-log-entry time { color: var(--el-text-color-secondary); }
.runtime-log-entry strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.runtime-log-message, .runtime-log-details { overflow-wrap: anywhere; white-space: pre-wrap; }
.runtime-log-details { color: var(--el-text-color-secondary); }
.runtime-log-level-warn { border-left-color: var(--el-color-warning); background: var(--el-color-warning-light-9); }
.runtime-log-level-error { border-left-color: var(--el-color-danger); background: var(--el-color-danger-light-9); }
.runtime-log-level-debug { border-left-color: var(--el-text-color-secondary); }
@media (max-width: 900px) {
  .runtime-log-entry { grid-template-columns: 145px 150px minmax(0, 1fr); }
  .runtime-log-details { grid-column: 3; }
}
</style>
