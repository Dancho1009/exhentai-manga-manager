const formatUpgrade = new URLSearchParams(location.search).get('mode') === 'format'
const names = formatUpgrade
  ? { inspect: '正在检查数据格式', prepare: '正在准备格式升级', copy: '正在复制运行时数据', convert: '正在转换运行时数据', verify: '正在校验升级结果', failure: '升级失败' }
  : { prepare: '正在准备迁移', copy: '正在复制应用数据', convert: '正在转换路径', verify: '正在校验数据', switch: '迁移完成，正在重启', failure: '迁移失败' }
const formatBytes = value => value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KiB` : `${(value / 1024 / 1024).toFixed(1)} MiB`
document.title = formatUpgrade ? '升级运行时数据' : '应用数据迁移'
document.querySelector('#phase').textContent = names.prepare
document.querySelector('#message').textContent = formatUpgrade ? '正在读取应用数据格式' : '正在读取应用数据目录'
document.querySelector('#select-directory').hidden = formatUpgrade
window.migrationApi.onProgress(event => {
  document.querySelector('#phase').textContent = names[event.phase] || event.phase
  document.querySelector('#message').textContent = event.message
  document.body.classList.toggle('failed', event.phase === 'failure')
  document.querySelector('#select-directory').hidden = formatUpgrade || event.phase !== 'failure'
  const progress = document.querySelector('#progress')
  const total = event.phase === 'copy' ? event.bytesTotal : event.total
  const completed = event.phase === 'copy' ? event.bytesCompleted : event.completed
  if (total) { progress.max = total; progress.value = completed } else progress.removeAttribute('value')
  document.querySelector('#count').textContent = event.phase === 'copy' ? `${formatBytes(completed)} / ${formatBytes(total)}` : total ? `${completed} / ${total}` : ''
})
document.querySelector('#select-directory').addEventListener('click', async () => {
  const button = document.querySelector('#select-directory')
  button.disabled = true
  try { await window.migrationApi.selectDirectory() } finally { button.disabled = false }
})
