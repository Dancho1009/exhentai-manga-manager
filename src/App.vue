<template>
  <el-config-provider :locale="localeFile">
    <div id="progressbar" :style="{ width: progress + '%' }"></div>
    <el-button class="fullscreen-button" circle :icon="FullScreen" size="large" @click="switchFullscreen"></el-button>
    <el-row class="book-search-bar">
      <el-col :span="1">
        <el-button type="primary" :icon="TreeViewAlt" plain @click="$refs.FolderTreeRef.openFolderTree()" :title="$t('m.folderTree')"></el-button>
      </el-col>
      <el-col :span="7" class="book-search-input-col">
        <el-autocomplete
          :model-value="searchString"
          :fetch-suggestions="querySearch"
          @keyup.enter="searchBook"
          @change="handleSearchStringChange"
          @input="handleInput"
          clearable
          :trigger-on-focus="false"
          class="search-input"
        >
          <template #default="{ item }">
            <span class="autocomplete-label">{{ item.label }}</span>
            <span class="autocomplete-value">{{ item.value }}</span>
          </template>
        </el-autocomplete>
      </el-col>
      <el-col :span="1">
        <el-button type="primary" :icon="Search32Filled" plain @click="searchBook" :title="$t('m.search')"></el-button>
      </el-col>
      <el-col :span="1">
        <el-button :icon="MdShuffle" plain @click="shuffleBook" :title="$t('m.shuffle')"></el-button>
      </el-col>
      <el-col :span="1">
        <el-button type="primary" :icon="MdRefresh" plain :title="$t('m.manualScan')"
          @click="loadBookList({ scan: true, mode: 'deep' })" :loading="buttonLoadBookListLoading" :disabled="auditLocked"></el-button>
      </el-col>
      <el-col :span="1">
        <el-button type="primary" :icon="MdCodeDownload" plain :title="$t('m.batchGetMetadata')"
          @click="getBookListMetadata()" :loading="buttonGetMetadatasLoading" :disabled="auditLocked"></el-button>
      </el-col>
      <el-col :span="1">
        <el-button :icon="ArrowTrendingLines20Filled" plain @click="$refs.TagGraphRef.displayTagGraph()" :title="$t('m.tagAnalysis')"></el-button>
      </el-col>
      <el-col :span="1">
        <el-button :icon="DataAnalysis" plain @click="openAuditWorkbench" :title="$t('m.auditWorkbench')"></el-button>
      </el-col>
      <el-col :span="1">
        <el-button :icon="SettingIcon" plain @click="$refs.SettingRef.dialogVisibleSetting = true" :title="$t('m.setting')" :disabled="auditLocked"></el-button>
      </el-col>
      <el-col :span="2">
        <el-button class="runtime-status-entry" plain @click="runtimeLogPanelVisible = true">活动任务 {{ activeRuntimeTaskCount }}</el-button>
      </el-col>
      <el-col :span="3" class="book-view-controls">
        <el-select :placeholder="$t('m.sort_filter')" @change="handleSortChange" clearable v-model="sortValue">
          <el-option-group :label="$t('m.filter')">
            <el-option :label="$t('m.all')" value=""></el-option>
            <el-option :label="$t('m.bookmarkOnly')" value="mark"></el-option>
            <el-option :label="$t('m.collectionOnly')" value="collection"></el-option>
            <el-option :label="$t('m.hiddenOnly')" value="hidden"></el-option>
            <el-option :label="$t('m.recentReadOnly')" value="recentRead"></el-option>
          </el-option-group>
          <el-option-group :label="$t('m.sort')">
            <el-option :label="$t('m.shuffle')" value="shuffle"></el-option>
            <el-option :label="$t('m.addTimeAscend')" value="addAscend"></el-option>
            <el-option :label="$t('m.addTimeDescend')" value="addDescend"></el-option>
            <el-option :label="$t('m.mtimeAscend')" value="mtimeAscend"></el-option>
            <el-option :label="$t('m.mtimeDescend')" value="mtimeDescend"></el-option>
            <el-option :label="$t('m.postTimeAscend')" value="postAscend"></el-option>
            <el-option :label="$t('m.postTimeDescend')" value="postDescend"></el-option>
            <el-option :label="$t('m.ratingAscend')" value="scoreAscend"></el-option>
            <el-option :label="$t('m.ratingDescend')" value="scoreDescend"></el-option>
            <el-option :label="$t('m.readCountAscend')" value="readCountAscend"></el-option>
            <el-option :label="$t('m.readCountDescend')" value="readCountDescend"></el-option>
            <el-option :label="$t('m.artistAscend')" value="artistAscend"></el-option>
            <el-option :label="$t('m.artistDescend')" value="artistDescend"></el-option>
            <el-option :label="$t('m.titleAscend')" value="titleAscend"></el-option>
            <el-option :label="$t('m.titleDescend')" value="titleDescend"></el-option>
            <el-option :label="$t('m.pageAscend')" value="pageAscend"></el-option>
            <el-option :label="$t('m.pageDescend')" value="pageDescend"></el-option>
          </el-option-group>
        </el-select>
        <el-button-group class="book-view-switch">
          <el-tooltip :content="$t('m.bookCardView')" placement="bottom">
            <el-button :icon="Grid" :type="bookListViewMode === 'card' ? 'primary' : ''" :aria-label="$t('m.bookCardView')" :aria-pressed="bookListViewMode === 'card'" plain @click="handleBookListViewChange('card')" />
          </el-tooltip>
          <el-tooltip :content="$t('m.bookListView')" placement="bottom">
            <el-button :icon="List" :type="bookListViewMode === 'list' ? 'primary' : ''" :aria-label="$t('m.bookListView')" :aria-pressed="bookListViewMode === 'list'" plain @click="handleBookListViewChange('list')" />
          </el-tooltip>
        </el-button-group>
      </el-col>
      <el-col :span="4" class="book-manage-controls">
        <el-row class="book-manage-button-row">
          <el-col :span="6"  v-if="!editTagView && !editCollectionView">
            <el-button plain @click="$refs.EditViewRef.enterEditCollectionView()" :icon="CicsSystemGroup" :title="$t('m.manageCollection')" :disabled="auditLocked"></el-button>
          </el-col>
          <el-col :span="6" v-if="editCollectionView">
            <el-button type="primary" plain @click="$refs.EditViewRef.addCollection()" :icon="Collections24Regular" :title="$t('m.addCollection')"></el-button>
          </el-col>
          <el-col :span="6" v-if="editCollectionView">
            <el-button type="primary" plain @click="$refs.EditViewRef.editCollection()" :icon="Edit" :title="$t('m.editCollection')"></el-button>
          </el-col>
          <el-col :span="6" v-if="editCollectionView">
            <el-button type="primary" plain @click="$refs.EditViewRef.saveCollection()" :icon="Save16Regular" :title="$t('m.save')"></el-button>
          </el-col>
          <el-col :span="6" v-if="editCollectionView">
            <el-button type="primary" plain @click="$refs.EditViewRef.exitCollectionView()" :icon="MdExit" :title="$t('m.exit')"></el-button>
          </el-col>
          <el-col :span="6"  v-if="!editTagView && !editCollectionView">
            <el-button plain @click="$refs.EditViewRef.enterEditTagView()" :icon="TagGroup" :title="$t('m.manageTag')" :disabled="auditLocked"></el-button>
          </el-col>
          <el-col :span="6" v-if="editTagView">
            <el-button type="primary" plain @click="$refs.EditViewRef.exitEditTagView()" :icon="MdExit" :title="$t('m.exit')"></el-button>
          </el-col>
        </el-row>
      </el-col>
    </el-row>
    <RandomTags
      ref="randomTagsRef"
      v-if="!editTagView && !editCollectionView && !setting.disableRandomTag"
      @search="handleSearchString"
    />
    <el-row :gutter="20" class="book-card-area" @scroll.capture="closeBookCoverPreview()">
      <el-col :span="24" v-if="!editTagView && !editCollectionView" class="book-card-list" :class="{ 'book-row-list': bookListViewMode === 'list' }" @click.self="clearHomeBookSelection">
        <div
          v-for="(book, index) in visibleChunkDisplayBookList"
          :key="`${bookListViewMode}:${book.id}`"
          class="book-card-frame"
          :class="{ 'book-list-frame': bookListViewMode === 'list' }"
          :data-book-id="book.id"
          v-lazy:[book.id]="{'enter': loadBookCardContent, 'leave': unloadBookCardContent}"
          :tabindex="index + 1"
        >
          <transition name="pop">
            <!-- show book card when book isn't a collection, book isn't hidden because collected,
              and book isn't hidden by user except sorting by onlyHiddenBook
              and book isn't hidden by folder select -->
            <BookListRow
              v-if="bookListViewMode === 'list' && visibilityMap[book.id]"
              :book="book"
              selectable
              :selected="isHomeBookSelected(book.id)"
              @open-book-detail="openListBookDetail(book)"
              @handle-click-cover="handleClickCover(book)"
              @on-book-context-menu="onBookContextMenu"
              @toggle-book-selection="toggleHomeBookSelection"
              @open-collection="openCollection(book)"
              @open-local-book="$refs.BookDetailDialogRef.openLocalBook(book)"
              @view-manga="$refs.InternalViewerRef.viewManga(book)"
              @preview-cover="showBookCoverPreview"
              @close-cover-preview="closeBookCoverPreview"
            />
            <BookCard
              :book="book"
              selectable
              :selected="isHomeBookSelected(book.id)"
              v-else-if="!book.isCollection && !book.collectionHide && (sortValue === 'hidden' || !book.hiddenBook) && !book.folderHide && visibilityMap[book.id]"
              @open-book-detail="$refs.BookDetailDialogRef.openBookDetail(book)"
              @handle-click-cover="handleClickCover(book)"
              @on-book-context-menu="onBookContextMenu"
              @handle-search-string="handleSearchString"
              @search-from-tag="searchFromTag"
              @open-local-book="$refs.BookDetailDialogRef.openLocalBook(book)"
              @view-manga="$refs.InternalViewerRef.viewManga(book)"
              @toggle-book-selection="toggleHomeBookSelection"
            />
            <BookCardCollection
              :book="book"
              v-else-if="book.isCollection && !book.folderHide && visibilityMap[book.id]"
              @open-collection="openCollection(book)"
            />
          </transition>
        </div>
      </el-col>
      <EditView
        ref="EditViewRef"
        @preview-manga="previewManga"
        @search-from-tag="searchFromTag"
        @load-book-list="loadBookList"
        @get-books-metadata="(bookList, gap, callback, options) => $refs.SearchDialogRef.getBooksMetadata(bookList, gap, callback, options)"
        @handle-remove-book-display="handleRemoveBookDisplay"
      />
    </el-row>
    <el-row class="pagination-bar">
      <el-pagination
        v-model:currentPage="currentPage"
        v-model:page-size="setting.pageSize"
        :page-sizes="[12, 24, 42, 72, 500, 5000, 1000000]"
        size="small"
        layout="total, sizes, prev, pager, next, jumper"
        :total="displayBookCount"
        @size-change="handleSizeChange"
        @current-change="handleCurrentPageChange"
        background
      />
    </el-row>
    <el-drawer v-model="runtimeLogPanelVisible" direction="btt" size="60%" title="运行日志与任务" class="runtime-log-drawer">
      <RuntimeLogPanel
        :logs="runtimeLogs"
        :tasks="runtimeTasks"
        :cancel-pending="[...runtimeCancelPending]"
        @cancel-task="cancelRuntimeTask"
      />
    </el-drawer>
    <el-drawer v-model="drawerVisibleCollection"
      direction="btt"
      size="calc(100vh - 60px)"
      destroy-on-close
      class="collection-drawer"
      @close="closeBookCoverPreview()"
    >
      <template #header>
        <div>
          <span class="open-collection-title">{{openCollectionTitle}}</span>
          <el-button type="primary" :icon="Edit" plain link class="collection-edit-button" @click="editCurrentCollection"/>
        </div>
      </template>
      <div class="collection-book-card-list" :class="{ 'book-row-list': bookListViewMode === 'list' }" @scroll.capture="closeBookCoverPreview()">
        <div
          v-for="(book, index) in openCollectionBookList"
          :key="book.id"
          class="book-card-frame"
          :class="{ 'book-list-frame': bookListViewMode === 'list' }"
          :tabindex="index + 1"
          :data-book-id="book.id"
        >
          <BookListRow
            v-if="bookListViewMode === 'list'"
            :book="book"
            @open-book-detail="openListBookDetail(book)"
            @handle-click-cover="handleClickCover(book)"
            @on-book-context-menu="onBookContextMenu"
            @preview-cover="showBookCoverPreview"
            @close-cover-preview="closeBookCoverPreview"
            @open-local-book="$refs.BookDetailDialogRef.openLocalBook(book)"
            @view-manga="$refs.InternalViewerRef.viewManga(book)"
          />
          <BookCard
            v-else
            :book="book"
            @open-book-detail="$refs.BookDetailDialogRef.openBookDetail(book)"
            @handle-click-cover="handleClickCover(book)"
            @on-book-context-menu="onBookContextMenu"
            @handle-search-string="handleSearchString"
            @search-from-tag="searchFromTag"
            @open-local-book="$refs.BookDetailDialogRef.openLocalBook(book)"
            @view-manga="$refs.InternalViewerRef.viewManga(book)"
          />
        </div>
      </div>
    </el-drawer>
    <BookCoverPreview ref="BookCoverPreviewRef" />
    <el-dialog v-model="moveFileDialogVisible" :title="$t('m.moveFile')" width="400px">
      <el-cascader
        v-model="moveFileTargetFolder"
        :options="folderTreeData"
        :props="{ checkStrictly: true }"
        filterable
        clearable
        style="width: 100%"
        :filter-method="filterFolderMethod"
        popper-class="book-tag-edit-cascader-popper"
      />
      <template #footer>
        <el-button @click="moveFileDialogVisible = false">{{$t('c.cancel')}}</el-button>
        <el-button type="primary" @click="confirmMoveFile">{{$t('m.move')}}</el-button>
      </template>
    </el-dialog>
    <BookDetailDialog
      ref="BookDetailDialogRef"
      @open-content-view="openContentView"
      @open-thumbnail-view="openThumbnailView"
      @save-collection="$refs.EditViewRef.saveCollection()"
      @handle-remove-book-display="handleRemoveBookDisplay"
      @open-search-dialog="$refs.SearchDialogRef.openSearchDialog(bookDetail)"
      @get-book-info="$refs.SearchDialogRef.getBookInfo(bookDetail)"
      @search-from-tag="searchFromTag"
      @jump-mange-detail="jumpMangeDetail"
      @add-to-history="addBookToHistory"
    />
    <InternalViewer
      ref="InternalViewerRef"
      @to-next-manga="toNextManga"
      @to-next-manga-random="toNextMangaRandom"
      @update-window-title="updateWindowTitle"
      @rescan-book="(book) => $refs.BookDetailDialogRef.rescanBook(book)"
    />
    <FolderTree ref="FolderTreeRef" @chunk-list="chunkList"/>
    <TagGraph ref="TagGraphRef" @search="handleSearchString"/>
    <SearchDialog ref="SearchDialogRef"/>
    <Setting ref="SettingRef" @load-book-list="loadBookList" @load-collection-list="loadCollectionList"/>
  </el-config-provider>
</template>

<script>
import { electronFunction, runtimeApi, runtimeStorage } from './runtime/index.js'
import { defineComponent } from 'vue'
import { ElMessageBox } from 'element-plus'
import { Setting as SettingIcon, FullScreen, Edit, DataAnalysis, Grid, List } from '@element-plus/icons-vue'
import ArrowTrendingLines20Filled from '@vicons/fluent/es/ArrowTrendingLines20Filled.js'
import Collections24Regular from '@vicons/fluent/es/Collections24Regular.js'
import Search32Filled from '@vicons/fluent/es/Search32Filled.js'
import Save16Regular from '@vicons/fluent/es/Save16Regular.js'
import MdShuffle from '@vicons/ionicons4/es/MdShuffle.js'
import MdRefresh from '@vicons/ionicons4/es/MdRefresh.js'
import MdCodeDownload from '@vicons/ionicons4/es/MdCodeDownload.js'
import MdExit from '@vicons/ionicons4/es/MdExit.js'
import TreeViewAlt from '@vicons/carbon/es/TreeViewAlt.js'
import CicsSystemGroup from '@vicons/carbon/es/CicsSystemGroup.js'
import TagGroup from '@vicons/carbon/es/TagGroup.js'

import { getWidth, fetchRecentReads } from './utils.js'

import Setting from './components/Setting.vue'
import TagGraph from './components/TagGraph.vue'
import InternalViewer from './components/InternalViewer.vue'
import SearchDialog from './components/SearchDialog.vue'
import BookDetailDialog from './components/BookDetailDialog.vue'
import FolderTree from './components/FolderTree.vue'
import BookCard from './components/BookCard.vue'
import BookCardCollection from './components/BookCardCollection.vue'
import BookListRow from './components/BookListRow.vue'
import BookCoverPreview from './components/BookCoverPreview.vue'
import EditView from './components/EditView.vue'
import RandomTags from './components/RandomTags.vue'
import RuntimeLogPanel from './components/RuntimeLogPanel.vue'

import { mapWritableState, mapActions } from 'pinia'
import { useAppStore } from './pinia.js'

export default defineComponent({
  components: {
    Setting,
    TagGraph,
    InternalViewer,
    SearchDialog,
    BookDetailDialog,
    FolderTree,
    BookCard,
    BookCardCollection,
    BookListRow,
    BookCoverPreview,
    EditView,
    RandomTags,
    RuntimeLogPanel,
  },
  setup () {
    return {
      SettingIcon, FullScreen, Edit, DataAnalysis, Grid, List,
      Collections24Regular, Search32Filled, ArrowTrendingLines20Filled, Save16Regular,
      MdRefresh, MdCodeDownload, MdExit, MdShuffle,
      TreeViewAlt, CicsSystemGroup, TagGroup
    }
  },
  data () {
    return {
      // home
      searchString: '',
      currentPage_: 1,
      randomTags: [],
      visibilityMap: {},
      bookListViewMode: runtimeStorage.get('bookListViewMode') === 'list' ? 'list' : 'card',
      buttonLoadBookListLoading: false,
      buttonGetMetadatasLoading: false,
      actionHistory: [],
      selectedHomeBookIds: [],
      selectionAnchorId: null,
      homeBatchActionRunning: false,
      // collection
      drawerVisibleCollection: false,
      openCollectionTitle: undefined,
      // move file
      moveFileDialogVisible: false,
      moveFileTargetBooks: [],
      moveFileTargetFolder: null,
      runtimeUnsubscribers: [],
      runtimeLogs: [],
      runtimeTasks: [],
      runtimeCancelPending: new Set(),
      runtimeLogPanelVisible: false,
    }
  },
  computed: {
    progress () {
      const task = this.runtimeTasks.find(task => ['running', 'cancelling'].includes(task.status) && ['library', 'metadata'].includes(task.module))
      return task?.total > 0 ? Math.min(100, Math.max(0, task.completed / task.total * 100)) : 0
    },
    activeRuntimeTaskCount () {
      return this.runtimeTasks.filter(task => ['running', 'cancelling'].includes(task.status)).length
    },
    ...mapWritableState(useAppStore, [
      'cat2letter',
      'keyMap',
      'categoryOption',
      'searchTypeList',
      'setting',
      'bookDetail',
      'bookList',
      'displayBookList',
      'chunkDisplayBookList',
      'collectionList',
      'openCollectionBookList',
      'serviceAvailable',
      'auditLocked',
      'sortValue',
      'editCollectionView',
      'editTagView',
      'folderTreeData',
      'localeFile',
      'displayBookCount',
      'tagList',
      'tag2cat',
      'customOptions',
      'visibleChunkDisplayBookList',
    ]),
    currentPage: {
      get () {
        return this.currentPage_
      },
      set (val) {
        const pageLimit = Math.ceil(this.displayBookCount / this.setting.pageSize)
        if (Number.isInteger(val)) {
          if (val < 1) {
            this.currentPage_ = 1
          } else if (val > pageLimit) {
            this.currentPage_ = pageLimit
          } else {
            this.currentPage_ = val
          }
        }
      }
    },
    selectedHomeBooks () {
      const selectedIds = new Set(this.selectedHomeBookIds)
      return this.bookList.filter(book => !book.isCollection && selectedIds.has(book.id))
    },
  },
  mounted () {
    let logSnapshotReceived = false
    this.runtimeUnsubscribers.push(runtimeApi.onRuntimeLog(update => {
      if (update.type === 'snapshot') {
        logSnapshotReceived = true
        this.runtimeLogs = update.entries.slice(-400)
      } else {
        this.runtimeLogs = [...this.runtimeLogs, update].slice(-400)
      }
    }))
    let runtimeStateReceived = false
    this.runtimeUnsubscribers.push(runtimeApi.onRuntimeState(state => {
      runtimeStateReceived = true
      this.runtimeTasks = Array.isArray(state?.tasks) ? state.tasks : []
    }))
    runtimeApi.getRuntimeLogs(400).then(logs => {
      if (!logSnapshotReceived) this.runtimeLogs = Array.isArray(logs) ? logs.slice(-400) : []
    }).catch(console.error)
    runtimeApi.getRuntimeState().then(state => {
      if (!runtimeStateReceived) this.runtimeTasks = Array.isArray(state?.tasks) ? state.tasks : []
    }).catch(console.error)
    this.runtimeUnsubscribers.push(runtimeApi.library.onMessage(arg => {
      const message = typeof arg === 'string' ? arg : arg?.message || ''
      this.printMessage('info', message)
      if (message.includes('failed')) {
        console.error(message)
      } else {
        console.log(message)
      }
    }))
    runtimeApi.loadSetting()
    .then(async (res) => {
      this.setting = res
      this.setting.matchConcurrency = this.normalizeMatchConcurrency(this.setting.matchConcurrency)
      if (this.setting.loadOnStart) {
        // display exist books first then load new books
        await this.loadBookList()
        this.loadBookList({ scan: true, mode: 'quick' })
      } else {
        this.loadBookList()
      }
    })
    this.sortValue = runtimeStorage.get('sortValue')
    this.sortValue = this.sortValue === 'null' ? undefined : this.sortValue === 'undefined' ? undefined : this.sortValue
    window.addEventListener('keydown', this.resolveKey)
    window.addEventListener('wheel', this.resolveWheel)
    window.addEventListener('mousedown', this.resolveMouseDown)
    window.addEventListener('contextmenu', this.resolveContextMenu)
    window.addEventListener('scroll', this.closePreviewOnScroll, true)
    window.addEventListener('resize', this.closePreviewOnScroll)
    this.runtimeUnsubscribers.push(runtimeApi.library.onAction(async arg => {
      this.closeBookCoverPreview()
      switch (arg.action) {
        case 'setting':
          this.$refs.SettingRef.dialogVisibleSetting = true
          this.$refs.SettingRef.activeSettingPanel = 'general'
          break
        case 'about':
          this.$refs.SettingRef.dialogVisibleSetting = true
          this.$refs.SettingRef.activeSettingPanel = 'about'
          break
        case 'accelerator':
          this.$refs.SettingRef.dialogVisibleSetting = true
          this.$refs.SettingRef.activeSettingPanel = 'accelerator'
          break
        case 'tag-fail-non-tag-book':
          if (this.currentUI() === 'home') {
            for (const book of this.displayBookList) {
              if (book.status === 'non-tag' && this.isBook(book) && this.isVisibleBook(book)) {
                book.status = 'tag-failed'
                await this.saveBook(book)
              }
            }
          }
          break
      }
    }))
    this.runtimeUnsubscribers.push(runtimeApi.onState(async state => {
      const value = state?.lock || state
      const wasLocked = this.auditLocked
      this.auditLocked = Boolean(value?.auditRunning)
      if (wasLocked && !this.auditLocked) await this.loadBookList({ scan: false })
    }))
    this.runtimeUnsubscribers.push(runtimeApi.onLibraryChanged(async value => {
      if (value?.rendererState) {
        runtimeStorage.set('recentRead', JSON.stringify(value.rendererState.recentRead || []))
        runtimeStorage.set('viewerReadingProgress', JSON.stringify(value.rendererState.viewerReadingProgress || []))
      }
      await this.loadBookList({ scan: false })
      await this.loadCollectionList()
    }))
    this.runtimeUnsubscribers.push(runtimeApi.library.onBookChanged(async payload => {
      if (!payload?.bookId) return
      if (payload.type === 'deleted' || !payload.book) {
        this.bookList = this.bookList.filter(book => book.id !== payload.bookId)
        this.displayBookList = this.displayBookList.filter(book => book.id !== payload.bookId)
        this.selectedHomeBookIds = this.selectedHomeBookIds.filter(id => id !== payload.bookId)
        await this.loadCollectionList()
        return
      }
      const currentBook = this.bookList.find(book => book.id === payload.bookId)
      if (currentBook) Object.assign(currentBook, payload.book)
    }))
  },
  beforeUnmount () {
    window.removeEventListener('keydown', this.resolveKey)
    window.removeEventListener('wheel', this.resolveWheel)
    window.removeEventListener('mousedown', this.resolveMouseDown)
    window.removeEventListener('contextmenu', this.resolveContextMenu)
    window.removeEventListener('scroll', this.closePreviewOnScroll, true)
    window.removeEventListener('resize', this.closePreviewOnScroll)
    this.closeBookCoverPreview()
    this.runtimeUnsubscribers.forEach(unsubscribe => unsubscribe())
    this.runtimeUnsubscribers = []
  },
  watch: {
    bookList () {
      this.closeBookCoverPreview()
      this.handleSortChange(this.sortValue, this.bookList)
    },
    editTagView () { this.closeBookCoverPreview() },
    editCollectionView () { this.closeBookCoverPreview() },
  },
  methods: {
    ...mapActions(useAppStore, [
      'isBook',
      'isVisibleBook',
      'printMessage',
      'getDisplayTitle',
      'resetMetadata',
      'saveBook',
      'copyTagClipboard',
      'pasteTagClipboard',
      'filterFolderMethod',
      'runWithTaskMessage',
    ]),

    async cancelRuntimeTask (operationId) {
      this.runtimeCancelPending = new Set([...this.runtimeCancelPending, operationId])
      try {
        const result = await runtimeApi.cancelRuntimeTask(operationId)
        if (result?.status === 'not-found') {
          this.runtimeTasks = (await runtimeApi.getRuntimeState())?.tasks || []
        } else if (result?.status === 'not-cancellable') {
          this.printMessage('info', '当前操作需完成后结束')
        }
      } catch (error) {
        this.printMessage('error', error?.message || String(error))
      } finally {
        const pending = new Set(this.runtimeCancelPending)
        pending.delete(operationId)
        this.runtimeCancelPending = pending
      }
    },

    // base function
    async openAuditWorkbench () {
      await runtimeApi.library.openAudit()
    },
    currentUI () {
      if (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA') {
        return 'inputing'
      }
      if (!!document.querySelector('.is-message-box')) {
        return 'message-box'
      }
      if (this.$refs.SettingRef.dialogVisibleSetting) {
        return 'setting'
      }
      if (this.$refs.SearchDialogRef.dialogVisibleEhSearch) {
        return 'search-dialog'
      }
      if (this.$refs.InternalViewerRef.drawerVisibleViewer) {
        if (this.$refs.InternalViewerRef.showThumbnail) {
          return 'viewer-thumbnail'
        } else {
          return 'viewer-content'
        }
      }
      if (this.$refs.InternalViewerRef.isComicReadDisplay) {
        return 'viewer-comicread'
      }
      if (this.$refs.BookDetailDialogRef.dialogVisibleBookDetail) {
        if (this.$refs.BookDetailDialogRef.editingTag) {
          return 'edit-tag'
        } else {
          return 'bookdetail'
        }
      }
      if (this.$refs.TagGraphRef.dialogVisibleGraph) {
        return 'tag-graph'
      }
      if (this.$refs.FolderTreeRef.sideVisibleFolderTree) {
        return 'folder-tree'
      }
      if (this.$refs.EditViewRef.editCollectionView) {
        return 'edit-collection'
      }
      if (this.$refs.EditViewRef.editTagView) {
        return 'edit-group-tag'
      }
      if (this.drawerVisibleCollection) {
        return 'collection'
      }
      return 'home'
    },
    resolveKey (event) {
      this.closeBookCoverPreview()
      let next, prev
      if (this.setting.reverseLeftRight) {
        ;({ next, prev } = this.keyMap.reverse)
      } else {
        ;({ next, prev } = this.keyMap.normal)
      }
      const currentUIValue = this.currentUI()
      const bookContainer = currentUIValue === 'collection' ? '.collection-book-card-list' : '.book-card-list'
      const cardWidth = getWidth(document.querySelector(`${bookContainer} .book-card`), 'full')
      const bookEachLine = this.bookListViewMode === 'list' || !cardWidth ? 1 : Math.max(1,
        Math.floor(getWidth(document.querySelector(bookContainer), 'width') / cardWidth))
      if (currentUIValue !== 'inputing') {
        if (event.key === 'Backspace') {
          document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}))
          return
        }
      }
      if (currentUIValue === 'viewer-content' || currentUIValue === 'viewer-thumbnail') {
        if (event.key === 'PageDown') {
          if (event.shiftKey) {
            this.toNextMangaRandom()
          } else {
            this.toNextManga(1)
          }
        } else if (event.key === 'PageUp') {
          this.toNextManga(-1)
        } else if (event.key === '=') {
          this.$refs.InternalViewerRef.showThumbnail = !this.$refs.InternalViewerRef.showThumbnail
        }
        if (currentUIValue === 'viewer-content') {
          if (this.$refs.InternalViewerRef.imageStyleType === 'single' || this.$refs.InternalViewerRef.imageStyleType === 'double') {
            if (event.key === next || event.key === 'ArrowDown' || event.key === ' ') {
              this.$refs.InternalViewerRef.currentImageIndex += 1
            } else if (event.key === prev || event.key === 'ArrowUp') {
              this.$refs.InternalViewerRef.currentImageIndex -= 1
            } else if (event.key === 'Home') {
              this.$refs.InternalViewerRef.currentImageIndex = 0
            } else if (event.key === 'End') {
              if (this.$refs.InternalViewerRef.imageStyleType === 'single') {
                this.$refs.InternalViewerRef.currentImageIndex = this.$refs.InternalViewerRef.viewerImageList.length - 1
              } else if (this.$refs.InternalViewerRef.imageStyleType === 'double') {
                this.$refs.InternalViewerRef.currentImageIndex = this.$refs.InternalViewerRef.viewerImageListDouble.length - 1
              }
            }
            if (this.$refs.InternalViewerRef.imageStyleType === 'double') {
              if (event.key === "/") {
                this.$refs.InternalViewerRef.insertEmptyPageIndex = this.$refs.InternalViewerRef.currentImageIndex
                this.$refs.InternalViewerRef.insertEmptyPage = !this.$refs.InternalViewerRef.insertEmptyPage
              }
            }
          } else if (this.$refs.InternalViewerRef.imageStyleType === 'scroll') {
            if (event.key === prev || event.key === 'ArrowUp') {
              if (event.ctrlKey) {
                document.querySelector('.viewer-drawer .el-drawer__body').scrollBy(0, - window.innerHeight / 10)
              } else {
                document.querySelector('.viewer-drawer .el-drawer__body').scrollBy(0, - window.innerHeight / 1.2)
              }
            } else if (event.key === next || event.key === 'ArrowDown' || event.key === ' ') {
              if (event.ctrlKey) {
                document.querySelector('.viewer-drawer .el-drawer__body').scrollBy(0, window.innerHeight / 10)
              } else {
                document.querySelector('.viewer-drawer .el-drawer__body').scrollBy(0, window.innerHeight / 1.2)
              }
            } else if (event.key === 'Home') {
              document.querySelector('.viewer-drawer .el-drawer__body').scrollTop = 0
            } else if (event.key === 'End') {
              document.querySelector('.viewer-drawer .el-drawer__body').scrollTop = document.querySelector('.viewer-drawer .el-drawer__body').scrollHeight
            }
          }
        }
      } else if (currentUIValue === 'bookdetail') {
        if (event.key === 'Enter') {
          event.preventDefault()
          this.$refs.InternalViewerRef.viewManga(this.bookDetail)
        } else if (event.key === "'") {
          this.$refs.BookDetailDialogRef.openLocalBook(this.bookDetail)
        } else if (event.key === 'Delete') {
          this.$refs.BookDetailDialogRef.deleteLocalBook(this.bookDetail)
        } else if (event.key === 'PageDown') {
          if (event.shiftKey) {
            this.jumpMangeDetailRandom()
          } else {
            this.jumpMangeDetail(1)
          }
        } else if (event.key === 'PageUp') {
          this.jumpMangeDetail(-1)
        }
      } else if (currentUIValue === 'home') {
        if (event.key === 'Escape' && this.selectedHomeBookIds.length) {
          this.clearHomeBookSelection()
        } else if (event.key === 'Enter') {
          this.activateFocusedBook(event)
        } else if (event.key === 'F5' && !this.auditLocked) {
          this.loadBookList({ scan: true, mode: 'deep' })
        } else if (event.key === 'F6' || (event.ctrlKey && event.key === 'l')) {
          document.querySelector('.search-input .el-input__inner').select()
        } else if (event.ctrlKey && event.key === 's') {
          this.shuffleBook()
        } else if (event.key === 'PageUp') {
          event.preventDefault()
          this.currentPage -= 1
          this.handleCurrentPageChange(this.currentPage)
        } else if (event.key === 'PageDown') {
          event.preventDefault()
          this.currentPage += 1
          this.handleCurrentPageChange(this.currentPage)
        } else if (event.key === 'ArrowDown') {
          event.preventDefault()
          this.jumpBookByTabindex(bookEachLine, '.book-card-area')
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          this.jumpBookByTabindex(-bookEachLine, '.book-card-area')
        } else if (event.key === 'ArrowLeft') {
          event.preventDefault()
          this.jumpBookByTabindex(-1, '.book-card-area')
        } else if (event.key === 'ArrowRight') {
          event.preventDefault()
          this.jumpBookByTabindex(1, '.book-card-area')
        }
      } else if (currentUIValue === 'collection') {
        if (event.key === 'Enter') {
          this.activateFocusedBook(event)
        } else if (event.key === 'ArrowDown') {
          this.jumpBookByTabindex(bookEachLine, '.collection-drawer')
        } else if (event.key === 'ArrowUp') {
          this.jumpBookByTabindex(-bookEachLine, '.collection-drawer')
        } else if (event.key === 'ArrowLeft') {
          this.jumpBookByTabindex(-1, '.collection-drawer')
        } else if (event.key === 'ArrowRight') {
          this.jumpBookByTabindex(1, '.collection-drawer')
        }
      }
    },
    resolveWheel (event) {
      this.closeBookCoverPreview()
      if (event.ctrlKey) {
        const level = electronFunction['get-zoom-level']()
        if (event.deltaY > 0) {
          electronFunction['set-zoom-level'](level - 1)
        } else {
          electronFunction['set-zoom-level'](level + 1)
        }
      }
    },
    resolveMouseDown (event) {
      this.closeBookCoverPreview()
      const currentUIValue = this.currentUI()
      if (event.button === 3) {
        if (currentUIValue === 'viewer-comicread') {
          this.$refs.InternalViewerRef.handleStopReadManga()
          return
        }
        document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}))
        // clear search result when at home page
        if (currentUIValue === 'home') {
          this.handleSearchStringChange()
          this.$refs.FolderTreeRef.resetSelect()
        }
      } else if (event.button === 4) {
        if (currentUIValue !== 'viewer-content' && currentUIValue !== 'viewer-thumbnail' && currentUIValue !== 'viewer-comicread') {
          this.revertAction()
        }
      }
    },
    resolveContextMenu (event) {
      if (event.defaultPrevented || this.currentUI() !== 'viewer-comicread') return
      event.preventDefault()
      this.$refs.InternalViewerRef.handleStopReadManga()
    },
    switchFullscreen () {
      runtimeApi.switchFullscreen()
    },
    customChunk (list, size, index) {
      const result = []
      let count = 0
      let countIndex = 0
      _.forEach(list, (book) => {
        if (countIndex === index) result.push(book)
        if (this.isVisibleBook(book)) count++
        if (count >= size) {
          countIndex++
          count = 0
        }
        if (countIndex > index) return false
      })
      return result
    },
    sortList(label) {
      return (a, b) => {
        if (_.get(a, label) && _.get(b, label)) {
          if (_.get(a, label) > _.get(b, label)) {
            return -1
          } else if (_.get(a, label) < _.get(b, label)) {
            return 1
          } else {
            return 0
          }
        } else if (_.get(a, label)) {
          return -1
        } else if (_.get(b, label)) {
          return 1
        } else {
          return 0
        }
      }
    },
    async loadBookList (request = { scan: false }) {
      const loadRequest = typeof request === 'boolean'
        ? { scan: request, mode: request ? 'deep' : 'quick' }
        : request || { scan: false }
      const scan = loadRequest.scan === true
      if (scan && this.auditLocked) {
        this.printMessage('warning', this.$t('c.auditLocked'))
        return
      }
      try {
        this.clearHomeBookSelection()
        this.buttonLoadBookListLoading = true
        const loadTask = async () => await runtimeApi.library.load(loadRequest)
        const res = scan
          ? await this.runWithTaskMessage({
            message: this.$t('c.scanningLibrary'),
            task: loadTask
          })
          : await loadTask()
        const bookList = this.prepareBookList(res)
        await this.loadCollectionList(bookList)
        this.bookList = bookList
        await this.$refs.FolderTreeRef.geneFolderTree()
        this.$refs.FolderTreeRef.resetSelect()
        this.$refs.EditViewRef.selectBookList = []
      } catch (error) {
        console.error(error)
      } finally {
        this.buttonLoadBookListLoading = false
      }
    },
    prepareBookList (bookList) {
      bookList.forEach(book => {
        if (Number.isInteger(book.filecount) && Number.isInteger(book.pageCount) && Math.abs(book.filecount - book.pageCount) > 5) book.pageDiff = true
      })
      return bookList
    },
    updateWindowTitle (book) {
      const title = this.getDisplayTitle(book)
      runtimeApi.updateWindowTitle(title)
    },

    // home header
    async getBookListMetadata () {
      if (this.auditLocked) {
        this.printMessage('warning', this.$t('c.auditLocked'))
        return
      }
      try {
        this.buttonGetMetadatasLoading = true
        let bookList
        if (this.setting.batchTagfailedBook) {
          bookList = this.bookList.filter(book => book.status === 'tag-failed' || book.status === 'non-tag')
        } else {
          bookList = this.bookList.filter(book => book.status === 'non-tag')
        }
        if (this.setting.onlyGetMetadataOfSelectedFolder) {
          bookList = bookList.filter(book => !book.folderHide)
        }
        await this.$refs.SearchDialogRef.getBooksMetadata(bookList, this.setting.requireGap || 10000)
      } catch (error) {
        console.error(error)
      } finally {
        this.buttonGetMetadatasLoading = false
      }
    },
    normalizeMatchConcurrency (value) {
      const number = Number.parseInt(value, 10)
      return Number.isFinite(number) && number >= 1 ? number : 1
    },
    shuffleBook () {
      this.sortValue = 'shuffle'
      this.displayBookList = _.shuffle(this.displayBookList)
      this.chunkList()
    },
    handleSortChange (val, bookList) {
      if (!bookList) bookList = this.displayBookList
      switch(val){
        case 'mark':
          this.displayBookList = _.filter(this.bookList, 'mark')
          this.chunkList()
          break
        case 'collection':
          this.displayBookList = _.filter(this.bookList, 'isCollection')
          this.chunkList()
          break
        case 'hidden':
          this.displayBookList = _.filter(this.bookList, 'hiddenBook')
          this.chunkList()
          break
        case 'recentRead':
          const recentReads =  fetchRecentReads()
          this.displayBookList = _.uniqBy(
            recentReads.map(id => this.bookList.find(book => {
              if (book.collectionHide) return false
              if (book.isCollection) return book.ids.includes(id)
              return book.id === id
            }))
            .filter(book => book !== undefined),
            'id'
          )
          this.chunkList()
          break
        case 'shuffle':
          this.displayBookList = _.shuffle(bookList)
          this.chunkList()
          break
        case 'addAscend':
          this.displayBookList = bookList.toSorted(this.sortList('date')).toReversed()
          this.chunkList()
          break
        case 'addDescend':
          this.displayBookList = bookList.toSorted(this.sortList('date'))
          this.chunkList()
          break
        case 'mtimeAscend':
          this.displayBookList = bookList.toSorted(this.sortList('mtime')).toReversed()
          this.chunkList()
          break
        case 'mtimeDescend':
          this.displayBookList = bookList.toSorted(this.sortList('mtime'))
          this.chunkList()
          break
        case 'postAscend':
          this.displayBookList = bookList.toSorted(this.sortList('posted')).toReversed()
          this.chunkList()
          break
        case 'postDescend':
          this.displayBookList = bookList.toSorted(this.sortList('posted'))
          this.chunkList()
          break
        case 'scoreAscend':
          this.displayBookList = bookList.toSorted(this.sortList('rating')).toReversed()
          this.chunkList()
          break
        case 'scoreDescend':
          this.displayBookList = bookList.toSorted(this.sortList('rating'))
          this.chunkList()
          break
        case 'readCountAscend':
          this.displayBookList = bookList.toSorted(this.sortList('readCount')).toReversed()
          this.chunkList()
          break
        case 'readCountDescend':
          this.displayBookList = bookList.toSorted(this.sortList('readCount'))
          this.chunkList()
          break
        case 'artistAscend':
          this.displayBookList = bookList.toSorted(this.sortList('tags.artist')).toReversed()
          this.chunkList()
          break
        case 'artistDescend':
          this.displayBookList = bookList.toSorted(this.sortList('tags.artist'))
          this.chunkList()
          break
        case 'titleAscend':
          this.displayBookList = bookList.toSorted((a, b) => this.getDisplayTitle(b).localeCompare(this.getDisplayTitle(a), undefined, {numeric: true, sensitivity: 'base'})).toReversed()
          this.chunkList()
          break
        case 'titleDescend':
          this.displayBookList = bookList.toSorted((a, b) => this.getDisplayTitle(b).localeCompare(this.getDisplayTitle(a), undefined, {numeric: true, sensitivity: 'base'}))
          this.chunkList()
          break
        case 'pageAscend':
          this.displayBookList = bookList.toSorted(this.sortList('pageCount')).toReversed()
          this.chunkList()
          break
        case 'pageDescend':
          this.displayBookList = bookList.toSorted(this.sortList('pageCount'))
          this.chunkList()
          break
        default:
          this.displayBookList = this.bookList
          this.chunkList()
          break
      }
      runtimeStorage.set('sortValue', val)
    },
    querySearch (queryString, callback) {
      let result = []
      const options = this.customOptions.concat(this.tagList)
      if (queryString) {
        const keywords = [...queryString.matchAll(/\s+(?=(?:[^\'"]*[\'"][^\'"]*[\'"])*[^\'"]*$)/g)]
        if (!_.isEmpty(keywords)) {
          const nextKeyword = queryString.replace(/(~|-)?[\p{L}\d]+:"[- ._()\p{L}\d]+"\$/gu, '').trim()
          if (nextKeyword[0] === '-' || nextKeyword[0] === '~') {
            result = _.filter(options, (str) => {
              return _.includes(str.value.toLowerCase(), nextKeyword.slice(1).toLowerCase())
              || _.includes(str.label.toLowerCase(), nextKeyword.slice(1).toLowerCase())
            })
          } else {
            result = _.filter(options, (str) => {
              return _.includes(str.value.toLowerCase(), nextKeyword.toLowerCase())
              || _.includes(str.label.toLowerCase(), nextKeyword.toLowerCase())
            })
          }
        } else {
          if (queryString[0] === '-' || queryString[0] === '~') {
            result = _.filter(options, (str) => {
              return _.includes(str.value.toLowerCase(), queryString.slice(1).toLowerCase())
              || _.includes(str.label.toLowerCase(), queryString.slice(1).toLowerCase())
            })
          } else {
            result = _.filter(options, (str) => {
              return _.includes(str.value.toLowerCase(), queryString.toLowerCase())
              || _.includes(str.label.toLowerCase(), queryString.toLowerCase())
            })
          }
        }
      } else {
        result = options
      }
      callback(result)
    },
    handleSearchStringChange (val) {
      if (!val) {
        this.searchString = ''
        this.handleSortChange(this.sortValue, this.bookList)
      }
    },
    handleInput (val) {
      try {
        if (/^[\p{L}\d]+:"[- ._()\p{L}\d]+"\$$/u.test(val)
            && this.searchString.trim() !== val.trim()) {
          const keywords = [...this.searchString.trim().matchAll(/\s+(?=(?:[^\'"]*[\'"][^\'"]*[\'"])*[^\'"]*$)/g)]
          if (!_.isEmpty(keywords)) {
            const keyword = this.searchString.replace(/(~|-)?[\p{L}\d]+:"[- ._()\p{L}\d]+"\$/gu, '').trim()
            const matches = this.searchString.match(/(~|-)?[\p{L}\d]+:"[- ._()\p{L}\d]+"\$/gu)
            if (keyword[0] === '-') {
              this.searchString = matches.concat([`-${val}`]).join(' ')
            } else if (keyword[0] === '~') {
              this.searchString = matches.concat([`~${val}`]).join(' ')
            } else {
              this.searchString = matches.concat([val]).join(' ')
            }
          } else {
            const keyword = this.searchString.trim()
            if (keyword[0] === '-') {
              this.searchString = `-${val}`
            } else if (keyword[0] === '~') {
              this.searchString = `~${val}`
            } else {
              this.searchString = val
            }
          }
        } else {
          this.searchString = val
          this.searchString = this.searchString.replace(/\|{3}/, ' ')
        }
      } catch {
        this.searchString = val
      }
    },
    searchBook (addToHistory = true) {
      this.clearHomeBookSelection()
      const checkCondition = (bookString, bookInfo) => {
        const searchStringArray = this.searchString ? this.searchString.split(/\s+(?=(?:[^\'"]*[\'"][^\'"]*[\'"])*[^\'"]*$)/) : []
        const orCondition = _.filter(searchStringArray, (str) => str.startsWith('~'))
        const andCondition = _.filter(searchStringArray, (str) => !str.startsWith('~'))
        return _.some([andCondition, ...orCondition], (condition) => {
          if (_.isArray(condition)) {
            return _.every(condition, (str) => {
              try {
                if (_.startsWith(str, ':')) {
                  const type = str.slice(1, 6)
                  if (str[6] === '>') {
                    switch (type) {
                      case 'mtime':
                      case 'atime':
                      case 'ptime':
                        return bookInfo[type] >= new Date(str.slice(7))
                      case 'count':
                        return bookInfo[type] > parseInt(str.slice(7), 10)
                    }
                  } else if (str[6] === '<') {
                    switch (type) {
                      case 'mtime':
                      case 'atime':
                      case 'ptime':
                        return bookInfo[type] <= new Date(str.slice(7))
                      case 'count':
                        return bookInfo[type] < parseInt(str.slice(7), 10)
                    }
                  } else if (str[6] === '=') {
                    switch (type) {
                      case 'mtime':
                      case 'atime':
                      case 'ptime':
                        return bookInfo[type].toLocaleDateString() === new Date(str.slice(7)).toLocaleDateString()
                      case 'count':
                        return bookInfo[type] === parseInt(str.slice(7), 10)
                    }
                  } else {
                    return false
                  }
                } else if (_.startsWith(str, '-')) {
                  return !bookString.includes(str.slice(1).replace(/["']/g, '').replace(/[$]/g, '"').toLowerCase())
                } else {
                  return bookString.includes(str.replace(/["']/g, '').replace(/[$]/g, '"').toLowerCase())
                }
              } catch {
                return false
              }
            })
          } else {
            return bookString.includes(condition.slice(1).replace(/["']/g, '').replace(/[$]/g, '"').toLowerCase())
          }
        })
      }
      this.displayBookList = _.filter(this.bookList, (book) => {
        const bookString = JSON.stringify(
          _.assign(
            {},
            _.pick(book, ['title', 'title_jpn', 'status', 'filepath', 'url', 'pageDiff']),
            {
              tags: _.map(book.tags, (tags, cat) => {
                const letter = this.cat2letter[cat] ? this.cat2letter[cat] : cat
                return _.map(tags, (tag) => `${letter}:${tag}`).concat(_.map(tags, (tag) => `${cat}:${tag}`))
              }),
              category: `cat:${book.category}`,
            }
          )
        ).toLowerCase()
        const bookInfo = {
          mtime: new Date(book.mtime),
          atime: new Date(book.date),
          ptime: new Date(book.posted * 1000),
          count: book.readCount
        }
        return checkCondition(bookString, bookInfo)
      })
      if (!this.sortValue || ['mark', 'hidden', 'collection'].includes(this.sortValue)) this.sortValue = 'addDescend'
      this.handleSortChange(this.sortValue, this.displayBookList)
      if (this.currentUI() === 'edit-group-tag') {
        this.$refs.EditViewRef.selectBookList = []
        this.displayBookList.forEach(book => book.selected = false)
      } else if (addToHistory) {
        this.actionHistory.push({type: 'search', value: this.searchString})
      }
    },
    handleSearchString (string) {
      this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
      this.drawerVisibleCollection = false
      this.searchString = string
      this.searchBook()
    },
    revertAction () {
      let action = this.actionHistory.pop()
      switch (action?.type) {
        case 'search':
          if (action?.value === this.searchString && this.currentUI() === 'home') {
            this.revertAction()
            return
          }
          if (action?.value !== undefined) {
            this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
            this.drawerVisibleCollection = false
            this.searchString = action.value
            this.searchBook(false)
          }
          break
        case 'openBook':
          if (action?.value === this.bookDetail?.id && this.currentUI() === 'bookdetail') {
            this.revertAction()
            return
          }
          if (action?.value !== undefined) {
            const book = this.bookList.find(b => b.id === action.value)
            if (book) this.$refs.BookDetailDialogRef.openBookDetail(book, false)
          }
          break
        default:
          this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
          this.handleSearchStringChange()
          this.printMessage('info', this.$t('c.noMoreActionHistory'))
          break
      }
    },
    searchFromTag (tag, cat) {
      this.$refs.BookDetailDialogRef.dialogVisibleBookDetail = false
      this.drawerVisibleCollection = false
      if (cat) {
        const letter = this.cat2letter[cat] ? this.cat2letter[cat] : cat
        this.searchString = `${letter}:"${tag}"$`
      } else {
        this.searchString = `"${tag}"$`
      }
      this.searchBook()
    },
    // home main
    async handleBookListViewChange (mode) {
      if (mode === this.bookListViewMode) return
      this.closeBookCoverPreview()
      this.bookListViewMode = mode === 'list' ? 'list' : 'card'
      runtimeStorage.set('bookListViewMode', this.bookListViewMode)
      this.visibilityMap = {}
      await this.$nextTick()
      this.scrollMainPageTop()
      const collectionBody = document.querySelector('.collection-drawer .el-drawer__body')
      if (collectionBody) collectionBody.scrollTop = 0
    },
    showBookCoverPreview (book, reference) {
      this.$refs.BookCoverPreviewRef.show(book, reference)
    },
    closeBookCoverPreview (reference) {
      this.$refs.BookCoverPreviewRef?.hide(reference)
    },
    closePreviewOnScroll () {
      this.closeBookCoverPreview()
    },
    openListBookDetail (book) {
      this.closeBookCoverPreview()
      this.$refs.BookDetailDialogRef.openBookDetail(book)
    },
    activateFocusedBook (event) {
      const cover = document.activeElement.closest('.book-card-frame')?.querySelector('.book-list-cover-button, .book-cover')
      if (cover) {
        event.preventDefault()
        cover.click()
      }
    },
    handleClickCover (book) {
      this.closeBookCoverPreview()
      switch (this.setting.directEnter) {
        case 'internalViewer':
          this.$refs.InternalViewerRef.viewManga(book)
          break
        case 'externalViewer':
          this.$refs.BookDetailDialogRef.openLocalBook(book)
          break
        default:
          this.$refs.BookDetailDialogRef.openBookDetail(book)
          break
      }
    },
    getBookDetailNavigationIds () {
      const activeBooks = this.drawerVisibleCollection
        ? this.openCollectionBookList
        : _.filter(this.displayBookList, book => this.isBook(book) && this.isVisibleBook(book))
      return activeBooks.map(book => book.id).filter(Boolean)
    },
    async openBookDetailWindow (book) {
      try {
        await runtimeApi.openBookDetail({
          bookId: book.id,
          navigationIds: this.getBookDetailNavigationIds()
        })
      } catch (error) {
        console.error(error)
        this.printMessage('error', this.$t('c.bookDetailOpenFailed'))
      }
    },
    addBookToHistory (id) {
      if (id) this.actionHistory.push({type: 'openBook', value: id})
    },
    jumpBookByTabindex (step, container) {
      const root = document.querySelector(container)
      const activeFrame = document.activeElement.closest('.book-card-frame')
      const tabIndexNext = Number(activeFrame?.getAttribute('tabindex')) + step
      const nextFrame = root?.contains(activeFrame) && root.querySelector(`.book-card-frame[tabindex="${tabIndexNext}"]`)
      const target = nextFrame || root?.querySelector('.book-card-frame[tabindex="1"]')
      target?.focus()
    },
    loadBookCardContent (id) {
      this.visibilityMap[id] = true
    },
    unloadBookCardContent (id) {
      this.visibilityMap[id] = false
    },
    chunkList () {
      this.closeBookCoverPreview()
      this.currentPage = 1
      this.chunkDisplayBookList = this.customChunk(this.displayBookList, this.setting.pageSize, 0)
      this.scrollMainPageTop()
    },
    handleSizeChange () {
      this.chunkList()
      this.$refs.SettingRef.saveSetting()
      this.scrollMainPageTop()
    },
    handleCurrentPageChange (currentPage) {
      this.closeBookCoverPreview()
      this.visibilityMap = {}
      this.chunkDisplayBookList = this.customChunk(this.displayBookList, this.setting.pageSize, currentPage - 1)
      this.scrollMainPageTop()
    },
    scrollMainPageTop () {
      document.getElementsByClassName('book-card-area')[0].scrollTop = 0
    },

    async getMetadataFromClipboardLink (book) {
      const text = await runtimeApi.readTextFromClipboard()
      const url = text.trim()
      if (url) {
        book.url = url
        this.$refs.SearchDialogRef.getBookInfo(book)
      }
    },
    isHomeBookSelected (bookId) {
      return this.selectedHomeBookIds.includes(bookId)
    },
    getHomeSelectableBooks () {
      return this.visibleChunkDisplayBookList.filter(book => (
        !book.isCollection &&
        !book.collectionHide &&
        (this.sortValue === 'hidden' || !book.hiddenBook) &&
        !book.folderHide
      ))
    },
    toggleHomeBookSelection (event, book) {
      const selectableBooks = this.getHomeSelectableBooks()
      const selectedIds = new Set(this.selectedHomeBookIds)
      const shouldSelect = !selectedIds.has(book.id)

      if (event.shiftKey && this.selectionAnchorId !== null) {
        const anchorIndex = selectableBooks.findIndex(item => item.id === this.selectionAnchorId)
        const bookIndex = selectableBooks.findIndex(item => item.id === book.id)
        if (anchorIndex !== -1 && bookIndex !== -1) {
          const start = Math.min(anchorIndex, bookIndex)
          const end = Math.max(anchorIndex, bookIndex)
          for (const item of selectableBooks.slice(start, end + 1)) {
            if (shouldSelect) {
              selectedIds.add(item.id)
            } else {
              selectedIds.delete(item.id)
            }
          }
        } else if (shouldSelect) {
          selectedIds.add(book.id)
        } else {
          selectedIds.delete(book.id)
        }
      } else if (shouldSelect) {
        selectedIds.add(book.id)
      } else {
        selectedIds.delete(book.id)
      }

      this.selectedHomeBookIds = [...selectedIds]
      this.selectionAnchorId = book.id
    },
    clearHomeBookSelection () {
      this.selectedHomeBookIds = []
      this.selectionAnchorId = null
    },
    pruneHomeBookSelection () {
      const existingIds = new Set(this.bookList.filter(book => !book.isCollection).map(book => book.id))
      this.selectedHomeBookIds = this.selectedHomeBookIds.filter(id => existingIds.has(id))
      if (!existingIds.has(this.selectionAnchorId)) this.selectionAnchorId = null
    },
    onBookContextMenu (e, book) {
      this.closeBookCoverPreview()
      e.preventDefault()
      if (this.currentUI() === 'home') {
        if (!this.isHomeBookSelected(book.id)) {
          this.selectedHomeBookIds = [book.id]
          this.selectionAnchorId = book.id
        }
        const selectedBooks = [...this.selectedHomeBooks]
        if (selectedBooks.length > 1) {
          this.showHomeBatchContextMenu(e, selectedBooks)
          return
        }
      }
      this.$contextmenu({
        x: e.x,
        y: e.y,
        items: [
          {
            label: this.$t('m.getMetadata'),
            disabled: this.auditLocked,
            onClick: () => {
              this.$refs.SearchDialogRef.openSearchDialog(book)
            }
          },
          {
            label: this.$t('m.resetMetadata'),
            disabled: this.auditLocked,
            onClick: () => {
              this.resetMetadata(book)
            }
          },
          {
            label: this.$t('m.openBookDetailWindow'),
            onClick: () => {
              this.openBookDetailWindow(book)
            }
          },
          {
            label: this.$t('m.openMangaFileLocation'),
            onClick: () => {
              this.$refs.BookDetailDialogRef.showFile(book.filepath)
            }
          },
          {
            label: this.$t('m.moveFile'),
            disabled: this.auditLocked,
            onClick: () => {
              this.handleMoveFile(book)
            }
          },
          {
            label: this.$t('m.deleteFile'),
            disabled: this.auditLocked,
            onClick: () => {
              this.$refs.BookDetailDialogRef.deleteLocalBook(book)
            }
          },
          {
            label: this.$t('m.hideManga') + "/" + this.$t('m.showManga'),
            disabled: this.auditLocked,
            onClick: () => {
              this.$refs.BookDetailDialogRef.triggerHiddenBook(book)
            }
          },
          {
            label: this.$t('m.copyTagClipboard'),
            onClick: () => {
              this.copyTagClipboard(book)
            }
          },
          {
            label: this.$t('m.pasteTagClipboard'),
            disabled: this.auditLocked,
            onClick: () => {
              this.pasteTagClipboard(book)
            }
          },
          {
            label: this.$t('m.getMetadataFromClipboardLink'),
            disabled: this.auditLocked,
            onClick: () => {
              this.getMetadataFromClipboardLink(book)
            }
          },
        ]
      })
    },

    showHomeBatchContextMenu (e, books) {
      const disabled = this.homeBatchActionRunning || this.auditLocked
      this.$contextmenu({
        x: e.x,
        y: e.y,
        items: [
          {
            label: this.$t('c.selectedBooks', { count: books.length }),
            disabled: true
          },
          {
            label: this.$t('m.batchGetMetadata'),
            disabled,
            children: [
              {
                label: this.$t('m.autoMetadataSource'),
                divided: true,
                onClick: () => this.getHomeBooksMetadata(books)
              },
              ...this.searchTypeList.map(searchType => ({
                label: searchType.label,
                onClick: () => this.getHomeBooksMetadata(books, searchType.value)
              }))
            ]
          },
          {
            label: this.$t('m.resetMetadata'),
            disabled,
            onClick: () => this.resetHomeBooksMetadata(books)
          },
          {
            label: this.$t('m.moveFile'),
            disabled,
            onClick: () => this.handleMoveFile(books)
          },
          {
            label: this.$t('m.deleteFile'),
            disabled,
            onClick: () => this.deleteHomeBooks(books)
          },
          {
            label: this.$t('m.rescan'),
            disabled,
            onClick: () => this.rescanHomeBooks(books)
          },
          {
            label: this.$t('m.hideManga'),
            disabled,
            onClick: () => this.setHomeBooksHidden(books, true)
          },
          {
            label: this.$t('m.showManga'),
            disabled,
            onClick: () => this.setHomeBooksHidden(books, false)
          },
          {
            label: this.$t('m.pasteTagClipboard'),
            disabled,
            onClick: () => this.pasteTagsToHomeBooks(books)
          },
          {
            label: this.$t('c.clearSelection'),
            onClick: () => this.clearHomeBookSelection()
          }
        ]
      })
    },

    async runHomeBatchAction (task) {
      if (this.homeBatchActionRunning) return
      this.homeBatchActionRunning = true
      try {
        await task()
      } catch (error) {
        console.error(error)
        this.printMessage('error', this.$t('c.applyError'))
      } finally {
        this.homeBatchActionRunning = false
      }
    },
    async getHomeBooksMetadata (books, server) {
      await this.runHomeBatchAction(async () => {
        await this.$refs.SearchDialogRef.getBooksMetadata(
          books,
          this.setting.requireGap || 10000,
          undefined,
          server ? { server, forceSearch: true } : {}
        )
      })
    },
    async resetHomeBooksMetadata (books) {
      try {
        await ElMessageBox.confirm(
          this.$t('c.confirmResetSelectedMetadata', { count: books.length }),
          '',
          {}
        )
        await this.runHomeBatchAction(async () => {
          for (const book of books) await this.resetMetadata(book)
          this.printMessage('success', this.$t('c.applied'))
        })
      } catch (error) {
        if (error !== 'cancel' && error !== 'close') console.error(error)
      }
    },
    async deleteHomeBooks (books) {
      try {
        await ElMessageBox.confirm(
          this.$t('c.confirmDeleteSelected', { count: books.length }),
          '',
          {}
        )
        await this.runHomeBatchAction(async () => {
          const deletedFilepaths = []
          for (const book of books) {
            const result = await runtimeApi.library.operation('delete-local-book', [book.filepath])
            if (result?.success) deletedFilepaths.push(book.filepath)
          }
          const filepaths = new Set(deletedFilepaths)
          this.bookList = this.bookList.filter(book => !filepaths.has(book.filepath))
          this.displayBookList = this.displayBookList.filter(book => !filepaths.has(book.filepath))
          this.clearHomeBookSelection()
          this.handleRemoveBookDisplay()
        })
      } catch (error) {
        if (error !== 'cancel' && error !== 'close') console.error(error)
      }
    },
    async rescanHomeBooks (books) {
      await this.runHomeBatchAction(async () => {
        await this.runWithTaskMessage({
          message: this.$t('c.patchingLocalMetadata'),
          task: async () => {
            for (const book of books) {
            const bookInfo = await runtimeApi.library.operation('patch-local-metadata-by-book', [_.cloneDeep(book)])
              _.assign(book, bookInfo)
              await this.saveBook(book)
            }
          }
        })
        this.printMessage('success', this.$t('c.rescanSuccess'))
      })
    },
    async setHomeBooksHidden (books, hidden) {
      await this.runHomeBatchAction(async () => {
        for (const book of books) {
          book.hiddenBook = hidden
          await this.saveBook(book)
        }
        this.clearHomeBookSelection()
      })
    },
    async pasteTagsToHomeBooks (books) {
      await this.runHomeBatchAction(async () => {
        try {
          const text = await runtimeApi.readTextFromClipboard()
          const metadata = JSON.parse(text)
          for (const book of books) {
            _.assign(book, _.cloneDeep(metadata))
            await this.saveBook(book)
          }
          this.printMessage('success', this.$t('c.applied'))
        } catch (error) {
          console.error(error)
          this.printMessage('error', this.$t('c.applyError'))
        }
      })
    },

    handleMoveFile (bookOrBooks) {
      this.moveFileTargetBooks = Array.isArray(bookOrBooks) ? [...bookOrBooks] : [bookOrBooks]
      this.moveFileTargetFolder = null
      this.moveFileDialogVisible = true
    },
    async confirmMoveFile () {
      if (!this.moveFileTargetBooks.length || !this.moveFileTargetFolder) {
        this.printMessage('error', this.$t('c.moveError'))
        return
      }
      await this.runHomeBatchAction(async () => {
        let failed = false
        try {
          for (const book of this.moveFileTargetBooks) {
            const newFilePath = await runtimeApi.library.operation('move-local-book', [book.filepath, _.cloneDeep(this.moveFileTargetFolder)])
            if (newFilePath) {
              book.filepath = newFilePath
              await this.saveBook(book)
            } else {
              failed = true
            }
          }
          this.printMessage(failed ? 'error' : 'success', this.$t(failed ? 'c.moveError' : 'c.moveSuccess'))
        } catch (error) {
          console.error(error)
          this.printMessage('error', this.$t('c.moveError'))
        } finally {
          this.moveFileDialogVisible = false
          this.moveFileTargetBooks = []
          this.moveFileTargetFolder = null
        }
      })
    },

    // collection view function
    async loadCollectionList (bookList = null) {
      if (!bookList) {
        bookList = this.bookList
      }
      this.collectionList = await runtimeApi.library.getCollections()

      // Keep hash references compatible, but resolve a hash only when it identifies one Manga.
      const booksById = new Map(bookList.map(book => [String(book.id), book]))
      const booksByHash = new Map()
      bookList.forEach(book => {
        if (!book.hash) return
        if (!booksByHash.has(book.hash)) booksByHash.set(book.hash, [])
        booksByHash.get(book.hash).push(book)
      })

      _.forEach(this.collectionList, collection => {
        let collectBook = _.compact(collection.list.map(hash_id => {
          const byId = booksById.get(String(hash_id))
          if (byId) return byId
          const matches = booksByHash.get(hash_id) || []
          return matches.length === 1 ? matches[0] : null
        }))
        collectBook = _.flatten(collectBook)
        collectBook.forEach(book => book.collectionHide = true)
        const date = _.last(_.compact(_.sortBy(collectBook.map(book => book.date))))
        const posted = _.last(_.compact(_.sortBy(collectBook.map(book => book.posted))))
        const rating = _.last(_.compact(_.sortBy(collectBook.map(book => book.rating))))
        const mtime = _.last(_.compact(_.sortBy(collectBook.map(book => book.mtime))))
        const mark = _.some(collectBook, 'mark')
        const pageDiff = _.some(collectBook, 'pageDiff') ? true : undefined
        const readCount = _.max(collectBook.map(book => book.readCount))
        const pageCount = _.sum(collectBook.map(book => book.pageCount))
        const tags = _.mergeWith({}, ...collectBook.map(book => book.tags), (obj, src) => {
          if (_.isArray(obj) && _.isArray(src)) {
            return [...new Set(obj.concat(src))]
          } else {
            return src
          }
        })
        const ids = collectBook.map(book => book.id)
        const title_jpn = collectBook.map(book => book.title+book.title_jpn).join(',')
        const filepath = collectBook.map(book => book.filepath).join(',')
        const category = [...new Set(collectBook.map(book => book.category))].join(',')
        const status = [...new Set(collectBook.map(book => book.status))].join(',')
        if (!_.isEmpty(collectBook)) {
          bookList.push({
            title: collection.title,
            id: collection.id,
            coverPath: collectBook?.[0]?.coverPath,
            date, posted, rating, mtime, mark, tags, title_jpn, category, status, pageDiff, readCount, pageCount,
            list: collection.list,
            filepath,
            isCollection: true,
            chapterCount: collection?.list?.length,
            ids,
          })
        }
      })
    },
    openCollection (collection) {
      this.closeBookCoverPreview()
      this.drawerVisibleCollection = true
      this.openCollectionBookList = _.compact(_.flatten(collection.list.map(hash_id => {
        const byId = this.bookList.find(book => String(book.id) === String(hash_id))
        if (byId) return [byId]
        const matches = this.bookList.filter(book => book.hash === hash_id)
        return matches.length === 1 ? matches : []
      })))
      this.openCollectionTitle = collection.title
      this.$refs.EditViewRef.selectCollection = collection.id
    },
    editCurrentCollection () {
      this.drawerVisibleCollection = false
      this.$refs.EditViewRef.editCollectionView = true
      this.$refs.EditViewRef.handleSelectCollectionChange(this.$refs.EditViewRef.selectCollection)
    },
    previewManga (book) {
      this.$refs.InternalViewerRef.showThumbnail = true
      this.$refs.InternalViewerRef.viewManga(book, '83%')
    },

    // bookDetailView
    jumpMangeDetail (step) {
      const activeBookList = this.drawerVisibleCollection ? this.openCollectionBookList : _.filter(this.displayBookList, book => this.isBook(book) && this.isVisibleBook(book))
      const indexNow = _.findIndex(activeBookList, {id: this.bookDetail.id})
      const indexNext = indexNow + step
      if (indexNext >= 0 && indexNext < activeBookList.length) {
        this.$refs.BookDetailDialogRef.openBookDetail(activeBookList[indexNext])
      } else {
        this.printMessage('info', this.$t('c.outOfRange'))
      }
    },
    jumpMangeDetailRandom () {
      const activeBookList = this.drawerVisibleCollection ? this.openCollectionBookList : _.filter(this.displayBookList, book => this.isBook(book) && this.isVisibleBook(book))
      this.$refs.BookDetailDialogRef.openBookDetail(_.sample(activeBookList))
    },
    openContentView (book) {
      this.$refs.InternalViewerRef.showThumbnail = false
      this.$refs.InternalViewerRef.viewManga(book)
    },
    openThumbnailView (book) {
      this.$refs.InternalViewerRef.showThumbnail = true
      this.$refs.InternalViewerRef.viewManga(book)
    },
    handleRemoveBookDisplay () {
      this.pruneHomeBookSelection()
      this.chunkDisplayBookList = this.customChunk(this.displayBookList, this.setting.pageSize, this.currentPage - 1)
    },

    // internal viewer
    toNextManga (step) {
      this.$refs.InternalViewerRef.handleStopReadManga()
      const activeBookList = this.drawerVisibleCollection ? this.openCollectionBookList : _.filter(this.displayBookList, book => this.isBook(book) && this.isVisibleBook(book))
      const indexNow = _.findIndex(activeBookList, {id: this.bookDetail.id})
      const indexNext = indexNow + step
      if (indexNext >= 0 && indexNext < activeBookList.length) {
        const selectBook = activeBookList[indexNext]
        setTimeout(() => {
          this.bookDetail = selectBook
          this.$refs.InternalViewerRef.viewManga(selectBook)
          this.comments = []
          if (this.setting.showComment) this.getComments(selectBook.url)
        }, 500)
      } else {
        this.printMessage('info', this.$t('c.outOfRange'))
      }
    },
    toNextMangaRandom () {
      this.$refs.InternalViewerRef.handleStopReadManga()
      const activeBookList = this.drawerVisibleCollection ? this.openCollectionBookList : _.filter(this.displayBookList, book => this.isBook(book) && this.isVisibleBook(book))
      const selectBook = _.sample(activeBookList)
      setTimeout(() => {
        this.bookDetail = selectBook
        this.$refs.InternalViewerRef.viewManga(selectBook)
        this.comments = []
        if (this.setting.showComment) this.getComments(selectBook.url)
      }, 500)
    },
  }
})
</script>
<style lang='stylus'>
body
  margin: auto
  width: calc(100vw - 20px)
#app
  font-family: Avenir, Helvetica, Arial, sans-serif
  text-align: center
  margin-top: 20px
  height: calc(100vh - 28px)
  display: flex
  flex-direction: column

@keyframes striped-flow
  0%
    background-position: -100%
  to
    background-position: 100%

.pop-enter-active, .pop-leave-active
  transition: opacity 0.3s ease

.pop-enter-from, .pop-leave-to
  opacity: 0

#progressbar
  position: fixed
  top: 0
  left: 0
  height: 8px
  background-color: #67C23A
  background-image: linear-gradient(45deg,rgba(0,0,0,.1) 25%,transparent 25%,transparent 50%,rgba(0,0,0,.1) 50%,rgba(0,0,0,.1) 75%,transparent 75%,transparent)
  background-size: 2em 2em
  animation: striped-flow 3s linear infinite
  animation-duration: 30s
  border-radius: 4px


.fullscreen-button
  position: absolute
  top: 39px
  left: calc(50vw - 22px)
  border-width: 0
  opacity: 0
  z-index: 3000!important
  .el-icon
    width: 20px
    svg
      height: 20px
      width: 20px
.fullscreen-button:hover
  opacity: 1
  background-color: #ffffff66

.search-input,
.function-button
  width: 100%
.book-search-bar
  gap: 8px
  margin: 0 12px
  flex-shrink: 0
  > .el-col
    flex: 0 0 auto
    width: auto
    max-width: none
  > .book-search-input-col
    flex: 1 1 240px
    min-width: 180px
  > .book-manage-controls
    .book-manage-button-row
      gap: 8px
      > .el-col
        flex: 0 0 auto
        width: auto
        max-width: none
.book-search-bar .book-view-controls
  display: flex
  align-items: center
  gap: 8px
  width: 244px
  .el-select
    flex: 1
    min-width: 0
  .book-view-switch
    display: inline-flex
    flex-shrink: 0
    .el-button
      width: 32px
      padding: 0
.autocomplete-value
  margin-left: 2em
  float: right

// search-input sort-select
.el-autocomplete-suggestion__wrap, .el-select-dropdown__wrap
  max-height: 490px!important

.book-tag-edit-cascader-popper
  .el-cascader-menu__wrap.el-scrollbar__wrap
    height: 340px

.pagination-bar
  margin: 4px 0
  justify-content: center
  flex-shrink: 0
  .el-pagination--small .el-select
    width: 110px
    .el-select__wrapper
      text-align: center

.book-card-area
  flex: 1
  min-height: 0
  overflow: auto
  justify-content: center
  margin-top: 8px
  .book-card-list
    height: 100%
    display: flex
    flex-wrap: wrap
    justify-content: center
    align-content: flex-start

.book-card-frame
  min-width: 234px
  min-height: 383px
  display: inline-block

.collection-book-card-list
  display: flex
  flex-wrap: wrap
  justify-content: center
  align-content: flex-start

.book-card-list.book-row-list,
.collection-book-card-list.book-row-list
  display: block
  text-align: left
.book-card-frame.book-list-frame
  display: block
  width: 100%
  min-width: 0
  height: 96px
  min-height: 96px
  box-sizing: border-box
  &:focus-visible
    outline: 2px solid var(--el-color-primary)
    outline-offset: -2px

.open-collection-title
  margin: 0 4px
.collection-edit-button
  margin-bottom: 2px

@media (max-width: 600px)
  .pagination-bar .el-pagination
    flex-wrap: wrap
    justify-content: center
    gap: 4px


</style>
