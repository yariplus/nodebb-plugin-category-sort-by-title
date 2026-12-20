'use strict'

define('admin/plugins/category-sort-by-title', ['alerts'], function (alerts) {
  const ACP = {}

  ACP.init = function () {
    const $button = $('#reindex')

    $button.on('click', function () {
      const started = Date.now()

      $button.prop('disabled', true)
      alerts.info('[[category-sort-by-title:admin.reindexing]]')

      socket.emit('admin.sortbytitle.reindex', {}, function (err) {
        $button.prop('disabled', false)

        if (err) return alerts.error(err)

        const seconds = ((Date.now() - started) / 1000).toFixed(1)
        alerts.success('[[category-sort-by-title:admin.reindex-done, ' + seconds + ']]')
      })
    })
  }

  return ACP
})
