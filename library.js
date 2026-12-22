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
const INDEX_VERSION = '3.0.1'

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

// Most readers see a deleted topic without its title, so its place in the list
// must not depend on the title: anyone able to rename a topic of their own
// could otherwise find the hidden title a letter at a time. Deleted topics are
// indexed under `ff` instead, which sorts after every title (UTF-8 never has an
// ff byte), and are listed last in both orders.
const DELETED_KEY = 'ff'
const deletedMember = tid => `${DELETED_KEY}00${tid}`

// The member a topic should have, from its `title` and `deleted` fields.
const memberOf = (topic, tid) => (topic && topic.deleted ? deletedMember(tid) : lexMember(topic && topic.title, tid))

// The member for a tid that `cid:<cid>:tids` lists. NodeBB can leave the tid of a
// purged topic there. Those are indexed last, like deleted topics, and NodeBB
// drops them from the page. Leaving them out would keep the counts apart, and
// so resync the index on every read.
const listedMember = (topic, tid) => (topic && topic.tid ? memberOf(topic, tid) : deletedMember(tid))

// Members written before 3.0.0 were `<slug>:<tid>`. They are replaced by the
// re-index on the first start, or as soon as someone opens their category. The
// newer ones never hold a colon: they are hex and a tid (a number or a UUID).
const isOldMember = member => member.includes(':')

const tidOfMember = (member) => {
  const match = isOldMember(member) ? null : MEMBER_PATTERN.exec(member)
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

  // Don't await this, so big forums can start right away. A category opened in
  // the meantime has its own index rebuilt first, see getTitleSortedTids.
  reindexIfOutdated().catch(logError)
}

// A lock left by a process that stopped halfway through a re-index lasts an
// hour, so look again later instead of leaving the index for the next restart.
const LOCKED_RETRY = 10 * 60 * 1000

async function reindexIfOutdated () {
  if (await db.get('sortbytitle') === INDEX_VERSION) return

  try {
    await reindex()
  } catch (err) {
    if (err.message !== REINDEX_RUNNING) throw err

    winston.info('[sort-by-title] Another re-index holds the lock. Checking again in 10 minutes.')
    setTimeout(() => reindexIfOutdated().catch(logError), LOCKED_RETRY).unref()
  }
}

// The sets NodeBB itself lists a category's topics from, one per sort.
const SORT_SETS = ['tids', 'tids:create', 'tids:posts', 'tids:votes', 'tids:views']
const isSortSet = (set, cid) => typeof set === 'string' && SORT_SETS.some(suffix => set === `cid:${cid}:${suffix}`)

exports.buildTopicsSortedSet = async (hookData) => {
  const { set, data } = hookData

  // With a tag or author filter NodeBB intersects several sets by score, which
  // the title index cannot take part in, so those lists keep their usual order.
  // So does a list another plugin has narrowed to a set of its own: swapping
  // that for the whole category would show topics it meant to leave out.
  if (titleSort(data) && isSortable(data.cid) && isSortSet(set, data.cid)) {
    hookData.set = lexSet(data.cid)
  }

  return hookData
}

// Once any plugin listens to this hook, NodeBB leaves the whole topic id lookup
// to it, so the other sorts are handled here too, copying what
// Categories.getTopicIds does.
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
// NodeBB doesn't re-check the tids we return, so each member read is checked
// against `cid:<cid>:tids` and the topic's current title and deleted state.
// Matching counts don't prove the index is current: a crosspost may have been
// removed while another topic went live, a title may have changed without a
// hook. A stale tid might now be in a category the reader isn't allowed to
// see, and a stale place in the list could give away a deleted topic's title.
// Stale members are fixed and the range read again; whatever is still stale
// then is left out.
async function getTitleSortedTids (cid, sort, start, stop) {
  let range = toRange(start, stop, await ensureInSync(cid))
  if (!range) return []

  let members = await readTitleRange(cid, sort, range)

  // An index from before 3.0.0 that the re-index hasn't reached yet. Fixing
  // only this page's members would move them elsewhere in the order and leave
  // the page empty, so rebuild the whole category.
  if (members.some(isOldMember)) {
    await reconcileOnce(cid)
    range = toRange(start, stop, await db.sortedSetCard(lexSet(cid)))
    if (!range) return []
    members = await readTitleRange(cid, sort, range)
  }

  let checks = await checkMembers(cid, members)

  if (checks.some(check => check !== true)) {
    await repairMembers(cid, members, checks)
    // Removing members can leave the counts apart.
    await ensureInSync(cid)
    members = await readTitleRange(cid, sort, range)
    checks = await checkMembers(cid, members)
  }

  return members.filter((member, index) => checks[index] === true).map(tidOfMember)
}

// NodeBB passes positions the Redis way: a negative one counts back from the
// end, and a stop of -1 means the last topic. The index is read with an offset
// and a count instead, which PostgreSQL and MongoDB refuse to take negative
// (`?page=-1` used to fail there), so convert them, keeping inside the index.
function toRange (start, stop, size) {
  if (start < 0) start = Math.max(0, size + start)
  if (stop < 0) stop = size + stop
  stop = Math.min(stop, size - 1)

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(stop) || stop < start) return null
  return { start, stop, size }
}

// A-Z reads the index forwards, so deleted topics come last. Z-A reads the
// titled members backwards, then the deleted ones. Those hold the last
// positions of the list, so they are counted back from its end: counting the
// titled members instead would load them all on MongoDB.
async function readTitleRange (cid, sort, { start, stop, size }) {
  const set = lexSet(cid)
  const count = stop - start + 1
  if (sort !== 'z_a') return db.getSortedSetRangeByLex(set, '-', '+', start, count)

  const members = await db.getSortedSetRevRangeByLex(set, `(${DELETED_KEY}`, '-', start, count)
  if (members.length < count) {
    const from = start + members.length
    const deleted = await db.getSortedSetRevRangeByLex(set, '+', `[${DELETED_KEY}`, size - 1 - stop, stop - from + 1)
    members.push(...deleted.reverse())
  }
  return members
}

// For each member: true if it is right, otherwise the member its topic should
// have now, or null if the category no longer lists the topic.
async function checkMembers (cid, members) {
  if (!members.length) return []

  const tids = members.map(tidOfMember)
  const [listed, topics] = await Promise.all([
    db.isSortedSetMembers(`cid:${cid}:tids`, tids),
    Topics.getTopicsFields(tids, ['tid', 'title', 'deleted']),
  ])

  return members.map((member, index) => {
    if (!listed[index]) return null

    const wanted = listedMember(topics[index], tids[index])
    return member === wanted || wanted
  })
}

async function repairMembers (cid, members, checks) {
  const set = lexSet(cid)
  const stale = members.filter((member, index) => checks[index] !== true)
  const wanted = checks.filter(check => typeof check === 'string')

  await db.sortedSetRemove(set, stale)
  if (!wanted.length) return

  // Only if it is still listed there; it may have moved since it was read.
  const listed = await db.isSortedSetMembers(`cid:${cid}:tids`, wanted.map(tidOfMember))
  const add = wanted.filter((member, index) => listed[index])
  if (add.length) await db.sortedSetAdd(set, add.map(() => 0), add)
}

// Some changes happen without any plugin hook firing: crossposts, pins
// expiring, scheduled topics going live. Each of them changes the size of
// `cid:<cid>:tids`, so we resync the index whenever the two counts differ.
// Returns the size of the index.
const syncing = new Map()

async function ensureInSync (cid) {
  const [indexed, listed] = await db.sortedSetsCard([lexSet(cid), `cid:${cid}:tids`])
  if (indexed === listed || resyncedRecently(cid)) return indexed

  await reconcileOnce(cid)
  return db.sortedSetCard(lexSet(cid))
}

// A resync reads every topic id in the category. Any member can change the
// counts without a hook, by adding and removing a crosspost, so a resync that
// took longer than SLOW_RESYNC ms waits RESYNC_SPACING times as long before
// the next one (about 8 seconds for 100,000 topics on Redis). Pages are still
// checked member by member in between.
const SLOW_RESYNC = 50
const RESYNC_SPACING = 50
const lastResync = new Map()

function resyncedRecently (cid) {
  const last = lastResync.get(String(cid))
  return !!last && last.took > SLOW_RESYNC && Date.now() - last.at < last.took * RESYNC_SPACING
}

// Run at most one reconcile per category, even if lots of requests want one.
async function reconcileOnce (cid) {
  const key = String(cid)
  if (!syncing.has(key)) {
    const started = Date.now()
    syncing.set(key, reconcile(cid).finally(() => {
      syncing.delete(key)
      lastResync.set(key, { at: Date.now(), took: Date.now() - started })
    }))
  }
  await syncing.get(key)
}

// Make a category's index hold exactly the topics in `cid:<cid>:tids`. With
// `checkTitles`, every member is also checked against its topic's current
// title and deleted state; otherwise only the topics that are missing, or
// indexed in the old format, are looked up.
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
    if (isOldMember(member) || !listed.has(tid)) {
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
    const topics = await Topics.getTopicsFields(chunk, ['tid', 'title', 'deleted'])

    chunk.forEach((tid, index) => {
      const wanted = listedMember(topics[index], tid)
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
// following whether `cid:<cid>:tids` lists it. `oldMembers` are members it may
// have been indexed under before a rename, delete or restore.
async function syncTopic (tid, cids, topic, oldMembers = []) {
  const wanted = memberOf(topic, tid)
  const old = oldMembers.filter(member => member !== wanted)

  await Promise.all(cids.map(async (cid) => {
    const set = lexSet(cid)
    const listed = await db.isSortedSetMember(`cid:${cid}:tids`, tid)

    if (old.length) await db.sortedSetRemove(set, old)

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
const REINDEX_RUNNING = '[[category-sort-by-title:admin.reindex-running]]'
const LOCK_KEY = 'sortbytitle:lock'
const LOCK_TIMEOUT = 60 * 60 * 1000

// Only one re-index at a time. `reindexing` covers this process and a lock in
// the database covers any others. A lock over an hour old is assumed to be
// from a process that crashed.
async function reindex () {
  if (reindexing) throw new Error(REINDEX_RUNNING)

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
    // Another process just took the lock, or crashed before recording the
    // time. Start the clock now so it expires in an hour either way.
    await db.setObjectField(LOCK_KEY, 'startedAt', Date.now())
  } else if (retry && Date.now() - startedAt > LOCK_TIMEOUT) {
    winston.warn('[sort-by-title] Taking over a re-index lock that is over an hour old.')
    await db.delete(LOCK_KEY)
    return acquireLock(false)
  }

  throw new Error(REINDEX_RUNNING)
}

async function runReindex () {
  const started = Date.now()
  winston.info('[sort-by-title] Re-indexing topics...')

  // All categories that list topics (local, remote and crossposted), plus any
  // leftover indexes from deleted categories.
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

  await syncTopic(topic.tid, [String(topic.cid)], topic)
}

// Fired after an edit is saved, with the title from before the edit.
exports.topicEdit = async ({ topic }) => {
  if (!topic || !topic.tid || !topic.title || topic.title === topic.oldTitle) return

  const [cids, deleted] = await Promise.all([
    getTopicCids(topic.tid, topic.cid),
    Topics.getTopicField(topic.tid, 'deleted'),
  ])
  await syncTopic(topic.tid, cids, { title: topic.title, deleted }, [lexMember(topic.oldTitle, topic.tid)])
}

exports.topicMove = async ({ tid, fromCid, toCid }) => {
  const topic = await Topics.getTopicFields(tid, ['tid', 'cid', 'title', 'deleted'])
  if (!topic || !topic.tid) return

  const cids = await getTopicCids(tid, toCid)
  if (isSortable(fromCid)) cids.push(String(fromCid))

  await syncTopic(tid, [...new Set(cids)], topic)
}

// Pinned topics are not in the index; unpinned ones are.
exports.topicPin = async ({ topic }) => {
  if (!topic || !topic.tid) return

  const data = await Topics.getTopicFields(topic.tid, ['title', 'cid', 'deleted'])
  const cids = await getTopicCids(topic.tid, data.cid)
  await syncTopic(topic.tid, cids, data)
}

// A deleted topic moves to the end of the list, and back when it is restored.
// NodeBB also deletes topics without this hook (merges, for one); those are
// caught when a page is read.
const topicDeleteOrRestore = async ({ topic }) => {
  if (!topic || !topic.tid) return

  const data = await Topics.getTopicFields(topic.tid, ['tid', 'title', 'cid', 'deleted'])
  if (!data || !data.tid) return

  const cids = await getTopicCids(topic.tid, data.cid)
  await syncTopic(topic.tid, cids, data, [lexMember(data.title, topic.tid), deletedMember(topic.tid)])
}
exports.topicDelete = topicDeleteOrRestore
exports.topicRestore = topicDeleteOrRestore

// The crossposts of a purged topic are already gone when this fires, so those
// categories are cleaned up the next time their counts are compared.
exports.topicsPurge = async ({ topics }) => {
  await Promise.all((topics || [])
    .filter(topic => topic && topic.tid && isSortable(topic.cid))
    .map(topic => db.sortedSetRemove(lexSet(topic.cid), [lexMember(topic.title, topic.tid), deletedMember(topic.tid)])))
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
exports._internals = { sortKey, lexMember, deletedMember, tidOfMember, reconcile, reindex, lexSet, lastResync }
