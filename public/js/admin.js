'use strict'

define('admin/plugins/category-sort-by-title', ['alerts'], function (alerts) {
  const ACP = {}

  ACP.init = function () {
    const $button = $('#reindex')

    $button.on('click', function () {
      const started = Date.now()

      // The answer never comes if the connection drops first, for example
      // because NodeBB restarts.
      const onDisconnect = function () {
        $button.prop('disabled', false)
        alerts.error('[[category-sort-by-title:admin.reindex-lost]]')
      }

      $button.prop('disabled', true)
      alerts.info('[[category-sort-by-title:admin.reindexing]]')
      socket.once('disconnect', onDisconnect)

      socket.emit('admin.sortbytitle.reindex', {}, function (err) {
        socket.off('disconnect', onDisconnect)
        $button.prop('disabled', false)

        if (err) return alerts.error(err)

        const seconds = ((Date.now() - started) / 1000).toFixed(1)
        alerts.success('[[category-sort-by-title:admin.reindex-done, ' + seconds + ']]')
      })
    })
  }

  return ACP
})
