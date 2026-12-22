'use strict'

// Run from a NodeBB checkout that has this plugin in node_modules and a
// `test_database` in config.json:
//   npx mocha node_modules/nodebb-plugin-category-sort-by-title/test/index.js

const assert = require('assert')
const path = require('path')

// Mocha is the main module here, and newer versions load test files without
// one at all, so give the plugin and these tests the `nodebb.require` that
// NodeBB sets up when it runs.
const nodebbRoot = process.cwd()
globalThis.nodebb = globalThis.nodebb || {
  require: request => require(request.startsWith('.') ?
    path.join(nodebbRoot, request) :
    require.resolve(request, { paths: [nodebbRoot] })),
}

const db = globalThis.nodebb.require('./test/mocks/databasemock')
const plugins = globalThis.nodebb.require('./src/plugins')
const categories = globalThis.nodebb.require('./src/categories')
const topics = globalThis.nodebb.require('./src/topics')
const posts = globalThis.nodebb.require('./src/posts')
const user = globalThis.nodebb.require('./src/user')
const groups = globalThis.nodebb.require('./src/groups')
const privileges = globalThis.nodebb.require('./src/privileges')

const pluginJson = require('../plugin.json')
const library = require('../library')

const { sortKey, lexMember, deletedMember, tidOfMember, reindex, lexSet, lastResync, lastTitleCheck } = library._internals

describe('nodebb-plugin-category-sort-by-title', () => {
  let adminUid
  let userUid

  before(async () => {
    pluginJson.hooks
      .filter(({ hook }) => hook !== 'static:app.load')
      .forEach(({ hook, method }) => {
        assert.strictEqual(typeof library[method], 'function', `${method} is missing`)
        plugins.hooks.register(pluginJson.id, { hook, method: library[method] })
      })

    adminUid = await user.create({ username: 'sortadmin' })
    userUid = await user.create({ username: 'sortuser' })
    await groups.join('administrators', adminUid)
  })

  async function createCategory (name) {
    const { cid } = await categories.create({ name })
    return cid
  }

  async function post (cid, title, extra = {}) {
    const { topicData } = await topics.post({ uid: adminUid, cid, title, content: 'Some content here', ...extra })
    return topicData.tid
  }

  // Every topic id in a category, page by page, as a visitor would see them.
  async function list (cid, sort, { perPage = 3, uid = userUid } = {}) {
    const { topic_count: count } = await categories.getCategoryFields(cid, ['topic_count'])
    const seen = []
    for (let start = 0; start < count + perPage; start += perPage) {
      const tids = await categories.getTopicIds({
        cid, uid, start, stop: start + perPage - 1, sort, query: { sort },
      })
      seen.push(...tids.map(String))
    }
    return seen
  }

  async function titlesOf (tids) {
    const data = await topics.getTopicsFields(tids, ['title'])
    return data.map(topic => topic.title)
  }

  describe('sort key', () => {
    it('sorts a title before longer titles that start with it', () => {
      const members = ['Apple pie', 'Apple 2', 'Apple', 'Apples'].map((title, i) => lexMember(title, i + 1))
      const sorted = [...members].sort()
      assert.deepStrictEqual(sorted.map(tidOfMember), ['3', '2', '1', '4'])
    })

    it('ignores accents, case and punctuation', () => {
      assert.strictEqual(sortKey('Éclair'), 'eclair')
      assert.strictEqual(sortKey('[SOLVED]  Foo -- bar!'), 'solved foo bar')
      assert.strictEqual(sortKey('Tom & Jerry'), 'tom jerry')
      assert.strictEqual(sortKey('🎉🎉'), '')
      assert.strictEqual(sortKey('Łódź Straße'), 'lodz strasse')
    })

    it('keeps the vowels of scripts that write them as marks', () => {
      for (const words of [['कल', 'काल', 'कील'], ['กา', 'กี', 'กู'], ['কল', 'কাল', 'কিল'], ['கல்', 'கால்']]) {
        assert.strictEqual(new Set(words.map(sortKey)).size, words.length, words.join())
      }
      // Optional vowel points are still ignored.
      assert.strictEqual(sortKey('שָׁלוֹם'), sortKey('שלום'))
      assert.strictEqual(sortKey('سَلَام'), sortKey('سلام'))
    })

    it('reads the tid of members written by 2.x', () => {
      assert.strictEqual(tidOfMember('some-title:42'), '42')
      assert.strictEqual(tidOfMember('1200-things:42'), '42')
      assert.strictEqual(tidOfMember(lexMember('', 7)), '7')
      assert.strictEqual(tidOfMember(lexMember('x', 'a0b1-uuid')), 'a0b1-uuid')
      assert.strictEqual(tidOfMember(lexMember('some: title', 42)), '42')
      assert.strictEqual(tidOfMember(deletedMember(42)), '42')
    })
  })

  describe('category lists', () => {
    let cid
    const tids = {}
    const titles = ['banana', 'Apple pie', 'Zebra', 'Apple', 'Éclair', 'cherry', 'Apple 2', 'date', 'fig']

    before(async () => {
      cid = await createCategory('Sort test')
      for (const title of titles) {
        tids[title] = String(await post(cid, title))
      }
    })

    it('lists topics A-Z', async () => {
      const listed = await list(cid, 'a_z')
      assert.deepStrictEqual(await titlesOf(listed),
        ['Apple', 'Apple 2', 'Apple pie', 'banana', 'cherry', 'date', 'Éclair', 'fig', 'Zebra'])
    })

    it('lists topics Z-A', async () => {
      const listed = await list(cid, 'z_a')
      assert.deepStrictEqual(await titlesOf(listed),
        ['Zebra', 'fig', 'Éclair', 'date', 'cherry', 'banana', 'Apple pie', 'Apple 2', 'Apple'])
    })

    it('shows pinned topics first and every other topic once', async () => {
      await topics.tools.pin(tids.cherry, adminUid)
      await topics.tools.pin(tids.Zebra, adminUid)

      for (const perPage of [1, 2, 3, 4, 20]) {
        const listed = await titlesOf(await list(cid, 'a_z', { perPage }))
        assert.deepStrictEqual(listed.slice(2), ['Apple', 'Apple 2', 'Apple pie', 'banana', 'date', 'Éclair', 'fig'], `perPage ${perPage}`)
        assert.deepStrictEqual([...listed.slice(0, 2)].sort(), ['Zebra', 'cherry'])
      }

      await topics.tools.unpin(tids.cherry, adminUid)
      await topics.tools.unpin(tids.Zebra, adminUid)
      const listed = await titlesOf(await list(cid, 'a_z'))
      assert.strictEqual(listed.length, titles.length)
    })

    it('moves a renamed topic', async () => {
      const mainPid = await topics.getTopicField(tids.banana, 'mainPid')
      await posts.edit({ pid: mainPid, uid: adminUid, title: 'Aardvark', content: 'Some content here' })

      const listed = await titlesOf(await list(cid, 'a_z'))
      assert.strictEqual(listed[0], 'Aardvark')
      assert.strictEqual(listed.length, titles.length)
    })

    it('catches up with a title changed without a hook', async () => {
      await topics.setTopicFields(tids.fig, { title: 'Aaa fig', slug: `${tids.fig}/aaa-fig` })

      await list(cid, 'a_z') // sees the stale member and fixes it
      await new Promise(resolve => setTimeout(resolve, 200))

      const listed = await titlesOf(await list(cid, 'a_z'))
      assert.strictEqual(listed[0], 'Aaa fig')
      assert.strictEqual(listed.length, titles.length)
    })

    it('follows a topic moved to another category', async () => {
      const other = await createCategory('Other')
      await topics.tools.move(tids.date, { cid: other, uid: adminUid })

      assert.ok(!(await list(cid, 'a_z')).includes(tids.date))
      assert.deepStrictEqual(await list(other, 'a_z'), [tids.date])
    })

    it('drops a purged topic', async () => {
      await topics.purgePostsAndTopic(tids.Zebra, adminUid)
      assert.ok(!(await list(cid, 'a_z')).includes(tids.Zebra))
      assert.ok(!(await db.getSortedSetRange(lexSet(cid), 0, -1)).some(member => tidOfMember(member) === tids.Zebra))
    })
  })

  describe('titles with codes in them', () => {
    // NodeBB before 4.14 escapes titles in some places and not in others.
    it('sorts them by what is typed, from the first page read on', async () => {
      const cid = await createCategory('Codes')
      for (const title of ['&amp; in HTML', '[[Guide:start]] here', 'Bananas', 'Help', 'Tom & Jerry']) await post(cid, title)
      await new Promise(resolve => setTimeout(resolve, 100))

      const byKey = ['&amp; in HTML', 'Bananas', '[[Guide:start]] here', 'Help', 'Tom & Jerry']
      const tids = await list(cid, 'a_z', { perPage: 2 })
      const titles = await db.getObjectsFields(tids.map(tid => `topic:${tid}`), ['title'])
      assert.deepStrictEqual(titles.map(topic => topic.title), byKey)
    })

    it('leaves no old place behind when they are renamed', async () => {
      const cid = await createCategory('Codes renamed')
      const tid = String(await post(cid, 'Tom & "[[a:b]]"'))
      const mainPid = await topics.getTopicField(tid, 'mainPid')
      await posts.edit({ pid: mainPid, uid: adminUid, title: 'Jerry & <b>', content: 'Some content here' })
      await new Promise(resolve => setTimeout(resolve, 100))

      assert.deepStrictEqual(await db.getSortedSetRange(lexSet(cid), 0, -1), [lexMember('Jerry & <b>', tid)])
    })
  })

  describe('crossposts', () => {
    it('lists a crossposted topic in both categories, and drops it when the crosspost is removed', async () => {
      const from = await createCategory('Crosspost from')
      const to = await createCategory('Crosspost to')
      await post(to, 'Already here')
      const tid = String(await post(from, 'Crossposted'))

      await topics.crossposts.add(tid, to, 0)
      assert.deepStrictEqual(await titlesOf(await list(to, 'a_z')), ['Already here', 'Crossposted'])

      await topics.crossposts.remove(tid, to, adminUid)
      assert.deepStrictEqual(await titlesOf(await list(to, 'a_z')), ['Already here'])
    })
  })

  describe('stale index', () => {
    it('never lists a topic the category no longer lists, even when the counts match', async () => {
      const open = await createCategory('Stale open')
      const hidden = await createCategory('Stale hidden')
      await post(open, 'Visible')
      const secret = String(await post(hidden, 'Secret'))
      const other = String(await post(hidden, 'Other'))

      // The index of `open` keeps a member for `secret`, which it does not
      // list, and misses `other`, which it does: same count, wrong topics.
      await db.sortedSetAdd(lexSet(open), 0, lexMember('Secret', secret))
      await db.sortedSetAdd(`cid:${open}:tids`, Date.now(), other)

      const listed = await list(open, 'a_z')
      assert.ok(!listed.includes(secret))
      assert.deepStrictEqual(await titlesOf(listed), ['Other', 'Visible'])
      assert.ok(!(await db.getSortedSetRange(lexSet(open), 0, -1)).some(member => tidOfMember(member) === secret))
    })

    it('notices one crosspost removed and another added, though the counts match', async () => {
      const from = await createCategory('Swap from')
      const to = await createCategory('Swap to')
      for (const title of ['b1', 'b2', 'b3', 'b4']) await post(to, title)
      const last = await post(from, 'zz removed')
      const first = String(await post(from, 'aa added'))
      await topics.crossposts.add(last, to, 0)
      await list(to, 'a_z')

      await topics.crossposts.remove(last, to, adminUid)
      await topics.crossposts.add(first, to, 0)
      lastTitleCheck.delete(String(to)) // as if the last check was a while ago

      const tids = await categories.getTopicIds({ cid: to, uid: userUid, start: 0, stop: 1, sort: 'a_z', query: { sort: 'a_z' } })
      assert.deepStrictEqual(await titlesOf(tids), ['aa added', 'b1'])
    })

    it('puts topics renamed while the plugin was off in place on the first read', async () => {
      const cid = await createCategory('Renamed while off')
      const tids = []
      for (const title of ['b', 'c', 'd', 'z']) tids.push(await post(cid, title))
      await list(cid, 'a_z')

      await topics.setTopicFields(tids[3], { title: 'aardvark' })
      lastTitleCheck.delete(String(cid)) // empty after a restart

      const page = await categories.getTopicIds({ cid, uid: userUid, start: 0, stop: 1, sort: 'a_z', query: { sort: 'a_z' } })
      assert.deepStrictEqual(await titlesOf(page), ['aardvark', 'b'])
    })

    it('shows a full Z-A page when stale and deleted topics are both on it', async () => {
      const from = await createCategory('Stale and deleted from')
      const cid = await createCategory('Stale and deleted')
      const tids = {}
      for (const title of ['a', 'b', 'c', 'x1', 'x2']) tids[title] = String(await post(cid, title))
      const gone = await post(from, 'q gone')
      await topics.crossposts.add(gone, cid, 0)
      await topics.delete(tids.x1, adminUid)
      await topics.delete(tids.x2, adminUid)
      await list(cid, 'z_a')

      // As if a slow resync just finished, so this one isn't done up front.
      lastResync.set(String(cid), { at: Date.now(), took: 1000 })
      await topics.crossposts.remove(gone, cid, adminUid)

      const deleted = [tids.x1, tids.x2].sort((x, y) => (deletedMember(x) < deletedMember(y) ? -1 : 1))
      const page = await categories.getTopicIds({ cid, uid: userUid, start: 0, stop: 3, sort: 'z_a', query: { sort: 'z_a' } })
      assert.deepStrictEqual(page.map(String), [tids.c, tids.b, tids.a, deleted[0]])
      lastResync.delete(String(cid))
    })

    it('lists full pages from an index written by 2.x that is not re-indexed yet', async () => {
      const cid = await createCategory('Old index')
      const titles = ['Zebra', '1200 things', 'Apple', 'Banana', 'Fig', 'Éclair']
      const tids = []
      for (const title of titles) tids.push(await post(cid, title))

      const sorted = ['1200 things', 'Apple', 'Banana', 'Éclair', 'Fig', 'Zebra']
      for (const [sort, wanted] of [['a_z', sorted], ['z_a', [...sorted].reverse()]]) {
        const slugs = await topics.getTopicsFields(tids, ['slug'])
        await db.delete(lexSet(cid))
        await db.sortedSetAdd(lexSet(cid), tids.map(() => 0), tids.map((tid, i) => `${slugs[i].slug.split('/')[1]}:${tid}`))

        // Whether the category was just checked or not.
        if (sort === 'a_z') lastTitleCheck.delete(String(cid))
        assert.deepStrictEqual(await titlesOf(await list(cid, sort, { perPage: 2 })), wanted)
      }
    })

    it('settles when the category still lists a purged topic', async () => {
      const cid = await createCategory('Leftover')
      const apple = String(await post(cid, 'Apple'))
      const zebra = String(await post(cid, 'Zebra'))
      await db.sortedSetAdd(`cid:${cid}:tids`, Date.now(), 987654)

      for (const [sort, wanted] of [['a_z', [apple, zebra]], ['z_a', [zebra, apple]]]) {
        const tids = await categories.getTopicIds({ cid, uid: userUid, start: 0, stop: 1, sort, query: { sort } })
        assert.deepStrictEqual(tids.map(String), wanted)

        await list(cid, sort)
        assert.strictEqual(await db.sortedSetCard(lexSet(cid)), 3)
      }

      lastResync.delete(String(cid))
      await list(cid, 'a_z')
      assert.ok(!lastResync.has(String(cid)), 'resynced again')
    })

    it('ignores a sort given as an array', async () => {
      const { templateData } = await library.categoryBuild({ req: { query: { sort: ['a_z'] } }, templateData: { sortOption: 'recently_replied' } })
      assert.strictEqual(templateData.sortOption, 'recently_replied')
    })
  })

  describe('deleted topics', () => {
    // Readers without view_deleted see a deleted topic without its title, so
    // its place in the list must not depend on that title.
    let cid
    const tids = {}

    // NodeBB fires the delete and restore hooks without waiting for them.
    const toggle = async (method, tid) => {
      await topics.tools[method](tid, adminUid)
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    before(async () => {
      cid = await createCategory('Deleted')
      for (const title of ['Apple', 'Mango', 'Hidden plans', 'Zucchini']) {
        tids[title] = String(await post(cid, title))
      }
    })

    it('lists a deleted topic last in both orders, and back in place once restored', async () => {
      await toggle('delete', tids['Hidden plans'])

      assert.deepStrictEqual(await list(cid, 'a_z'), [tids.Apple, tids.Mango, tids.Zucchini, tids['Hidden plans']])
      assert.deepStrictEqual(await list(cid, 'z_a'), [tids.Zucchini, tids.Mango, tids.Apple, tids['Hidden plans']])
      for (const perPage of [1, 2, 3]) {
        assert.deepStrictEqual(await list(cid, 'z_a', { perPage }), [tids.Zucchini, tids.Mango, tids.Apple, tids['Hidden plans']], `perPage ${perPage}`)
      }

      await toggle('restore', tids['Hidden plans'])
      assert.deepStrictEqual(await list(cid, 'a_z'), [tids.Apple, tids['Hidden plans'], tids.Mango, tids.Zucchini])
    })

    it('keeps a deleted topic last when it is renamed', async () => {
      await toggle('delete', tids.Mango)
      const mainPid = await topics.getTopicField(tids.Mango, 'mainPid')
      await posts.edit({ pid: mainPid, uid: adminUid, title: 'Aaa renamed', content: 'Some content here' })

      assert.deepStrictEqual((await list(cid, 'a_z')).pop(), tids.Mango)
      await toggle('restore', tids.Mango)
      assert.deepStrictEqual((await list(cid, 'a_z'))[0], tids.Mango)
    })

    it('never shows a topic deleted without a hook at its title\'s place', async () => {
      // Merges delete topics this way.
      await topics.delete(tids.Apple, adminUid)

      for (const perPage of [1, 2, 3, 4]) {
        const tidsOnFirstPage = await categories.getTopicIds({
          cid, uid: userUid, start: 0, stop: perPage - 1, sort: 'a_z', query: { sort: 'a_z' },
        })
        assert.ok(!tidsOnFirstPage.map(String).includes(tids.Apple) || perPage === 4, `perPage ${perPage}`)
      }
      assert.deepStrictEqual((await list(cid, 'a_z')).pop(), tids.Apple)
      await topics.restore(tids.Apple)
    })

    it('pages through several deleted topics the same way in both orders', async () => {
      const cid = await createCategory('Deleted paging')
      const own = {}
      for (const title of ['e', 'b', 'd', 'a', 'c']) own[title] = String(await post(cid, title))
      await toggle('delete', own.b)
      await toggle('delete', own.d)

      const deleted = [own.b, own.d].sort((x, y) => (deletedMember(x) < deletedMember(y) ? -1 : 1))
      for (const perPage of [1, 2, 3, 4, 5]) {
        assert.deepStrictEqual(await list(cid, 'a_z', { perPage }), [own.a, own.c, own.e, ...deleted], `A-Z perPage ${perPage}`)
        assert.deepStrictEqual(await list(cid, 'z_a', { perPage }), [own.e, own.c, own.a, ...deleted], `Z-A perPage ${perPage}`)
      }
    })

    it('drops a deleted topic when it is purged', async () => {
      await toggle('delete', tids.Zucchini)
      await topics.purgePostsAndTopic(tids.Zucchini, adminUid)
      await new Promise(resolve => setTimeout(resolve, 100))
      assert.ok(!(await db.getSortedSetRange(lexSet(cid), 0, -1)).some(member => tidOfMember(member) === tids.Zucchini))
    })

    it('is indexed apart from the titles on a re-index', async () => {
      await toggle('delete', tids['Hidden plans'])
      await db.delete(lexSet(cid))
      await reindex()

      const members = await db.getSortedSetRange(lexSet(cid), 0, -1)
      assert.ok(members.includes(deletedMember(tids['Hidden plans'])))
      assert.ok(!members.includes(lexMember('Hidden plans', tids['Hidden plans'])))
    })
  })

  describe('positions', () => {
    let cid
    const tids = {}

    before(async () => {
      cid = await createCategory('Positions')
      for (const title of ['b', 'c', 'a']) tids[title] = String(await post(cid, title))
    })

    const getTids = async (start, stop, sort = 'a_z') => (await categories.getTopicIds({
      cid, uid: userUid, start, stop, sort, query: { sort },
    })).map(String)

    it('counts negative positions back from the end, as NodeBB does', async () => {
      assert.deepStrictEqual(await getTids(-2, -1), [tids.b, tids.c])
      assert.deepStrictEqual(await getTids(-3, -2, 'z_a'), [tids.c, tids.b])
      assert.deepStrictEqual(await getTids(0, -1), [tids.a, tids.b, tids.c])
    })

    it('gives nothing for positions outside the list', async () => {
      assert.deepStrictEqual(await getTids(-40, -21), [])
      assert.deepStrictEqual(await getTids(3e9, 3e9 + 19), [])
      assert.deepStrictEqual(await getTids(3, 22, 'z_a'), [])
    })
  })

  describe('other plugins', () => {
    it('leaves a list another plugin narrowed to its own set alone', async () => {
      const cid = await createCategory('Narrowed')
      await post(cid, 'b hidden')
      const shown = String(await post(cid, 'a shown'))
      await db.sortedSetAdd(`cid:${cid}:tids:narrowed`, 1, shown)

      const narrow = async (hookData) => {
        if (String(hookData.data.cid) === String(cid)) hookData.set = `cid:${cid}:tids:narrowed`
        return hookData
      }
      plugins.hooks.register('test-narrow', { hook: 'filter:categories.buildTopicsSortedSet', method: narrow, priority: 5 })
      try {
        assert.deepStrictEqual(await list(cid, 'a_z'), [shown])
      } finally {
        plugins.hooks.unregister('test-narrow', 'filter:categories.buildTopicsSortedSet', narrow)
      }
    })
  })

  describe('other plugins answering first', () => {
    it('keeps the topics another plugin has already picked, except for the title sorts', async () => {
      const cid = await createCategory('Picked')
      const b = String(await post(cid, 'b'))
      const a = String(await post(cid, 'a'))

      const pick = async (hookData) => {
        if (String(hookData.data.cid) === String(cid)) hookData.tids = [b]
        return hookData
      }
      plugins.hooks.register('test-pick', { hook: 'filter:categories.getTopicIds', method: pick, priority: 5 })
      // NodeBB only sorts them by priority when it starts.
      plugins.loadedHooks['filter:categories.getTopicIds'].sort((x, y) => x.priority - y.priority)
      try {
        const get = query => categories.getTopicIds({ cid, uid: userUid, start: 0, stop: 9, sort: 'recently_replied', query })
        assert.deepStrictEqual((await get({})).map(String), [b])
        assert.deepStrictEqual((await get({ sort: 'a_z' })).map(String), [a, b])
      } finally {
        plugins.hooks.unregister('test-pick', 'filter:categories.getTopicIds', pick)
      }
    })
  })

  describe('resync spacing', () => {
    it('spaces out slow resyncs, but still drops topics the category stopped listing', async () => {
      const from = await createCategory('Spacing from')
      const to = await createCategory('Spacing to')
      const here = String(await post(to, 'Already here'))
      const tid = String(await post(from, 'Crossposted'))
      await list(to, 'a_z')

      // As if the last resync of `to` took a second, a moment ago.
      lastResync.set(String(to), { at: Date.now(), took: 1000 })
      await topics.crossposts.add(tid, to, 0)
      assert.deepStrictEqual(await list(to, 'a_z'), [here])

      lastResync.delete(String(to))
      assert.deepStrictEqual(await list(to, 'a_z'), [here, tid])

      lastResync.set(String(to), { at: Date.now(), took: 1000 })
      await topics.crossposts.remove(tid, to, adminUid)
      assert.deepStrictEqual(await list(to, 'a_z'), [here])
      lastResync.delete(String(to))
    })
  })

  describe('scheduled topics', () => {
    it('are not listed for users who cannot see them', async () => {
      const cid = await createCategory('Scheduled')
      await post(cid, 'Published')
      const scheduled = String(await post(cid, 'Scheduled', { timestamp: Date.now() + 3600000 }))

      const canSchedule = await privileges.categories.can('topics:schedule', cid, userUid)
      assert.strictEqual(canSchedule, false)

      assert.deepStrictEqual(await titlesOf(await list(cid, 'a_z')), ['Published'])
      assert.ok((await list(cid, 'a_z', { uid: adminUid })).includes(scheduled))
    })
  })

  describe('re-index', () => {
    it('rebuilds the index, replacing old and stray members', async () => {
      const cid = await createCategory('Reindex')
      const tid = String(await post(cid, 'Only topic'))

      await db.delete(lexSet(cid))
      await db.sortedSetAdd(lexSet(cid), [0, 0], ['only-topic:' + tid, 'gone:99999'])
      await db.sortedSetAdd(lexSet(424242), 0, 'orphan:1')

      await reindex()

      assert.deepStrictEqual(await db.getSortedSetRange(lexSet(cid), 0, -1), [lexMember('Only topic', tid)])
      assert.strictEqual(await db.exists(lexSet(424242)), false)
      assert.strictEqual(await db.get('sortbytitle'), '3.0.2')
    })

    it('refuses to run twice at once', async () => {
      const first = reindex()
      await assert.rejects(reindex(), /reindex-running/)
      await first
    })

    it('waits for a lock held by another process, and takes over one that is no longer renewed', async () => {
      await db.setObject('sortbytitle:lock', { holders: 1, renewedAt: Date.now() })
      await assert.rejects(reindex(), /reindex-running/)

      await db.setObject('sortbytitle:lock', { holders: 2, renewedAt: Date.now() - 3 * 60 * 1000 })
      await reindex()
      assert.strictEqual(await db.exists('sortbytitle:lock'), false)
    })
  })

  describe('sort menu', () => {
    it('marks the title sort as selected', async () => {
      const { templateData } = await library.categoryBuild({ req: { query: { sort: 'z_a' } }, templateData: {} })
      assert.strictEqual(templateData.sortOption, 'z_a')
      assert.strictEqual(templateData.sortOptionLabel, '[[category-sort-by-title:z-a]]')
    })

    it('does not when a tag or author filter keeps the default order', async () => {
      for (const query of [{ sort: 'a_z', tag: 'foo' }, { sort: 'a_z', author: 'bar' }]) {
        const { templateData } = await library.categoryBuild({ req: { query }, templateData: { sortOption: 'recently_replied' } })
        assert.strictEqual(templateData.sortOption, 'recently_replied')
      }
    })
  })

  describe('a title sort saved by version 1.x', () => {
    let cid
    let uid
    const titles = ['d', 'b', 'e', 'a', 'c']

    before(async () => {
      cid = await createCategory('Saved sort')
      for (const title of titles) await post(cid, title)
      uid = await user.create({ username: 'savedsort' })
      await user.setSetting(uid, 'categoryTopicSort', 'a_z')
    })

    it('is followed by the category page and the topics loaded after it alike', async () => {
      const settings = await user.getSettings(uid)
      const first = await categories.getCategoryById({
        uid, cid, start: 0, stop: 1, sort: 'recently_replied', settings, query: {},
      })
      const api = globalThis.nodebb.require('./src/api')
      const next = await api.categories.getTopics({ uid }, { cid, after: 2, direction: 1, query: {}, categoryTopicSort: 'a_z' })

      assert.deepStrictEqual([...first.topics, ...next.topics].map(topic => topic.title), ['a', 'b', 'c', 'd', 'e'])
    })

    it('gives way to a sort in the address', async () => {
      const settings = await user.getSettings(uid)
      const { topics } = await categories.getCategoryById({
        uid, cid, start: 0, stop: 9, sort: 'recently_created', settings, query: { sort: 'recently_created' },
      })
      assert.deepStrictEqual(topics.map(topic => topic.title), [...titles].reverse())
    })

    it('is shown as selected, and never under a label NodeBB cannot translate', async () => {
      const build = async (query, templateData) => (await library.categoryBuild({ req: { uid, query }, templateData })).templateData

      // What NodeBB 4.17 and 4.9 come up with for such a member.
      const now = () => ({ sortOption: 'recently_replied', sortOptionLabel: '[[topic:recently-replied]]' })
      const before = () => ({ sortOptionLabel: '[[topic:a-z]]' })

      for (const templateData of [now, before]) {
        assert.deepStrictEqual(await build({}, templateData()), { sortOption: 'a_z', sortOptionLabel: '[[category-sort-by-title:a-z]]' })
        assert.deepStrictEqual(await build({ tag: 'foo' }, templateData()), now())
      }
      assert.deepStrictEqual(await build({ sort: 'most_posts' }, { sortOption: 'most_posts' }), { sortOption: 'most_posts' })
    })
  })

  describe('views it leaves alone', () => {
    it('keeps the default order with an author filter for an unknown author', async () => {
      const cid = await createCategory('Unknown author')
      const b = String(await post(cid, 'b'))
      const a = String(await post(cid, 'a'))
      const c = String(await post(cid, 'c'))
      const tids = await categories.getTopicIds({
        cid, uid: userUid, start: 0, stop: 9, sort: 'recently_replied', query: { sort: 'a_z', author: 'nobody' }, targetUid: null,
      })
      assert.deepStrictEqual(tids.map(String), [c, a, b])
    })

    it('keeps the default order with a tag filter', async () => {
      const cid = await createCategory('Tagged')
      const a = String(await post(cid, 'b tagged', { tags: ['sorttag'] }))
      const b = String(await post(cid, 'a tagged', { tags: ['sorttag'] }))
      const tids = await categories.getTopicIds({
        cid, uid: userUid, start: 0, stop: 9, sort: 'a_z', query: { sort: 'a_z', tag: 'sorttag' }, tag: 'sorttag',
      })
      assert.deepStrictEqual(tids.map(String), [b, a])
    })
  })

  after(() => {
    pluginJson.hooks.forEach(({ hook, method }) => plugins.hooks.unregister(pluginJson.id, hook, library[method]))
  })
})
