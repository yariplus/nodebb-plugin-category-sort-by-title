// Adds the A-Z and Z-A options to the sort menu of category pages.
// NodeBB's own click handler picks them up through `data-sort`.
$(window).on('action:ajaxify.end', function () {
  'use strict'

  if (!ajaxify.data || ajaxify.data.template.name !== 'category') return

  const $menu = $('[component="thread/sort"] ul.dropdown-menu')
  if (!$menu.length || $menu.find('[data-sort="a_z"]').length) return

  const current = ajaxify.data.sortOption

  ;[['a_z', 'A-Z'], ['z_a', 'Z-A']].forEach(function (sort) {
    $menu.append(
      '<li>' +
        '<a class="dropdown-item rounded-1 d-flex align-items-center gap-2" href="#" data-sort="' + sort[0] + '" role="menuitem">' +
          '<span class="flex-grow-1">' + sort[1] + '</span>' +
          '<i class="flex-shrink-0 fa fa-fw text-secondary' + (current === sort[0] ? ' fa-check' : '') + '"></i>' +
        '</a>' +
      '</li>'
    )
  })
})
