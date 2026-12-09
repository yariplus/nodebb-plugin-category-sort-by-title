# NodeBB Plugin Category Sort-by-Title
Sort category topics by title in alphabetical (A-Z) or reverse-alphabetical (Z-A) order.

![](http://puu.sh/rMyLI/0788bd90fd.png)

## Requirements

NodeBB 4.9.0 or greater.

## Usage

The plugin adds **A-Z** and **Z-A** to the sort menu on category pages. The other sort options work as before.

Views filtered by a tag or an author keep NodeBB's default order.

## Index

Titles are kept in an index that is updated when a topic is created, renamed, moved or purged. The index is built the first time the plugin starts. If the order ever looks wrong, rebuild it with the **Re-index Topics** button under **Plugins > Category Sort by Title** in the ACP.
