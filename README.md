# NodeBB Plugin Category Sort-by-Title
Sort category topics by title in alphabetical (A-Z) or reverse-alphabetical (Z-A) order.

![The sort menu of a category page, with A-Z selected](https://raw.githubusercontent.com/yariplus/nodebb-plugin-category-sort-by-title/master/docs/sort-menu.png)

## Requirements

NodeBB 4.9.0 or greater.

## Usage

The plugin adds **A-Z** and **Z-A** to the sort menu on category pages. The other sort options work as before.

Titles are compared without case, accents or punctuation, so "Éclair" sorts with the E's, "Łódź" with the L's and "[SOLVED] Foo" with the S's. Pinned topics stay at the top, as with every other sort. Deleted topics come last in both orders: most readers can't see their titles, so their place in the list doesn't depend on them.

Titles sort the way NodeBB's topic lists show them. If a plugin changes titles there, with NodeBB's `filter:topics.get` hook, the changed title counts. For example, the color options of [nodebb-plugin-rainbows](https://github.com/yariplus/nodebb-plugin-rainbows) are left out.

Views filtered by a tag or an author can't be sorted by title. With A-Z or Z-A selected, they show the most recently replied topics first.

Members who had A-Z or Z-A saved as their default by version 1.x still get it on every category page. Saving their account settings replaces it with the default sort chosen there.

## Index

Each category keeps its topics in a title index, crossposted and fediverse topics included. It is updated when a topic is created, renamed, moved, pinned, unpinned, deleted, restored or purged, and it also picks up changes NodeBB makes without telling plugins, like crossposts and expiring pins. Every page is checked against the topics' current state before it is shown, and the whole index is checked on the first read after a start and now and then after that. In categories of more than 2,000 topics that happens in the background, so changes made while the plugin was off can take one more page load to show.

The index is built the first time the plugin starts, and again after an upgrade that changes it. If the order ever looks wrong, rebuild it with the **Re-index Topics** button under **Plugins > Category Sort by Title** in the ACP.

## Development

Tests run inside a NodeBB checkout that has a `test_database` in its `config.json` and this plugin in `node_modules`:

```
npx mocha node_modules/nodebb-plugin-category-sort-by-title/test/index.js
```

The **Test** workflow does this on Redis, PostgreSQL and MongoDB for every pull request, and lints with `npm run lint`.
