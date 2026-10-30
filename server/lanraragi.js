const crypto = require('node:crypto')
const path = require('node:path')
const { fileURLToPath } = require('node:url')
const express = require('express')

const first = value => Array.isArray(value) ? value[0] : value
const asyncRoute = handler => (request, response, next) => Promise.resolve(handler(request, response)).catch(next)

const createLanraragiRouter = runtime => {
  const router = express.Router()
  const sessions = new Map()
  const getBooks = () => runtime.books.getEffectiveBooks()
  const formatTags = tags => Object.entries(tags && typeof tags === 'object' ? tags : {})
    .flatMap(([namespace, values]) => (Array.isArray(values) ? values : [values]).filter(Boolean).map(value => `${namespace}:${value}`))
    .join(',')
  const toArchive = book => ({
    arcid: book.hash,
    extension: path.extname(book.filepath || ''),
    filename: path.basename(book.filepath || ''),
    isnew: true,
    lastreadtime: 0,
    pagecount: Number(book.pageCount || book.filecount) || 0,
    progress: 0,
    size: Number(book.filesize || book.bundleSize) || 0,
    summary: null,
    tags: formatTags(book.tags),
    title: book.title_jpn && book.title ? `${book.title_jpn} || ${book.title}` : (book.title_jpn || book.title || path.basename(book.filepath || '')),
    category: book.category || '',
    url: book.url || ''
  })
  const filter = (books, query) => {
    const value = String(first(query.filter) || '').toLowerCase()
    const category = first(query.category)
    const untagged = first(query.untaggedonly) === 'true'
    return books.filter(book => book.hash && (!category || book.category === category) &&
      (!untagged || (book.status === 'non-tag' && !Object.keys(book.tags || {}).length)) &&
      (!value || JSON.stringify(book).toLowerCase().includes(value)))
  }
  router.get('/categories', asyncRoute(async (_request, response) => {
    const categories = [...new Set((await getBooks()).map(book => book.category).filter(Boolean))]
      .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }))
      .map(category => ({ id: category, name: category, pinned: 0 }))
    response.json(categories)
  }))
  router.get('/search', asyncRoute(async (request, response) => {
    const books = filter(await getBooks(), request.query)
    const start = Number.parseInt(first(request.query.start), 10) || 0
    const length = Number.parseInt(first(request.query.length), 10) || 200
    const showAll = String(first(request.query.sortby) || '').endsWith('_all')
    const page = showAll ? books : books.slice(start, start + length)
    const data = page.map(toArchive)
    response.json({ data, hash: crypto.createHash('md5').update(JSON.stringify(data)).digest('hex'), draw: 0,
      recordsFiltered: books.length, recordsTotal: (await getBooks()).filter(book => book.hash).length })
  }))
  router.get('/search/random', asyncRoute(async (request, response) => {
    const books = filter(await getBooks(), request.query)
    const count = Math.max(1, Number.parseInt(first(request.query.count), 10) || 1)
    const data = books.sort(() => Math.random() - 0.5).slice(0, count).map(toArchive)
    response.json({ data, hash: crypto.createHash('md5').update(JSON.stringify(data)).digest('hex'), draw: 0,
      recordsFiltered: data.length, recordsTotal: books.length })
  }))
  router.get('/archives/:hash/metadata', asyncRoute(async (request, response) => {
    const book = (await getBooks()).find(item => item.hash === request.params.hash)
    if (!book) return response.status(404).send('Manga not found')
    response.json(toArchive(book))
  }))
  router.delete('/archives/:hash/isnew', (_request, response) => response.status(204).end())
  router.get('/archives/:hash/thumbnail', asyncRoute(async (request, response) => {
    const book = (await getBooks()).find(item => item.hash === request.params.hash)
    if (!book?.coverPath) return response.status(404).send('Cover not found')
    response.sendFile(path.resolve(book.coverPath))
  }))
  router.get('/archives/:hash/files', asyncRoute(async (request, response) => {
    const book = (await getBooks()).find(item => item.hash === request.params.hash)
    if (!book) return response.status(404).send('Manga not found')
    const reader = await runtime.library.reader({ bookId: book.id, ownerId: 'lanraragi' })
    sessions.set(book.hash, reader.images)
    response.json({ job: Date.now(), pages: reader.images.map((_image, index) => `/api/archives/${book.hash}/page?path=${index + 1}`) })
  }))
  router.get('/archives/:hash/page', asyncRoute(async (request, response) => {
    const page = Number.parseInt(first(request.query.path), 10)
    if (!Number.isInteger(page) || page < 1) return response.status(400).send('Invalid page number')
    let images = sessions.get(request.params.hash)
    if (!images) {
      const book = (await getBooks()).find(item => item.hash === request.params.hash)
      if (!book) return response.status(404).send('File not found')
      images = (await runtime.library.reader({ bookId: book.id, ownerId: 'lanraragi' })).images
      sessions.set(book.hash, images)
    }
    const image = images[page - 1]
    if (!image?.filepath) return response.status(404).send('Image not found')
    response.sendFile(fileURLToPath(image.filepath))
  }))
  router.get('/reader', asyncRoute(async (request, response) => {
    const book = (await getBooks()).find(item => item.hash === request.query.id)
    if (!book?.url) return response.status(404).send('Manga not found')
    response.redirect(book.url.replace('exhentai', 'e-hentai'))
  }))
  return router
}

module.exports = { createLanraragiRouter }
