// Sort by Title

const Categories   = require.main.require('./src/categories')
const Topics       = require.main.require('./src/topics')
const SocketAdmin  = require.main.require('./src/socket.io/admin')
const db           = require.main.require('./src/database')
const routeHelpers = require.main.require('./src/routes/helpers')
const meta         = require.main.require('./src/meta')
const batch        = require.main.require('./src/batch')

const winston = require.main.require('winston')
const nconf   = require.main.require('nconf')

// Bump to have every forum re-index its topics on the next start.
const INDEX_VERSION = '2.0.0'

const SORTS = { a_z: 'A-Z', z_a: 'Z-A' }

// Each category has a sorted set `cid:<cid>:tids:lex` whose members are
// `<title slug>:<tid>`, all with score 0, so that a lexical range query
// returns the topics in title order.
const lexSet = cid => `cid:${cid}:tids:lex`
const lexMember = ({ slug, tid }) => `${String(slug).split('/').slice(1).join('/')}:${tid}`
const tidOfMember = member => member.slice(member.lastIndexOf(':') + 1)

// NodeBB only accepts its own sort names in `data.sort` and replaces anything
// else with the forum default, so the requested sort is read from the query.
const titleSort = (data) => {
  const sort = (data && data.query && data.query.sort) || (data && data.sort)
  return Object.hasOwn(SORTS, sort) ? sort : null
}

exports.init = async ({ router }) => {
  routeHelpers.setupAdminPageRoute(router, '/admin/plugins/category-sort-by-title', (req, res) => {
    res.render('admin/plugins/category-sort-by-title', { title: 'Category Sort by Title' })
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
  db.get('sortbytitle').then((version) => {
    if (version !== INDEX_VERSION) return reindex()
  }).catch(err => winston.error(`[sort-by-title] ${err.stack}`))
}

exports.buildTopicsSortedSet = async (hookData) => {
  // With a tag or author filter NodeBB intersects several sets by score, which
  // the title index cannot take part in, so those lists keep their usual order.
  if (titleSort(hookData.data) && !Array.isArray(hookData.set)) {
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
    normalTids = await getTitleSortedTids(data.cid, sort, start, stop, allPinnedTids)
  } else {
    normalTids = await db.getSortedSetRevRange(set, start, stop)
  }

  const pinned = new Set(allPinnedTids.map(String))
  normalTids = normalTids.filter(tid => !pinned.has(String(tid)))

  hookData.tids = pinnedTidsOnPage.concat(normalTids)
  return hookData
}

// The tids at positions `start` to `stop` of a category's topics in title
// order, not counting its pinned topics.
//
// The index holds pinned topics too, since NodeBB can pin and unpin without
// telling plugins. They are shown at the top of the first page, so here they
// are stepped over: without that, every page that a pinned topic falls on by
// its title would come up one topic short.
async function getTitleSortedTids (cid, sort, start, stop, pinnedTids) {
  const set = lexSet(cid)
  const reverse = sort === 'z_a'
  const range = (from, count) => (reverse ?
    db.getSortedSetRevRangeByLex(set, '+', '-', from, count) :
    db.getSortedSetRangeByLex(set, '-', '+', from, count))

  let pinnedMembers = []
  if (pinnedTids.length) {
    const pinned = await Topics.getTopicsFields(pinnedTids, ['tid', 'slug'])
    pinnedMembers = pinned.filter(topic => topic && topic.slug).map(lexMember)
  }

  if (!pinnedMembers.length) {
    const members = await range(start, stop === -1 ? -1 : stop - start + 1)
    return members.map(tidOfMember)
  }

  // Positions of the pinned topics in the order being shown: how many topics
  // come before each. A pinned topic that is not in the index has no position.
  const isIndexed = await db.isSortedSetMembers(set, pinnedMembers)
  pinnedMembers = pinnedMembers.filter((member, index) => isIndexed[index])
  const ranks = await Promise.all(pinnedMembers.map(member => (reverse ?
    db.sortedSetLexCount(set, `(${member}`, '+') :
    db.sortedSetLexCount(set, '-', `(${member}`))))
  ranks.sort((a, b) => a - b)

  // Move the start past every pinned topic that comes before it.
  let from = start
  ranks.forEach((rank) => {
    if (rank <= from) from += 1
  })

  // Enough to still fill the page once the pinned topics on it are left out.
  const count = stop === -1 ? -1 : stop - start + 1
  const members = await range(from, count === -1 ? -1 : count + pinnedMembers.length)
  const isPinned = new Set(pinnedMembers)
  const normal = members.filter(member => !isPinned.has(member))

  return (count === -1 ? normal : normal.slice(0, count)).map(tidOfMember)
}

// Show the title sort as the selected one in the category's sort menu.
exports.categoryBuild = async (hookData) => {
  const sort = titleSort({ query: hookData.req && hookData.req.query })

  if (sort && hookData.templateData) {
    hookData.templateData.sortOption = sort
    hookData.templateData.sortOptionLabel = SORTS[sort]
  }

  return hookData
}

async function reindex () {
  winston.info('[sort-by-title] Re-indexing topics...')

  const cids = await db.getSortedSetRange('categories:cid', 0, -1)
  await db.deleteAll(cids.map(lexSet))

  await batch.processSortedSet('topics:tid', async (tids) => {
    const topics = await Topics.getTopicsFields(tids, ['tid', 'cid', 'slug'])

    await Promise.all(topics
      .filter(topic => topic && topic.cid && topic.slug)
      .map(topic => db.sortedSetAdd(lexSet(topic.cid), 0, lexMember(topic))))
  }, { batch: 500 })

  await db.set('sortbytitle', INDEX_VERSION)
  // Left over from versions before 2.0.0.
  await db.delete('sortbytitle:purged')

  winston.info('[sort-by-title] Finished re-indexing topics.')
}

// Fired for every new topic, including forks and topics from other servers.
exports.topicSave = async ({ topic }) => {
  if (!topic || !topic.slug) return

  await db.sortedSetAdd(lexSet(topic.cid), 0, lexMember(topic))
}

// Fired before an edited topic is saved, while the old slug can still be read.
exports.topicEdit = async (hookData) => {
  const { tid, slug } = hookData.topic

  if (slug) {
    const old = await Topics.getTopicFields(tid, ['tid', 'cid', 'slug'])

    if (old.slug && old.slug !== slug) {
      await db.sortedSetRemove(lexSet(old.cid), lexMember(old))
      await db.sortedSetAdd(lexSet(old.cid), 0, lexMember({ slug, tid }))
    }
  }

  return hookData
}

exports.topicsPurge = async ({ topics }) => {
  await Promise.all((topics || [])
    .filter(topic => topic && topic.slug)
    .map(topic => db.sortedSetRemove(lexSet(topic.cid), lexMember(topic))))
}

exports.topicMove = async ({ tid, fromCid, toCid }) => {
  const slug = await Topics.getTopicField(tid, 'slug')
  if (!slug) return

  await db.sortedSetRemove(lexSet(fromCid), lexMember({ slug, tid }))
  await db.sortedSetAdd(lexSet(toCid), 0, lexMember({ slug, tid }))
}

exports.categoryDelete = async ({ cid }) => {
  await db.delete(lexSet(cid))
}

exports.adminBuild = async (header) => {
  header.plugins.push({
    route: '/plugins/category-sort-by-title',
    icon: 'fa-arrow-down-a-z',
    name: 'Category Sort by Title',
  })

  return header
}
