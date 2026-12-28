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

const { sortKey, lexMember, deletedMember, tidOfMember, reindex, lexSet, lastResync, lastTitleCheck, limits } = library._internals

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

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  // The index of a category as it is, without the checks that reading a page
  // makes. NodeBB doesn't wait for the hooks, so give them a moment first.
  async function indexOf (cid) {
    await sleep(100)
    // MongoDB doesn't sort members with the same score.
    return (await db.getSortedSetRange(lexSet(cid), 0, -1)).sort()
  }

  // Whether these arguments of db.getObjectsFields are the plugin's, and not
  // those of NodeBB loading the titles.
  const isIndexRead = ([, fields]) => fields.join() === 'tid,cid,title,deleted'

  const firstPage = async (cid, sort = 'a_z', stop = 1) => titlesOf(await categories.getTopicIds({
    cid, uid: userUid, start: 0, stop, sort, query: { sort },
  }))

  describe('hooks', () => {
    // Reading a page repairs the index, so a hook that does nothing would go
    // unnoticed there.
    let cid
    let other
    let tid

    before(async () => {
      cid = await createCategory('Hooks')
      other = await createCategory('Hooks other')
      tid = String(await post(cid, 'Topic'))
    })

    it('index a new topic', async () => {
      assert.deepStrictEqual(await indexOf(cid), [lexMember('Topic', tid)])
    })

    it('take a pinned topic out, and put it back', async () => {
      await topics.tools.pin(tid, adminUid)
      assert.deepStrictEqual(await indexOf(cid), [])
      await topics.tools.unpin(tid, adminUid)
      assert.deepStrictEqual(await indexOf(cid), [lexMember('Topic', tid)])
    })

    it('rename a topic in the categories it is crossposted to as well', async () => {
      await topics.crossposts.add(tid, other, 0)
      await list(other, 'a_z')
      const mainPid = await topics.getTopicField(tid, 'mainPid')
      await posts.edit({ pid: mainPid, uid: adminUid, title: 'Renamed', content: 'Some content here' })

      assert.deepStrictEqual(await indexOf(cid), [lexMember('Renamed', tid)])
      assert.deepStrictEqual(await indexOf(other), [lexMember('Renamed', tid)])
      await topics.crossposts.remove(tid, other, adminUid)
      await list(other, 'a_z')
    })

    it('move a topic', async () => {
      await topics.tools.move(tid, { cid: other, uid: adminUid })
      assert.deepStrictEqual(await indexOf(cid), [])
      assert.deepStrictEqual(await indexOf(other), [lexMember('Renamed', tid)])
    })

    it('put the topics merged into another one last', async () => {
      const merged = String(await post(other, 'Hidden after merge'))
      await topics.merge([tid, merged], adminUid, { mainTid: tid })
      assert.deepStrictEqual(await indexOf(other), [lexMember('Renamed', tid), deletedMember(merged)])
    })

    it('delete the index with the category', async () => {
      await db.sortedSetAdd(lexSet(other), 0, lexMember('Left over', 424242))
      await categories.purge(other, adminUid)
      await indexOf(other)
      assert.strictEqual(await db.exists(lexSet(other)), false)
    })
  })

  describe('checks', () => {
    const usual = { ...limits }
    afterEach(() => Object.assign(limits, usual))

    async function withSilentRename (name) {
      const cid = await createCategory(name)
      const tids = []
      for (const title of ['b', 'c', 'd', 'z']) tids.push(await post(cid, title))
      await firstPage(cid)
      await sleep(100)
      await topics.setTopicFields(tids[3], { title: 'aardvark' })
      return cid
    }

    it('look at every title of a small category again after a while', async () => {
      const cid = await withSilentRename('Check small')
      assert.deepStrictEqual(await firstPage(cid), ['b', 'c'])

      limits.checkEvery = 1
      await sleep(5)
      assert.deepStrictEqual(await firstPage(cid), ['aardvark', 'b'])
    })

    it('look at the titles of a bigger category in the background, once a day', async () => {
      const cid = await withSilentRename('Check big')
      limits.smallCategory = 2

      lastTitleCheck.set(String(cid), Date.now() - (23 * 60 * 60 * 1000))
      await firstPage(cid)
      await sleep(100)
      assert.deepStrictEqual(await firstPage(cid), ['b', 'c'])

      lastTitleCheck.set(String(cid), Date.now() - (25 * 60 * 60 * 1000))
      assert.deepStrictEqual(await firstPage(cid), ['b', 'c'])
      await sleep(100)
      assert.deepStrictEqual(await firstPage(cid), ['aardvark', 'b'])
    })

    it('compare the topics of a bigger category in the background more often', async () => {
      const from = await createCategory('Check big from')
      const cid = await createCategory('Check big swap')
      for (const title of ['b', 'c', 'd']) await post(cid, title)
      const last = await post(from, 'zz removed')
      const first = await post(from, 'aa added')
      await topics.crossposts.add(last, cid, 0)
      await firstPage(cid)

      limits.smallCategory = 2
      await topics.crossposts.remove(last, cid, adminUid)
      await topics.crossposts.add(first, cid, 0)

      lastResync.set(String(cid), { at: Date.now(), took: 1 })
      await firstPage(cid)
      await sleep(100)
      assert.deepStrictEqual(await firstPage(cid), ['b', 'c'])

      lastResync.set(String(cid), { at: Date.now() - (2 * 60 * 1000), took: 1 })
      await firstPage(cid)
      await sleep(100)
      assert.deepStrictEqual(await firstPage(cid), ['aa added', 'b'])
    })

    it('are waited for when most of the index is wrong', async () => {
      const cid = await createCategory('Check mostly wrong')
      const titles = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']
      const tids = []
      for (const title of titles) tids.push(await post(cid, title))
      await indexOf(cid)
      limits.smallCategory = 2
      await db.delete(lexSet(cid))
      // Moving the first two to their place brings the next two wrong ones up.
      await db.sortedSetAdd(lexSet(cid), tids.map(() => 0), tids.map((tid, i) => lexMember(`0 ${i}`, tid)))
      lastTitleCheck.delete(String(cid))

      // Keep the check, which reads all topics at once, busy for a while.
      const read = db.getObjectsFields
      db.getObjectsFields = async (...args) => {
        if (args[0].length === titles.length) await sleep(200)
        return read.apply(db, args)
      }
      try {
        const tidsOnPage = await categories.getTopicIds({ cid, uid: userUid, start: 0, stop: 1, sort: 'a_z', query: { sort: 'a_z' } })
        assert.deepStrictEqual(await titlesOf(tidsOnPage), ['a', 'b'])
      } finally {
        db.getObjectsFields = read
      }
    })

    it('are not needed to keep topics the category stopped listing off the page', async () => {
      const cid = await createCategory('Check unlisted')
      const from = await createCategory('Check unlisted from')
      const listed = String(await post(cid, 'zebra'))
      const gone = []
      for (const title of ['a', 'b', 'c', 'd']) gone.push(await post(from, title))
      await firstPage(cid)
      limits.smallCategory = 0
      await db.sortedSetAdd(lexSet(cid), gone.map(() => 0), gone.map((tid, i) => lexMember('abcd'[i], tid)))
      lastResync.set(String(cid), { at: Date.now(), took: 1000 })

      for (let i = 0; i < 3; i++) {
        const tids = await categories.getTopicIds({ cid, uid: userUid, start: 0, stop: 1, sort: 'a_z', query: { sort: 'a_z' } })
        assert.deepStrictEqual(tids.map(String).filter(tid => tid !== listed), [])
      }
      lastResync.delete(String(cid))
    })

    it('do not count the wait for another check as time they took, nor repeat that one', async () => {
      const from = await createCategory('Check waiting from')
      const cid = await createCategory('Check waiting')
      const titles = ['b', 'c', 'd']
      for (const title of titles) await post(cid, title)
      const crossposted = await post(from, 'a')
      await firstPage(cid)
      limits.smallCategory = 2
      lastTitleCheck.delete(String(cid))
      lastResync.delete(String(cid))

      // Only the check of all titles reads this many topics.
      const read = db.getObjectsFields
      let checks = 0
      db.getObjectsFields = async (...args) => {
        if (isIndexRead(args) && args[0].length >= titles.length) {
          checks++
          await sleep(500)
        }
        return read.apply(db, args)
      }
      try {
        await firstPage(cid)
        await topics.crossposts.add(crossposted, cid, 0)
        assert.deepStrictEqual(await firstPage(cid), ['a', 'b'])
        await sleep(100)
        assert.strictEqual(checks, 1)
      } finally {
        db.getObjectsFields = read
      }
      assert.ok(lastResync.get(String(cid)).took < 400, String(lastResync.get(String(cid)).took))
    })

    it('keep a topic posted while they read the category', async () => {
      const cid = await createCategory('Check posted')
      const first = String(await post(cid, 'first'))
      await indexOf(cid)

      const read = db.getSortedSetRange
      const keys = [lexSet(cid), `cid:${cid}:tids`]
      let reads = 0
      let second
      db.getSortedSetRange = async (...args) => {
        // Whichever is asked for last gets there after the new topic.
        if (keys.includes(args[0]) && ++reads === keys.length) {
          db.getSortedSetRange = read
          await sleep(100)
          second = String(await post(cid, 'second'))
          await sleep(100)
        }
        return read.apply(db, args)
      }
      try {
        await library._internals.reconcile(cid, { checkTitles: true })
      } finally {
        db.getSortedSetRange = read
      }
      assert.deepStrictEqual(await indexOf(cid), [lexMember('first', first), lexMember('second', second)].sort())
    })

    it('see a topic restored while they run', async () => {
      const cid = await createCategory('Check restored')
      const tid = String(await post(cid, 'aaa'))
      await indexOf(cid)

      // Restored right after the check has read it as deleted and moved on to
      // the next batch.
      const others = Array.from({ length: 600 }, (_, i) => 5000000 + i)
      await db.setObjectBulk(others.map(id => [`topic:${id}`, { tid: id, cid, title: `t${id}`, deleted: 0 }]))
      await db.sortedSetAdd(`cid:${cid}:tids`, others.map(() => Date.now() + 1000), others)
      await topics.setTopicField(tid, 'deleted', 1)

      const read = db.getObjectsFields
      let reads = 0
      db.getObjectsFields = async (...args) => {
        const found = await read.apply(db, args)
        if (isIndexRead(args) && ++reads === 2) await topics.tools.restore(tid, adminUid).then(() => sleep(100))
        return found
      }
      try {
        await library._internals.reconcile(cid, { checkTitles: true })
      } finally {
        db.getObjectsFields = read
      }
      assert.ok((await indexOf(cid)).includes(lexMember('aaa', tid)))
    })
  })

  describe('checks of an index written by 2.x', () => {
    const { reconcile } = library._internals
    const count = 1200
    const { sortedSetRemove, sortedSetAdd, getSortedSetRange } = db
    // Topics posted first come last in the alphabet.
    const titleOf = tid => `topic ${90000000 - tid}`
    let cid
    let wanted

    beforeEach(async () => {
      cid = await createCategory('Written by 2.x')
      const tids = Array.from({ length: count }, (_, i) => (cid * 10000) + 6000000 + i)
      const scores = tids.map(() => 0)
      await db.setObjectBulk(tids.map(tid => [`topic:${tid}`, { tid, cid, title: titleOf(tid), deleted: 0 }]))
      await db.sortedSetAdd(`cid:${cid}:tids`, tids, tids)
      await db.sortedSetAdd(lexSet(cid), scores, tids.map(tid => `${titleOf(tid).replace(' ', '-')}:${tid}`))
      wanted = tids.map(tid => lexMember(titleOf(tid), tid)).sort()
    })

    afterEach(() => Object.assign(db, { sortedSetRemove, sortedSetAdd, getSortedSetRange }))

    it('never remove the same entries side by side', async () => {
      const removed = []
      db.sortedSetRemove = async (set, members) => {
        if (set === lexSet(cid)) removed.push(...members)
        return sortedSetRemove.call(db, set, members)
      }
      await Promise.all([true, false, true].map(checkTitles => reconcile(cid, { checkTitles })))

      assert.strictEqual(removed.length, count)
      assert.deepStrictEqual(await indexOf(cid), wanted)
    })

    it('never leave the index short of topics', async () => {
      const sizes = []
      const measured = write => async (...args) => {
        await write.apply(db, args)
        sizes.push(await db.sortedSetCard(lexSet(cid)))
      }
      db.sortedSetRemove = measured(sortedSetRemove)
      db.sortedSetAdd = measured(sortedSetAdd)
      await reconcile(cid, { checkTitles: true })

      assert.ok(Math.min(...sizes) >= count, sizes.join())
      assert.deepStrictEqual(await indexOf(cid), wanted)
    })

    it('are waited for by a page read halfway through', async () => {
      const usual = limits.smallCategory
      limits.smallCategory = 0
      // As if the counts were compared just before the check began to write.
      lastTitleCheck.set(String(cid), Date.now())
      lastResync.set(String(cid), { at: Date.now(), took: 60 * 1000 })

      let check
      await new Promise((resolve, reject) => {
        db.sortedSetAdd = async (...args) => {
          await sortedSetAdd.apply(db, args)
          resolve()
          await sleep(100)
        }
        check = reconcile(cid, { checkTitles: true })
        check.catch(reject)
      })
      try {
        const page = await categories.getTopicIds({ cid, uid: userUid, start: 0, stop: 4, sort: 'a_z', query: { sort: 'a_z' } })
        assert.deepStrictEqual(page.map(String), wanted.slice(0, 5).map(tidOfMember))
      } finally {
        await check
        limits.smallCategory = usual
        lastResync.delete(String(cid))
      }
    })

    it('write again what PostgreSQL stopped, but not for ever', async () => {
      let failures = 0
      const stopped = (write, times) => async (...args) => {
        if (failures++ < times) throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
        return write.apply(db, args)
      }
      db.sortedSetRemove = stopped(sortedSetRemove, 1)
      await reconcile(cid, { checkTitles: true })
      assert.deepStrictEqual(await indexOf(cid), wanted)

      await db.sortedSetAdd(lexSet(cid), 0, 'stray:1')
      failures = 0
      db.sortedSetRemove = stopped(sortedSetRemove, Infinity)
      await assert.rejects(reconcile(cid), /deadlock detected/)
      assert.strictEqual(failures, 3)
    })

    it('go on after one that failed', async () => {
      let failed = false
      db.getSortedSetRange = async (...args) => {
        if (!failed && args[0] === lexSet(cid)) {
          failed = true
          throw new Error('no connection')
        }
        return getSortedSetRange.apply(db, args)
      }
      const [first, second] = await Promise.allSettled([reconcile(cid), reconcile(cid)])

      assert.strictEqual(first.status, 'rejected')
      assert.strictEqual(second.status, 'fulfilled')
      assert.deepStrictEqual(await indexOf(cid), wanted)
    })
  })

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

    it('goes by the last sort when the address has several, like the topics loaded on scrolling down', async () => {
      const cid = await createCategory('Two sorts')
      for (const title of ['d', 'b', 'e', 'a', 'c']) await post(cid, title)
      const api = globalThis.nodebb.require('./src/api')
      const settings = await user.getSettings(userUid)
      const alphabet = ['a', 'b', 'c', 'd', 'e']

      for (const [sorts, expected] of [
        [['a_z', 'z_a'], [...alphabet].reverse()],
        [['most_posts', 'a_z'], alphabet],
        [['a_z', 'recently_replied'], ['c', 'a', 'e', 'b', 'd']],
      ]) {
        const last = sorts[1]
        const first = await categories.getCategoryById({
          uid: userUid, cid, start: 0, stop: 1, sort: 'recently_replied', settings, query: { sort: sorts },
        })
        const next = await api.categories.getTopics({ uid: userUid }, { cid, after: 2, direction: 1, query: { sort: last }, categoryTopicSort: last })
        assert.deepStrictEqual([...first.topics, ...next.topics].map(topic => topic.title), expected, sorts.join())

        const { templateData } = await library.categoryBuild({ req: { uid: userUid, query: { sort: sorts } }, templateData: { sortOption: 'recently_replied' } })
        assert.strictEqual(templateData.sortOption, last)
      }
    })

    it('ignores a sort that is not text', async () => {
      const { templateData } = await library.categoryBuild({ req: { query: { sort: { a: 'a_z' } } }, templateData: { sortOption: 'recently_replied' } })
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
      assert.strictEqual(await db.get('sortbytitle'), '3.1.0')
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

  describe('re-index lock', () => {
    const usual = { ...limits }
    afterEach(() => Object.assign(limits, usual))

    it('is renewed while the re-index runs', async () => {
      limits.lockRenewal = 5
      const scan = db.scan
      const seen = []
      db.scan = async (...args) => {
        seen.push(await db.getObjectField('sortbytitle:lock', 'renewedAt'))
        await sleep(60)
        seen.push(await db.getObjectField('sortbytitle:lock', 'renewedAt'))
        return scan.apply(db, args)
      }
      try {
        await reindex()
      } finally {
        db.scan = scan
      }
      assert.ok(parseInt(seen[1], 10) > parseInt(seen[0], 10), seen.join())
    })
  })

  describe('re-index on start', () => {
    const usual = { ...limits }
    after(() => Object.assign(limits, usual))

    it('runs later when another process holds the lock, and takes over a lock nobody renews', async () => {
      await db.set('sortbytitle', '2.0.0')
      await db.setObject('sortbytitle:lock', { holders: 1, renewedAt: Date.now() })
      limits.lockTimeout = 100
      limits.lockRenewal = 50

      await library._internals.reindexIfOutdated()
      assert.strictEqual(await db.get('sortbytitle'), '2.0.0')

      // How long the re-index takes depends on the machine.
      for (let i = 0; i < 100 && await db.exists('sortbytitle:lock'); i++) await sleep(100)
      assert.strictEqual(await db.get('sortbytitle'), '3.1.0')
      assert.strictEqual(await db.exists('sortbytitle:lock'), false)
    })
  })

  describe('titles that a plugin shows differently', () => {
    const hook = 'filter:topics.get'
    // Takes out options in front of a title, like nodebb-plugin-rainbows.
    const method = async (data) => {
      data.topics.forEach((topic) => {
        topic.title = topic.title.replace(/^\(.*?\)/, '')
        if (topic.titleRaw !== undefined) topic.titleRaw = topic.titleRaw.replace(/^\(.*?\)/, '')
      })
      return data
    }
    const fails = async () => { throw new Error('a broken plugin') }
    const post = async (cid, title, uid = adminUid) => (await topics.post({ uid, cid, title, content: 'some content here' })).topicData.tid

    afterEach(() => {
      plugins.hooks.unregister('test-titles', hook, method)
      plugins.hooks.unregister('test-titles', hook, fails)
    })

    it('sort the way they are shown', async () => {
      const { cid } = await categories.create({ name: 'Shown titles' })
      const banana = await post(cid, 'Banana')
      const apple = await post(cid, '(yellow)Apple')
      assert.deepStrictEqual(await indexOf(cid), [lexMember('Banana', banana), lexMember('yellow Apple', apple)])

      plugins.hooks.register('test-titles', { hook, method })
      await reindex()
      assert.deepStrictEqual(await indexOf(cid), [lexMember('Apple', apple), lexMember('Banana', banana)])

      // Also when they are new, renamed or gone.
      const cherry = await post(cid, '(red)Cherry')
      assert.deepStrictEqual(await indexOf(cid), [lexMember('Apple', apple), lexMember('Banana', banana), lexMember('Cherry', cherry)])

      await posts.edit({ uid: adminUid, pid: await topics.getTopicField(apple, 'mainPid'), title: '(red)Date', content: 'some content here' })
      await sleep(100)
      assert.deepStrictEqual((await list(cid, 'a_z')).map(Number), [banana, cherry, apple])
      assert.deepStrictEqual(await indexOf(cid), [lexMember('Banana', banana), lexMember('Cherry', cherry), lexMember('Date', apple)])

      await topics.purgePostsAndTopic(cherry, adminUid)
      await sleep(100)
      assert.deepStrictEqual((await list(cid, 'z_a')).map(Number), [apple, banana])
      assert.deepStrictEqual(await indexOf(cid), [lexMember('Banana', banana), lexMember('Date', apple)])
    })

    it('sort as stored when a plugin fails to change them', async () => {
      const { cid } = await categories.create({ name: 'Broken plugin' })
      const banana = await post(cid, 'Banana')
      const apple = await post(cid, 'Apple')

      plugins.hooks.register('test-titles', { hook, method: fails })
      await reindex()
      assert.deepStrictEqual((await list(cid, 'a_z')).map(Number), [apple, banana])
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

    it('gives way to a sort NodeBB no longer knows, in the page and the topics loaded after it', async () => {
      const settings = await user.getSettings(uid)
      const query = { sort: 'newest_to_oldest' }
      const api = globalThis.nodebb.require('./src/api')

      // NodeBB 4.9 passes the saved sort for the page, 4.17 the forum's default.
      for (const sort of ['a_z', 'recently_replied']) {
        const first = await categories.getCategoryById({ uid, cid, start: 0, stop: 1, sort, settings, query })
        const next = await api.categories.getTopics({ uid }, { cid, after: 2, direction: 1, query, categoryTopicSort: query.sort })
        assert.deepStrictEqual([...first.topics, ...next.topics].map(topic => topic.title), [...titles].reverse())
      }
    })

    it('gives way to a sort in the address', async () => {
      const settings = await user.getSettings(uid)
      const { topics } = await categories.getCategoryById({
        uid, cid, start: 0, stop: 9, sort: 'recently_created', settings, query: { sort: 'recently_created' },
      })
      assert.deepStrictEqual(topics.map(topic => topic.title), [...titles].reverse())

      // The API gets it as a parameter of its own.
      const api = globalThis.nodebb.require('./src/api')
      const fromApi = await api.categories.getTopics({ uid }, { cid, after: 0, direction: 1, query: {}, sort: 'recently_created' })
      assert.deepStrictEqual(fromApi.topics.map(topic => topic.title), [...titles].reverse())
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

  describe('filtered lists', () => {
    it('keep one order from the page to the topics loaded after it, whatever the default sort is', async () => {
      const cid = await createCategory('Filtered')
      const tids = []
      for (const title of ['d', 'b', 'e', 'a', 'c']) tids.push(String(await post(cid, title, { tags: ['filtertag'] })))
      // With as many topics in the filter as in the category, NodeBB on MongoDB
      // starts over on the last page, in every sort.
      await post(cid, 'other', { uid: userUid })
      // The order by posts is the other way around.
      await db.sortedSetAdd(`cid:${cid}:tids:posts`, tids.map((tid, i) => 10 - i), tids)

      const api = globalThis.nodebb.require('./src/api')
      const settings = await user.getSettings(userUid)
      const author = await user.getUserField(adminUid, 'userslug')
      for (const [query, extra] of [[{ tag: 'filtertag' }, { tag: 'filtertag' }], [{ author }, { targetUid: adminUid }]]) {
        query.sort = 'a_z'
        const first = await categories.getCategoryById({
          uid: userUid, cid, start: 0, stop: 1, sort: 'most_posts', settings, query, ...extra,
        })
        const next = await api.categories.getTopics({ uid: userUid }, { cid, after: 2, direction: 1, query, categoryTopicSort: 'a_z' })
        assert.deepStrictEqual([...first.topics, ...next.topics].map(topic => String(topic.tid)), [...tids].reverse())
      }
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
