<template>
  <div class="runtime-data-cleanup">
    <div class="cleanup-header">
      <div>
        <h3>{{ t('m.runtimeDataCleanup') }}</h3>
        <p>{{ t('m.runtimeDataCleanupHint') }}</p>
      </div>
      <el-button type="primary" :loading="loading" @click="refresh">{{ t('m.runtimeDataRescan') }}</el-button>
    </div>

    <el-row :gutter="10" class="summary-grid">
      <el-col :span="8"><div class="summary-card primary"><span>{{ t('m.runtimeDataTotal') }}</span><strong>{{ bytes(summary.totalBytes) }}</strong><small>{{ t('m.runtimeDataCurrentDirectory') }}</small></div></el-col>
      <el-col :span="8"><div class="summary-card"><span>{{ t('m.runtimeDataReclaimable') }}</span><strong>{{ bytes(summary.reclaimableBytes) }}</strong><small>{{ t('m.runtimeDataByPolicy') }}</small></div></el-col>
      <el-col :span="8"><div class="summary-card"><span>{{ t('m.runtimeDataStatus') }}</span><strong :class="summary.status === 'busy' ? 'busy' : 'idle'">{{ summary.status === 'busy' ? t('m.runtimeDataBusy') : t('m.runtimeDataIdle') }}</strong><small>{{ summary.status === 'busy' ? t('m.runtimeDataBusyHint') : t('m.runtimeDataIdleHint') }}</small></div></el-col>
    </el-row>

    <el-row :gutter="18">
      <el-col :span="14">
        <div class="section-title"><strong>{{ t('m.runtimeDataUsage') }}</strong><span>{{ t('m.runtimeDataCurrentDirectory') }}</span></div>
        <div class="data-box">
            <div v-for="item in summary.categories" :key="item.key" class="usage-row">
            <div class="usage-main"><strong>{{ categoryLabels[item.key] || item.label }}</strong><small>{{ detail(item) }}</small><div class="usage-bar"><i :style="{ width: `${bar(item.bytes)}%` }" /></div></div>
            <b>{{ bytes(item.bytes) }}</b><em>{{ t('m.runtimeDataReclaimableShort') }} {{ bytes(item.reclaimableBytes) }}</em>
          </div>
        </div>
      </el-col>
      <el-col :span="10">
        <div class="section-title"><strong>{{ t('m.runtimeDataPolicy') }}</strong><span>{{ t('m.runtimeDataSaveHint') }}</span></div>
        <div class="data-box policy-box">
          <div v-for="field in policyFields" :key="field.key" class="policy-row">
            <div><strong>{{ t(field.label) }}</strong><small>{{ t(field.help) }}</small></div>
            <el-input v-model.number="policy[field.key]" type="number" min="0" />
            <span>{{ t(field.unit) }}</span>
          </div>
          <el-button type="primary" class="save-button" :loading="saving" @click="savePolicy">{{ t('m.runtimeDataSavePolicy') }}</el-button>
        </div>
      </el-col>
    </el-row>

    <div class="section-title"><strong>{{ t('m.runtimeDataManual') }}</strong><span>{{ t('m.runtimeDataManualHint') }}</span></div>
    <div class="data-box">
      <div v-for="item in summary.categories" :key="`clean-${item.key}`" class="clean-row">
        <div><strong>{{ categoryLabels[item.key] || item.label }}</strong><small>{{ cleanHint(item.key) }}</small></div>
        <em>{{ bytes(item.reclaimableBytes) }}</em>
        <el-button-group size="small">
          <el-button :disabled="!item.reclaimableBytes || summary.status === 'busy'" :loading="cleaning === item.key" @click="clean(item.key)">{{ t('m.runtimeDataPolicyClean') }}</el-button>
          <el-button type="warning" plain :disabled="!item.bytes || summary.status === 'busy'" :loading="cleaning === `force:${item.key}`" @click="forceCategory(item.key)">{{ t('m.runtimeDataForceCategory') }}</el-button>
        </el-button-group>
      </div>
    </div>

    <div class="force-clean">
      <div><strong>{{ t('m.runtimeDataForceClear') }}</strong><small>{{ t('m.runtimeDataForceClearHint') }}</small></div>
      <el-button type="danger" plain :disabled="summary.status === 'busy'" :loading="cleaning === 'force'" @click="forceClear">{{ t('m.runtimeDataForceClear') }}</el-button>
    </div>
    <el-alert v-if="error" class="error-note" :title="error" type="error" :closable="false" />
  </div>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useI18n } from 'vue-i18n'
import { runtimeApi } from '../runtime/index.js'

const { t } = useI18n()
const loading = ref(false)
const saving = ref(false)
const cleaning = ref('')
const error = ref('')
const summary = ref({ totalBytes: 0, reclaimableBytes: 0, status: 'idle', categories: [] })
const policy = ref({ pageRecoveryDays: 7, aiTraceDays: 3, auditDays: 30, auditBackupDays: 7, logRetentionDays: 14, logMaxBytes: 50 })
const policyFields = [
  { key: 'pageRecoveryDays', label: 'm.runtimeDataPageRecovery', help: 'm.runtimeDataPageRecoveryHelp', unit: 'm.runtimeDataDaysUnit' },
  { key: 'aiTraceDays', label: 'm.runtimeDataAiTrace', help: 'm.runtimeDataAiTraceHelp', unit: 'm.runtimeDataDaysUnit' },
  { key: 'auditDays', label: 'm.runtimeDataAuditHistory', help: 'm.runtimeDataAuditHistoryHelp', unit: 'm.runtimeDataDaysUnit' },
  { key: 'auditBackupDays', label: 'm.runtimeDataAuditBackup', help: 'm.runtimeDataAuditBackupHelp', unit: 'm.runtimeDataDaysUnit' },
  { key: 'logRetentionDays', label: 'm.runtimeDataLogDays', help: 'm.runtimeDataLogDaysHelp', unit: 'm.runtimeDataDaysUnit' },
  { key: 'logMaxBytes', label: 'm.runtimeDataLogSize', help: 'm.runtimeDataLogSizeHelp', unit: 'm.runtimeDataMiBUnit' }
]
const details = computed(() => ({
  pageRecovery: t('m.runtimeDataPageRecoveryDetail'), aiTrace: t('m.runtimeDataAiTraceDetail'), audit: t('m.runtimeDataAuditDetail'),
  auditBackups: t('m.runtimeDataAuditBackupDetail'), covers: t('m.runtimeDataCoverDetail'), logs: t('m.runtimeDataLogDetail')
}))
const categoryLabels = computed(() => ({
  pageRecovery: t('m.runtimeDataPageRecovery'), aiTrace: t('m.runtimeDataAiTrace'), audit: t('m.runtimeDataAuditHistory'),
  auditBackups: t('m.runtimeDataAuditBackup'), covers: t('m.runtimeDataCoverCategory'), logs: t('m.runtimeDataLogsCategory')
}))
const refresh = async () => {
  loading.value = true
  error.value = ''
  try {
    const [nextSummary, nextPolicy] = await Promise.all([runtimeApi.runtimeData.getSummary(), runtimeApi.runtimeData.getPolicy()])
    summary.value = nextSummary
    policy.value = { ...nextPolicy, logMaxBytes: Math.max(1, Math.round(Number(nextPolicy.logMaxBytes || 0) / 1024 / 1024)) }
  } catch (cause) { error.value = cause.message } finally { loading.value = false }
}
const savePolicy = async () => {
  saving.value = true
  error.value = ''
  try {
    const saved = await runtimeApi.runtimeData.savePolicy({ ...policy.value, logMaxBytes: Number(policy.value.logMaxBytes) * 1024 * 1024 })
    policy.value = { ...saved, logMaxBytes: Math.max(1, Math.round(Number(saved.logMaxBytes || 0) / 1024 / 1024)) }
    await refresh()
    ElMessage.success(t('m.runtimeDataPolicySaved'))
  } catch (cause) { error.value = cause.message } finally { saving.value = false }
}
const clean = async category => {
  cleaning.value = category
  error.value = ''
  try { summary.value = await runtimeApi.runtimeData.cleanCategory(category); ElMessage.success(t('m.runtimeDataCleaned')) } catch (cause) { error.value = cause.message } finally { cleaning.value = '' }
}
const forceCategory = async category => {
  const confirmed = await ElMessageBox.confirm(t('m.runtimeDataForceCategoryConfirm'), t('m.runtimeDataForceCategory'), { type: 'warning', confirmButtonText: t('m.runtimeDataForceCategory'), cancelButtonText: t('c.cancel') }).then(() => true, () => false)
  if (!confirmed) return
  cleaning.value = `force:${category}`
  error.value = ''
  try { summary.value = await runtimeApi.runtimeData.cleanCategory(category, true); ElMessage.success(t('m.runtimeDataCleaned')) } catch (cause) { error.value = cause.message } finally { cleaning.value = '' }
}
const forceClear = async () => {
  const confirmed = await ElMessageBox.confirm(t('m.runtimeDataForceClearConfirm'), t('m.runtimeDataForceClear'), { type: 'warning', confirmButtonText: t('m.runtimeDataForceClear'), cancelButtonText: t('c.cancel') }).then(() => true, () => false)
  if (!confirmed) return
  cleaning.value = 'force'
  error.value = ''
  try { summary.value = await runtimeApi.runtimeData.forceClear(); ElMessage.success(t('m.runtimeDataCleaned')) } catch (cause) { error.value = cause.message } finally { cleaning.value = '' }
}
const bytes = value => {
  const number = Number(value) || 0
  if (number >= 1024 ** 3) return `${(number / 1024 ** 3).toFixed(2)} GiB`
  if (number >= 1024 ** 2) return `${(number / 1024 ** 2).toFixed(1)} MiB`
  if (number >= 1024) return `${(number / 1024).toFixed(1)} KiB`
  return `${number} B`
}
const bar = value => Math.min(100, Math.max(2, Math.round((Number(value) / Math.max(summary.value.totalBytes, 1)) * 100)))
const detail = item => details.value[item.key] || ''
const cleanHint = key => ({ pageRecovery: t('m.runtimeDataPageRecoveryClean'), aiTrace: t('m.runtimeDataAiTraceClean'), audit: t('m.runtimeDataAuditClean'), auditBackups: t('m.runtimeDataAuditBackupClean'), covers: t('m.runtimeDataCoverClean'), logs: t('m.runtimeDataLogClean') }[key] || '')
onMounted(refresh)
</script>

<style scoped>
.runtime-data-cleanup { color: var(--el-text-color-primary); }
.cleanup-header, .section-title, .force-clean, .clean-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.cleanup-header { margin-bottom: 14px; }
.cleanup-header h3 { margin: 0; font-size: 18px; }
.cleanup-header p, .section-title span, .summary-card small, .policy-row small, .clean-row small { color: var(--el-text-color-secondary); font-size: 11px; }
.cleanup-header p { margin: 5px 0 0; }
.summary-grid { margin-bottom: 16px; }
.summary-card { border: 1px solid var(--el-border-color); border-radius: 6px; padding: 12px; background: var(--el-fill-color-blank); }
.summary-card.primary { background: var(--el-color-primary-light-9); border-color: var(--el-color-primary-light-7); }
.summary-card span, .summary-card small { display: block; }
.summary-card strong { display: block; margin: 4px 0; font-size: 20px; }
.summary-card .busy { color: var(--el-color-warning); }.summary-card .idle { color: var(--el-color-success); }
.section-title { margin: 14px 0 8px; }.section-title strong { font-size: 14px; }
.data-box { border: 1px solid var(--el-border-color); border-radius: 6px; overflow: hidden; }
.usage-row, .clean-row { display: grid; align-items: center; padding: 10px 12px; border-bottom: 1px solid var(--el-border-color-lighter); }
.usage-row { grid-template-columns: minmax(0, 1fr) 100px 125px; gap: 12px; }
.clean-row { grid-template-columns: minmax(0, 1fr) 110px 205px; gap: 12px; }
.usage-row:last-child, .clean-row:last-child { border-bottom: 0; }
.usage-main { min-width: 0; flex: 1; }.usage-main strong, .usage-main small { display: block; }.usage-main small { color: var(--el-text-color-secondary); font-size: 11px; }
.usage-row b, .usage-row em, .clean-row em { text-align: right; }.usage-row em, .clean-row em { color: var(--el-color-warning); font-style: normal; font-size: 11px; }
.clean-row > div:first-child { min-width: 0; }.clean-row .el-button-group { justify-self: end; white-space: nowrap; }
.usage-bar { height: 5px; margin-top: 6px; border-radius: 5px; background: var(--el-fill-color); }.usage-bar i { display: block; height: 100%; border-radius: inherit; background: var(--el-color-primary); }
.policy-box { padding: 10px 12px; }.policy-row { display: grid; grid-template-columns: 1fr 76px 32px; align-items: center; gap: 7px; margin-bottom: 9px; }.policy-row strong, .policy-row small { display: block; }.policy-row small { margin-top: 3px; }.policy-row span { color: var(--el-text-color-secondary); font-size: 11px; }
.save-button { float: right; margin-top: 3px; }.policy-box::after { display: block; clear: both; content: ''; }
.force-clean { margin-top: 14px; border: 1px solid var(--el-color-danger-light-5); border-radius: 6px; padding: 12px; background: var(--el-color-danger-light-9); }.force-clean strong, .force-clean small { display: block; }.force-clean small { max-width: 600px; margin-top: 3px; color: var(--el-color-danger); font-size: 11px; }.error-note { margin-top: 12px; }
@media (max-width: 900px) { .summary-card strong { font-size: 16px; }.usage-row, .clean-row { grid-template-columns: minmax(0, 1fr) auto; }.usage-main { grid-column: 1 / -1; }.usage-row em, .clean-row em { text-align: left; }.clean-row .el-button-group { grid-column: 2; grid-row: 2; }.policy-row { grid-template-columns: 1fr 70px 25px; } }
</style>
