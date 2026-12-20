// Sort by Title

// `nodebb.require` replaces `require.main.require` from NodeBB 4.13 on.
const nbbRequire = (globalThis.nodebb && globalThis.nodebb.require) || require.main.require

const Categories   = nbbRequire('./src/categories')
const Topics       = nbbRequire('./src/topics')
const SocketAdmin  = nbbRequire('./src/socket.io/admin')
const db           = nbbRequire('./src/database')
const routeHelpers = nbbRequire('./src/routes/helpers')
const meta         = nbbRequire('./src/meta')
const batch        = nbbRequire('./src/batch')
const translator   = nbbRequire('./src/translator')

const winston   = nbbRequire('winston')
const nconf     = nbbRequire('nconf')
const validator = nbbRequire('validator')

// Bump to have every forum re-index its topics on the next start.
const INDEX_VERSION = '3.0.0'

const SORTS = { a_z: '[[category-sort-by-title:a-z]]', z_a: '[[category-sort-by-title:z-a]]' }

// Each category has a sorted set `cid:<cid>:tids:lex` that holds the same
// topics as `cid:<cid>:tids`: every topic listed in the category, crossposts
// included, but not its pinned (or scheduled) topics. Its members all have
// score 0, so that a lexical range query returns them in title order.
//
// A member is the topic's sort key in hex, then `00`, then the tid. Hex keeps
// the order the same on every database, whatever collation PostgreSQL uses,
// and `00` sorts below every byte a key can hold, so a title comes before the
// longer titles that start with it ("apple" before "apple pie").
const MAX_KEY_LENGTH = 200

const lexSet = cid => `cid:${cid}:tids:lex`
const LEX_SET_PATTERN = /^cid:(.+):tids:lex$/
const MEMBER_PATTERN = /^(?:[0-9a-f]{2})*?00(.+)$/

// The key a title sorts by: lower case, accents taken off, and every run of
// characters that are not letters or digits turned into one space.
const sortKey = title => validator.unescape(String(title || ''))
  .normalize('NFKD')
  .replace(/\p{M}/gu, '')
  .toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ')
  .trim()
  .slice(0, MAX_KEY_LENGTH)

const lexMember = (title, tid) => `${Buffer.from(sortKey(title), 'utf8').toString('hex')}00${tid}`

// Members written before 3.0.0 were `<slug>:<tid>`. They are replaced on the
// first start, but until then they should still give the right tid.
const tidOfMember = (member) => {
  const match = MEMBER_PATTERN.exec(member)
  return match ? match[1] : member.slice(member.lastIndexOf(':') + 1)
}

// The world page (cid -1) lists the user's own inbox, not a category.
const isSortable = cid => cid !== undefined && cid !== null && String(cid) !== '-1'

// NodeBB only accepts its own sort names in `data.sort` and replaces anything
// else with the forum default, so the requested sort is read from the query.
const titleSort = (data) => {
  const sort = (data && data.query && data.query.sort) || (data && data.sort)
  // A query string can also give an array, which `hasOwn` would accept.
  return typeof sort === 'string' && Object.hasOwn(SORTS, sort) ? sort : null
}

const logError = err => winston.error(`[sort-by-title] ${err.stack || err}`)

exports.init = async ({ router }) => {
  // Translated here rather than in the template, which works the same on every
  // NodeBB 4 version whether or not its templates have the `tx` helper.
  routeHelpers.setupAdminPageRoute(router, '/admin/plugins/category-sort-by-title', async (req, res) => {
    const lang = (res.locals.config && res.locals.config.acpLang) || meta.config.defaultLang || 'en-GB'
    const keys = ['title', 'intro', 'help', 'reindex']
    const strings = await Promise.all(keys.map(key => translator.translate(`[[category-sort-by-title:admin.${key}]]`, lang)))
    const text = Object.fromEntries(keys.map((key, index) => [key, strings[index]]))

    res.render('admin/plugins/category-sort-by-title', { title: text.title, text })
  })

  // The category page replaces a sort it does not know with the forum's default
  // sort, and fails when none has ever been saved. Give it the default NodeBB
  // uses everywhere else.
  if (!meta.config.categoryTopicSort) meta.config.categoryTopicSort = 'recently_replied'

  SocketAdmin.sortbytitle = {
    reindex: async () => reindex(),
  }

  if (!nconf.get('runJobs')) return

  // Not awaited, a large forum should not have to wait for this to start.
  // The old index keeps working until it is done.
  db.get('sortbytitle').then((version) => {
    if (version !== INDEX_VERSION) return reindex()
  }).catch(logError)
}

exports.buildTopicsSortedSet = async (hookData) => {
  // With a tag or author filter NodeBB intersects several sets by score, which
  // the title index cannot take part in, so those lists keep their usual order.
  if (titleSort(hookData.data) && !Array.isArray(hookData.set) && isSortable(hookData.data.cid)) {
    hookData.set = lexSet(hookData.data.cid)
  }

  return hookData
}

// NodeBB hands the whole lookup of a page of topic ids to this hook as soon as
// a plugin listens to it, so the other sorts are answered here too, the same
// way Categories.getTopicIds does.
exports.getTopicIds = async (hookData) => {
  const { data, pinnedTids: pinnedTidsOnPage, allPinnedTids, totalPinnedCount, normalTidsToGet } = hookData

  const set = await Categories.buildTopicsSortedSet(data)
  const sort = titleSort(data)

  let start = data.start
  if (start > 0 && totalPinnedCount) {
    start -= totalPinnedCount - pinnedTidsOnPage.length
  }
  const stop = data.stop === -1 ? data.stop : start + normalTidsToGet - 1

  let normalTids
  if (Array.isArray(set)) {
    const weights = set.map((s, index) => (index ? 0 : 1))
    normalTids = await db.getSortedSetRevIntersect({ sets: set, start, stop, weights })
  } else if (sort && set === lexSet(data.cid)) {
    normalTids = await getTitleSortedTids(data.cid, sort, start, stop)
  } else {
    normalTids = await db.getSortedSetRevRange(set, start, stop)
  }

  const pinned = new Set(allPinnedTids.map(String))
  normalTids = normalTids.filter(tid => !pinned.has(String(tid)))

  hookData.tids = pinnedTidsOnPage.concat(normalTids)
  return hookData
}

// The tids at positions `start` to `stop` of a category's unpinned topics in
// title order. The index holds the same topics as `cid:<cid>:tids`, so these
// positions line up with NodeBB's own paging.
//
// NodeBB shows every tid this returns without checking it again, so a tid is
// only returned while `cid:<cid>:tids` still lists it. The counts alone can
// match while the index is out of date (a crosspost removed while another
// topic went live), and a stale member could be a topic that has since left
// for a category the reader cannot see.
async function getTitleSortedTids (cid, sort, start, stop) {
  await ensureInSync(cid)

  let members = await readTitleRange(cid, sort, start, stop)
  let listed = await db.isSortedSetMembers(`cid:${cid}:tids`, members.map(tidOfMember))

  if (listed.includes(false)) {
    await reconcileOnce(cid)
    members = await readTitleRange(cid, sort, start, stop)
    listed = await db.isSortedSetMembers(`cid:${cid}:tids`, members.map(tidOfMember))
  }

  members = members.filter((member, index) => listed[index])
  healTitles(cid, members).catch(logError)

  return members.map(tidOfMember)
}

function readTitleRange (cid, sort, start, stop) {
  const set = lexSet(cid)
  const count = stop === -1 ? -1 : stop - start + 1
  return sort === 'z_a' ?
    db.getSortedSetRevRangeByLex(set, '+', '-', start, count) :
    db.getSortedSetRangeByLex(set, '-', '+', start, count)
}

// Some changes reach a category without a hook a plugin can listen to:
// crossposts, pins that expire, scheduled topics that go live. They all change
// how many topics `cid:<cid>:tids` holds, so the index is brought in line
// whenever the two counts differ.
const syncing = new Map()

async function ensureInSync (cid) {
  const [indexed, listed] = await db.sortedSetsCard([lexSet(cid), `cid:${cid}:tids`])
  if (indexed === listed) return

  await reconcileOnce(cid)
}

// One reconcile per category at a time, however many requests ask for it.
async function reconcileOnce (cid) {
  const key = String(cid)
  if (!syncing.has(key)) {
    syncing.set(key, reconcile(cid).finally(() => syncing.delete(key)))
  }
  await syncing.get(key)
}

// A title can change without a hook too (remote topics with a generated title
// are renamed by ActivityPub updates). The page that was just read is checked
// against the current titles, and fixed for the next request.
async function healTitles (cid, members) {
  if (!members.length) return

  const tids = members.map(tidOfMember)
  const topics = await Topics.getTopicsFields(tids, ['tid', 'title'])
  const set = lexSet(cid)
  const remove = []
  const add = []

  members.forEach((member, index) => {
    const topic = topics[index]
    if (!topic || !topic.tid) return

    const wanted = lexMember(topic.title, tids[index])
    if (member !== wanted) {
      remove.push(member)
      add.push(wanted)
    }
  })

  if (!remove.length) return

  // Only if it is still listed there; it may have moved since it was read.
  const stillListed = await db.isSortedSetMembers(`cid:${cid}:tids`, add.map(tidOfMember))
  await db.sortedSetRemove(set, remove)
  const toAdd = add.filter((member, index) => stillListed[index])
  if (toAdd.length) await db.sortedSetAdd(set, toAdd.map(() => 0), toAdd)
}

// Make a category's index hold exactly the topics in `cid:<cid>:tids`. With
// `checkTitles`, every member is also checked against its topic's current
// title; otherwise only the topics that are missing are looked up.
async function reconcile (cid, { checkTitles = false } = {}) {
  const set = lexSet(cid)
  const [tids, members] = await Promise.all([
    isSortable(cid) ? db.getSortedSetRange(`cid:${cid}:tids`, 0, -1) : [],
    db.getSortedSetRange(set, 0, -1),
  ])

  const listed = new Set(tids.map(String))
  const membersOf = new Map()
  const remove = []

  members.forEach((member) => {
    const tid = tidOfMember(member)
    if (!listed.has(tid)) {
      remove.push(member)
    } else {
      if (!membersOf.has(tid)) membersOf.set(tid, [])
      membersOf.get(tid).push(member)
    }
  })

  const toCheck = checkTitles ?
    [...listed] :
    [...listed].filter(tid => !membersOf.has(tid) || membersOf.get(tid).length > 1)

  const add = []
  for (let i = 0; i < toCheck.length; i += 500) {
    const chunk = toCheck.slice(i, i + 500)
    const topics = await Topics.getTopicsFields(chunk, ['title'])

    chunk.forEach((tid, index) => {
      const wanted = lexMember(topics[index] && topics[index].title, tid)
      const current = membersOf.get(tid) || []

      current.filter(member => member !== wanted).forEach(member => remove.push(member))
      if (!current.includes(wanted)) add.push(wanted)
    })
  }

  for (let i = 0; i < remove.length; i += 500) {
    await db.sortedSetRemove(set, remove.slice(i, i + 500))
  }
  for (let i = 0; i < add.length; i += 500) {
    const chunk = add.slice(i, i + 500)
    await db.sortedSetAdd(set, chunk.map(() => 0), chunk)
  }

  return { added: add.length, removed: remove.length }
}

// The categories a topic is listed in: its own and those it is crossposted to.
async function getTopicCids (tid, cid) {
  const ids = await db.getSortedSetRange(`tid:${tid}:crossposts`, 0, -1)
  const crossposts = ids.length ? await db.getObjectsFields(ids.map(id => `crosspost:${id}`), ['cid']) : []

  return [...new Set([cid, ...crossposts.map(crosspost => crosspost && crosspost.cid)]
    .filter(isSortable)
    .map(String))]
}

// Put a topic in, or take it out of, the index of each of these categories,
// following whether `cid:<cid>:tids` lists it. `oldTitle` is the title it was
// indexed under, if that has changed.
async function syncTopic (tid, cids, title, oldTitle) {
  const wanted = lexMember(title, tid)
  const old = oldTitle !== undefined ? lexMember(oldTitle, tid) : null

  await Promise.all(cids.map(async (cid) => {
    const set = lexSet(cid)
    const listed = await db.isSortedSetMember(`cid:${cid}:tids`, tid)

    if (old && old !== wanted) await db.sortedSetRemove(set, old)

    if (listed) {
      await db.sortedSetAdd(set, 0, wanted)
    } else {
      await db.sortedSetRemove(set, wanted)
    }
  }))
}

// A tag or author filter keeps NodeBB's default order, see buildTopicsSortedSet.
const isFiltered = query => !!(query && (query.tag || query.author))

// Show the title sort as the selected one in the category's sort menu, unless
// a filter means the list is not in title order.
exports.categoryBuild = async (hookData) => {
  const query = hookData.req && hookData.req.query
  const sort = titleSort({ query })

  if (sort && !isFiltered(query) && hookData.templateData) {
    hookData.templateData.sortOption = sort
    hookData.templateData.sortOptionLabel = SORTS[sort]
  }

  return hookData
}

let reindexing = null
const LOCK_KEY = 'sortbytitle:lock'
const LOCK_TIMEOUT = 60 * 60 * 1000

// Only one re-index at a time: `reindexing` guards this process, and a lock
// in the database guards the others. A lock older than an hour is taken to
// belong to a process that died.
async function reindex () {
  if (reindexing) throw new Error('[[category-sort-by-title:admin.reindex-running]]')

  reindexing = (async () => {
    await acquireLock()
    try {
      await runReindex()
    } finally {
      await db.delete(LOCK_KEY)
    }
  })()

  try {
    return await reindexing
  } finally {
    reindexing = null
  }
}

async function acquireLock (retry = true) {
  const holders = await db.incrObjectField(LOCK_KEY, 'holders')
  if (holders === 1) {
    await db.setObjectField(LOCK_KEY, 'startedAt', Date.now())
    return
  }

  const startedAt = parseInt(await db.getObjectField(LOCK_KEY, 'startedAt'), 10)
  if (!startedAt) {
    // Taken a moment ago by another process, or by one that died before it
    // could say when: either way it times out an hour from now.
    await db.setObjectField(LOCK_KEY, 'startedAt', Date.now())
  } else if (retry && Date.now() - startedAt > LOCK_TIMEOUT) {
    winston.warn('[sort-by-title] Taking over a re-index lock that is over an hour old.')
    await db.delete(LOCK_KEY)
    return acquireLock(false)
  }

  throw new Error('[[category-sort-by-title:admin.reindex-running]]')
}

async function runReindex () {
  const started = Date.now()
  winston.info('[sort-by-title] Re-indexing topics...')

  // Every category that lists a topic, local or remote, crossposts included,
  // and every index left over from a category that is gone.
  const cids = new Set((await db.getSortedSetRange('categories:cid', 0, -1)).map(String))

  const lexKeys = await db.scan({ match: 'cid:*:tids:lex' })
  lexKeys.forEach((key) => {
    const match = LEX_SET_PATTERN.exec(key)
    if (match) cids.add(match[1])
  })

  const collectCids = async (tids) => {
    const [topics, crosspostIds] = await Promise.all([
      Topics.getTopicsFields(tids, ['cid']),
      db.getSortedSetsMembers(tids.map(tid => `tid:${tid}:crossposts`)),
    ])
    topics.forEach(topic => topic && topic.cid !== undefined && cids.add(String(topic.cid)))

    const ids = crosspostIds.flat()
    if (ids.length) {
      const crossposts = await db.getObjectsFields(ids.map(id => `crosspost:${id}`), ['cid'])
      crossposts.forEach(crosspost => crosspost && crosspost.cid && cids.add(String(crosspost.cid)))
    }
  }

  await batch.processSortedSet('topics:tid', collectCids, { batch: 500 })
  await batch.processSortedSet('topicsRemote:tid', collectCids, { batch: 500 })

  let added = 0
  let removed = 0
  for (const cid of cids) {
    const result = await reconcile(cid, { checkTitles: true })
    added += result.added
    removed += result.removed
  }

  await db.set('sortbytitle', INDEX_VERSION)
  // Left over from versions before 2.0.0.
  await db.delete('sortbytitle:purged')

  winston.info(`[sort-by-title] Finished re-indexing topics in ${cids.size} categories ` +
    `(${added} added, ${removed} removed) in ${Math.round((Date.now() - started) / 1000)}s.`)
}

// Fired for every new topic, including forks and topics from other servers.
// A scheduled topic is pinned until it goes live, so it is left out for now.
exports.topicSave = async ({ topic }) => {
  if (!topic || !topic.tid || !isSortable(topic.cid)) return

  await syncTopic(topic.tid, [String(topic.cid)], topic.title)
}

// Fired after an edit is saved, with the title from before the edit.
exports.topicEdit = async ({ topic }) => {
  if (!topic || !topic.tid || !topic.title || topic.title === topic.oldTitle) return

  const cids = await getTopicCids(topic.tid, topic.cid)
  await syncTopic(topic.tid, cids, topic.title, topic.oldTitle)
}

exports.topicMove = async ({ tid, fromCid, toCid }) => {
  const topic = await Topics.getTopicFields(tid, ['tid', 'cid', 'title'])
  if (!topic || !topic.tid) return

  const cids = await getTopicCids(tid, toCid)
  if (isSortable(fromCid)) cids.push(String(fromCid))

  await syncTopic(tid, [...new Set(cids)], topic.title)
}

// Pinned topics are not in the index; unpinned ones are.
exports.topicPin = async ({ topic }) => {
  if (!topic || !topic.tid) return

  const { title, cid } = await Topics.getTopicFields(topic.tid, ['title', 'cid'])
  const cids = await getTopicCids(topic.tid, cid)
  await syncTopic(topic.tid, cids, title)
}

// The crossposts of a purged topic are already gone when this fires, so those
// categories are cleaned up the next time their counts are compared.
exports.topicsPurge = async ({ topics }) => {
  await Promise.all((topics || [])
    .filter(topic => topic && topic.tid && isSortable(topic.cid))
    .map(topic => db.sortedSetRemove(lexSet(topic.cid), lexMember(topic.title, topic.tid))))
}

exports.categoryDelete = async ({ cid }) => {
  await db.delete(lexSet(cid))
}

exports.adminBuild = async (header) => {
  header.plugins.push({
    route: '/plugins/category-sort-by-title',
    icon: 'fa-arrow-down-a-z',
    name: '[[category-sort-by-title:admin.title]]',
  })

  return header
}

// For tests.
exports._internals = { sortKey, lexMember, tidOfMember, reconcile, reindex, lexSet }
