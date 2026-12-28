// Sort by Title

// `nodebb.require` replaces `require.main.require` from NodeBB 4.13 on.
const nbbRequire = (globalThis.nodebb && globalThis.nodebb.require) || require.main.require

const Categories   = nbbRequire('./src/categories')
const Topics       = nbbRequire('./src/topics')
const User         = nbbRequire('./src/user')
const privileges   = nbbRequire('./src/privileges')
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
const INDEX_VERSION = '3.1.0'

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

// Accents are the combining marks that no script owns, and the optional vowel
// points of Hebrew. Other marks are part of the word: Hindi, Thai and many more
// write most of their vowels with them.
const ACCENTS = /\p{Script=Inherited}|(?=\p{Script=Hebrew})\p{M}/gu

// Letters with a stroke, and ligatures, that `normalize` doesn't take apart.
// `æ`, `ø` and `þ` are left alone: in Nordic languages those come after Z.
const FOLDED = { ß: 'ss', œ: 'oe', ł: 'l', đ: 'd', ð: 'd', ħ: 'h', ı: 'i' }

// The key a title sorts by: lower case, accents taken off, and every run of
// characters that are not letters or digits turned into one space.
const sortKey = title => String(title || '')
  .normalize('NFKD')
  .replace(ACCENTS, '')
  .toLowerCase()
  .replace(/[ßœłđðħı]/g, letter => FOLDED[letter])
  .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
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

// The fields the index needs, or null for a topic that no longer exists. They
// are read from the database, because what else NodeBB offers differs: before
// 4.14, `Topics.getTopicsFields` returns titles escaped, while the hooks for new
// and edited topics get them as typed.
async function getTopics (tids) {
  // The titles take longer to load. Read the rest after them, so that a topic
  // deleted or restored in the meantime isn't indexed as it was.
  const titles = await getShownTitles(tids)
  const topics = await db.getObjectsFields(tids.map(tid => `topic:${tid}`), ['tid', 'cid', 'title', 'deleted'])
  return topics.map(topic => (topic && topic.tid ? {
    ...topic,
    title: titles.get(String(topic.tid)) ?? topic.title,
    deleted: parseInt(topic.deleted, 10) === 1,
  } : null))
}

// Titles as they are in NodeBB's topic lists, by tid. Plugins change those with
// `filter:topics.get`, for example to take out markup that would otherwise be
// sorted by. NodeBB leaves out topics in disabled categories.
async function getShownTitles (tids) {
  try {
    const topics = await Topics.getTopicsByTids(tids, { uid: 0 })
    // Next to a titleRaw, on NodeBB before 4.14, the title is escaped.
    return new Map(topics.filter(topic => topic && topic.title !== undefined).map(topic => (
      [String(topic.tid), topic.titleRaw === undefined ? topic.title : unescapeTitle(topic.title)]
    )))
  } catch (err) {
    // Better in the order of the stored titles than no list at all.
    logError(err)
    return new Map()
  }
}

const unescapeTitle = title => validator.unescape(String(title || '')).replace(/&lsqb;/g, '[').replace(/&rsqb;/g, ']')

const getTopic = async tid => (await getTopics([tid]))[0]

// The member a topic should have. NodeBB can leave the tid of a purged topic in
// `cid:<cid>:tids`. Those are indexed last, like deleted topics, and NodeBB drops
// them from the page. Leaving them out would keep the counts apart, and so
// resync the index on every read.
const memberOf = (topic, tid) => (topic && !topic.deleted ? lexMember(topic.title, tid) : deletedMember(tid))

// The members a topic may have under a title that a hook gives, which NodeBB
// before 4.14 escapes. If a plugin shows the title differently these don't match,
// and the member is removed the next time the category is read.
const membersOfTitle = (title, tid) => [
  lexMember(title, tid),
  lexMember(unescapeTitle(title), tid),
]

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

// A query string can also give an object, which `hasOwn` would accept.
const isTitleSort = sort => typeof sort === 'string' && Object.hasOwn(SORTS, sort)

// An address can hold more than one sort. The topics loaded on scrolling down
// only get the last of them, so the page goes by that one too.
const sortInQuery = query => (query ? [query.sort].flat().pop() : undefined)

// The title sort a list was asked for, or null for one of NodeBB's own sorts.
// NodeBB replaces a sort in the query that it doesn't know with a default, so
// the query comes first. If it holds anything else, ours doesn't apply, not even
// a saved one: the topics loaded on scrolling down only get what the query says.
//
// Forums that ran version 1.x can have a title sort saved as a member's default:
// the sort menu used to save the choice. Without a sort in the query NodeBB 4
// drops it from the category page, but not from the topics loaded on scrolling
// down, and the two together left topics out. Follow it in both.
const titleSort = ({ query, settings, sort, isPage }) => {
  const asked = sortInQuery(query)
  if (asked) return isTitleSort(asked) ? asked : null
  if (isPage && settings && isTitleSort(settings.categoryTopicSort)) return settings.categoryTopicSort
  return isTitleSort(sort) ? sort : null
}

// `category` is only there when a whole category page is built.
const titleSortOf = data => (data ? titleSort({ ...data, isPage: !!data.category }) : null)

// With a tag or author filter NodeBB intersects several sets by score, which
// the title index cannot take part in. Those lists go by last reply instead.
// Leaving it to NodeBB would mix two orders, and so lose topics: the page falls
// back to the member's or forum's default sort, the topics loaded on scrolling
// down always to the last reply.
const isFiltered = query => !!(query && (query.tag || query.author))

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
  // Whoever can open the page can use its button. NodeBB keeps socket methods
  // that aren't listed here to full admins.
  privileges.admin.socketMap['admin.sortbytitle.reindex'] = 'admin:settings'

  if (!nconf.get('runJobs')) return

  // Don't await this, so big forums can start right away. A category opened in
  // the meantime has its own index rebuilt first, see getTitleSortedTids.
  reindexIfOutdated().catch(logError)
}

// Only one re-index at a time. `reindexing` covers this process and a lock in
// the database covers any others. The process that holds the lock renews it
// every now and then, so one that isn't renewed was left by a process that
// stopped halfway, and can be taken over.
let reindexing = null
const REINDEX_RUNNING = '[[category-sort-by-title:admin.reindex-running]]'
const LOCK_KEY = 'sortbytitle:lock'

async function reindexIfOutdated () {
  if (await db.get('sortbytitle') === INDEX_VERSION) return

  try {
    await reindex()
  } catch (err) {
    if (err.message !== REINDEX_RUNNING) throw err

    winston.info('[sort-by-title] Another re-index holds the lock. Checking again in a few minutes.')
    setTimeout(() => reindexIfOutdated().catch(logError), limits.lockTimeout + limits.lockRenewal).unref()
  }
}

// The sets NodeBB itself lists a category's topics from, one per sort.
const SORT_SETS = ['tids', 'tids:create', 'tids:posts', 'tids:votes', 'tids:views']
const isSortSet = (set, cid) => typeof set === 'string' && SORT_SETS.some(suffix => set === `cid:${cid}:${suffix}`)

exports.buildTopicsSortedSet = async (hookData) => {
  const { set, data } = hookData
  if (!titleSortOf(data) || !isSortable(data.cid)) return hookData

  if (Array.isArray(set)) {
    hookData.set = set.map(name => (isSortSet(name, data.cid) ? `cid:${data.cid}:tids` : name))
  } else if (isSortSet(set, data.cid)) {
    // A list another plugin has narrowed to a set of its own keeps its order:
    // swapping that for the whole category would show topics it meant to leave
    // out.
    hookData.set = isFiltered(data.query) ? `cid:${data.cid}:tids` : lexSet(data.cid)
  }

  return hookData
}

// Once any plugin listens to this hook, NodeBB leaves the whole topic id lookup
// to it, so the other sorts are handled here too, copying what
// Categories.getTopicIds does.
exports.getTopicIds = async (hookData) => {
  const { data, pinnedTids: pinnedTidsOnPage, allPinnedTids, totalPinnedCount, normalTidsToGet } = hookData

  const set = await Categories.buildTopicsSortedSet(data)
  const sort = titleSortOf(data)
  const isTitleSorted = sort && set === lexSet(data.cid)

  // Another plugin has already answered.
  if (!isTitleSorted && hookData.tids && hookData.tids.length) return hookData

  let start = data.start
  if (start > 0 && totalPinnedCount) {
    start -= totalPinnedCount - pinnedTidsOnPage.length
  }
  const stop = data.stop === -1 ? data.stop : start + normalTidsToGet - 1

  let normalTids
  if (Array.isArray(set)) {
    const weights = set.map((s, index) => (index ? 0 : 1))
    normalTids = await db.getSortedSetRevIntersect({ sets: set, start, stop, weights })
  } else if (isTitleSorted) {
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
  // the page empty, so rebuild the whole category. Halfway through that the
  // page can hold nothing but new members, though not yet the right ones.
  if (members.some(isOldMember) || upgrading.has(String(cid))) {
    await reconcileOnce(cid, true)
    range = toRange(start, stop, await db.sortedSetCard(lexSet(cid)))
    if (!range) return []
    members = await readTitleRange(cid, sort, range)
  }

  let checks = await checkMembers(cid, members)

  if (checks.some(check => check !== true)) {
    await repairMembers(cid, members, checks)
    // Removing members can leave the counts apart, and changes the size that
    // the last positions are counted back from.
    range = toRange(start, stop, await ensureInSync(cid))
    if (!range) return []
    members = await readTitleRange(cid, sort, range)
    checks = await checkMembers(cid, members)

    // Most of the index can be wrong, after an upgrade for example. The whole
    // index is being checked then, so wait for that instead of showing a page
    // with hardly any topics. This never starts a check: it would let anyone
    // who can make entries stale cause one on every read.
    if (checks.some(check => check !== true) && syncing.has(syncKey(cid, true))) {
      await reconcileOnce(cid, true)
      range = toRange(start, stop, await db.sortedSetCard(lexSet(cid)))
      if (!range) return []
      members = await readTitleRange(cid, sort, range)
      checks = await checkMembers(cid, members)
    }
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
    getTopics(tids),
  ])

  return members.map((member, index) => {
    if (!listed[index]) return null

    const wanted = memberOf(topics[index], tids[index])
    return member === wanted || wanted
  })
}

async function repairMembers (cid, members, checks) {
  const set = lexSet(cid)
  const stale = members.filter((member, index) => checks[index] !== true)
  const wanted = checks.filter(check => typeof check === 'string')

  await removeMembers(set, stale)
  if (!wanted.length) return

  // Only if it is still listed there; it may have moved since it was read.
  const listed = await db.isSortedSetMembers(`cid:${cid}:tids`, wanted.map(tidOfMember))
  await addMembers(set, wanted.filter((member, index) => listed[index]))
}

// PostgreSQL stops one of two writes that are waiting for each other, which can
// happen when two NodeBB processes correct the same entries. Writing them again
// gives the same result, so the reader doesn't have to see an error for it.
const DEADLOCK = '40P01'

async function writeIndex (write) {
  for (let tries = 1; ; tries++) {
    try {
      return await write()
    } catch (err) {
      if (err.code !== DEADLOCK || tries === 3) throw err
    }
  }
}

async function addMembers (set, members) {
  if (members.length) await writeIndex(() => db.sortedSetAdd(set, members.map(() => 0), members))
}

async function removeMembers (set, members) {
  for (let i = 0; i < members.length; i += 500) {
    await writeIndex(() => db.sortedSetRemove(set, members.slice(i, i + 500)))
  }
}

// Some changes happen without any plugin hook firing: crossposts, pins
// expiring, scheduled topics going live. Each of them changes the size of
// `cid:<cid>:tids`, so we resync the index whenever the two counts differ.
//
// The counts can also match by chance, after one crosspost was removed and
// another added, and they say nothing about titles that changed without a hook
// or while the plugin was off. A topic at the wrong place would stay there until
// someone opened the page it is wrongly on. So the first reader of a category
// after a start has the whole index checked, and so does a reader now and then:
// in small categories before the page is shown, in others in the background.
//
// Returns the size of the index.
const limits = {
  smallCategory: 2000, // topics
  checkEvery: 60 * 1000,
  checkTitlesEvery: 24 * 60 * 60 * 1000, // in categories that aren't small
  lockRenewal: 30 * 1000,
  lockTimeout: 2 * 60 * 1000,
}

async function ensureInSync (cid) {
  const [indexed, listed] = await db.sortedSetsCard([lexSet(cid), `cid:${cid}:tids`])
  const isSmall = listed <= limits.smallCategory
  const areTitlesDue = () => Date.now() - (lastTitleCheck.get(String(cid)) || 0) > (isSmall ? limits.checkEvery : limits.checkTitlesEvery)
  const isDue = isSmall && areTitlesDue()
  const isOff = indexed !== listed && !resyncedWithin(cid, RESYNC_SPACING)

  if (isDue) {
    await reconcileOnce(cid, true)
  } else if (isOff) {
    await reconcileOnce(cid)
  }

  if (!isSmall) {
    // Asked only now: the wait above may have been for a check of the titles.
    const checkTitles = areTitlesDue()
    if (checkTitles || !resyncedWithin(cid, CHECK_SPACING, limits.checkEvery)) {
      reconcileOnce(cid, checkTitles).catch(logError)
    }
  }

  return isDue || isOff ? db.sortedSetCard(lexSet(cid)) : indexed
}

// A resync reads every topic id in the category. Any member can change the
// counts without a hook, by adding and removing a crosspost, so a resync that
// took longer than SLOW_RESYNC ms waits RESYNC_SPACING times as long before
// the next one (about 8 seconds for 100,000 topics on Redis). Pages are still
// checked member by member in between. While the counts match, the wait is
// CHECK_SPACING times as long, and at least `limits.checkEvery`.
const SLOW_RESYNC = 50
const RESYNC_SPACING = 50
const CHECK_SPACING = 1000
const lastResync = new Map()
const lastTitleCheck = new Map()

function resyncedWithin (cid, spacing, atLeast = 0) {
  const last = lastResync.get(String(cid))
  if (!last) return false

  const wait = last.took > SLOW_RESYNC ? last.took * spacing : 0
  return Date.now() - last.at < Math.max(wait, atLeast)
}

// Run at most one reconcile of each kind per category, even if lots of requests
// want one.
const syncing = new Map()
const syncKey = (cid, checkTitles) => `${checkTitles ? 'titles' : 'tids'}:${cid}`

async function reconcileOnce (cid, checkTitles = false) {
  const key = String(cid)
  const running = syncKey(cid, checkTitles)

  if (!syncing.has(running)) {
    syncing.set(running, reconcile(cid, { checkTitles }).then(({ took }) => {
      if (checkTitles) {
        lastTitleCheck.set(key, Date.now())
      } else {
        lastResync.set(key, { at: Date.now(), took })
      }
    }).finally(() => syncing.delete(running)))
  }
  await syncing.get(running)
}

// Make a category's index hold exactly the topics in `cid:<cid>:tids`. With
// `checkTitles`, every member is also checked against its topic's current
// title and deleted state; otherwise only the topics that are missing, or
// indexed in the old format, are looked up.
//
// Checks of the same category run one after another. Side by side they would
// remove the same entries, which PostgreSQL can end with an error.
const lastCheck = new Map()
// The categories whose check is replacing members written before 3.0.0.
const upgrading = new Set()

function reconcile (cid, options) {
  const key = String(cid)
  const run = () => reconcileNow(cid, options)
  const check = (lastCheck.get(key) || Promise.resolve()).then(run, run)
  const done = () => {
    upgrading.delete(key)
    if (lastCheck.get(key) === check) lastCheck.delete(key)
  }

  lastCheck.set(key, check)
  check.then(done, done)
  return check
}

async function reconcileNow (cid, { checkTitles = false } = {}) {
  const started = Date.now()
  const set = lexSet(cid)
  // The index first: a topic is listed in the category before it is indexed, so
  // one posted between the two can't look like it is no longer listed.
  const members = await db.getSortedSetRange(set, 0, -1)
  const tids = isSortable(cid) ? await db.getSortedSetRange(`cid:${cid}:tids`, 0, -1) : []

  const listed = new Set(tids.map(String))
  const membersOf = new Map()
  const unlisted = []
  const outdated = []

  members.forEach((member) => {
    const tid = tidOfMember(member)
    if (isOldMember(member)) {
      outdated.push(member)
    } else if (!listed.has(tid)) {
      unlisted.push(member)
    } else {
      if (!membersOf.has(tid)) membersOf.set(tid, [])
      membersOf.get(tid).push(member)
    }
  })

  if (outdated.length) upgrading.add(String(cid))

  const toCheck = checkTitles ?
    [...listed] :
    [...listed].filter(tid => !membersOf.has(tid) || membersOf.get(tid).length > 1)

  let added = 0
  let removed = 0
  // Add first, so that a page read in between isn't short of topics.
  const write = async (remove, add) => {
    await addMembers(set, add)
    await removeMembers(set, remove)
    added += add.length
    removed += remove.length
  }

  await write(unlisted, [])

  // Write right after reading each batch. In a big category a check takes
  // seconds, and a topic can be deleted or restored again in that time.
  for (let i = 0; i < toCheck.length; i += 500) {
    const chunk = toCheck.slice(i, i + 500)
    const topics = await getTopics(chunk)
    const wrong = []
    const add = []

    chunk.forEach((tid, index) => {
      const wanted = memberOf(topics[index], tid)
      const current = membersOf.get(tid) || []

      wrong.push(...current.filter(member => member !== wanted))
      if (!current.includes(wanted)) add.push(wanted)
    })
    await write(wrong, add)
  }

  // After an upgrade these are the whole index, so they stay until every topic
  // has its new entry.
  await write(outdated, [])

  // Without the time spent waiting for another check.
  return { added, removed, took: Date.now() - started }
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
async function syncTopic (tid, cids, topic, oldMembers) {
  const wanted = memberOf(topic, tid)
  const old = oldMembers.filter(member => member !== wanted)

  await Promise.all(cids.map(async (cid) => {
    const set = lexSet(cid)
    const listed = await db.isSortedSetMember(`cid:${cid}:tids`, tid)

    await removeMembers(set, old)

    if (listed) {
      await addMembers(set, [wanted])
    } else {
      await removeMembers(set, [wanted])
    }
  }))
}

// Show the title sort as the selected one in the category's sort menu, unless
// a filter means the list is not in title order.
exports.categoryBuild = async (hookData) => {
  const { req, templateData } = hookData
  if (!req || !templateData) return hookData

  const { query } = req
  // Only needed when the query doesn't say. NodeBB caches these.
  const settings = sortInQuery(query) ? null : await User.getSettings(req.uid)
  // NodeBB takes some saved title sorts as they are, with a label it has no
  // translation for. Older versions only set the label.
  const saved = Object.keys(SORTS).find(name => templateData.sortOption === name ||
    templateData.sortOptionLabel === `[[topic:${name.replace('_', '-')}]]`)
  const sort = titleSort({ query, settings, sort: saved, isPage: true })

  if (sort && !isFiltered(query)) {
    templateData.sortOption = sort
    templateData.sortOptionLabel = SORTS[sort]
  } else if (sort || saved) {
    // Filtered lists, see isFiltered, and what NodeBB falls back to for a sort
    // it doesn't know.
    templateData.sortOption = 'recently_replied'
    templateData.sortOptionLabel = '[[topic:recently-replied]]'
  }

  return hookData
}

async function reindex () {
  if (reindexing) throw new Error(REINDEX_RUNNING)

  reindexing = (async () => {
    await acquireLock()
    const renewal = setInterval(() => renewLock().catch(logError), limits.lockRenewal)
    try {
      await runReindex()
    } finally {
      clearInterval(renewal)
      await db.delete(LOCK_KEY)
    }
  })()

  try {
    return await reindexing
  } finally {
    reindexing = null
  }
}

const renewLock = () => db.setObjectField(LOCK_KEY, 'renewedAt', Date.now())

async function acquireLock (retry = true) {
  const holders = await db.incrObjectField(LOCK_KEY, 'holders')
  if (holders === 1) return renewLock()

  const renewedAt = parseInt(await db.getObjectField(LOCK_KEY, 'renewedAt'), 10)
  if (!renewedAt) {
    // Another process just took the lock, or stopped before recording the
    // time. Start the clock now so it expires either way.
    await renewLock()
  } else if (retry && Date.now() - renewedAt > limits.lockTimeout) {
    winston.warn('[sort-by-title] Taking over a re-index lock left by a process that stopped.')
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
      getTopics(tids),
      db.getSortedSetsMembers(tids.map(tid => `tid:${tid}:crossposts`)),
    ])
    topics.forEach(topic => topic && isSortable(topic.cid) && cids.add(String(topic.cid)))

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
exports.topicSave = async ({ topic }) => updateTopic(topic && topic.tid)

// Fired after an edit is saved, with the title from before the edit.
exports.topicEdit = async ({ topic }) => {
  if (!topic || !topic.title) return

  await updateTopic(topic.tid, { oldTitle: topic.oldTitle })
}

exports.topicMove = async ({ tid, fromCid }) => updateTopic(tid, { fromCid })

// Pinned topics are not in the index; unpinned ones are.
exports.topicPin = async ({ topic }) => updateTopic(topic && topic.tid)

// A deleted topic moves to the end of the list, and back when it is restored.
exports.topicDelete = async ({ topic }) => updateTopic(topic && topic.tid)
exports.topicRestore = exports.topicDelete

// A merge deletes the other topics without the hook above.
exports.topicMerge = async ({ otherTids }) => {
  for (const tid of otherTids || []) await updateTopic(tid)
}

// Bring the index up to date with a topic, in every category that lists it.
async function updateTopic (tid, { oldTitle, fromCid } = {}) {
  const topic = tid && await getTopic(tid)
  if (!topic) return

  const cids = await getTopicCids(tid, topic.cid)
  if (isSortable(fromCid)) cids.push(String(fromCid))

  const old = [lexMember(topic.title, tid), deletedMember(tid)]
  if (oldTitle !== undefined) old.push(...membersOfTitle(oldTitle, tid))

  await syncTopic(tid, [...new Set(cids)], topic, old)
}

// The crossposts of a purged topic are already gone when this fires, so those
// categories are cleaned up the next time their counts are compared.
exports.topicsPurge = async ({ topics }) => {
  await Promise.all((topics || [])
    .filter(topic => topic && topic.tid && isSortable(topic.cid))
    .map(topic => removeMembers(lexSet(topic.cid), [...membersOfTitle(topic.title, topic.tid), deletedMember(topic.tid)])))
}

exports.categoryDelete = async ({ cid }) => {
  await writeIndex(() => db.delete(lexSet(cid)))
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
exports._internals = { sortKey, lexMember, deletedMember, tidOfMember, reconcile, reindex, reindexIfOutdated, lexSet, lastResync, lastTitleCheck, limits }
