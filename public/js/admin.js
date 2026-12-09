'use strict'

define('admin/plugins/category-sort-by-title', ['alerts'], function (alerts) {
  const ACP = {}

  ACP.init = function () {
    const $button = $('#reindex')

    $button.on('click', function () {
      const started = Date.now()

      $button.prop('disabled', true)
      alerts.info('Re-indexing topics...')

      socket.emit('admin.sortbytitle.reindex', {}, function (err) {
        $button.prop('disabled', false)

        if (err) return alerts.error(err)

        alerts.success('Re-index complete, took ' + ((Date.now() - started) / 1000) + ' seconds.')
      })
    })
  }

  return ACP
})
