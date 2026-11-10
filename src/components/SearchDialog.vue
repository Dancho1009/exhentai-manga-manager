<template>
  <el-dialog v-model="dialogVisibleEhSearch"
    width="60vw"
    :title="$t('m.search')"
    destroy-on-close
    class="dialog-search"
  >
    <el-form :inline="true">
      <el-form-item>
        <el-input
          v-model="searchStringDialog"
          @keyup.enter="getBookListFromWeb(bookDetail.hash.toUpperCase(), searchStringDialog, searchTypeDialog, bookDetail.filepath)"
          class="search-input"
        >
          <template #append>
            <el-select class="search-type-select" v-model="searchTypeDialog">
              <el-option v-for="searchType in searchTypeList" :key="searchType.value" :label="searchType.label" :value="searchType.value" />
            </el-select>
          </template>
        </el-input>
      </el-form-item>
      <el-form-item>
        <el-button
          type="primary" plain :icon="Search32Filled"
          @click="getBookListFromWeb(bookDetail.hash.toUpperCase(), searchStringDialog, searchTypeDialog, bookDetail.filepath)"
        />
      </el-form-item>
      <el-form-item>
        <el-button
          type="primary" plain :icon="Link"
          @click="redirectSearch(bookDetail.hash.toUpperCase(), searchStringDialog, searchTypeDialog)"
        />
      </el-form-item>
    </el-form>
    <div v-loading="searchResultLoading">
      <div class="search-result" v-if="ehSearchResultList.length > 0">
        <p
          v-for="result in ehSearchResultList"
          :key="result.url"
          @click="resolveSearchResult(bookDetail.id, result.url, result.type)"
          class="search-result-ind"
        >{{result.title}}</p>
      </div>
      <el-empty v-else :description="$t('m.noResults')" :image-size="100" />
    </div>
  </el-dialog>
</template>

<script setup>
import { runtimeApi } from '../runtime/index.js'
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import Search32Filled from '@vicons/fluent/es/Search32Filled.js'
import { Link } from '@element-plus/icons-vue'
import he from 'he'

import { storeToRefs } from 'pinia'
import { useAppStore } from '../pinia.js'
const appStore = useAppStore()
const {
  searchTypeList, categoryOption,
  setting, bookList, serviceAvailable,
  cookie, tag2cat
} = storeToRefs(appStore)
const { printMessage, returnTrimFileName, runWithTaskMessage, saveBook } = appStore

const { t } = useI18n()

const dialogVisibleEhSearch = ref(false)
const searchResultLoading = ref(false)
const searchStringDialog = ref('')
const searchTypeDialog = ref('')
const ehSearchResultList = ref([])
const bookDetail = ref({})

const createSerialQueue = () => {
  let queue = Promise.resolve()
  return (task) => {
    const result = queue.then(task)
    queue = result.catch(() => {})
    return result
  }
}

const runSerially = async (items, task, shouldContinue = () => true) => {
  for (let index = 0; index < items.length; index++) {
    if (!shouldContinue()) break
    await task(items[index], index)
  }
}

const openSearchDialog = (book, server) => {
  if (!searchTypeDialog.value) searchTypeDialog.value = setting.value.defaultScraper || 'exhentai'
  dialogVisibleEhSearch.value = true
  bookDetail.value = _.cloneDeep(book)
  if (server) searchTypeDialog.value = server
  ehSearchResultList.value = []
  searchStringDialog.value = returnTrimFileName(bookDetail.value)
  getBookListFromWeb(bookDetail.value.hash.toUpperCase(), searchStringDialog.value, searchTypeDialog.value, bookDetail.value.filepath)
}



const resolveSearchResult = async (bookId, url, type) => {
  const book = _.find(bookList.value, {id: bookId})
  if (type === 'hentag') {
    book.url = url
    await getBookInfoFromHentag(book)
  } else if (type === 'e-hentai') {
    await getBookInfoFromEh(book, url)
  } else if (type === 'nhentai') {
    book.url = url
    await getBookInfoFromNhentai(book)
  }
  dialogVisibleEhSearch.value = false
}

const applyBookInfoFromHentag = (book, data) => {
  const tags = {}
  data.language === 11 ? tags['language'] = ['chinese','translated'] : ''
  data.parodies.length > 0 ? tags['parody'] = data.parodies.map(parody => parody.name) : ''
  data.characters.length > 0 ? tags['character'] = data.characters.map(character => character.name) : ''
  data.circles.length > 0 ? tags['group'] = data.circles.map(circle => circle.name) : ''
  data.artists.length > 0 ? tags['artist'] = data.artists.map(artist => artist.name) : ''
  data.maleTags.length > 0 ? tags['male'] = data.maleTags.map(maleTag => maleTag.name) : ''
  data.femaleTags.length > 0 ? tags['female'] = data.femaleTags.map(femaleTag => femaleTag.name) : ''
  if (data.otherTags.length > 0) {
    data.otherTags.forEach(({ name }) => {
      const cat = tag2cat.value[name]
      if (cat) {
        if (tags[cat]) {
          tags[cat].push(name)
        } else {
          tags[cat] = [name]
        }
      } else {
        if (tags['misc']) {
          tags['misc'].push(name)
        } else {
          tags['misc'] = [name]
        }
      }
    })
  }
  _.assign(book, {
    title: data.title,
    posted: Math.floor(data.createdAt / 1000),
    category: categoryOption.value[data.category - 1],
    tags
  })
  book.status = 'tagged'
}

const fetchAndApplyBookInfoFromHentag = async (book) => {
  const data = JSON.parse(await runtimeApi.library.operation('get-ex-webpage', [{ url: `https://hentag.com/public/api/vault/${book.url.slice(25)}` }]))
  applyBookInfoFromHentag(book, data)
}

const getBookInfoFromHentag = async (book) => {
  await fetchAndApplyBookInfoFromHentag(book)
  await saveBook(book)
}

const applyBookInfoFromEh = (book, metadata) => {
  _.assign(
    book,
    _.pick(metadata, ['tags', 'title', 'title_jpn', 'filecount', 'rating', 'posted', 'filesize', 'category']),
  )
  book.posted = +book.posted
  book.filecount = +book.filecount
  book.rating = +book.rating
  book.title = he.decode(book.title)
  book.title_jpn = he.decode(book.title_jpn)
  const tagObject = _.groupBy(book.tags, tag => {
    const result = /(.+):/.exec(tag)
    if (result) {
      return /(.+):/.exec(tag)[1]
    } else {
      return 'misc'
    }
  })
  _.forIn(tagObject, (arr, key) => {
    tagObject[key] = arr.map(tag => {
      const result = /:(.+)$/.exec(tag)
      if (result) {
        return /:(.+)$/.exec(tag)[1]
      } else {
        return tag
      }
    })
  })
  book.tags = tagObject
  book.status = 'tagged'
}

const summarizeEhResult = result => {
  const statuses = Object.values(result?.sites || {}).map(site => site.status)
  if (['network-error', 'service-unavailable', 'unknown'].includes(result?.gdata?.status)) return 'network'
  if (statuses.includes('available')) return 'success'
  if (statuses.includes('auth-required') || statuses.includes('ip-banned')) return 'blocked'
  if (statuses.some(status => ['network-error', 'service-unavailable', 'unknown'].includes(status))) return 'network'
  if (statuses.includes('copyright')) return 'copyright'
  return 'unavailable'
}

const applyBookInfoFromEhFailure = (result, silent = false) => {
  const statuses = Object.values(result?.sites || {}).map(site => site.status)
  if (statuses.includes('ip-banned')) {
    printMessage('error', t('c.ipBanned'))
    serviceAvailable.value = false
  } else if (statuses.includes('auth-required')) {
    if (!silent) printMessage('error', t('c.ehentaiAuthRequired'))
    serviceAvailable.value = false
  } else if (!silent) {
    printMessage('error', t('c.getMetadataFailed'))
  }
}

const applyBookInfoFromEhResult = (book, result, candidateUrl = book.url, { silent = false } = {}) => {
  const status = summarizeEhResult(result)
  const hasAvailablePage = Object.values(result?.sites || {}).some(site => site.status === 'available')
  const hasUncertainPage = Object.values(result?.sites || {}).some(site =>
    ['auth-required', 'ip-banned', 'service-unavailable', 'network-error', 'unknown'].includes(site.status)
  )
  if (result?.gdata?.status !== 'available' || !result.gdata.metadata || (!hasAvailablePage && hasUncertainPage)) {
    applyBookInfoFromEhFailure(result, silent)
    return { changed: false, status, result }
  }
  const nextBook = _.cloneDeep(book)
  nextBook.url = result.preferredUrl || candidateUrl
  applyBookInfoFromEh(nextBook, result.gdata.metadata)
  _.assign(book, nextBook)
  if (!silent && status === 'copyright') {
    const claimant = Object.values(result.sites).find(site => site.status === 'copyright')?.claimant || ''
    printMessage('warning', t('c.ehentaiCopyright', { claimant }))
  }
  return { changed: true, status, result }
}

const fetchAndApplyBookInfoFromEh = async (book, candidateUrl = book.url, options = {}) => {
  const result = await runtimeApi.library.operation('ehentai:get-metadata', [{ url: candidateUrl }])
  return applyBookInfoFromEhResult(book, result, candidateUrl, options)
}

const persistEhMetadata = book => runtimeApi.library.operation('refresh-metadata', [{
  bookId: book.id,
  url: book.url,
  metadata: _.cloneDeep(_.pick(book, ['title', 'title_jpn', 'tags', 'filecount', 'posted', 'filesize', 'category', 'rating']))
}])

const getBookInfoFromEh = async (book, candidateUrl = book.url) => {
  const outcome = await fetchAndApplyBookInfoFromEh(book, candidateUrl)
  if (outcome.changed) await persistEhMetadata(book)
  return outcome
}

const isNhentaiMissingApiKeyError = (error) => {
  return String(error?.message || '').includes('NHENTAI_API_KEY_MISSING')
}

const handleNhentaiError = (error) => {
  if (isNhentaiMissingApiKeyError(error)) {
    serviceAvailable.value = false
    printMessage('error', t('c.nhentaiMissingApiKey'))
  } else {
    printMessage('error', t('c.getMetadataFailed'))
  }
}

const applyBookInfoFromNhentai = (book, metadata) => {
  _.assign(
    book,
    _.pick(metadata, ['tags', 'title', 'title_jpn', 'filecount', 'posted', 'category', 'url', 'status']),
  )
  if (book.filecount !== undefined) book.filecount = +book.filecount
  if (book.posted !== undefined) book.posted = +book.posted
  if (book.title) book.title = he.decode(book.title)
  if (book.title_jpn) book.title_jpn = he.decode(book.title_jpn)
  book.status = 'tagged'
}

const fetchAndApplyBookInfoFromNhentai = async (book) => {
  try {
    const metadata = await runtimeApi.library.operation('nhentai-metadata', [{
      url: book.url,
      filepath: book.filepath,
      title: returnTrimFileName(book)
    }])
    if (!metadata) return false
    applyBookInfoFromNhentai(book, metadata)
    return true
  } catch (error) {
    handleNhentaiError(error)
    throw error
  }
}

const getBookInfoFromNhentai = async (book) => {
  const changed = await fetchAndApplyBookInfoFromNhentai(book)
  if (changed) await saveBook(book)
}

const getBookInfo = (book) => {
  if (!book.url) return Promise.resolve()
  if (book.url.startsWith('https://hentag.com')) {
    return getBookInfoFromHentag(book)
  } else if (book.url.includes('exhentai') || book.url.includes('e-hentai')) {
    return getBookInfoFromEh(book)
  } else if (book.url.includes('nhentai.net/g/')) {
    return getBookInfoFromNhentai(book)
  }
  return Promise.resolve()
}
const getBooksMetadata = async (bookList, gap, callback, options = {}) => {
  const server = options.server || setting.value.defaultScraper || 'exhentai'
  serviceAvailable.value = true
  let activeBatchOperationId = null
  const runMetadataBatch = requests => {
    const operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('')
    activeBatchOperationId = operationId
    return runtimeApi.library.operation('metadata-refresh-batch', [requests, { operationId, gap }]).finally(() => {
      if (activeBatchOperationId === operationId) activeBatchOperationId = null
    })
  }
  const saveQueue = createSerialQueue()
  const stats = { success: 0, copyright: 0, unavailable: 0, blocked: 0, network: 0 }
  let stopped = false
  try {
    await runWithTaskMessage({
      message: t('c.gettingMetadata'),
      showClose: true,
      onClose: () => {
        serviceAvailable.value = false
        stopped = true
        if (activeBatchOperationId) runtimeApi.cancelRuntimeTask(activeBatchOperationId).catch(error => console.error(error))
      },
      task: async () => {
        const firstPlans = []
        const searchRequest = (book) => {
          const hash = String(book.hash || '').toUpperCase()
          const title = returnTrimFileName(book)
          if (server === 'nhentai') return { operation: 'searchNhentai', request: { title, filepath: book.filepath } }
          if (server === '.ehviewer') return { operation: 'getEhviewerData', request: { filepath: book.filepath } }
          if (server === 'hentag') return { operation: 'getExWebpage', request: { url: `https://hentag.com/public/api/vault-search?t=${encodeURIComponent(title)}` } }
          if (server === 'e-search') return { operation: 'getExWebpage', request: { url: `https://e-hentai.org/?f_search=${encodeURIComponent(title)}&f_cats=161` } }
          if (server === 'exsearch') return { operation: 'getExWebpage', request: { url: `https://exhentai.org/?f_search=${encodeURIComponent(title)}&f_cats=161` } }
          if (server === 'e-hentai') return { operation: 'getExWebpage', request: { url: `https://e-hentai.org/?f_shash=${hash}&fs_similar=on&fs_exp=on&f_cats=161` } }
          return { operation: 'getExWebpage', request: { url: `https://exhentai.org/?f_shash=${hash}&fs_similar=on&fs_exp=on&f_cats=161` } }
        }
        const directRequest = book => {
          if (book.url.startsWith('https://hentag.com')) return { kind: 'hentag', operation: 'getExWebpage', request: { url: `https://hentag.com/public/api/vault/${book.url.slice(25)}` } }
          if (book.url.includes('exhentai') || book.url.includes('e-hentai')) return { kind: 'ehentai', operation: 'ehentaiMetadata', request: { url: book.url } }
          if (book.url.includes('nhentai.net/g/')) return { kind: 'nhentai', operation: 'nhentaiMetadata', request: { url: book.url, filepath: book.filepath, title: returnTrimFileName(book) } }
          return null
        }
        for (const [bookIndex, book] of bookList.entries()) {
          if (!serviceAvailable.value) break
          const direct = book.url && !options.forceSearch ? directRequest(book) : null
          const request = direct || searchRequest(book)
          if (request) firstPlans.push({ bookIndex, book, direct: Boolean(direct), ...request })
        }
        if (!serviceAvailable.value || !firstPlans.length) return
        const firstResults = await runMetadataBatch(firstPlans.map(({ operation, request }) => ({ operation, request })))
        if (firstResults.status !== 'completed') {
          stopped = true
          serviceAvailable.value = false
        }
        const secondPlans = []
        const finalPlans = new Map()
        const recordResult = (plan, result) => {
          finalPlans.set(plan.bookIndex, { kind: plan.kind, url: plan.url, value: result.value, errorCode: result.errorCode })
        }
        for (const result of firstResults.results) {
          const plan = firstPlans[result.index]
          if (result.errorCode || plan.direct) {
            recordResult(plan, result)
            continue
          }
          try {
            let resultList = []
            if (server === 'nhentai') resultList = result.value || []
            else if (server === 'hentag') resultList = resolveHentagResult(JSON.parse(result.value || '{}'))
            else if (server === '.ehviewer') {
              const ehviewerData = result.value
              resultList = ehviewerData?.gid && ehviewerData?.token
                ? [{ type: 'e-hentai', url: `https://exhentai.org/g/${ehviewerData.gid}/${ehviewerData.token}/` }]
                : []
            } else resultList = resolveEhentaiResult(result.value)
            const selected = resultList?.[0]
            if (!selected) {
              finalPlans.set(plan.bookIndex, {})
              continue
            }
            const selectedKind = selected.type === 'hentag' ? 'hentag' : selected.type === 'nhentai' ? 'nhentai' : 'ehentai'
            const request = selectedKind === 'hentag'
              ? { operation: 'getExWebpage', request: { url: `https://hentag.com/public/api/vault/${selected.url.slice(25)}` } }
              : selectedKind === 'nhentai'
                ? { operation: 'nhentaiMetadata', request: { url: selected.url, filepath: plan.book.filepath, title: returnTrimFileName(plan.book) } }
                : { operation: 'ehentaiMetadata', request: { url: selected.url } }
            secondPlans.push({ bookIndex: plan.bookIndex, book: plan.book, kind: selectedKind, url: selected.url, ...request })
          } catch {
            finalPlans.set(plan.bookIndex, { errorCode: 'METADATA_FETCH_FAILED' })
          }
        }
        let completedCount = 0
        const applyPlans = async () => {
          await runSerially([...finalPlans], async ([bookIndex, plan]) => {
            const book = bookList[bookIndex]
            try {
              let outcome = { changed: false, status: 'unavailable' }
              if (plan.errorCode) {
                if (plan.errorCode === 'NHENTAI_API_KEY_MISSING') handleNhentaiError(new Error(plan.errorCode))
                outcome = { changed: false, status: 'network' }
              } else if (plan.kind === 'hentag') {
                if (plan.url) book.url = plan.url
                applyBookInfoFromHentag(book, JSON.parse(plan.value || '{}'))
                outcome = { changed: true, status: 'success' }
              } else if (plan.kind === 'nhentai' && plan.value) {
                if (plan.url) book.url = plan.url
                applyBookInfoFromNhentai(book, plan.value)
                outcome = { changed: true, status: 'success' }
              } else if (plan.kind === 'ehentai') {
                outcome = applyBookInfoFromEhResult(book, plan.value, plan.url || book.url, { silent: true })
              }
              if (outcome.changed) {
                await saveQueue(() => plan.kind === 'ehentai' ? persistEhMetadata(book) : saveBook(book))
              }
              stats[outcome.status] = (stats[outcome.status] || 0) + 1
            } catch (error) {
              stats.network += 1
              console.error(error)
            } finally {
              completedCount += 1
              runtimeApi.setProgressBar(bookList.length ? completedCount / bookList.length : 1)
            }
          })
          finalPlans.clear()
        }
        await applyPlans()
        if (!stopped && serviceAvailable.value && secondPlans.length) {
          const secondResults = await runMetadataBatch(secondPlans.map(({ operation, request }) => ({ operation, request })))
          if (secondResults.status !== 'completed') {
            stopped = true
            serviceAvailable.value = false
          }
          for (const result of secondResults.results) recordResult(secondPlans[result.index], result)
          await applyPlans()
        }
      }
    })
    printMessage(stopped ? 'info' : 'success', stopped ? t('c.metadataBatchStopped', stats) : t('c.metadataBatchSummary', stats))
  } finally {
    runtimeApi.setProgressBar(-1)
    if (callback) callback()
  }
}

const fetchAndApplyBookInfo = async (book, options = {}) => {
  if (book.url.startsWith('https://hentag.com')) {
    await fetchAndApplyBookInfoFromHentag(book)
    return { changed: true, status: 'success' }
  } else if (book.url.includes('exhentai') || book.url.includes('e-hentai')) {
    return await fetchAndApplyBookInfoFromEh(book, book.url, options)
  } else if (book.url.includes('nhentai.net/g/')) {
    const changed = await fetchAndApplyBookInfoFromNhentai(book)
    return { changed, status: changed ? 'success' : 'unavailable' }
  }
  return { changed: false, status: 'unavailable' }
}

const fetchAndApplySearchResult = async (book, url, type, options = {}) => {
  if (type === 'hentag') {
    book.url = url
    await fetchAndApplyBookInfoFromHentag(book)
    return { changed: true, status: 'success' }
  } else if (type === 'e-hentai') {
    return await fetchAndApplyBookInfoFromEh(book, url, options)
  } else if (type === 'nhentai') {
    book.url = url
    const changed = await fetchAndApplyBookInfoFromNhentai(book)
    return { changed, status: changed ? 'success' : 'unavailable' }
  }
  return { changed: false, status: 'unavailable' }
}

const getBookListFromWebRaw = async (bookHash, title, server = 'e-hentai', bookPath = '') => {
  let resultList = []
  if (server === 'e-hentai') {
    resultList = await runtimeApi.library.operation('get-ex-webpage', [{ url: `https://e-hentai.org/?f_shash=${bookHash}&fs_similar=on&fs_exp=on&f_cats=161` }])
    .then(res => {
      return resolveEhentaiResult(res)
    })
  } else if (server === 'exhentai') {
    resultList = await runtimeApi.library.operation('get-ex-webpage', [{
      url: `https://exhentai.org/?f_shash=${bookHash}&fs_similar=on&fs_exp=on&f_cats=161`,
      cookie: cookie.value
    }])
    .then(res => {
      return resolveEhentaiResult(res)
    })
  } else if (server === 'e-search') {
    resultList = await runtimeApi.library.operation('get-ex-webpage', [{ url: `https://e-hentai.org/?f_search=${encodeURIComponent(title)}&f_cats=161` }])
    .then(res => {
      return resolveEhentaiResult(res)
    })
  } else if (server === 'exsearch') {
    resultList = await runtimeApi.library.operation('get-ex-webpage', [{
      url: `https://exhentai.org/?f_search=${encodeURIComponent(title)}&f_cats=161`,
      cookie: cookie.value
    }])
    .then(res => {
      return resolveEhentaiResult(res)
    })
  } else if (server === 'hentag') {
    resultList = await runtimeApi.library.operation('get-ex-webpage', [{ url: `https://hentag.com/public/api/vault-search?t=${encodeURIComponent(title)}` }])
    .then(res => JSON.parse(res))
    .then(res => {
      return resolveHentagResult(res)
    })
  } else if (server === 'nhentai') {
    try {
      resultList = await runtimeApi.library.operation('nhentai-search', [{
        title,
        filepath: bookPath
      }])
    } catch (error) {
      handleNhentaiError(error)
      resultList = []
    }
  } else if (server === '.ehviewer') {
    const ehviewerData = await runtimeApi.library.operation('get-ehviewer-data', [bookPath])

    if (ehviewerData) {
      resultList = [{
        title,
        url: `https://exhentai.org/g/${ehviewerData.gid}/${ehviewerData.token}/`,
        type: 'e-hentai'
      }]
    }
  }
  return resultList
}

const getBookListFromWeb = async (bookHash, title, server = 'e-hentai', bookPath = '') => {
  searchResultLoading.value = true
  ehSearchResultList.value = []
  try {
    const resultList = await getBookListFromWebRaw(bookHash, title, server, bookPath)
    ehSearchResultList.value = resultList || []
    return resultList
  } finally {
    searchResultLoading.value = false
  }
}

const redirectSearch = (bookHash, title, server = 'e-hentai') => {
  let url
  switch (server) {
    case 'e-hentai':
      url = `https://e-hentai.org/?f_shash=${bookHash}&fs_similar=on&fs_exp=on&f_cats=161`
      break
    case 'exhentai':
      url = `https://exhentai.org/?f_shash=${bookHash}&fs_similar=on&fs_exp=on&f_cats=161`
      break
    case 'e-search':
      url = `https://e-hentai.org/?f_search=${encodeURI(title)}&f_cats=161`
      break
    case '.ehviewer':
    case 'exsearch':
      url = `https://exhentai.org/?f_search=${encodeURI(title)}&f_cats=161`
      break
    case 'hentag':
      url = `https://hentag.com/?t=${encodeURI(title)}`
      break
    case 'nhentai':
      url = `https://nhentai.net/search/?q=${encodeURI(title)}`
      break
  }
  runtimeApi.openUrl(url)
}

const resolveEhentaiResult = (htmlString) => {
  try {
    const resultNodes = new DOMParser().parseFromString(htmlString, 'text/html').querySelectorAll('.gl3c.glname')
    const resultList = []
    resultNodes.forEach((node) => {
      resultList.push({
        title: node.querySelector('.glink').innerHTML,
        url: node.querySelector('a').getAttribute('href'),
        type: 'e-hentai'
      })
    })
    return resultList
  } catch (e) {
    console.log(e)
    if (htmlString.includes('Your IP address has been')) {
      serviceAvailable.value = false
      printMessage('error', t('c.ipBanned'))
    } else {
      printMessage('error', t('c.getMetadataFailed'))
    }
  }
}

const resolveHentagResult = (data) => {
  const resultList = data.works.slice(0, 30)
  return resultList.map((result) => {
    const findExUrl = result.locations.find((location) => location.startsWith('https://exhentai.org'))
    if (findExUrl) {
      return {
        title: result.title,
        url: findExUrl,
        type: 'e-hentai'
      }
    } else {
      return {
        title: result.title,
        url: `https://hentag.com/vault/${result.id}`,
        type: 'hentag'
      }
    }
  })
}

defineExpose({
  dialogVisibleEhSearch,
  openSearchDialog,
  getBookInfo,
  getBooksMetadata,
})

</script>

<style lang="stylus">
.dialog-search
  .el-form-item
    margin-right: 4px
  .search-input
    width: calc(60vw - 152px)
  .search-type-select
    width: 160px
  .search-result-ind
    cursor: pointer
    text-align: left
    margin: 8px 0
  .search-result-ind:hover
    background-color: var(--el-fill-color-dark)
</style>
