const path = require('path')
const { parseTags } = require('./utils.js')
const { ordinalCoverage, listCoverage, coverageRelation } = require('./part_coverage.js')

const DEDUPE_RULES_VERSION = 5
// Report classification can change without invalidating per-book AI semantics.
const DEDUPE_REPORT_RULES_VERSION = 12
const normalizeTitle = value => String(value || '').replace(/(?:[❤♥]\uFE0F?){2,}/gu, run => '♥'.repeat([...run].filter(character => character !== '\uFE0F').length))
  .normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}+!♥]/gu, '')
const publicationNameKey = name => {
  const key = normalizeTitle(name)
  return ({ コミックメガストア: 'comicmegastore', ダスコミ: 'dascomi', 異世快楽天: 'isekairakuten',
    weekly快楽天: 'weeklykairakuten', angel倶楽部: 'angelclub', サイベリアplus: 'cyberiaplus',
    二次元ドリームマガジン: '2dcomicmagazine', 別冊コミックアンリアル: 'bessatsucomicunreal',
    快楽天: 'comickairakuten', comic快楽天: 'comickairakuten' })[key] || key
}
const isPublicationName = name => /^(?:comic\b|コミック|雑誌|magazine\b|dascomi\b|ダスコミ|異世快楽天|isekai\s*rakuten|weekly\s*(?:kairakuten|快楽天)|angel\s*(?:club|倶楽部)|サイベリア\s*plus|cyberia\s*plus|bugbug|二次元ドリームマガジン|2d\s*comic\s*magazine|別冊コミック(?:アンリアル)?|bessatsu\s*comic\s*unreal|快楽天)/i.test(name.trim())
const collectionMarker = /\s*(?:総集[編篇]|总集编|soushuuhen|合本版|合集|complete\s+edition|collection|incomplete|\(全\))(?:\s*1\s*\+|\s*\+)?\s*$/i
const expandNeutralCoverage = values => {
  const numbers = []
  for (const value of values) {
    const range = value.match(/^(\d+(?:\.\d+)?)\s*[-~～–—]\s*(\d+(?:\.\d+)?)$/)
    if (!range) { numbers.push(Number(value)); continue }
    const start = Number(range[1]), end = Number(range[2])
    if (Number.isInteger(start) && Number.isInteger(end) && end >= start && end - start <= 100) {
      for (let item = start; item <= end; item++) numbers.push(item)
    } else numbers.push(start, end)
  }
  const distinct = [...new Set(numbers)].sort((a, b) => a - b)
  return distinct.length > 1 && distinct.every(Number.isFinite) ? { kind: 'list', values: distinct } : null
}
const parseNeutralPart = body => {
  const sequence = body.match(/(?:^|\s|(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}!]))(\d+(?:\.\d+)?(?:\s*[-~～–—]\s*\d+(?:\.\d+)?|\s*\+\s*\d+(?:\.\d+)?)+(?:\s*(?:総集[編篇]|总集编|合集|collection))?)(?=\s|$)/iu)
  if (sequence) {
    if (/^\d{4}\s*[-/.]\s*\d{1,2}$/.test(sequence[1].trim())) return null
    const raw = sequence[1], values = raw.replace(/\s*(?:総集[編篇]|总集编|合集|collection)\s*$/i, '').split(/\s*\+\s*/)
    const coverage = expandNeutralCoverage(values)
    if (coverage) return { coverage, start: sequence.index + sequence[0].indexOf(raw), end: sequence.index + sequence[0].indexOf(raw) + raw.length }
  }
  const attached = body.match(/(?<![\d.])(\d{1,3}(?:\.\d+)?)(?=\s*(?:[~～〜]|\s-\s)\s*[\p{L}])/u)
  if (attached && attached.index > 0 && /\p{L}/u.test(body.slice(0, attached.index)) && Number(attached[1]) < 200) {
    return { coverage: { kind: 'single', value: Number(attached[1]) }, start: attached.index, end: attached.index + attached[1].length }
  }
  const suffix = body.match(/(?:^|\s|(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}!]))(?:その\s*)?(\d{1,3}(?:\.\d+)?)(?:\s*(?:総集[編篇]|总集编|合集|collection))?\s*$/iu)
  if (suffix && Number(suffix[1]) >= 1 && Number(suffix[1]) < 200) return { coverage: { kind: 'single', value: Number(suffix[1]) },
    start: suffix.index + suffix[0].indexOf(suffix[1]), end: suffix.index + suffix[0].indexOf(suffix[1]) + suffix[1].length }
  const roman = body.match(/(?:^|\s)(III|II|IV|VI|V)\s*$/)
  if (roman) return { coverage: { kind: 'single', value: { II: 2, III: 3, IV: 4, V: 5, VI: 6 }[roman[1]] },
    start: roman.index + roman[0].indexOf(roman[1]), end: roman.index + roman[0].length }
  return null
}
const familyTitleOf = (body, part) => {
  let family = part ? body.slice(0, part.start).trim().replace(/[~～〜–—\-:：]+$/, '').replace(/その\s*$/, '').trim() : body.trim()
  if (!family) family = body.slice(0, part?.end).replace(/[\d.\s+\-~～–—]+$/, '').trim() || body.trim()
  while (collectionMarker.test(family)) family = family.replace(collectionMarker, '').trim()
  return family
}
const parsePublication = (text, kind) => {
  const yearlyIssue = text.trim().match(/^(.*?)\s+((?:19|20)\d{2})\s+(?:No\.?|#)\s*(\d+)\s*$/i)
  if (yearlyIssue && isPublicationName(yearlyIssue[1])) return { kind, name: yearlyIssue[1].trim(), nameKey: publicationNameKey(yearlyIssue[1]),
    issue: `${yearlyIssue[2]}-${Number(yearlyIssue[3])}`, date: null, rawText: text.trim() }
  const match = text.trim().match(/^(.*?)\s*(?:(?:\bvol(?:ume)?|\bno|\bissue)\.?\s*(\d+(?:\s*[-~～–—]\s*\d+)?)|第?\s*(\d+)\s*号|((?:19|20)\d{2})\s*[-/.年]\s*(\d{1,2})(?:\s*月(?:号)?)?|\s+(\d+(?:\s*[-~～–—]\s*\d+)?)|#\s*(\d+(?:\s*[-~～–—]\s*\d+)?))\s*$/i)
  if (!match || !isPublicationName(match[1])) return null
  const issueText = match[2] || match[3] || match[6] || match[7]
  const issue = issueText ? issueText.split(/\s*[-~～–—]\s*/).map(Number).join('-') : null
  const date = match[4] ? `${match[4]}-${String(Number(match[5])).padStart(2, '0')}` : null
  return { kind, name: match[1].trim(), nameKey: publicationNameKey(match[1]), issue, date, rawText: text.trim() }
}

const chineseOrdinal = /第\s*([一二三四五六七八九]?十[一二三四五六七八九]?|[零〇一二三四五六七八九])\s*(?=[話话章巻卷])/u
const parseTitleParts = (value, origin = 'title', reviewOrdinals = false) => {
  const original = String(value || '').normalize('NFKC')
  let text = original.replace(/^\d{4,}[-_\s]+/, '').trim()
  text = text.replace(/^\((?:C\d+|COMITIA[^)]*|[^)]*(?:同人|コミケ|Comic Market)[^)]*)\)\s*/i, '')
  const namedParts = []
  const namedLabels = { 前編: ['zenkou', 'first'], 前篇: ['zenkou', 'first'], zenpen: ['zenkou', 'first'],
    中編: ['zenkou', 'middle'], 中篇: ['zenkou', 'middle'], chuuhen: ['zenkou', 'middle'],
    後編: ['zenkou', 'last'], 後篇: ['zenkou', 'last'], kouhen: ['zenkou', 'last'],
    上巻: ['jouge', 'first'], 上卷: ['jouge', 'first'], joukan: ['jouge', 'first'],
    中巻: ['jouge', 'middle'], 中卷: ['jouge', 'middle'], chuukan: ['jouge', 'middle'],
    下巻: ['jouge', 'last'], 下卷: ['jouge', 'last'], gekan: ['jouge', 'last'] }
  const namedPattern = '前[編篇]|中[編篇]|後[編篇]|Zen\\s?Pen|Chuuhen|Kouhen|上[巻卷]|中[巻卷]|下[巻卷]|Joukan|Chuukan|Gekan'
  const recordNamedPart = (_raw, label) => {
    const [axis, slot] = namedLabels[label.toLowerCase().replace(/\s/g, '')]
    namedParts.push({ axis, slot })
    return ' '
  }
  text = text.replace(new RegExp('\\[\\s*(' + namedPattern + ')\\s*\\]', 'ig'), recordNamedPart).trim()
  const creator = text.match(/^\[([^\]]+)\]/)?.[1] || ''
  text = text.replace(/^\[[^\]]*\]\s*/, '').replace(/\[[^\]]*\]/g, '')
    .replace(new RegExp('(?:^|\\s|(?<=[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}]))(' + namedPattern + ')\\s*$', 'iu'), recordNamedPart).trim()
  const publication = parsePublication(text, 'whole-issue')
  if (publication) return { origin, original, body: text, familyTitle: null, partCoverage: null, namedPart: null, creator, chapter: null, volume: null,
    chapterCoverage: null, volumeCoverage: null, publications: [publication],
    key: `publication:${publication.nameKey}:${publication.issue || publication.date}` }

  const publications = [], qualifiers = [], parentheticalParts = []
  // Only top-level work text supplies a chapter/volume. Parentheses remain
  // opaque unless their entire contents identify a publication and period.
  let topLevel = '', depth = 0, parenthetical = ''
  for (const character of text) {
    if (character === '(') { if (depth++ > 0) parenthetical += character }
    else if (character === ')' && depth) {
      if (--depth) parenthetical += character
      else {
        const publishedIn = parsePublication(parenthetical, 'embedded')
        if (publishedIn) publications.push(publishedIn)
        else if (/^\d{1,3}(?:\.\d+)?(?:\s*[-~～–—+]\s*\d{1,3}(?:\.\d+)?)*$/.test(parenthetical.trim())) {
          const neutral = parseNeutralPart(parenthetical.trim())
          if (neutral) parentheticalParts.push(neutral.coverage)
          else qualifiers.push(parenthetical)
        }
        else if (parenthetical.trim() === '全') topLevel += ' (全)'
        else qualifiers.push(parenthetical)
        parenthetical = ''; topLevel += ' '
      }
    } else if (depth) parenthetical += character
    else topLevel += character
  }
  if (depth) qualifiers.push(parenthetical)
  if (reviewOrdinals) {
    topLevel = topLevel.replaceAll(new RegExp(chineseOrdinal, 'gu'), (_text, number) => {
      const digits = '〇一二三四五六七八九'
      const [tens, ones] = number.split('十')
      const value = ones === undefined ? digits.indexOf(tens.replace('零', '〇'))
        : (tens ? digits.indexOf(tens) : 1) * 10 + (ones ? digits.indexOf(ones) : 0)
      return '第' + value
    })
  }
  const localNamedParts = namedParts.length ? namedParts : topLevel.split(/[|｜]/).flatMap(title => {
    const hearts = title.trim().match(/(?:[❤♥]\uFE0F?){2,}$/u)?.[0]
    return hearts ? [{ axis: 'heart-count', slot: String([...hearts].filter(character => character !== '\uFE0F').length) }] : []
  })
  const ordinals = [], lists = []
  const number = '(\\d+(?:\\.\\d+)?)(?:\\s*[-~～–—]\\s*(\\d+(?:\\.\\d+)?))?'
  const list = '(\\d+(?:\\.\\d+)?(?:\\s*\\+\\s*\\d+(?:\\.\\d+)?)+)'
  const english = new RegExp('(?<![a-z])(?:ch(?:apter)?|ep(?:isode)?|vol(?:ume)?)\\.?\\s*' + number + '(?!\\d)', 'ig')
  const japanese = new RegExp('第?\\s*' + number + '\\s*(話目|話|话|章|巻|卷)', 'g')
  const record = (kind, start, end) => ordinals.push({ kind, start: Number(start), end: end ? Number(end) : null })
  const recordList = (kind, values) => {
    const coverage = listCoverage(values.split(/\s*\+\s*/))
    if (coverage) lists.push({ kind, coverage })
  }
  let body = topLevel.replace(new RegExp('(?<![a-z])(?:ch(?:apter)?|ep(?:isode)?|vol(?:ume)?)\\.?\\s*' + list + '(?![\\d.])', 'ig'),
    (raw, values) => { recordList(/^vol/i.test(raw) ? 'volume' : 'chapter', values); return ' ' })
  body = body.replace(new RegExp('(?<![\\d.])' + list + '\\s*(話|话|章|巻|卷)', 'g'),
    (_raw, values, unit) => { recordList(/[巻卷]/.test(unit) ? 'volume' : 'chapter', values); return ' ' })
  body = body.replace(new RegExp('(?:^|\\s)#\\s*' + list + '(?![\\d.])', 'g'),
    (_raw, values) => { recordList('chapter', values); return ' ' })
  body = body.replace(english, (raw, start, end) => { record(/^vol/i.test(raw) ? 'volume' : 'chapter', start, end); return ' ' })
  body = body.replace(japanese, (_raw, start, end, unit) => { record(/[巻卷]/.test(unit) ? 'volume' : 'chapter', start, end); return ' ' })
  body = body.replace(new RegExp('(?:^|\\s)#\\s*' + number + '(?![\\d.])', 'g'),
    (_raw, start, end) => { record('chapter', start, end); return ' ' })
  body = body.replace(/(?<![\d.])(\d+(?:\.\d+)?)\s*[-]?\s*sha-?me\b/ig,
    (_raw, start) => { record('chapter', start, null); return ' ' })
  const unique = [...new Map(ordinals.map(item => [`${item.kind}:${item.start}:${item.end}`, item])).values()]
  const values = kind => unique.filter(item => item.kind === kind).map(({ start, end }) => ({ start, end }))
  const chapters = values('chapter'), volumes = values('volume')
  const coverageFor = kind => {
    const found = [...lists.filter(item => item.kind === kind).map(item => item.coverage),
      ...values(kind).map(ordinalCoverage)]
    return found.length && found.every(item => coverageRelation(item, found[0]) === 'equal') ? found[0] : null
  }
  const chapterCoverage = coverageFor('chapter'), volumeCoverage = coverageFor('volume')
  const neutralPart = chapterCoverage || volumeCoverage || chapters.length || volumes.length ? null : parseNeutralPart(body)
  const neutralCoverages = [...(neutralPart ? [neutralPart.coverage] : []), ...parentheticalParts]
  const neutralConflict = neutralCoverages.some(item => coverageRelation(item, neutralCoverages[0]) !== 'equal')
  const namedConflict = localNamedParts.some(left => localNamedParts.some(right => left.axis === right.axis && left.slot !== right.slot))
  const namedPart = namedConflict ? null : localNamedParts[0] || null
  const familyTitle = familyTitleOf(body, neutralPart)
  const listKeys = lists.map(item => `${item.kind}:list:${item.coverage.values.join('+')}`)
  const key = `${normalizeTitle(body + qualifiers.map(text => `(${text})`).join(''))}|${[
    ...unique.map(item => `${item.kind}:${item.start}${item.end === null ? '' : '-' + item.end}`), ...listKeys,
    ...parentheticalParts.map(item => `part:${JSON.stringify(item)}`),
    ...namedParts.map(item => `named:${item.axis}:${item.slot}`)
  ].sort().join('|') || 'unmarked'}`
  return { origin, original, body: body.trim(), familyTitle, partCoverage: neutralConflict ? null : neutralCoverages[0] || null, namedPart, creator, publications, qualifiers,
    chapter: lists.some(item => item.kind === 'chapter') ? null : chapters.length === 1 ? chapters[0] : null,
    volume: lists.some(item => item.kind === 'volume') ? null : volumes.length === 1 ? volumes[0] : null,
    chapterCoverage, volumeCoverage,
    ordinalConflict: Boolean(namedConflict || neutralConflict || ((lists.some(item => item.kind === 'chapter') || chapters.length) && !chapterCoverage) ||
      ((lists.some(item => item.kind === 'volume') || volumes.length) && !volumeCoverage)), key }
}

const parseBookSemantics = (wrapped, reviewOrdinals = false) => {
  const tags = parseTags(wrapped.effective.tags)
  const filename = path.basename(wrapped.raw.filepath).replace(/\.(zip|cbz|rar|cbr|7z|cb7)$/i, '')
  const parts = [[wrapped.effective.title_jpn, 'title_jpn'], [wrapped.effective.title, 'title'], [filename, 'filename']]
    .filter(([title, origin]) => title && !(origin === 'filename' && /^\d+(?:\.\d+)?$/.test(String(title).trim())))
    .map(([title, origin]) => parseTitleParts(title, origin, reviewOrdinals))
  const aggregate = field => {
    const items = [...new Map(parts.filter(part => part[field]).map(part => [JSON.stringify(part[field]), part[field]])).values()]
    return { value: items.length === 1 ? items[0] : null, conflict: items.length > 1 }
  }
  const chapter = aggregate('chapter'), volume = aggregate('volume')
  const aggregateCoverage = field => {
    const items = parts.map(part => part[field]).filter(Boolean)
    return { value: items.length && items.every(item => coverageRelation(item, items[0]) === 'equal') ? items[0] : null,
      conflict: items.length > 1 && !items.every(item => coverageRelation(item, items[0]) === 'equal') }
  }
  const chapterCoverage = aggregateCoverage('chapterCoverage'), volumeCoverage = aggregateCoverage('volumeCoverage'), partCoverage = aggregateCoverage('partCoverage')
  const translatedParts = parts.flatMap(part => part.original.split(/[|｜]/).map(title => parseTitleParts(title, 'title', reviewOrdinals)))
  const familyTitles = [...new Set(translatedParts.map(part => normalizeTitle(part.familyTitle)).filter(Boolean))]
  const namedParts = [...parts, ...translatedParts].map(part => part.namedPart).filter(Boolean)
  const namedConflict = namedParts.some(left => namedParts.some(right => left.axis === right.axis && left.slot !== right.slot))
  const publications = [...new Map(parts.flatMap(part => part.publications).map(item => [`${item.kind}:${item.nameKey}:${item.issue || item.date}`, item])).values()]
  const text = [filename, wrapped.effective.title, wrapped.effective.title_jpn, ...(tags.misc || [])].join(' ')
  const creator = parts.find(part => part.creator)?.creator
  const artists = tags.artist?.length ? tags.artist : creator ? [creator] : tags.group || []
  const languages = tags.language?.length ? tags.language : /汉化|漢化|chinese|中国語|中国翻訳/i.test(text) ? ['chinese'] : /english|英訳/i.test(text) ? ['english'] : []
  return { version: DEDUPE_RULES_VERSION, titles: [...new Set(parts.map(part => part.key).filter(key => !key.startsWith('|')))],
    familyTitle: parts.find(part => part.familyTitle)?.familyTitle || null, familyTitles,
    artists, languages, chapter: chapterCoverage.value?.kind === 'list' ? null : chapter.value,
    volume: volumeCoverage.value?.kind === 'list' ? null : volume.value,
    chapterCoverage: chapterCoverage.value, volumeCoverage: volumeCoverage.value, partCoverage: partCoverage.value,
    namedPart: namedConflict ? null : namedParts[0] || null, publications,
    ordinalConflict: chapter.conflict || volume.conflict || chapterCoverage.conflict || volumeCoverage.conflict || partCoverage.conflict ||
      namedConflict || parts.some(part => part.ordinalConflict), titleParts: parts,
    versions: [/\bdigital\b|DL版|電子版/i.test(text) ? 'digital' : '', /\b(?:uncensored|decensored)\b|無修正|无修正/i.test(text) ? 'uncensored' : '',
      /\bcolou?ri[sz]ed\b|カラー化|着色|上色/i.test(text) ? 'colorized' : ''].filter(Boolean) }
}

const isWholeIssue = book => {
  if (Object.hasOwn(book.aiSemantic || {}, 'publication')) return book.aiSemantic.publication?.kind === 'whole-issue'
  const effective = book.effective || book
  return Boolean(book.semantic?.publications?.some(item => item.kind === 'whole-issue') ||
    [effective.title_jpn, effective.title].filter(Boolean).some(title => parseTitleParts(title).publications.some(item => item.kind === 'whole-issue')))
}

const isCompiledWork = (book, { wholeIssue = isWholeIssue(book) } = {}) => {
  if (wholeIssue) return false
  const effective = book.effective || book, tags = parseTags(effective.tags)
  const pageCount = [book.inspection?.pageCount, book.manifest?.pageCount, book.actualPageCount,
    effective.filecount, book.declaredPageCount, book.raw?.pageCount, book.pageCount]
    .map(Number).find(value => Number.isInteger(value) && value > 0)
  const titles = [effective.title_jpn, effective.title].filter(Boolean)
  const parts = book.semantic?.titleParts || titles.map(title => parseTitleParts(title))
  return Boolean(pageCount >= 120 || Object.values(tags).flat().some(tag => /^(?:anthology|tankoubon|compilation)$/i.test(tag)) ||
    titles.some(title => /総集[編篇]|总集编|soushuuhen|合本版|合集|complete\s+edition|\bcollection\b/i.test(title)) ||
    [book.semantic || {}, book.aiSemantic || {}, ...parts].some(part => ['chapter', 'volume', 'part'].some(field => {
      const coverage = part[`${field}Coverage`] || ordinalCoverage(part[field])
      return coverage?.kind === 'list' || coverage?.kind === 'range'
    })))
}

module.exports = { DEDUPE_RULES_VERSION, DEDUPE_REPORT_RULES_VERSION, normalizeTitle, familyTitleOf, parseTitleParts, parseBookSemantics, chineseOrdinal,
  isWholeIssue, isCompiledWork }
