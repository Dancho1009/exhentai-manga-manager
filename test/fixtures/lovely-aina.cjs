// Real title/alias cohort from the Round 2 offline shadow finding.
const books = [
  { id: '0933906c-4056-4446-a154-3d4a9c42edf0', slot: '2', pageCount: 25,
    title: '[Kyockcho] Lovely Aina-chan❤❤ (COMIC BAVEL 2020-02) [Chinese] [無邪気漢化組] [Digital]',
    title_jpn: '[きょくちょ] らぶりーあいなちゃん❤❤ (COMIC BAVEL 2020年2月号) [中国翻訳] [DL版]',
    relativePath: 'EhViewer/1583722-[きょくちょ] らぶりーあいなちゃん❤❤ (COMIC BAVEL 2020年2月号) [中国翻訳] [DL版].zip',
    aiSemantic: { workTitle: 'らぶりーあいなちゃん❤❤', familyTitle: 'Lovely Aina-chan❤❤',
      titleAliases: ['Lovely Aina-chan❤❤', 'らぶりーあいなちゃん❤❤'], chapter: null, volume: null,
      publication: { kind: 'embedded', name: 'COMIC BAVEL', issue: null, date: '2020-02' } } },
  { id: '8f0d1bf5-f86d-40b2-b32f-a240c04a8ba4', slot: '2', pageCount: 26,
    title: '[Kyockcho] Lovely Aina-chan | 可爱的爱奈酱 (COMIC BAVEL 2020-02) [Chinese] [暴碧汉化组] [Digital]',
    title_jpn: '[きょくちょ] らぶりーあいなちゃん❤❤ (COMIC BAVEL 2020年2月号) [中国翻訳] [DL版]',
    relativePath: 'EhViewer/1557354-[きょくちょ] らぶりーあいなちゃん (COMIC BAVEL 2020年2月号) [中国翻訳] [DL版].zip',
    aiSemantic: { workTitle: 'らぶりーあいなちゃん❤❤', familyTitle: 'Lovely Aina-chan | 可爱的爱奈酱',
      titleAliases: ['らぶりーあいなちゃん❤❤', 'Lovely Aina-chan', '可爱的爱奈酱'], chapter: null, volume: null,
      publication: { kind: 'embedded', name: 'COMIC BAVEL', issue: null, date: '2020-02' } } },
  { id: 'a545b9ce-25d7-407b-81e8-674e07f8c00f', slot: '3', pageCount: 17,
    title: '[Kyockcho] Lovely Aina-chan (Love You Complete Edition) [Chinese] [红炎个人汉化] [Digital]',
    title_jpn: '[きょくちょ] らぶりーあいなちゃん❤❤❤ (らぶゆーコンプリートエディション) [中国翻訳] [DL版]',
    relativePath: 'EhViewer/2443162-[きょくちょ] らぶりーあいなちゃん❤❤❤ (らぶゆーコンプリートエディション) [中国翻訳] [DL版].zip',
    aiSemantic: { workTitle: 'らぶりーあいなちゃん❤❤❤', familyTitle: 'Lovely Aina-chan',
      titleAliases: ['らぶりーあいなちゃん❤❤❤', 'Lovely Aina-chan'], chapter: null, volume: null, publication: null } },
  { id: 'aed549f5-42a7-40a5-954a-814d1ea498dd', slot: '3', pageCount: 25,
    title: '[Kyockcho] Lovely Aina-chan❤❤❤ (COMIC BAVEL 2020-06) [Chinese] [無邪気漢化組] [Digital]',
    title_jpn: '[きょくちょ] らぶりーあいなちゃん❤❤❤ (COMIC BAVEL 2020年6月号) [中国翻訳] [DL版]',
    relativePath: 'EhViewer/1622347-[Kyockcho] Lovely Aina-chan❤❤❤ (COMIC BAVEL 2020-06) [Chinese] [無邪気漢化組] [Digital].zip',
    aiSemantic: { workTitle: 'らぶりーあいなちゃん❤❤❤', familyTitle: 'Lovely Aina-chan❤❤❤',
      titleAliases: ['らぶりーあいなちゃん❤❤❤', 'Lovely Aina-chan❤❤❤'], chapter: null, volume: null,
      publication: { kind: 'embedded', name: 'COMIC BAVEL', issue: null, date: '2020-06' } } }
]

const semanticPairs = [
  { leftId: '0933906c-4056-4446-a154-3d4a9c42edf0', rightId: '8f0d1bf5-f86d-40b2-b32f-a240c04a8ba4', relation: 'same_work_different_edition' },
  { leftId: '0933906c-4056-4446-a154-3d4a9c42edf0', rightId: 'a545b9ce-25d7-407b-81e8-674e07f8c00f', relation: 'same_work_different_edition' },
  { leftId: 'a545b9ce-25d7-407b-81e8-674e07f8c00f', rightId: 'aed549f5-42a7-40a5-954a-814d1ea498dd', relation: 'same_work_different_edition' },
  { leftId: '8f0d1bf5-f86d-40b2-b32f-a240c04a8ba4', rightId: 'a545b9ce-25d7-407b-81e8-674e07f8c00f', relation: 'same_work_different_edition' }
]

module.exports = { books, semanticPairs }
