<template>
  <el-drawer v-model="sideVisibleFolderTree"
    :title="$t('m.folderTree')"
    direction="ltr"
    :size="setting.folderTreeWidth ? setting.folderTreeWidth : '20%'"
    modal-class="side-tree-modal"
  >
    <el-input
      class="folder-search"
      v-model="treeFilterText"
      clearable
    ></el-input>
    <el-tree
      ref="treeRef"
      :data="folderTreeOptions"
      node-key="folderPath"
      :default-expanded-keys="expandNodes"
      :expand-on-click-node="false"
      :filter-node-method="filterTreeNode"
      @node-expand="handleNodeExpand"
      @node-collapse="handleNodeCollapse"
      @current-change="selectFolderTreeNode"
    ></el-tree>
  </el-drawer>
</template>

<script setup>
import { runtimeApi, runtimeStorage } from '../runtime/index.js'
import { computed, ref, watch, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'

import { storeToRefs } from 'pinia'
import { useAppStore } from '../pinia.js'
const appStore = useAppStore()
const { setting, bookList, pathSep, folderTreeData } = storeToRefs(appStore)
const { t } = useI18n()

const emit = defineEmits(['chunkList'])

const sideVisibleFolderTree = ref(false)

const folderTreeOptions = computed(() => [
  { label: t('m.all'), value: '', folderPath: '' },
  ...folderTreeData.value
])

const openFolderTree = () => {
  sideVisibleFolderTree.value = !sideVisibleFolderTree.value
  if (sideVisibleFolderTree.value && _.isEmpty(folderTreeData.value)) {
    geneFolderTree()
  }
}
const geneFolderTree = async () => {
  const bList = _.filter(bookList.value, book => !book.isCollection)
  const filePathList = bList.map(book => book.filepath)
  folderTreeData.value = await runtimeApi.library.operation('get-folder-tree', [filePathList])
}
const selectFolderTreeNode = async (selectNode) => {
  if (selectNode.folderPath) {
    const clickLibraryPath = setting.value.library + pathSep.value + selectNode.folderPath + pathSep.value
    bookList.value.map(book => book.folderHide = !book.filepath.startsWith(clickLibraryPath))
  } else {
    bookList.value.map(book => book.folderHide = false)
  }
  emit('chunkList')
}

const expandNodes = ref([])
onMounted(() => {
  expandNodes.value = JSON.parse(runtimeStorage.get('expandNodes')) || []
})
const handleNodeExpand = (nodeObject) => {
  let expandNodes = JSON.parse(runtimeStorage.get('expandNodes')) || []
  expandNodes.push(nodeObject.folderPath)
  expandNodes = [...new Set(expandNodes)]
  runtimeStorage.set('expandNodes', JSON.stringify(expandNodes))
}
const handleNodeCollapse = (nodeObject) => {
  let expandNodes = JSON.parse(runtimeStorage.get('expandNodes')) || []
  expandNodes = expandNodes.filter(path => !path.includes(nodeObject.folderPath))
  runtimeStorage.set('expandNodes', JSON.stringify(expandNodes))
}

const treeFilterText = ref('')
const treeRef = ref(null)
watch(treeFilterText, (value) => {
  treeRef.value.filter(value)
})
const filterTreeNode = (val, data) => {
  if (!val || !data.folderPath) return true
  return data.label.includes(val)
}

const resetSelect = () => {
  treeRef.value && treeRef.value.setCurrentKey('')
}

defineExpose({
  sideVisibleFolderTree,
  openFolderTree,
  geneFolderTree,
  resetSelect
})
</script>

<style lang="stylus">
.side-tree-modal
  background-color: var(--el-mask-color-extra-light)
  .el-drawer__body
    padding-top: 0
  .folder-search
    margin-bottom: 8px
</style>
