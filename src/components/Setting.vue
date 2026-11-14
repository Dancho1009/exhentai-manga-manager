<template>
  <el-dialog v-model="dialogVisibleSetting"
    width="55em"
    :modal="false"
    append-to-body
    top="60px"
    class="setting-dialog"
  >
    <template #header><p class="setting-title">{{$t('m.setting')}}</p></template>
    <el-tabs v-model="activeSettingPanel" class="setting-tabs">
      <el-tab-pane :label="$t('m.general')" name="general">
        <el-row :gutter="8">
          <el-col v-if="runtimeApi.runtime === 'desktop'" :span="24">
            <div class="setting-line">
              <el-input :model-value="dataDirectory" readonly>
                <template #prepend><span class="setting-label">{{$t('m.dataDirectory')}}</span></template>
                <template #append><el-button :loading="migratingDataDirectory" @click="selectDataDirectory">{{$t('m.migrateDataDirectory')}}</el-button></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model="setting.library" :readonly="runtimeApi.runtime === 'web'">
                <template #prepend><span class="setting-label">{{$t('m.library')}}</span></template>
                <template #append><el-button @click="selectLibraryPath">{{$t('m.select')}}</el-button></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input :readonly="runtimeApi.runtime === 'web'" v-model="setting.metadataPath" :placeholder="$t('m.metadataPathDefault')">
                <template #prepend><span class="setting-label">{{$t('m.metadataPath')}}</span></template>
                <template #append><el-button @click="selectMetadataPath">{{$t('m.select')}}</el-button></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model="setting.defaultQuarantineRoot" :readonly="runtimeApi.runtime === 'web'" :placeholder="$t('m.quarantineRootDefault')" @change="saveSetting">
                <template #prepend><span class="setting-label">{{$t('m.quarantineRoot')}}</span></template>
                <template #append><el-button @click="selectQuarantineRoot">{{$t('m.select')}}</el-button></template>
              </el-input>
            </div>
          </el-col>
          <el-col v-if="runtimeApi.runtime === 'web' && storageInitialHint" :span="24">
            <el-alert :title="$t('m.storageInitialHint')" type="info" :closable="false" />
          </el-col>
          <el-col :span="24" v-if="runtimeApi.runtime === 'desktop'">
            <div class="setting-line">
              <el-input v-model="setting.imageExplorer" @change="saveSetting">
                <template #prepend><span class="setting-label">{{$t('m.imageViewer')}}</span></template>
                <template #append>
                  <el-button-group>
                    <el-button :icon="MdRefresh" @click="resetImageExplorer" style="border-right: solid 1px"></el-button>
                    <el-button @click="selectImageExplorerPath">{{$t('m.select')}}</el-button>
                  </el-button-group>
                </template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <NameFormItem class="label-input" prependWidth="110px">
                <template #prepend><span class="setting-label">{{$t('m.theme')}}</span></template>
                <el-select placeholder=" " v-model="setting.theme" @change="handleThemeChange">
                  <el-option label="Default Dark" value="dark"></el-option>
                  <el-option label="Default Light" value="light"></el-option>
                  <el-option label="ExHentai" value="dark exhentai"></el-option>
                  <el-option label="E-Hentai" value="light e-hentai"></el-option>
                  <el-option label="nHentai" value="dark nhentai"></el-option>
                </el-select>
              </NameFormItem>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model="setting.igneous" @change="saveSetting">
                <template #prepend><span class="setting-label">igneous</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model="setting.ipb_pass_hash" @change="saveSetting">
                <template #prepend><span class="setting-label">ipb_pass_hash</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model="setting.ipb_member_id" @change="saveSetting">
                <template #prepend><span class="setting-label">ipb_member_id</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model="setting.star" @change="saveSetting">
                <template #prepend><span class="setting-label">star</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model="setting.proxy" @change="saveSetting" :placeholder="$t('m.like') + ' http://127.0.0.1:7890'">
                <template #prepend><span class="setting-label">{{$t('m.proxy')}}</span></template>
                <template #append><el-button @click="testProxy">{{$t('m.test')}}</el-button></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input
                v-model="setting.nhentaiApiKey"
                type="password"
                show-password
                @change="saveSetting"
                :placeholder="$t('m.nhentaiApiKeyInfo')"
              >
                <template #prepend><span class="setting-label">{{$t('m.nhentaiApiKey')}}</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input
                v-model.number="setting.nhentaiSearchResultLimit"
                type="number"
                min="1"
                max="25"
                @change="saveSetting"
                :placeholder="$t('m.nhentaiSearchResultLimitInfo')"
              >
                <template #prepend><span class="setting-label">{{$t('m.nhentaiSearchResultLimit')}}</span></template>
              </el-input>
            </div>
          </el-col>
        </el-row>
      </el-tab-pane>
      <el-tab-pane :label="$t('ai.settings')" name="ai" lazy>
        <ai-settings v-if="activeSettingPanel === 'ai'" />
      </el-tab-pane>
      <el-tab-pane :label="$t('m.internalViewer')" name="internalViewer">
        <el-row :gutter="8">
          <el-col :span="24">
            <div class="setting-line">
              <NameFormItem class="label-input" prependWidth="110px">
                <template #prepend>
                  <span class="setting-label">{{$t('m.viewerType')}}</span>
                </template>
                <el-select placeholder=" " v-model="setting.viewerType" @change="saveSetting">
                  <el-option :label="$t('m.originalViewer')" value="original"></el-option>
                  <el-option label="ComicRead" value="comicread"></el-option>
                </el-select>
              </NameFormItem>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model.number="setting.thumbnailColumn" @change="saveSetting">
                <template #prepend><span class="setting-label">{{$t('m.thumbnailColumn')}}</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model.number="setting.widthLimit" :placeholder="$t('m.widthLimitInfo')" @change="saveSetting">
                <template #prepend><span class="setting-label">{{$t('m.widthLimit')}}</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24" class="setting-switch">
            <el-switch
              v-model="setting.hidePageNumber"
              :active-text="$t('m.hidePageNumber')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="24" class="setting-switch">
            <el-switch
              v-model="setting.keepReadingProgress"
              :active-text="$t('m.keepReadingProgress')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="24" class="setting-switch">
            <el-switch
              v-model="setting.reverseLeftRight"
              :active-text="$t('m.reverseLeftRight')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="24" class="setting-switch">
            <el-switch
              v-model="setting.autoNextManga"
              :active-text="$t('m.autoNextManga')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="24" class="setting-switch">
            <el-switch
              v-model="setting.defaultInsertEmptyPage"
              :active-text="$t('m.defaultInsertEmptyPage')"
              @change="saveSetting"
            />
          </el-col>
        </el-row>
      </el-tab-pane>
      <el-tab-pane :label="$t('m.collectTag')" name="collectTag" lazy>
        <el-row :gutter="8">
          <el-col :span="24" class="setting-line collect-tag">
            <draggable
              v-model="setting.collectTag"
              item-key="id"
              animation="200"
              @change="saveSetting"
            >
              <template #item="{element}">
                <el-tag :color="element.color" effect="dark" closable @close="removeTag(element.id)">
                  {{element.letter}}:{{resolvedTranslation[element.cat]?.[element.tag]?.name || element.tag}}
                </el-tag>
              </template>
            </draggable>
          </el-col>
          <el-col :span="24" class="setting-line collect-tag">
            <el-form :inline="true" :model="formTagAdd" :show-message="false">
              <el-form-item :label="$t('m.tag')">
                <el-select-v2
                  v-model="formTagAdd.tag"
                  filterable clearable :height="340"
                  style="width: 500px"
                  :options="tagListForCollect"
                ></el-select-v2>
              </el-form-item>
              <el-form-item :label="$t('m.tagColor')">
                <el-color-picker v-model="formTagAdd.color" show-alpha :predefine="moderateSoftColors"/>
              </el-form-item>
              <el-form-item>
                <el-button plain @click="addTagToCollect">{{$t('m.addTag')}}</el-button>
              </el-form-item>
            </el-form>
          </el-col>
          <el-col :span="24" class="setting-switch">
            <el-switch
              v-model="setting.showCollectTag"
              :active-text="$t('m.showCollectTag')"
              @change="saveSetting"
            />
          </el-col>
        </el-row>
      </el-tab-pane>
      <el-tab-pane :label="$t('m.advanced')" name="advanced">
        <el-row :gutter="8">
          <el-col :span="24">
            <div class="setting-line">
              <NameFormItem class="label-input" prependWidth="110px">
                <template #prepend><span class="setting-label">{{$t('m.language')}}</span></template>
                <el-select placeholder=" " v-model="setting.language" @change="handleLanguageChange(setting.language)">
                  <el-option :label="$t('m.systemDefault')" value="default"></el-option>
                  <el-option label="zh-CN" value="zh-CN"></el-option>
                  <el-option label="zh-TW" value="zh-TW"></el-option>
                  <el-option label="en-US" value="en-US"></el-option>
                </el-select>
              </NameFormItem>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <NameFormItem class="label-input" prependWidth="110px">
                <template #prepend><span class="setting-label">{{$t('m.directEnter')}}</span></template>
                <el-select placeholder=" " v-model="setting.directEnter" @change="saveSetting">
                  <el-option :label="$t('m.detailPage')" value="detail"></el-option>
                  <el-option :label="$t('m.internalViewer')" value="internalViewer"></el-option>
                  <el-option v-if="runtimeApi.runtime === 'desktop'" :label="$t('m.externalViewer')" value="externalViewer"></el-option>
                </el-select>
              </NameFormItem>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <NameFormItem class="label-input" prependWidth="110px">
                <template #prepend><span class="setting-label">{{$t('m.displayTitle')}}</span></template>
                <el-select :placeholder="$t('m.displayTitleInfo')" v-model="setting.displayTitle" @change="saveSetting">
                  <el-option :label="$t('m.englishTitle')" value="englishTitle"></el-option>
                  <el-option :label="$t('m.japaneseTitle')" value="japaneseTitle"></el-option>
                  <el-option :label="$t('m.filename')" value="filename"></el-option>
                </el-select>
              </NameFormItem>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <NameFormItem class="label-input" prependWidth="110px">
                <template #prepend><span class="setting-label">{{$t('m.defaultScraper')}}</span></template>
                <el-select v-model="setting.defaultScraper" @change="saveSetting">
                  <el-option v-for="searchType in searchTypeList" :key="searchType.value" :label="searchType.label" :value="searchType.value" />
                </el-select>
              </NameFormItem>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model.number="setting.requireGap" :placeholder="$t('m.requireGapInfo')" @change="saveSetting">
                <template #prepend><span class="setting-label">{{$t('m.requestGap')}}</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input
                v-model.number="setting.matchConcurrency"
                :placeholder="$t('m.matchConcurrencyInfo')"
                @change="handleMatchConcurrencyChange"
              >
                <template #prepend><span class="setting-label">{{$t('m.matchConcurrency')}}</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input
                v-model.number="setting.scanConcurrency"
                :placeholder="$t('m.scanConcurrencyInfo')"
                @change="handleScanConcurrencyChange"
              >
                <template #prepend><span class="setting-label">{{$t('m.scanConcurrency')}}</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <NameFormItem class="setting-line" prependWidth="110px">
              <template #prepend>{{$t('m.customOptions')}}</template>
              <template #default>
                <el-input
                  v-model="setting.customOptions" :placeholder="$t('m.customOptionsPlaceholder')" @change="saveSetting"
                  type="textarea" :autosize="{ minRows: 2, maxRows: 4 }"
                ></el-input>
              </template>
            </NameFormItem>
          </el-col>
          <el-col :span="24">
            <div class="setting-line regexp">
              <el-input v-model="setting.trimTitleRegExp" :placeholder="$t('m.trimTitleRegExpInfo')" @change="saveSetting">
                <template #prepend><span class="setting-label">{{$t('m.trimTitleRegExp')}}</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model="setting.searchKeySuffix" :placeholder="$t('m.searchKeySuffixInfo')" @change="saveSetting">
                <template #prepend><span class="setting-label">{{$t('m.searchKeySuffix')}}</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line regexp">
              <el-input v-model="setting.excludeFile" :placeholder="$t('m.excludeFileInfo')" @change="saveSetting">
                <template #prepend><span class="setting-label">{{$t('m.excludeFile')}}</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <div class="setting-line">
              <el-input v-model="setting.folderTreeWidth" :placeholder="$t('m.folderTreeWidthInfo')" @change="saveSetting">
                <template #prepend><span class="setting-label">{{$t('m.folderTreeWidth')}}</span></template>
              </el-input>
            </div>
          </el-col>
          <el-col :span="24">
            <NameFormItem class="setting-line" prependWidth="110px" appendWidth="0">
              <template #prepend>{{$t('m.customCss')}}</template>
              <template #default>
                <el-input
                  v-model="setting.customCss" :placeholder="$t('m.customCssPlaceholder')" @change="saveSetting"
                  type="textarea" :autosize="{ minRows: 2, maxRows: 4 }"
                ></el-input>
              </template>
              <template #append>
                <el-button text :icon="MdRefresh" @click="reloadWindow"></el-button>
              </template>
            </NameFormItem>
          </el-col>
          <el-col :span="4">
            <div class="setting-line">
              <el-popconfirm
                placement="top-start"
                :title="$t('m.rebuildWarning')"
                @confirm="forceGeneBookList"
              >
                <template #reference>
                  <el-button class="function-button" plain>{{$t('m.rebuildLibrary')}}</el-button>
                </template>
              </el-popconfirm>
            </div>
          </el-col>
          <el-col :span="5">
            <div class="setting-line">
              <el-popconfirm
                placement="top-start"
                :title="$t('m.patchWarning')"
                @confirm="patchLocalMetadata"
              >
                <template #reference>
                  <el-button class="function-button" type="primary" plain>{{$t('m.patchLocalMetadata')}}</el-button>
                </template>
              </el-popconfirm>
            </div>
          </el-col>
          <el-col :span="5">
            <div class="setting-line">
              <el-button class="function-button" type="primary" plain @click="exportDatabase">{{$t('m.exportMetadata')}}</el-button>
            </div>
          </el-col>
          <el-col :span="5">
            <div class="setting-line">
              <el-button class="function-button" type="primary" plain @click="importDatabase">{{$t('m.importMetadata')}}</el-button>
            </div>
          </el-col>
          <el-col :span="5">
            <div class="setting-line">
              <el-button class="function-button" type="primary" plain @click="importMetadataFromSqlite">{{$t('m.importMetadataFromSqlite')}}</el-button>
            </div>
          </el-col>
        </el-row>
        <el-row :gutter="8">
          <el-col :span="6" class="setting-switch">
            <el-switch
              v-model="setting.loadOnStart"
              :active-text="$t('m.onStartScan')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="6" class="setting-switch" v-if="runtimeApi.runtime === 'desktop'">
            <el-switch
              v-model="setting.startOnLogin"
              :active-text="$t('m.startOnLogin')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="6" class="setting-switch">
            <el-switch
              v-model="setting.autoCheckUpdates"
              :active-text="$t('m.autoCheckUpdates')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="6" class="setting-switch" v-if="runtimeApi.runtime === 'desktop'">
            <el-switch
              v-model="setting.enabledLANBrowsing"
              :active-text="$t('m.enabledLANBrowsing')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="12" class="setting-switch">
            <el-switch
              v-model="setting.batchTagfailedBook"
              :active-text="$t('m.batchTagfailedBook')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="12" class="setting-switch">
            <el-switch
              v-model="setting.onlyGetMetadataOfSelectedFolder"
              :active-text="$t('m.onlyGetMetadataOfSelectedFolder')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="6" class="setting-switch">
            <el-switch
              v-model="setting.showComment"
              :active-text="$t('m.showComment')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="6" class="setting-switch">
            <el-switch
              v-model="setting.showTranslation"
              :active-text="$t('m.tagTranslate')"
              @change="handleTranslationSettingChange"
            />
          </el-col>
          <el-col :span="6" class="setting-switch">
            <el-switch
              v-model="setting.skipDeleteConfirm"
              :active-text="$t('m.skipDeleteConfirm')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="6" class="setting-switch">
            <el-switch
              v-model="setting.disableRandomTag"
              :active-text="$t('m.disableRandomTag')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="6" class="setting-switch" v-if="runtimeApi.runtime === 'desktop'">
            <el-switch
              v-model="setting.minimizeOnStart"
              :active-text="$t('m.minimizeOnStart')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="6" class="setting-switch" v-if="runtimeApi.runtime === 'desktop'">
            <el-switch
              v-model="setting.minimizeToTray"
              :active-text="$t('m.minimizeToTray')"
              @change="saveSetting"
            />
          </el-col>
          <el-col :span="6" class="setting-switch" v-if="runtimeApi.runtime === 'desktop'">
            <el-switch
              v-model="setting.closeToTray"
              :active-text="$t('m.closeToTray')"
              @change="saveSetting"
            />
          </el-col>
        </el-row>
      </el-tab-pane>
      <el-tab-pane :label="$t('m.runtimeDataCleanup')" name="runtimeData" lazy>
        <runtime-data-cleanup v-if="activeSettingPanel === 'runtimeData'" />
      </el-tab-pane>
      <el-tab-pane :label="$t('m.accelerator')" name="accelerator">
        <el-descriptions
          :column="2" size="small" style="margin-top: 16px;"
          v-for="group in acceleratorInfo" :key="group.group"
          :title="$t(`ac.${group.group}`)"
        >
          <el-descriptions-item v-for="(value, key) in group.accelerators" :key="value" width="22em">
            <template #label><span style="display: inline-block; min-width: 10em;">{{ $t(`ac.${group.group}_${key}`) }}</span></template>
            <el-tag>{{ value }}</el-tag>
          </el-descriptions-item>
        </el-descriptions>
      </el-tab-pane>
      <el-tab-pane :label="$t('m.about')" name="about">
        <el-descriptions :column="1">
          <el-descriptions-item :label="$t('m.appName')+':'">exhentai-manga-manager</el-descriptions-item>
          <el-descriptions-item :label="$t('m.version')+':'">
            <a href="#" @click="openLink('https://github.com/SchneeHertz/exhentai-manga-manager/releases')">{{version}}</a>
          </el-descriptions-item>
          <el-descriptions-item :label="$t('m.appPage')+':'">
            <a href="#" @click="openLink('https://github.com/SchneeHertz/exhentai-manga-manager')">github</a>
          </el-descriptions-item>
          <el-descriptions-item :label="$t('m.help')+':'">
            <a v-if="['zh-CN', 'zh-TW'].includes($i18n.locale)" href="#" @click="openLink('https://github.com/SchneeHertz/exhentai-manga-manager/wiki/中文说明')">github wiki</a>
            <a v-else href="#" @click="openLink('https://github.com/SchneeHertz/exhentai-manga-manager/wiki/English-Instruction')">github wiki</a>
          </el-descriptions-item>
          <el-descriptions-item :label="$t('m.donation')+':'">
            <a v-if="['zh-CN', 'zh-TW'].includes($i18n.locale)" href="#" @click="openLink('https://afdian.com/a/SeldonHorizon')">爱发电</a>
            <a v-else href="#" @click="openLink('https://www.buymeacoffee.com/schneehertz')">buy me a coffee</a>
          </el-descriptions-item>
        </el-descriptions>
        <img src="/icon.png" class="about-logo">
        <el-row>
          <el-col :span="4" :offset="10">
            <div class="setting-line">
              <el-button class="function-button" type="primary" plain @click="autoCheckUpdates(true)">{{$t('m.checkUpdates')}}</el-button>
            </div>
          </el-col>
        </el-row>
      </el-tab-pane>
    </el-tabs>
  </el-dialog>
  <el-dialog v-model="storagePickerVisible" width="34em" append-to-body :title="$t('m.storagePickerTitle')">
    <div class="storage-picker-path">
      <el-button :disabled="!storagePickerParent" @click="openStorageDirectory(storagePickerParent)">{{$t('m.storagePickerParent')}}</el-button>
      <span>{{storagePickerPath}}</span>
    </div>
    <el-scrollbar max-height="360px">
      <div v-for="directory in storagePickerDirectories" :key="directory.path" class="storage-picker-directory">
        <el-button text @click="openStorageDirectory(directory.path)">{{directory.name}}</el-button>
      </div>
    </el-scrollbar>
    <template #footer>
      <el-button @click="storagePickerVisible = false">{{$t('c.cancel')}}</el-button>
      <el-button type="primary" @click="chooseStorageDirectory">{{$t('m.storagePickerChoose')}}</el-button>
    </template>
  </el-dialog>
  <el-dialog v-model="metadataFilePickerVisible" width="34em" append-to-body :title="metadataFilePickerMode === 'restore' ? $t('m.importMetadata') : $t('m.importMetadataFromSqlite')">
    <div class="storage-picker-path">{{setting.metadataPath}}</div>
    <el-select v-model="metadataFileSelection" style="width: 100%" :placeholder="$t('c.selectMetadataSqlite')">
      <el-option v-for="file in metadataFiles" :key="file.path" :label="file.name" :value="file.path" />
    </el-select>
    <template #footer>
      <el-button @click="metadataFilePickerVisible = false">{{$t('c.cancel')}}</el-button>
      <el-button type="primary" :disabled="!metadataFileSelection" @click="confirmMetadataFileImport">{{metadataFilePickerMode === 'restore' ? $t('m.importMetadata') : $t('m.importMetadataFromSqlite')}}</el-button>
    </template>
  </el-dialog>
</template>

<script setup>
import { electronFunction, runtimeApi, runtimeStorage } from '../runtime/index.js'
import { ref, onMounted, h, computed, defineAsyncComponent } from 'vue'
import { useI18n } from 'vue-i18n'
import { ElMessageBox } from 'element-plus'
import MdRefresh from '@vicons/ionicons4/es/MdRefresh.js'

import zhCn from 'element-plus/dist/locale/zh-cn.mjs'
import zhTw  from 'element-plus/dist/locale/zh-tw.mjs'
import en from 'element-plus/dist/locale/en.mjs'

import { version } from '../../package.json'
import { acceleratorInfo } from '../utils.js'
import NameFormItem from './NameFormItem.vue'
const draggable = defineAsyncComponent(() => import('vuedraggable'))
const AiSettings = defineAsyncComponent(() => import('./AiSettings.vue'))
const RuntimeDataCleanup = defineAsyncComponent(() => import('./RuntimeDataCleanup.vue'))

import { storeToRefs } from 'pinia'
import { useAppStore } from '../pinia.js'
const appStore = useAppStore()
const { searchTypeList, setting, bookList, resolvedTranslation, localeFile, tagListRaw } = storeToRefs(appStore)
const { printMessage, runWithTaskMessage } = appStore

const { t, locale } = useI18n()

const dataDirectory = ref('')
const migratingDataDirectory = ref(false)
const selectDataDirectory = async () => {
  const selected = await runtimeApi.selectFolder(t('m.dataDirectory'))
  if (!selected) return
  const confirmed = await ElMessageBox.confirm(t('m.migrateDataDirectoryConfirm'), t('m.migrateDataDirectory'), {
    confirmButtonText: t('m.migrateDataDirectory'), cancelButtonText: t('c.cancel'), type: 'warning'
  }).then(() => true, () => false)
  if (!confirmed) return
  migratingDataDirectory.value = true
  try {
    await saveSettingNow()
    await runtimeApi.migrateDataDirectory(selected)
  } catch (error) {
    migratingDataDirectory.value = false
    printMessage('error', error.message)
  }
}

const storagePickerVisible = ref(false)
const storagePickerTarget = ref('')
const storagePickerPath = ref('/')
const storagePickerParent = ref(null)
const storagePickerDirectories = ref([])
const metadataFilePickerVisible = ref(false)
const metadataFiles = ref([])
const metadataFileSelection = ref('')
const metadataFilePickerMode = ref('match')
const storageInitialHint = computed(() => {
  const paths = ['library', 'metadataPath', 'defaultQuarantineRoot'].map(key => setting.value[key]).filter(Boolean)
  return paths.length === 3 && new Set(paths).size === 1
})

const emit = defineEmits([
  'loadBookList',
  'loadCollectionList',
])

onMounted(() => {
  if (runtimeApi.runtime === 'desktop') void runtimeApi.getDataDirectory().then(value => { dataDirectory.value = value.dataDir })
  runtimeApi.loadSetting()
    .then(async (res) => {
      setting.value = res

      // set default value
      if (res.autoCheckUpdates === undefined) setting.value.autoCheckUpdates = runtimeApi.runtime === 'desktop'
      if (res.trimTitleRegExp === undefined) setting.value.trimTitleRegExp = '^\\d+[-]?\\s*|\\s*(\\[[^\\]]*\\]|\\([^\\)]*\\)|【[^】]*】|（[^）]*）)\\s*'
      if (res.defaultScraper === undefined) setting.value.defaultScraper = 'exhentai'
      if (res.defaultInsertEmptyPage === undefined) setting.value.defaultInsertEmptyPage = true
      if (res.viewerType === undefined) setting.value.viewerType = 'original'
      if (res.nhentaiApiKey === undefined) setting.value.nhentaiApiKey = ''
      setting.value.nhentaiSearchResultLimit = normalizeNhentaiSearchResultLimit(res.nhentaiSearchResultLimit)
      setting.value.matchConcurrency = normalizeMatchConcurrency(res.matchConcurrency)
      setting.value.scanConcurrency = normalizeScanConcurrency(res.scanConcurrency)
      saveSetting()

      // default action
      if (res.theme) changeTheme(res.theme)
      await handleLanguageSet(res.language)
      if (res.showTranslation) loadTranslationFromEhTagTranslation()
      if (runtimeApi.runtime === 'desktop' && res.autoCheckUpdates) autoCheckUpdates(false)
      if (runtimeApi.runtime === 'desktop' && res.enabledLANBrowsing) runtimeApi.enableLanBrowsing()
      if (res.customCss) electronFunction['insert-css'](res.customCss)
    })
})

const openStorageDirectory = async requestedPath => {
  const result = await runtimeApi.storage.listDirectories(requestedPath)
  storagePickerPath.value = result.path
  storagePickerParent.value = result.parent
  storagePickerDirectories.value = result.directories
}

const openStoragePicker = target => {
  storagePickerTarget.value = target
  storagePickerPath.value = setting.value[target] || '/'
  storagePickerVisible.value = true
  void openStorageDirectory(storagePickerPath.value).catch(error => printMessage('error', error.message))
}

const chooseStorageDirectory = () => {
  setting.value[storagePickerTarget.value] = storagePickerPath.value
  storagePickerVisible.value = false
  void saveSettingNow()
}

const selectLibraryPath = () => {
  if (runtimeApi.runtime === 'web') return openStoragePicker('library')
  runtimeApi.selectFolder(t('m.library'))
  .then(res => {
    if (res) {
      setting.value.library = res
      saveSetting()
    }
  })
}

const selectMetadataPath = () => {
  if (runtimeApi.runtime === 'web') return openStoragePicker('metadataPath')
  runtimeApi.selectFolder(t('m.metadataPath'))
  .then(res => {
    setting.value.metadataPath = res
    saveSetting()
  })
}

const selectQuarantineRoot = () => {
  if (runtimeApi.runtime === 'web') return openStoragePicker('defaultQuarantineRoot')
  runtimeApi.selectFolder(t('m.quarantineRoot'))
  .then(res => {
    if (res) {
      setting.value.defaultQuarantineRoot = res
      saveSetting()
    }
  })
}

const selectImageExplorerPath = () => {
  runtimeApi.selectFile(t('m.imageViewer'))
  .then(res => {
    if (res) {
      setting.value.imageExplorer = `"${res}"`
      saveSetting()
    }
  })
}

const resetImageExplorer = async () => {
  setting.value.imageExplorer = await runtimeApi.getDefaultMangaReader()
  saveSetting()
}

const loadTranslationFromEhTagTranslation = async () => {
  const resultObject = {}
  const translationCache = JSON.parse(runtimeStorage.get('translationCache') || "{}")
  resolvedTranslation.value = translationCache
  runtimeApi.library.operation('update-tag-translation', [translationCache])
  const translationRequest = runtimeApi.runtime === 'web'
    ? runtimeApi.library.operation('load-tag-translation')
    : fetch('https://github.com/EhTagTranslation/Database/releases/latest/download/db.text.json').then(res => res.json())
  await translationRequest
  .then(res => {
    const database = Array.isArray(res) ? res : (res.data || [])

    database.forEach(namespaceObj => {
      const namespace = namespaceObj.namespace
      resultObject[namespace] = {}
      if (namespaceObj.frontMatters) {
        resultObject[namespace]._name = namespaceObj.frontMatters.name
      }
      _.forIn(namespaceObj.data, (value, key) => {
        resultObject[namespace][key] = _.pick(value, ['name', 'intro'])
      })
    })

    resolvedTranslation.value = resultObject
    runtimeApi.library.operation('update-tag-translation', [resultObject])
    runtimeStorage.set('translationCache', JSON.stringify(resultObject))
  })
  .catch((error) => {
    console.log(error)
    printMessage('warning', t('c.useTranslationCache'))
  })
}

const handleTranslationSettingChange = (val) => {
  if (val) {
    loadTranslationFromEhTagTranslation()
  } else {
    resolvedTranslation.value =  {}
  }
  saveSetting()
}

const testProxy = async () => {
  await runtimeApi.library.saveSetting(_.cloneDeep(setting.value))
  .then(() => runtimeApi.library.operation('get-ex-webpage', [{ url: 'https://e-hentai.org/' }]))
  .then((result) => {
    printMessage(result ? 'success' : 'error', t(result ? 'c.proxyWorking' : 'c.proxyNotWorking'))
  })
  .catch(() => {
    printMessage('error', t('c.proxyNotWorking'))
  })
}

const autoCheckUpdates = async (forceShowDialog) => {
  await fetch('https://api.github.com/repos/SchneeHertz/exhentai-manga-manager/releases/latest', {
    headers: {
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    }
  })
  .then(res => res.json())
  .then(res => {
    const { tag_name, html_url, body } = res
    const skipVersion = runtimeStorage.get('skipVersion')
    if (tag_name && tag_name !== 'v' + version && tag_name !== skipVersion) {
      ElMessageBox.confirm(
        h('pre', { innerHTML: body, style: 'font-family: Avenir, Helvetica, Arial, sans-serif; text-wrap: balance;' }),
        t('c.newVersion') + tag_name,
        {
          distinguishCancelAndClose: true,
          confirmButtonText: t('c.downloadUpdate'),
          cancelButtonText: t('c.skipVersion')
        }
      )
      .then(() => {
        runtimeApi.openUrl(html_url)
      })
      .catch((action) => {
        if (action === 'cancel') {
            runtimeStorage.set('skipVersion', tag_name)
        }
      })
    } else if (forceShowDialog) {
      ElMessageBox.confirm(
        t('c.notNewVersion'),
        {
          type: 'info',
          showCancelButton: false
        }
      )
    }
  })
}

const handleThemeChange = (val) => {
  changeTheme(val)
  saveSetting()
}

const changeTheme = (classValue) => {
  document.documentElement.setAttribute('class', classValue)
}

const handleLanguageChange = async (languageCode) => {
  await handleLanguageSet(languageCode)
  saveSetting()
}

const handleLanguageSet = async (languageCode) => {
  if (!languageCode || (languageCode === 'default')) {
    languageCode = await runtimeApi.getLocale()
  }
  switch (languageCode) {
    case 'zh-CN':
      localeFile.value = zhCn
      locale.value = 'zh-CN'
      break
    case 'zh-TW':
      localeFile.value = zhTw
      locale.value = 'zh-TW'
      break
    case 'en-US':
    default:
      localeFile.value = en
      locale.value = 'en-US'
      break
  }
}

const saveSettingNow = () => runtimeApi.library.saveSetting(_.cloneDeep(setting.value))

const saveSetting = _.debounce(() => {
  setting.value.matchConcurrency = normalizeMatchConcurrency(setting.value.matchConcurrency)
  setting.value.scanConcurrency = normalizeScanConcurrency(setting.value.scanConcurrency)
  setting.value.nhentaiSearchResultLimit = normalizeNhentaiSearchResultLimit(setting.value.nhentaiSearchResultLimit)
  void saveSettingNow()
}, 500)

const normalizeConcurrency = (value) => {
  const number = Number.parseInt(value, 10)
  return Number.isFinite(number) && number >= 1 ? number : 1
}

const normalizeMatchConcurrency = normalizeConcurrency
const normalizeScanConcurrency = normalizeConcurrency
const normalizeNhentaiSearchResultLimit = (value) => {
  const number = Number.parseInt(value, 10)
  return Number.isFinite(number) ? Math.min(25, Math.max(1, number)) : 5
}

const handleMatchConcurrencyChange = () => {
  setting.value.matchConcurrency = normalizeMatchConcurrency(setting.value.matchConcurrency)
  saveSetting()
}

const handleScanConcurrencyChange = () => {
  setting.value.scanConcurrency = normalizeScanConcurrency(setting.value.scanConcurrency)
  saveSetting()
}

const openLink = (link) => {
  runtimeApi.openUrl(link)
}

const forceGeneBookList = async () => {
  dialogVisibleSetting.value = false
  runtimeStorage.set('viewerReadingProgress', JSON.stringify([]))
  bookList.value = await runWithTaskMessage({
    message: t('c.rebuildingLibrary'),
    task: async () => await runtimeApi.library.operation('force-gene-book-list')
  })
  emit('loadCollectionList')
}
const patchLocalMetadata = async () => {
  await runWithTaskMessage({
    message: t('c.patchingLocalMetadata'),
    task: async () => await runtimeApi.library.operation('patch-local-metadata')
  })
  emit('loadBookList')
}


const exportDatabase = async () => {
  if (runtimeApi.runtime === 'web') {
    const result = await runtimeApi.exportDatabase()
    if (result) printMessage('success', `${t('c.exportMessage')} (${result.name})`)
    return
  }
  const folder = await runtimeApi.selectFolder(t('c.exportFolder'))
  const result = await runtimeApi.exportDatabase(folder)
  if (result) printMessage('success', t('c.exportMessage'))
}

const importDatabase = async () => {
  if (runtimeApi.runtime === 'web') {
    await openMetadataFilePicker('restore')
    return
  }
  const collectionListPath = await runtimeApi.selectFile(t('c.selectCollectionList'), [{name: 'JSON', extensions: ['json']}])
  const metadataSqlitePath = await runtimeApi.selectFile(t('c.selectMetadataSqlite'), [{name: 'SQLite', extensions: ['sqlite']}])
  await runtimeApi.importDatabase({collectionListPath, metadataSqlitePath})
}

const runSqliteImport = async sqlitePath => {
  if (!sqlitePath) {
    printMessage('info', t('c.canceled'))
    return
  }
  const res = await runWithTaskMessage({
    message: t('c.importingSqlite'),
    task: async () => await runtimeApi.importSqlite(_.cloneDeep(bookList.value), sqlitePath)
  })
  if (res === null) return
  if (res.status === 'completed' || res.status === 'cancelled') {
    bookList.value = res.bookList
    const message = res.status === 'cancelled' ? t('c.canceled') : t('c.importMessage')
    printMessage(res.status === 'cancelled' ? 'info' : 'success', `${message}${Number.isInteger(res.matchedCount) ? ` (${res.matchedCount}/${res.completedCount}/${res.total})` : ''}`)
  } else {
    printMessage('error', res.error || t('c.canceled'))
  }
}

const openMetadataFilePicker = async mode => {
  const result = await runtimeApi.storage.listMetadataFiles()
  metadataFilePickerMode.value = mode || 'match'
  metadataFiles.value = result.files
  metadataFileSelection.value = result.files[0]?.path || ''
  metadataFilePickerVisible.value = true
}

const confirmMetadataFileImport = async () => {
  const sqlitePath = metadataFileSelection.value
  metadataFilePickerVisible.value = false
  if (metadataFilePickerMode.value === 'restore') {
    await runWithTaskMessage({
      message: t('m.importMetadata'),
      task: async () => await runtimeApi.importDatabase(sqlitePath)
    })
    emit('loadBookList')
    return
  }
  await runSqliteImport(sqlitePath)
}

const importMetadataFromSqlite = async () => {
  if (runtimeApi.runtime === 'web') {
    await openMetadataFilePicker('match')
    return
  }
  const sqlitePath = await runtimeApi.selectFile(t('m.importMetadataFromSqlite'), [{name: 'SQLite', extensions: ['sqlite']}])
  await runSqliteImport(sqlitePath)
}

const formTagAdd = ref({
  tag: null,
  color: '#42A5F5'
})

const tagListForCollect = computed(() => {
  if (setting.value.showTranslation) {
    return tagListRaw.value.map(({letter, cat, tag, id}) => {
      const labelHeader = resolvedTranslation.value[cat]?._name || cat
      const labelTail = resolvedTranslation.value[cat]?.[tag]?.name || tag
      return {
        label: `${labelHeader}:${labelTail} || ${letter}:"${tag}"$`,
        value: id
      }
    })
  } else {
    return tagListRaw.value.map(({letter, cat, tag, id}) => {
      return {
        label: `${cat}:${tag} || ${letter}:"${tag}"$`,
        value: id
      }
    })
  }
})

const moderateSoftColors = [
  '#FF6F61', // 略微柔和但鲜艳的珊瑚红
  '#F48FB1', // 鲜明的粉红色
  '#42A5F5', // 鲜艳的蓝色
  '#66BB6A', // 鲜艳的绿色
  '#FFCA28', // 亮黄色
  '#AB47BC', // 鲜亮的紫色
  '#26A69A', // 热带青色
  '#FFA726', // 鲜亮的橙色
  '#8D6E63', // 保存自然的棕色
  '#78909C'  // 鲜明的灰蓝色
]

const addTagToCollect = () => {
  const tag = tagListRaw.value.find(tag => tag.id === formTagAdd.value.tag)
  if (!setting.value.collectTag) setting.value.collectTag = []
  setting.value.collectTag.push({
    id: tag.id,
    letter: tag.letter,
    cat: tag.cat,
    tag: tag.tag,
    color: formTagAdd.value.color
  })
  setting.value.collectTag = _.uniqBy(setting.value.collectTag, 'id')
  formTagAdd.value.tag = null
  saveSetting()
}

const removeTag = (id) => {
  setting.value.collectTag = setting.value.collectTag.filter(tag => tag.id !== id)
  saveSetting()
}

const reloadWindow = () => {
  window.location.reload()
}

const dialogVisibleSetting = ref(false)
const activeSettingPanel = ref('general')

defineExpose({
  dialogVisibleSetting,
  activeSettingPanel,
  saveSetting
})

</script>

<style lang="stylus">
.setting-title
  margin:0
  text-align: center
.storage-picker-path
  display: flex
  align-items: center
  gap: 8px
  margin-bottom: 12px
  span
    overflow-wrap: anywhere
.storage-picker-directory
  padding: 2px 0
.setting-line
  margin: 6px 0
  .el-input-group__prepend
    width: 110px
.setting-line.regexp
  .el-input__inner
    font-family: 'Consolas', 'Monaco', 'Courier New', monospace
.setting-line.collect-tag
  .el-form-item
    margin-bottom: 0
  .el-tag
    margin-right: 8px
    margin-bottom: 8px
    border-width: 0
.setting-switch
  text-align: left
  margin-top: 6px
.label-input>.el-input__wrapper
  display: none
.label-input
  .el-input-group__append
    width: calc(100% - 140px)
    padding: 0
    background-color: transparent
    border-left: solid 1px var(--el-border-color)
    .el-select
      width: 100%
  .el-input-number
    width: 100%
    .el-input__wrapper
      border-top-left-radius: 0
      border-bottom-left-radius: 0
.about-logo
  width: 160px
  position: absolute
  right: 40px
  top: 10px

.setting-tabs
  .el-tabs__content
    max-height: 70vh
    overflow-y: auto
    padding-right: 10px
</style>
